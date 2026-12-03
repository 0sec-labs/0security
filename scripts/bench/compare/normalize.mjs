// Turns any scanner's output into one finding shape, so one scorer reads every tool.
//   { ruleId, title, category, cwe: number[], severity, description, location: { path, startLine, endLine } }
// Inputs: SARIF 2.1.0 (Semgrep, CodeQL, SpotBugs, Foxguard, and commercial exports), 0's own scan JSON, and CSV
// (columns: path/file, line, rule/title, cwe, optional severity and description; header names are matched loosely).
// Pure functions except readFindingsFile, so they can be tested without a scanner.
import { readFileSync } from "node:fs";

const cweNumbers = (text) => {
  const out = new Set();
  for (const m of String(text ?? "").matchAll(/cwe[-_:/ ]*0*(\d{1,4})\b/gi)) out.add(Number(m[1]));
  return out;
};

/** Words for a rule id or SpotBugs-style type ("SQL_INJECTION_JDBC", "java.lang.security.sqli") the category patterns can read. */
export const words = (s) => String(s ?? "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_./\\-]+/g, " ");

function ruleIndex(run) {
  const map = new Map();
  (run.tool?.driver?.rules ?? []).forEach((r, i) => { map.set(r.id, r); map.set(i, r); });
  for (const ext of run.tool?.extensions ?? []) for (const r of ext.rules ?? []) if (!map.has(r.id)) map.set(r.id, r);
  return map;
}

/** CWE ids a rule lists through SARIF taxonomy relationships (CodeQL and SpotBugs use these). */
function taxaCwes(rule) {
  const out = new Set();
  for (const rel of rule?.relationships ?? []) {
    const name = rel.target?.toolComponent?.name ?? "";
    const id = String(rel.target?.id ?? "");
    if (/cwe/i.test(name) || /cwe/i.test(id)) { const n = Number(id.replace(/\D/g, "")); if (n) out.add(n); }
  }
  return out;
}

const uriPath = (uri) => {
  const raw = String(uri ?? "").replace(/^file:\/\//, "");
  try { return decodeURIComponent(raw); } catch { return raw; }
};

/** Findings from a parsed SARIF log. */
export function fromSarif(sarif) {
  const out = [];
  for (const run of sarif.runs ?? []) {
    const rules = ruleIndex(run);
    for (const r of run.results ?? []) {
      const rule = rules.get(r.ruleId) ?? rules.get(r.ruleIndex) ?? rules.get(r.rule?.index) ?? {};
      const cwe = new Set([
        ...cweNumbers(JSON.stringify(rule.properties ?? {})), ...cweNumbers(JSON.stringify(r.properties ?? {})),
        ...cweNumbers((r.taxa ?? []).map((t) => t.id).join(" ")), ...taxaCwes(rule), ...cweNumbers(rule.helpUri),
      ]);
      const message = r.message?.text ?? r.message?.markdown ?? "";
      const title = rule.shortDescription?.text ?? rule.name ?? r.ruleId ?? message.slice(0, 80);
      const loc = r.locations?.[0]?.physicalLocation;
      const path = uriPath(loc?.artifactLocation?.uri);
      out.push({
        ruleId: r.ruleId ?? rule.id ?? "",
        title: String(title),
        category: undefined,
        cwe: [...cwe].sort((a, b) => a - b),
        severity: r.level ?? rule.defaultConfiguration?.level ?? "warning",
        description: message,
        location: path ? { path, startLine: loc?.region?.startLine ?? 1, endLine: loc?.region?.endLine ?? loc?.region?.startLine ?? 1 } : undefined,
      });
    }
  }
  return out;
}

/** Findings from 0's own scan JSON report (or any file shaped like it). */
export function fromZeroReport(report) {
  return (report.findings ?? []).map((f) => ({
    ruleId: f.ruleId ?? "",
    title: f.title ?? "",
    category: f.category,
    cwe: [...new Set([...(Array.isArray(f.cwe) ? f.cwe : []).map((c) => Number(String(c).replace(/\D/g, ""))), ...cweNumbers(`${f.title} ${f.category}`)])].filter(Boolean),
    severity: f.severity,
    description: typeof f.description === "string" ? f.description.slice(0, 1200) : "",
    location: f.location?.path ? { path: f.location.path, startLine: f.location.startLine ?? 1, endLine: f.location.endLine ?? f.location.startLine ?? 1 } : undefined,
  }));
}

const noCoverage = { coverage: null, stopStatus: null, coverageFailures: null, coverageRetries: null, unitResults: null };

/**
 * Flat coverage fields the compare harness stores from a 0 scan report.
 * `coverage` stays the statement string so older result JSON keeps working.
 */
export function coverageFields(report) {
  const c = report?.coverage;
  if (!c) return { ...noCoverage };
  return {
    coverage: c.statement ?? null,
    stopStatus: c.stopStatus ?? null,
    coverageFailures: c.failures ?? null,
    coverageRetries: c.retries ?? null,
    unitResults: c.unitResults ?? null,
  };
}

const causeCounts = (items, pick) => {
  const counts = new Map();
  for (const item of items) {
    const cause = pick(item) || "unknown";
    counts.set(cause, (counts.get(cause) ?? 0) + 1);
  }
  return [...counts].map(([cause, n]) => `${cause}×${n}`).join(", ");
};

const failedUnits = (r) => (Array.isArray(r.unitResults) ? r.unitResults.filter((u) => u.failureCause) : []);

const attemptText = (units) => {
  const attempts = [...new Set(units.map((u) => u.attempt).filter((n) => Number.isInteger(n)))].sort((a, b) => a - b);
  if (!attempts.length) return "";
  return attempts.length === 1 ? ` attempt ${attempts[0]}` : ` attempts ${attempts.join(", ")}`;
};

/** Batch failure causes, then unit failure causes and their attempt numbers. Empty when neither is present. */
export function failureSummary(r) {
  const parts = [];
  if (Array.isArray(r.coverageFailures) && r.coverageFailures.length) parts.push(causeCounts(r.coverageFailures, (f) => f.cause));
  const units = failedUnits(r);
  if (units.length) parts.push(`units ${causeCounts(units, (u) => u.failureCause)}${attemptText(units)}`);
  return parts.join("; ");
}

/** How many batches were retried, and how many of those retries stayed failed. */
export function retrySummary(r) {
  const retries = r.coverageRetries;
  if (!retries || typeof retries.total !== "number") return "";
  const lost = Array.isArray(retries.batches) ? retries.batches.filter((b) => b.recovered === false).length : 0;
  return lost ? `${retries.total} retried, ${lost} not recovered` : `${retries.total} retried`;
}

/** Minimal RFC 4180 parser: quoted fields, doubled quotes, CR LF. */
export function parseCsv(text) {
  const rows = []; let row = []; let cell = ""; let quoted = false;
  const endRow = () => { row.push(cell); cell = ""; if (row.some((x) => x !== "")) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; endRow(); }
    else cell += c;
  }
  if (cell !== "" || row.length) endRow();
  return rows;
}

const pick = (header, names) => header.findIndex((h) => names.some((n) => h === n || h.includes(n)));

/** Findings from a CSV export. Needs a path-like column; line, rule/title and CWE columns are used when present. */
export function fromCsv(text) {
  const rows = parseCsv(text.replace(/^﻿/, ""));
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = {
    path: pick(header, ["path", "file", "source file", "filename", "location"]),
    line: pick(header, ["line", "start line", "startline"]),
    title: pick(header, ["title", "rule", "query", "name", "vulnerability", "issue", "check"]),
    cwe: pick(header, ["cwe"]),
    severity: pick(header, ["severity", "level"]),
    description: pick(header, ["description", "message", "details"]),
  };
  if (col.path < 0) throw new Error(`CSV has no path-like column (found: ${header.join(", ")})`);
  return rows.slice(1).map((r) => {
    const get = (k) => (col[k] >= 0 ? (r[col[k]] ?? "").trim() : "");
    const line = Number(get("line")) || 1;
    const title = get("title");
    const cweText = get("cwe");
    const cwe = /^\d+$/.test(cweText) ? [Number(cweText)] : [...cweNumbers(cweText)];
    return { ruleId: title, title, category: undefined, cwe, severity: get("severity") || "warning", description: get("description"), location: { path: get("path"), startLine: line, endLine: line } };
  });
}

/** Read a SARIF, 0 report JSON or CSV file and return normalised findings. */
export function readFindingsFile(file) {
  const text = readFileSync(file, "utf8").replace(/^﻿/, "");
  if (/\.csv$/i.test(file)) return fromCsv(text);
  const json = JSON.parse(text);
  if (Array.isArray(json.runs)) return fromSarif(json);
  if (Array.isArray(json.findings)) return fromZeroReport(json);
  throw new Error(`${file} is not SARIF, a 0 scan report or CSV`);
}

/** Make paths relative to the scanned folder when a tool wrote absolute ones. */
export function relativeTo(findings, root) {
  const prefix = `${String(root).replace(/\/+$/, "")}/`;
  return findings.map((f) => (f.location && f.location.path.startsWith(prefix) ? { ...f, location: { ...f.location, path: f.location.path.slice(prefix.length) } } : f));
}
