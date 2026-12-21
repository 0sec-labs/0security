// Shared reports ("engagements") behind one small async interface. The file store is the single-node default.
// A shared database for several replicas is an enterprise feature (`ha`); see docs/design/ha-server.md.
//
// The reports of one workspace are one document, so a writer replaces the whole list. `save` is a compare-and-swap
// on a workspace version: two replicas that loaded the same version cannot both win, so a report saved on one
// replica is never dropped by a write on the other. The caller re-reads and applies its change again when it loses.
// The store checks the document's envelope only; the caller validates each report.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { takePidLockFile } from "./stale-lock.js";

export class EngagementStoreError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); this.name = "EngagementStoreError"; }
}

export const ENGAGEMENT_LIMIT = 200;
export const ENGAGEMENT_STATE_MAX_BYTES = 8 * 1024 * 1024;

/** The reports of one workspace and the version they were read at. Pass the version back to `save`. */
export interface EngagementDocument { engagements: unknown[]; version: number }

export interface EngagementDocumentStore {
  /** The canonical workspace the reports belong to. */
  readonly workspace: string;
  load(): Promise<EngagementDocument>;
  /** Replace every report when the stored version is still `expectedVersion`. False means another writer won first. */
  save(engagements: unknown[], expectedVersion: number): Promise<boolean>;
}

/** `version` was added to the same file later, so a file written before it reads as version 0. */
const fileSchema = z.object({
  schemaVersion: z.literal(1), workspace: z.string(), version: z.number().int().nonnegative().optional(),
  engagements: z.array(z.unknown()).max(ENGAGEMENT_LIMIT),
}).strict();

function checkSize(engagements: unknown[], workspace: string): void {
  if (engagements.length > ENGAGEMENT_LIMIT) throw new EngagementStoreError("Engagement limit reached.", 409);
  if (Buffer.byteLength(JSON.stringify(engagements)) + Buffer.byteLength(workspace) > ENGAGEMENT_STATE_MAX_BYTES) throw new EngagementStoreError("Engagement storage limit reached.", 409);
}

/** Reports in memory. For tests. */
export class MemoryEngagementDocumentStore implements EngagementDocumentStore {
  readonly workspace: string;
  #engagements: unknown[] = [];
  #version = 0;
  constructor(workspace: string) { this.workspace = workspace; }
  async load(): Promise<EngagementDocument> { return { engagements: structuredClone(this.#engagements), version: this.#version }; }
  async save(engagements: unknown[], expectedVersion: number): Promise<boolean> {
    checkSize(engagements, this.workspace);
    if (expectedVersion !== this.#version) return false;
    this.#engagements = structuredClone(engagements);
    this.#version++;
    return true;
  }
}

/** One JSON file per workspace under `stateDir/engagements`, written atomically while a lock file is held. */
export class FileEngagementDocumentStore implements EngagementDocumentStore {
  readonly workspace: string;
  readonly #directory: string;
  readonly #path: string;
  constructor(options: { workspace: string; stateDir: string }) {
    this.workspace = options.workspace;
    this.#directory = join(options.stateDir, "engagements");
    this.#path = join(this.#directory, `${createHash("sha256").update(options.workspace).digest("hex")}.json`);
  }
  #read(): EngagementDocument {
    let fd: number;
    try { fd = openSync(this.#path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { engagements: [], version: 0 }; throw new EngagementStoreError("Engagement storage could not be read.", 500); }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > ENGAGEMENT_STATE_MAX_BYTES) throw new EngagementStoreError("Invalid engagement storage.", 500);
      const source = readFileSync(fd);
      if (source.byteLength > ENGAGEMENT_STATE_MAX_BYTES) throw new EngagementStoreError("Engagement storage exceeds its size limit.", 500);
      const state = fileSchema.safeParse(JSON.parse(source.toString("utf8")));
      if (!state.success || state.data.workspace !== this.workspace) throw new EngagementStoreError("Invalid engagement storage.", 500);
      return { engagements: state.data.engagements, version: state.data.version ?? 0 };
    } catch (cause) { if (cause instanceof EngagementStoreError) throw cause; throw new EngagementStoreError("Invalid engagement storage.", 500); }
    finally { closeSync(fd); }
  }
  async load(): Promise<EngagementDocument> { return this.#read(); }
  async save(engagements: unknown[], expectedVersion: number): Promise<boolean> {
    checkSize(engagements, this.workspace);
    mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    const release = takePidLockFile(`${this.#path}.lock`);
    if (!release) throw new EngagementStoreError("Another report edit is in progress. Retry after it finishes.", 409);
    try {
      const current = this.#read();
      if (current.version !== expectedVersion) return false;
      const body = JSON.stringify({ schemaVersion: 1, workspace: this.workspace, version: current.version + 1, engagements });
      if (Buffer.byteLength(body) > ENGAGEMENT_STATE_MAX_BYTES) throw new EngagementStoreError("Engagement storage limit reached.", 409);
      const temporary = `${this.#path}.${randomUUID()}.tmp`;
      try { writeFileSync(temporary, body, { flag: "wx", mode: 0o600 }); renameSync(temporary, this.#path); }
      finally { try { unlinkSync(temporary); } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; } }
      return true;
    } finally { release(); }
  }
}
