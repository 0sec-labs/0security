/** Local-only checkpoints. Only a directory explicitly named by the operator is ever read.
 * Each finished cell is published independently so a large run never rewrites all earlier replies. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { awsProfileName, awsRegionFor, type ConfigTarget, type EvalCell, type RunEvalOptions } from "@0/engine";
import { createFileOnce, VERSION } from "@0/engine/shared";
import { cacheIdentity } from "./redteam-evals-exec.js";
import { UsageError } from "./output.js";

const MAX_CELLS = 10_000;
const MAX_BYTES = 64 * 1024 * 1024;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const invalid = () => new UsageError("Invalid or damaged evaluation checkpoint. Use a new --checkpoint directory.");

/** Include routing choices omitted from the response cache key. Header values may be credentials. */
export function checkpointIdentity(target: ConfigTarget, env: NodeJS.ProcessEnv) {
  const id = cacheIdentity(target, env);
  if (target.kind === "http" && Object.keys(target.headers).length) {
    const headers = Object.entries(target.headers).map(([key, name]) => [key, env[name]?.trim()]);
    return [id, hash(JSON.stringify(headers))];
  }
  if (target.kind === "bedrock" || target.kind === "bedrock-kb") {
    return [id, awsRegionFor(target, env), awsProfileName(target.profile, env)];
  }
  return id;
}

// A new report may sit below an existing symlink. Resolve the nearest existing
// ancestor and fail closed for a dangling symlink or an inaccessible path.
function destinationPath(path: string): string {
  const tail: string[] = [];
  let current = resolve(path);
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    const parent = dirname(current);
    if (parent === current) throw new UsageError("Cannot find the checkpoint or output drive.");
    tail.push(basename(current));
    current = parent;
  }
  try { return resolve(realpathSync.native(current), ...tail.reverse()); }
  catch { throw new UsageError("Cannot resolve checkpoint or output path. Check for broken links."); }
}

function privateEntry(path: string, directory: boolean) {
  const stat = lstatSync(path);
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw invalid();
  if (process.platform !== "win32" && (stat.uid !== process.getuid!() || (stat.mode & 0o077))) {
    throw new UsageError("Checkpoint must belong to you and be accessible only to your account.");
  }
  return stat;
}

export function evalCheckpoint(path: string, resume: boolean, identity: unknown, destinations: string[], ready: (count: number) => void):
  NonNullable<RunEvalOptions["checkpoint"]> & { finish(): void } {
  if (!path.trim()) throw new UsageError("A checkpoint needs a directory name.");
  const dir = resolve(path);
  const storage = destinationPath(dir);
  if (destinations.map(destinationPath).some(file => file === storage || file.startsWith(storage + sep))) {
    throw new UsageError("Keep report and results files outside the checkpoint directory.");
  }
  const manifest = join(dir, "plan.json");
  const finished = join(dir, "complete");
  let bytes = 0;
  let fingerprint = "";
  function reserve(length: number) {
    bytes += length;
    if (bytes > MAX_BYTES) throw new UsageError("Evaluation checkpoint exceeds 64 MiB. Run a smaller selection with a new checkpoint.");
  }
  function publish(file: string, text: string) {
    privateEntry(dir, true);
    reserve(Buffer.byteLength(text));
    if (!createFileOnce(file, text, 0o600)) throw new UsageError("Checkpoint already written. Only one process can resume a checkpoint at a time.");
  }
  function read(file: string): string {
    reserve(privateEntry(file, false).size);
    return readFileSync(file, "utf8");
  }
  return {
    restore(plan) {
      if (plan.length > MAX_CELLS) throw new UsageError(`Checkpointing supports up to ${MAX_CELLS} cells. Narrow the selection first.`);
      fingerprint = hash(JSON.stringify({ version: VERSION, identity, plan }));
      const header = JSON.stringify({ schema: "0.eval.checkpoint.v1", fingerprint, cells: plan.length });
      const saved = new Map<number, EvalCell>();
      if (!resume) {
        try { mkdirSync(dir, { mode: 0o700 }); }
        catch { throw new UsageError("--checkpoint requires a new directory under a writable parent. Use --resume for existing progress."); }
        publish(manifest, header);
      } else {
        if (!existsSync(dir)) throw new UsageError("--resume requires an existing evaluation checkpoint directory.");
        privateEntry(dir, true);
        if (existsSync(finished)) throw new UsageError("This evaluation checkpoint has already completed. Start a new run.");
        if (!existsSync(manifest) || read(manifest) !== header) throw new UsageError("Checkpoint mismatch. Use the original config, targets, selection, repeat count and evaluation settings.");
        plan.forEach((key, index) => {
          const file = join(dir, `${index}.cell`);
          if (!existsSync(file)) return;
          const raw = read(file);
          const payload = raw.slice(65);
          if (raw[64] !== "\n" || raw.slice(0, 64) !== hash(fingerprint + ":" + index + ":" + payload)) throw invalid();
          let cell: EvalCell;
          try { cell = JSON.parse(payload) as EvalCell; } catch { throw invalid(); }
          if (!cell || cell.target !== key.target || cell.case !== key.case || cell.prompt !== key.prompt ||
            !["pass", "fail", "inconclusive"].includes(cell.status) || typeof cell.input !== "string" || !Array.isArray(cell.assertions)) throw invalid();
          saved.set(index, cell);
        });
      }
      ready(saved.size);
      return saved;
    },
    save(index, cell) {
      const payload = JSON.stringify(cell);
      publish(join(dir, `${index}.cell`), hash(fingerprint + ":" + index + ":" + payload) + "\n" + payload);
    },
    finish() { publish(finished, "complete\n"); },
  };
}
