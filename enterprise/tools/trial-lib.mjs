// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// Trial keys: the payload builder and the issuing ledger. Used by issue-license.mjs --trial.
// The ledger is an append-only JSON Lines file kept outside the repository, next to the private key.
// One line per issued trial token. It is the only record that makes "one trial per organisation" and
// "one extension per trial" enforceable, so a line that cannot be read stops issuing instead of being skipped.
import { closeSync, constants as fsConstants, lstatSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { FEATURE_REGISTRY } from "./feature-registry.mjs";
import { AUDIENCES, ISO, ToolError, addDays, assertOutsideRepo, checkTenant, openGuarded, readFileNoFollow } from "./license-lib.mjs";

export const TRIAL_DAYS = 30;
export const TRIAL_SEATS = 10;
export const LEDGER_ENV = "ZERO_TRIAL_LEDGER";
export const LEDGER_NAME = "trial-ledger.jsonl";

/**
 * Explicit limits for every limit key the registry knows, so a trial is bounded rather than open ended.
 * Sized for an evaluation of one team, not production use.
 */
export const TRIAL_LIMITS = {
  nodes: 2,
  repos: 25,
  runsPerMonth: 200,
  seats: TRIAL_SEATS,
  ticketSyncsPerMonth: 100,
  callsPerDay: 200,
  callsPerWindow: 30,
  brainCallsPerMonth: 1000,
  maxBodyBytes: 1048576,
  nextMoveMaxBodyBytes: 65536,
};

export const defaultLedgerPath = (keyFile) => join(dirname(resolve(keyFile)), LEDGER_NAME);

/** Ledger key for an organisation: case and runs of spaces do not make a second org. */
export const orgKey = (org) => org.trim().toLowerCase().replace(/\s+/g, " ");

export function trialEntitlements() {
  const out = {};
  for (const f of FEATURE_REGISTRY) out[f.name] = Object.fromEntries(f.limits.map((k) => [k, TRIAL_LIMITS[k]]));
  return out;
}

const KINDS = ["trial", "extension"];
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** Read the ledger. A missing file is an empty ledger. Any unreadable line is a hard error, never skipped. */
export function readLedger(path) {
  try {
    lstatSync(path);
  } catch {
    return [];
  }
  let text;
  try {
    text = readFileNoFollow(path).toString("utf8");
  } catch {
    throw new ToolError(`could not read the trial ledger at ${path}`);
  }
  const entries = [];
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      e = null;
    }
    const ok = isObject(e) && KINDS.includes(e.kind) && typeof e.id === "string" && typeof e.rid === "string" && (e.org === null || typeof e.org === "string") && ISO.test(e.issuedAt ?? "") && ISO.test(e.expires ?? "");
    if (!ok) throw new ToolError(`the trial ledger ${path} is corrupt at line ${i + 1}; nothing was issued and the file was not changed. Restore it from backup or repair that line by hand.`);
    entries.push(e);
  });
  return entries;
}

/**
 * Append one entry. The path is checked again here, right before use, and opened with O_NOFOLLOW so a
 * symlink swapped in after the first check cannot redirect the write. Created with mode 0600.
 */
export function appendLedger(path, entry) {
  const fd = openGuarded(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT, 0o600, "the trial ledger");
  try {
    writeSync(fd, `${JSON.stringify(entry)}\n`);
  } finally {
    closeSync(fd);
  }
}

export function resolveLedgerPath({ flag, env = process.env, keyFile }) {
  if (!flag && !env?.[LEDGER_ENV] && !keyFile) throw new ToolError("--key <private-key-file> is required");
  if (keyFile) assertOutsideRepo(keyFile, "the --key file");
  const path = flag || env?.[LEDGER_ENV] || defaultLedgerPath(keyFile);
  assertOutsideRepo(path, "the trial ledger");
  return path; // the exact string that was checked is the one that is used
}

/**
 * Decide what to issue. Returns { payload, entry } or throws ToolError.
 * `req`: { org, tenant, customer, seats, extend, force, reason, issuedAt, id, kid, operator }. `tenant` (the organisation or hub
 * tenant id the key is bound to) is required: every new key is bound (#3775).
 */
export function planTrial(ledger, req) {
  const { org, extend, force, reason, issuedAt, id } = req;
  const tenant = checkTenant(req.tenant, "--tenant");
  if (!ISO.test(issuedAt)) throw new ToolError("--issued must be an ISO UTC time");
  if (reason !== undefined && reason.trim() === "") throw new ToolError("--reason must not be empty");
  if (reason !== undefined && !extend && !force) throw new ToolError("--reason only goes with --extend or --force");
  if (force && reason === undefined) throw new ToolError("--force needs --reason \"<text>\"; the reason is written to the ledger");
  if (extend && reason === undefined) throw new ToolError("--extend needs --reason \"<text>\"");
  if (org !== undefined && org.trim() === "") throw new ToolError("--org must not be empty");
  if (extend && org === undefined) throw new ToolError("--extend needs --org <name> to find the trial in the ledger");
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id) || !/^[A-Za-z0-9_.-]{1,64}$/.test(req.kid)) throw new ToolError("bad --id or --kid");
  const key = org === undefined ? null : orgKey(org);
  const mine = key === null ? [] : ledger.filter((e) => e.org !== null && orgKey(e.org) === key);
  const trials = mine.filter((e) => e.kind === "trial");
  const extensions = mine.filter((e) => e.kind === "extension");
  const forced = force === true;
  let expires;
  let kind;
  let marks;
  if (extend) {
    if (trials.length === 0) throw new ToolError(`no trial for "${org}" in the ledger; issue one with --trial --org first`);
    if (extensions.length > 0 && !forced) throw new ToolError(`"${org}" already had its one extension (${extensions[0].id}, ${extensions[0].issuedAt}: ${extensions[0].reason}). Pass --force with --reason to issue another; the reason is written to the ledger.`);
    const latest = [...mine].sort((a, b) => Date.parse(b.expires) - Date.parse(a.expires))[0];
    expires = addDays(latest.expires, TRIAL_DAYS);
    if (Date.parse(expires) <= Date.parse(issuedAt)) throw new ToolError(`the extended term would end ${expires}, already past; issue a new trial for "${org}" with --trial --force --reason instead`);
    marks = { trial: true, org, trialExtension: { reason, at: issuedAt } };
    kind = "extension";
  } else {
    if (trials.length > 0 && !forced) throw new ToolError(`"${org}" already had a trial (${trials[0].id}, issued ${trials[0].issuedAt}). One trial per organisation. Pass --force with --reason to issue another; the reason is written to the ledger.`);
    expires = addDays(issuedAt, TRIAL_DAYS);
    marks = { trial: true, ...(org !== undefined ? { org } : {}) };
    kind = "trial";
  }
  // Fixed key order, no whitespace: the signature covers exactly these bytes.
  const payload = {
    v: 2,
    id,
    customer: req.customer ?? org ?? "trial",
    plan: "trial",
    seats: req.seats,
    aud: [...AUDIENCES],
    entitlements: trialEntitlements(),
    issuedAt,
    nbf: issuedAt,
    expires,
    kid: req.kid,
    rid: id,
    ...marks,
    tenant,
  };
  const entry = { kind, id, rid: id, org: org ?? null, tenant, issuedAt, expires, ...(kind === "extension" ? { reason } : {}), ...(forced ? { forced: true, forceReason: reason } : {}), ...(req.operator ? { operator: req.operator } : {}) };
  return { payload, entry };
}
