// Webhook secrets behind one small async interface. The file store is the single-node default (0600 JSON).
// A shared database for several replicas is an enterprise feature (`ha`); see docs/design/ha-server.md.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const WEBHOOK_ROTATION_GRACE_MS = 5 * 60_000;

export interface WebhookSecretFile {
  version: 1;
  current: string;
  createdAt: string;
  previous?: { secret: string; until: number };
}

export interface WebhookSecretBackend {
  /** Read the secret file for `name`, or null when none is configured. */
  read(name: string): Promise<WebhookSecretFile | null>;
  /** Write the secret file for `name`. */
  write(name: string, file: WebhookSecretFile): Promise<void>;
  close(): Promise<void>;
}

/** Secrets in memory, keyed by name. For tests. */
export class MemoryWebhookSecretBackend implements WebhookSecretBackend {
  readonly #rows = new Map<string, WebhookSecretFile>();
  async read(name: string): Promise<WebhookSecretFile | null> {
    const row = this.#rows.get(name);
    return row ? structuredClone(row) : null;
  }
  async write(name: string, file: WebhookSecretFile): Promise<void> { this.#rows.set(name, structuredClone(file)); }
  async close(): Promise<void> { this.#rows.clear(); }
}

/** One 0600 JSON file per secret name under `stateDir`. */
export class FileWebhookSecretBackend implements WebhookSecretBackend {
  constructor(private readonly stateDir: string) {}
  #path(name: string): string { return join(this.stateDir, name.endsWith(".json") ? name : `${name}.json`); }
  async read(name: string): Promise<WebhookSecretFile | null> {
    const path = this.#path(name);
    if (!existsSync(path)) return null;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<WebhookSecretFile>;
      if (parsed.version !== 1 || typeof parsed.current !== "string" || !/^[0-9a-f]{64}$/.test(parsed.current)) return null;
      const previous = parsed.previous && typeof parsed.previous.secret === "string" && /^[0-9a-f]{64}$/.test(parsed.previous.secret) && typeof parsed.previous.until === "number" ? parsed.previous : undefined;
      return { version: 1, current: parsed.current, createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date(0).toISOString(), ...(previous ? { previous } : {}) };
    } catch { return null; }
  }
  async write(name: string, file: WebhookSecretFile): Promise<void> {
    const path = this.#path(name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  }
  async close(): Promise<void> { /* nothing held open */ }
}

/** Helper used by GitHub and signed-webhook receivers over any backend. */
export class AsyncWebhookSecretStore {
  constructor(
    private readonly backend: WebhookSecretBackend,
    private readonly name: string,
    private readonly now: () => number = Date.now,
  ) {}
  async configured(): Promise<boolean> { return (await this.backend.read(this.name)) !== null; }
  async status(): Promise<{ configured: boolean; createdAt?: string; graceUntil?: string }> {
    const file = await this.backend.read(this.name);
    if (!file) return { configured: false };
    const grace = file.previous && file.previous.until > this.now() ? { graceUntil: new Date(file.previous.until).toISOString() } : {};
    return { configured: true, createdAt: file.createdAt, ...grace };
  }
  async create(): Promise<string | undefined> {
    if (await this.backend.read(this.name)) return undefined;
    const secret = randomBytes(32).toString("hex");
    await this.backend.write(this.name, { version: 1, current: secret, createdAt: new Date(this.now()).toISOString() });
    return secret;
  }
  async rotate(): Promise<string> {
    const existing = await this.backend.read(this.name);
    const secret = randomBytes(32).toString("hex");
    await this.backend.write(this.name, {
      version: 1, current: secret, createdAt: new Date(this.now()).toISOString(),
      ...(existing ? { previous: { secret: existing.current, until: this.now() + WEBHOOK_ROTATION_GRACE_MS } } : {}),
    });
    return secret;
  }
  async active(): Promise<string[]> {
    const file = await this.backend.read(this.name);
    if (!file) return [];
    return file.previous && file.previous.until > this.now() ? [file.current, file.previous.secret] : [file.current];
  }
}
