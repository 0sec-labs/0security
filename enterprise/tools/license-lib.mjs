// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// Shared by issue-license.mjs and sign-revocations.mjs. The private key is read from a file path
// that the caller passes in. Nothing here reads the environment.
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, parse, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { FEATURE_REGISTRY } from "./feature-registry.mjs";

export const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export const AUDIENCES = ["cli", "hub", "brain", "runner"];
export const NAME = /^[a-z][a-z0-9-]{0,62}$/;
/** An organisation or hub tenant id a token is bound to (the hub organisation id). */
export const TENANT = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;

/** Check the organisation or hub tenant binding every new token carries (#3775). Returns it or throws ToolError. */
export function checkTenant(tenant, where = "tenant") {
  if (tenant === undefined || tenant === null || tenant === "") throw new ToolError(`${where} is required: the organisation or hub tenant id this license is bound to (every new license is bound; a token bound to another organisation is refused)`);
  if (typeof tenant !== "string" || !TENANT.test(tenant)) throw new ToolError(`${where} must be 1 to 128 characters of letters, digits and _ . : @ - (the hub organisation id)`);
  return tenant;
}
/** Days a token lives for each billing term. Short terms are the only mitigation for an offline token that cannot be revoked. */
export const TERM_DAYS = { monthly: 35, annual: 400 };
const DAY_MS = 86400000;

export class ToolError extends Error {}

export const isoNow = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
export const addDays = (iso, days) => new Date(Date.parse(iso) + days * DAY_MS).toISOString().replace(/\.\d+Z$/, "Z");

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** Open without following a symlink in the final component, where the platform has the flag. */
export const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

/**
 * Resolve a path the way the kernel would, but without requiring it to exist: every component is looked
 * at with lstat, symlinks are followed by hand (so a dangling link or a chain of links is followed to
 * where it would point), `..` is applied after the link before it is resolved, and the components that
 * do not exist yet are appended as they are.
 */
export function resolveThroughLinks(path) {
  // Not path.resolve(): it folds `..` away lexically, which is wrong after a symlink. The root (a drive
  // such as C:\ on Windows) is kept apart from the components so it is never dropped.
  const split = (p, base) => {
    const abs = isAbsolute(p) ? p : `${base}${sep}${p}`;
    const root = parse(abs).root;
    return { root, parts: abs.slice(root.length).split(sep === "\\" ? /[\\/]+/ : sep).filter(Boolean) };
  };
  const first = split(path, process.cwd());
  let pending = first.parts;
  let cur = first.root;
  let hops = 0;
  while (pending.length > 0) {
    const part = pending.shift();
    if (part === ".") continue;
    if (part === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, part);
    let st;
    try {
      st = lstatSync(next);
    } catch {
      cur = next;
      continue;
    }
    if (st.isSymbolicLink()) {
      if (++hops > 40) throw new ToolError("too many levels of symbolic links in a path");
      const target = split(readlinkSync(next), cur);
      pending = [...target.parts, ...pending];
      cur = target.root;
    } else {
      cur = next;
    }
  }
  return cur;
}

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

/**
 * Refuse a key or ledger path that sits inside this repository, or inside any Git working copy of it
 * (a task worktree, another clone), or whose final component is a symbolic link. Secrets and issuing
 * records must never be one `git add` away from a push, and a link must not point them there.
 * Containment is decided by file identity (device and inode) of the existing ancestors, so case
 * differences on a case-insensitive disk, `..` and linked parents cannot hide a location.
 */
export function assertOutsideRepo(path, what) {
  const refuse = () => new ToolError(`${what} must be outside the repository and any Git working copy of it; choose a path under the vendor key directory`);
  // Windows spellings (drive, drive-relative, UNC, backslash) are refused on every platform: the tools run on
  // POSIX vendor machines, and refusing them removes a whole class of path-parsing differences.
  if (typeof path !== "string" || /^[A-Za-z]:/.test(path) || path.includes("\\")) throw new ToolError(`${what}: use an absolute POSIX path outside any working copy (no drive letters, UNC paths or backslashes)`);
  try {
    if (lstatSync(path).isSymbolicLink()) throw new ToolError(`${what} must not be a symbolic link; give the real path`);
  } catch (e) {
    if (e instanceof ToolError) throw e;
  }
  const real = resolveThroughLinks(path);
  const root = statSync(REPO_ROOT);
  for (let dir = real; ; dir = dirname(dir)) {
    let st = null;
    try {
      st = statSync(dir);
    } catch {
      // Does not exist yet: judge by the nearest ancestor that does.
    }
    if (st) {
      if (sameFile(st, root)) throw refuse();
      // Any other working copy of this repository (a task worktree, another clone).
      if (existsSync(join(dir, ".git")) && existsSync(join(dir, "enterprise", "tools", "issue-license.mjs"))) throw refuse();
    }
    if (dirname(dir) === dir) break;
  }
}

/**
 * Open a key or ledger file for writing: check the path, open it without following a final symlink, then
 * check again and require that the opened file is the one the path names now (same device and inode).
 * That narrows the check-then-open window to nothing the opened descriptor does not confirm; it does not
 * stop a process of the same user that keeps swapping parent directories (see enterprise/tools/README.md).
 */
export function openGuarded(path, flags, mode, what) {
  assertOutsideRepo(path, what);
  const fd = openSync(path, flags | NOFOLLOW, mode);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new ToolError(`${what} must be a regular file`);
    assertOutsideRepo(path, what);
    const named = lstatSync(path);
    if (named.isSymbolicLink() || !sameFile(opened, named)) throw new ToolError(`${what} changed while it was being opened; nothing was written`);
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  return fd;
}

/** Read a file without following a symlink in the final component. */
export function readFileNoFollow(file) {
  const fd = openSync(file, fsConstants.O_RDONLY | NOFOLLOW);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Read an Ed25519 private key from a file. Warns on stderr when the file is readable by others. */
export function readPrivateKey(file, warn = (m) => console.error(m)) {
  if (!file) throw new ToolError("--key <private-key-file> is required");
  assertOutsideRepo(file, "the --key file");
  let key;
  try {
    if ((statSync(file).mode & 0o077) !== 0) warn(`warning: ${file} is readable by other users; chmod 600 it`);
    key = createPrivateKey(readFileNoFollow(file));
  } catch {
    throw new ToolError("could not read an Ed25519 private key from the --key file");
  }
  if (key.asymmetricKeyType !== "ed25519") throw new ToolError("the key must be Ed25519");
  return key;
}

/** Canonical token: payload bytes are the JSON as given (callers pass a fixed key order), signed as is. */
export function signToken(payload, key) {
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  return `${bytes.toString("base64url")}.${sign(null, bytes, key).toString("base64url")}`;
}

/** Verify `payload.signature` against a base64 SPKI public key. Returns the parsed payload or null. */
export function openToken(token, publicKeyB64) {
  const parts = token.trim().split(".");
  if (parts.length !== 2) return null;
  try {
    const bytes = Buffer.from(parts[0], "base64url");
    const key = createPublicKey({ key: Buffer.from(publicKeyB64.trim(), "base64"), format: "der", type: "spki" });
    if (!verify(null, bytes, key, Buffer.from(parts[1], "base64url"))) return null;
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
}

export const FEATURE_NAMES = FEATURE_REGISTRY.map((f) => f.name);

/**
 * Check an entitlement name and its limit keys against the registry. A name the registry does not
 * list is refused unless `allowUnknown` is set (a deliberate choice, for a name a newer build will
 * know). Limit keys of a known name must be listed for it. Unknown names are ignored by verifiers
 * built before they existed, so the grant would silently do nothing there.
 */
export function checkAgainstRegistry(name, limits, allowUnknown) {
  const spec = FEATURE_REGISTRY.find((f) => f.name === name);
  if (!spec) {
    if (allowUnknown) return;
    throw new ToolError(`unknown entitlement "${name}" (known: ${FEATURE_NAMES.join(", ")}); pass --allow-unknown to issue it anyway`);
  }
  for (const k of Object.keys(limits)) {
    if (!spec.limits.includes(k)) {
      if (allowUnknown) continue;
      throw new ToolError(`limit "${k}" is not accepted by "${name}" (accepted: ${spec.limits.length ? spec.limits.join(", ") : "none"}); pass --allow-unknown to issue it anyway`);
    }
  }
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** Build a v2 payload from a customer file's parsed JSON. Throws ToolError on any problem. */
export function buildV2Payload(c, defaults, options = {}) {
  if (!isObject(c)) throw new ToolError("the customer file must hold a JSON object");
  const customer = c.customer;
  const tenant = checkTenant(c.tenant);
  if (typeof customer !== "string" || customer.trim() === "") throw new ToolError("customer is required");
  if (typeof c.plan !== "string" || c.plan === "") throw new ToolError("plan is required (for example team)");
  if (!Number.isInteger(c.seats) || c.seats < 1) throw new ToolError("seats must be a whole number of 1 or more");
  if (!Array.isArray(c.aud) || c.aud.length === 0) throw new ToolError(`aud is required, a list of ${AUDIENCES.join(", ")}`);
  for (const a of c.aud) if (!AUDIENCES.includes(a)) throw new ToolError(`unknown audience "${a}" (known: ${AUDIENCES.join(", ")})`);
  if (!isObject(c.entitlements) || Object.keys(c.entitlements).length === 0) throw new ToolError("entitlements is required, for example {\"saml\": {}, \"bb-managed\": {\"repos\": 200}}");
  const entitlements = {};
  for (const [name, limits] of Object.entries(c.entitlements)) {
    if (!NAME.test(name)) throw new ToolError(`bad entitlement name "${name}"`);
    if (!isObject(limits)) throw new ToolError(`entitlement "${name}" must map to an object of limits`);
    const out = {};
    for (const [k, n] of Object.entries(limits)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/.test(k)) throw new ToolError(`bad limit name "${k}" in "${name}"`);
      if (!Number.isInteger(n) || n < 0) throw new ToolError(`limit "${name}.${k}" must be a whole number of 0 or more`);
      out[k] = n;
    }
    checkAgainstRegistry(name, out, options.allowUnknown === true);
    entitlements[name] = out;
  }
  const issuedAt = c.issuedAt ?? defaults.issuedAt;
  if (!ISO.test(issuedAt)) throw new ToolError("issuedAt must be an ISO UTC time like 2027-01-01T00:00:00Z");
  const nbf = c.nbf ?? issuedAt;
  if (!ISO.test(nbf)) throw new ToolError("nbf must be an ISO UTC time");
  let expires = c.expires;
  if (expires === undefined) {
    if (!(c.term in TERM_DAYS)) throw new ToolError(`give expires, or term: ${Object.keys(TERM_DAYS).join(" or ")}`);
    expires = addDays(issuedAt, TERM_DAYS[c.term]);
  } else if (c.term !== undefined) throw new ToolError("give expires or term, not both");
  if (!ISO.test(expires)) throw new ToolError("expires must be an ISO UTC time");
  if (Date.parse(expires) <= Date.parse(issuedAt)) throw new ToolError("expires must be after issuedAt");
  if (Date.parse(nbf) >= Date.parse(expires)) throw new ToolError("nbf must be before expires");
  const id = c.id ?? defaults.id;
  const rid = c.rid ?? id;
  for (const [k, v] of [["id", id], ["rid", rid], ["kid", c.kid ?? defaults.kid]]) if (typeof v !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(v)) throw new ToolError(`bad ${k}`);
  // Fixed key order, no whitespace: the signature covers exactly these bytes.
  return { v: 2, id, customer, plan: c.plan, seats: c.seats, aud: [...new Set(c.aud)], entitlements, issuedAt, nbf, expires, kid: c.kid ?? defaults.kid, rid, tenant };
}

/** Build a revocation list payload. `entries` is a list of { rid, effective }. */
export function buildRevocationPayload({ kid, seq, issuedAt, entries }) {
  if (typeof kid !== "string" || kid === "") throw new ToolError("--kid is required");
  if (!Number.isInteger(seq) || seq < 1) throw new ToolError("--seq must be a whole number of 1 or more, higher than the last published list");
  if (!ISO.test(issuedAt)) throw new ToolError("--issued must be an ISO UTC time");
  if (!Array.isArray(entries)) throw new ToolError("entries must be a list");
  const byRid = new Map();
  for (const e of entries) {
    if (!isObject(e) || typeof e.rid !== "string" || e.rid === "") throw new ToolError("every entry needs a rid");
    if (typeof e.effective !== "string" || !ISO.test(e.effective)) throw new ToolError(`entry ${e.rid}: effective must be an ISO UTC time`);
    const have = byRid.get(e.rid);
    if (have === undefined || Date.parse(e.effective) < Date.parse(have)) byRid.set(e.rid, e.effective);
  }
  return { v: 1, kind: "revocations", kid, seq, issuedAt, entries: [...byRid].sort(([a], [b]) => (a < b ? -1 : 1)).map(([rid, effective]) => ({ rid, effective })) };
}
