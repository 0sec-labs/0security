import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { constants, openSync, closeSync, fstatSync, lstatSync, readSync, realpathSync } from "node:fs";
import type { ConsoleSessionConfig, ConsoleSessionCheckpoint } from "@0/engine";

export const WORKBENCH_FRAME_BYTES = 8 * 1024 * 1024;
export const WORKBENCH_MAX_PENDING = 64;
export interface WorkbenchFrame { type: string; id?: string; [key: string]: unknown; }
/** Source metadata only: guest prose, credentials and transcript content never cross this seam. */
export interface WorkbenchSourceContextArtifact { sourceLinks: Array<{ path: string; hash: string }> }
/** Bounded source-backed prose is data, never execution/configuration authority. */
export interface WorkbenchSourceLesson extends WorkbenchSourceContextArtifact { title: string; summary: string }
export function validateWorkbenchSourceLesson(value: unknown, workspace: string, scopePath: string): WorkbenchSourceLesson {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid source lesson");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !["title", "summary", "sourceLinks"].includes(key))) throw new Error("Unexpected source lesson fields");
  const { title, summary } = record;
  if (typeof title !== "string" || !title.trim() || title.length > 200 || typeof summary !== "string" || !summary.trim() || summary.length > 2000) throw new Error("Invalid source lesson prose");
  const text = title + "\n" + summary;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) || /-----BEGIN .*PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|Bearer\s+[a-zA-Z0-9_.-]{16,})|(?:password|api[_ -]?key|access[_ -]?token|secret)\s*[:=]\s*["']?[^\s"']{8,}/i.test(text)) throw new Error("Source lesson may contain credentials");
  if (Array.isArray(record.sourceLinks) && record.sourceLinks.some(link => !link || typeof link !== "object" || Object.keys(link).some(key => !["path", "hash"].includes(key)))) throw new Error("Unexpected source lesson link fields");
  return { title: title.trim(), summary: summary.trim(), ...validateWorkbenchSourceContext(record, workspace, scopePath) };
}

/** Revalidate guest evidence against the host snapshot origin, using only host-owned scope. */
export function validateWorkbenchSourceContext(value: unknown, workspace: string, scopePath: string): WorkbenchSourceContextArtifact {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid workbench source context");
  const links = (value as Record<string, unknown>).sourceLinks;
  if (!Array.isArray(links) || !links.length || links.length > 16) throw new Error("Invalid workbench source links");
  const root = realpathSync(workspace);
  const scope = realpathSync(scopePath);
  if (scope !== root && !scope.startsWith(root + sep)) throw new Error("Workbench source scope is outside workspace");
  const sourceLinks = links.map(link => {
    if (!link || typeof link !== "object" || Array.isArray(link)) throw new Error("Invalid workbench source link");
    const { path, hash } = link as Record<string, unknown>;
    if (typeof path !== "string" || !path || path.length > 1024 || path.includes("\0") || path.includes("\\") || isAbsolute(path) || path.split("/").some(part => !part || part === "." || part === "..") || typeof hash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid workbench source path or hash");
    const full = resolve(root, path);
    if (full !== scope && !full.startsWith(scope + sep)) throw new Error("Workbench source is outside approved local scope");
    let cursor = root;
    for (const component of path.split("/")) { cursor = resolve(cursor, component); if (lstatSync(cursor).isSymbolicLink()) throw new Error("Workbench source symlink refused"); }
    const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1_048_576) throw new Error("Invalid workbench source file");
      const bytes = Buffer.alloc(1_048_577); let size = 0; let read: number;
      while (size < bytes.length && (read = readSync(fd, bytes, size, bytes.length - size, size)) > 0) size += read;
      const after = fstatSync(fd);
      if (size > 1_048_576 || stat.size !== size || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs || realpathSync(full) !== full || `sha256:${createHash("sha256").update(bytes.subarray(0, size)).digest("hex")}` !== hash) throw new Error("Workbench source changed or digest mismatch");
    } finally { closeSync(fd); }
    return { path, hash };
  });
  return { sourceLinks };
}
// JSON turns Infinity into null. Keep the representation local to typed budget fields.
const UNBOUNDED_BUDGET = "unbounded";
function mapBudgetFields(value: unknown, fields: string[], map: (value: unknown) => unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const result = { ...value } as Record<string, unknown>;
  for (const field of fields) {
    if (Object.hasOwn(result, field)) result[field] = map(result[field]);
  }
  return result;
}

function mapFrameBudgets(frame: WorkbenchFrame, map: (value: unknown) => unknown): WorkbenchFrame {
  if (frame.type === "init" && frame.config) {
    return { ...frame, config: mapBudgetFields(frame.config, ["maxTurnTokens", "maxToolIterations"], map) };
  }
  if (frame.type === "event" && frame.name === "onUsage" && Array.isArray(frame.args) && frame.args.length > 0) {
    const [report, ...rest] = frame.args;
    return { ...frame, args: [mapBudgetFields(report, ["turnTokenBudget", "maxToolIterations"], map), ...rest] };
  }
  if (frame.type === "result" && frame.value && typeof frame.value === "object" && "budget" in frame.value) {
    return { ...frame, value: mapBudgetFields(frame.value, ["budget"],
      budget => mapBudgetFields(budget, ["tokenBudget", "maxToolIterations"], map)) };
  }
  return frame;
}
export function encodeWorkbenchFrame(frame: WorkbenchFrame): string {
  const encoded = JSON.stringify(mapFrameBudgets(frame, value => value === Infinity ? UNBOUNDED_BUDGET : value));
  if (Buffer.byteLength(encoded) > WORKBENCH_FRAME_BYTES) throw new Error("Workbench protocol frame exceeds its byte limit");
  return encoded + "\n";
}
export class WorkbenchFrameReader {
  #pending = "";
  push(data: string, receive: (frame: WorkbenchFrame) => void): void {
    this.#pending += data;
    let newline: number;
    while ((newline = this.#pending.indexOf("\n")) !== -1) {
      const line = this.#pending.slice(0, newline); this.#pending = this.#pending.slice(newline + 1);
      if (!line || Buffer.byteLength(line) > WORKBENCH_FRAME_BYTES) throw new Error("Invalid workbench protocol frame size");
      const frame: unknown = JSON.parse(line);
      if (!frame || typeof frame !== "object" || Array.isArray(frame) || typeof (frame as WorkbenchFrame).type !== "string") throw new Error("Invalid workbench protocol frame");
      const parsed = frame as WorkbenchFrame;
      if (parsed.id !== undefined && (typeof parsed.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(parsed.id))) throw new Error("Invalid workbench protocol request id");
      receive(mapFrameBudgets(parsed, value => value === UNBOUNDED_BUDGET ? Infinity : value));
    }
    if (Buffer.byteLength(this.#pending) > WORKBENCH_FRAME_BYTES) throw new Error("Workbench protocol input exceeds its byte limit");
  }
}
export function guestWorkspacePath(path: string, workspace: string): string {
  if (path === "/workspace" || path.startsWith("/workspace/")) {
    const normalized = posix.resolve(path);
    if (/[\\\x00]/u.test(path) || (normalized !== "/workspace" && !normalized.startsWith("/workspace/"))) throw new Error("Invalid guest workspace path");
    return normalized;
  }
  if (!isAbsolute(path)) throw new Error("Workbench scope requires an absolute host path");
  const outsideWorkspace = (suffix: string) => isAbsolute(suffix) || suffix === ".." || suffix.startsWith(`..${sep}`);
  let suffix = relative(workspace, path);
  if (outsideWorkspace(suffix)) {
    // macOS commonly exposes the same workspace through /tmp and /private/tmp.
    try { suffix = relative(workspace, realpathSync(path)); } catch { /* Keep the original outside scope. */ }
    if (outsideWorkspace(suffix)) throw new Error("Requested host path is outside the granted workbench workspace");
  }
  return suffix ? `/workspace/${suffix.split(sep).join("/")}` : "/workspace";
}
export function hostWorkspacePath(path: string, workspace: string): string {
  if (path === "/workspace" || path.startsWith("/workspace/")) {
    const normalized = posix.resolve(path);
    if (/[\\\x00]/u.test(path) || (normalized !== "/workspace" && !normalized.startsWith("/workspace/"))) throw new Error("Invalid guest workspace path");
    const suffix = posix.relative("/workspace", normalized);
    if (process.platform === "win32" && suffix.includes(":")) throw new Error("Invalid guest workspace path");
    const hostPath = resolve(workspace, suffix);
    const relativeHostPath = relative(workspace, hostPath);
    if (isAbsolute(relativeHostPath) || relativeHostPath === ".." || relativeHostPath.startsWith(`..${sep}`)) throw new Error("Invalid guest workspace path");
    return hostPath;
  }
  throw new Error("Guest local scope is outside the granted workspace");
}
export function mapWorkbenchTarget(target: string, workspace: string, host = false): string {
  const map = host ? hostWorkspacePath : guestWorkspacePath;
  const absolute = host ? posix.isAbsolute : isAbsolute;
  if (absolute(target)) return map(target, workspace);
  if (target.startsWith("source:") && absolute(target.slice(7))) return `source:${map(target.slice(7), workspace)}`;
  return target;
}
export function mapWorkbenchCheckpoint(checkpoint: ConsoleSessionCheckpoint, workspace: string, host: boolean): ConsoleSessionCheckpoint {
  const result = structuredClone(checkpoint);
  const map = host ? hostWorkspacePath : guestWorkspacePath;
  result.workspaceRoot = map(result.workspaceRoot, workspace);
  if (result.harnessRoot) {
    // Live executable resources cannot be restored merely by copying a host path.
    throw new Error("Workbench checkpoint handoff with live executable resources is not supported");
  }
  return result;
}

/** Serialize only engine values, never runtime/auth/live host resources. */
export function serializeWorkbenchConfig(config: Omit<ConsoleSessionConfig, "runtime" | "db">, workspace: string): Record<string, unknown> {
  for (const key of ["mcpHost", "extensionRuns", "developmentSourceRoot"] as const) {
    if (config[key] !== undefined) throw new Error(`Host ${key} cannot execute through the workbench controller`);
  }
  const result: Record<string, unknown> = { workspaceRoot: "/workspace" };
  for (const key of ["role", "analysisOnly", "tools", "scanId", "maxToolIterations", "webSearchEnabled", "workerPolicy", "systemPrompt", "autonomyMode", "approvals", "refineObjective", "costModel", "contextWindowTokens", "compaction", "initialMessages", "operatorInstructions"] as const) {
    if (config[key] !== undefined) result[key] = structuredClone(config[key]);
  }
  const configuredDiscovery = config.skillDiscoveryOptions;
  const discovery = typeof configuredDiscovery === "function" ? configuredDiscovery() : configuredDiscovery;
  if (discovery?.allowedSkillIds !== undefined || discovery?.homeDir === null) {
    result.skillDiscoveryOptions = {
      ...(discovery.allowedSkillIds === undefined ? {} : { allowedSkillIds: [...discovery.allowedSkillIds] }),
      ...(discovery.homeDir === null ? { homeDir: null } : {}),
    };
  }
  if (config.workflowLifecycle?.readOnly === true) result.workflowLifecycleReadOnly = true;
  if (config.maxTurnTokens === Infinity || Number.isFinite(config.maxTurnTokens)) result.maxTurnTokens = config.maxTurnTokens;
  if (config.initialCheckpoint) result.initialCheckpoint = mapWorkbenchCheckpoint(config.initialCheckpoint, workspace, false);
  if (config.agentMessaging && typeof config.agentMessaging === "object") {
    const messaging = config.agentMessaging as Record<string, unknown>;
    result.agentMessaging = { selfId: messaging.selfId, selfRole: messaging.selfRole, parentId: messaging.parentId, operatorId: messaging.operatorId,
      siblingPrefix: messaging.siblingPrefix, siblingChannelEnabled: messaging.siblingChannelEnabled, operatorChannelEnabled: messaging.operatorChannelEnabled,
      projectPath: "/workspace", homeDir: "/home/zero" };
  }
  return result;
}

/** Map known path options and the scan target when its operand index is available. */
export function mapWorkbenchCliArguments(args: readonly string[], workspace: string, scanTarget = args[1] === "--" ? 2 : 1): string[] {
  const targetFlags = new Set(["--target", "-t", "--repo"]);
  const pathFlags = new Set(["--db-path", "--workspace", "--workspace-root", "--cwd", "--output", "-o", "--config", "--inputs"]);
  const result = [...args];
  if (result[0] === "scan" && result[scanTarget] && !result[scanTarget]!.startsWith("-")) {
    result[scanTarget] = mapWorkbenchTarget(result[scanTarget]!, workspace);
  }
  for (let index = 0; index < result.length; index++) {
    const argument = result[index]!;
    if (argument === "--") break;
    const equal = argument.indexOf("=");
    const flag = equal < 0 ? argument : argument.slice(0, equal);
    if (!targetFlags.has(flag) && !pathFlags.has(flag)) continue;
    const valueIndex = equal < 0 ? index + 1 : index;
    const value = equal < 0 ? result[valueIndex] : argument.slice(equal + 1);
    if (value === undefined) throw new Error(`Missing workbench argument for ${flag}`);
    const mapped = targetFlags.has(flag) ? mapWorkbenchTarget(value, workspace) : isAbsolute(value) ? guestWorkspacePath(value, workspace) : value;
    result[valueIndex] = equal < 0 ? mapped : `${flag}=${mapped}`;
    if (equal < 0) index++;
  }
  return result;
}
