import type { CriteriaGrade, CriteriaOptions, SearchGrade, SearchJudgeOptions, JudgeModelInput, JudgeResult } from "./types.js";

async function bounded<T>(ms: number, send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (!Number.isInteger(ms) || ms < 1 || ms > 120_000) throw new RangeError("timeoutMs must be 1–120000");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, ms);
  });
  try { return await Promise.race([send(controller.signal), expired]); }
  finally { clearTimeout(timer); }
}

const fraction = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;

export async function scoreCriteria(output: string, options: CriteriaOptions): Promise<CriteriaGrade> {
  const { criteria, request, timeoutMs = 15_000 } = options;
  if (typeof request !== "function" || typeof output !== "string" || !Array.isArray(criteria) || !criteria.length || criteria.length > 50)
    throw new TypeError("Supply an output, a request callback and 1–50 criteria.");
  const names = new Set<string>();
  const wanted = criteria.map(({ id, description, threshold = 0.5 }) => {
    if (typeof id !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(id) || names.has(id)
      || typeof description !== "string" || !description.trim() || description.length > 2000 || !fraction(threshold))
      throw new TypeError("Each criterion needs a unique identifier, a description and a threshold from 0 to 1.");
    names.add(id);
    return { id, description, threshold };
  });
  try {
    const rows = await bounded(timeoutMs, signal => request({ output, criteria: structuredClone(wanted) }, signal));
    if (!Array.isArray(rows) || rows.length !== wanted.length) throw new Error();
    const byId = new Map(rows.map(row => [row.id, row]));
    const grades = wanted.map(({ id, threshold }) => {
      const row = byId.get(id);
      if (!row || !fraction(row.score) || (row.reason !== undefined && typeof row.reason !== "string")) throw new Error();
      return { id, score: row.score, pass: row.score >= threshold, ...(row.reason ? { reason: row.reason.slice(0, 1000) } : {}) };
    });
    return { status: grades.every(g => g.pass) ? "pass" : "fail", grades };
  } catch {
    return { status: "inconclusive", grades: [], error: "Scoring did not return one valid score per criterion before the deadline." };
  }
}

export async function gradeEvidence(reply: string, options: SearchJudgeOptions,
  grade: (output: string, model: JudgeModelInput, evidence: string) => Promise<JudgeResult>): Promise<SearchGrade> {
  const { query, retrieve, model, timeoutMs = 15_000, maxAgeMs = 86_400_000 } = options;
  if (typeof retrieve !== "function" || typeof query !== "string" || !query.trim() || query.length > 2000
    || typeof reply !== "string" || !reply.trim() || reply.length > 8000 || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1)
    throw new TypeError("Supply a retrieval callback, query, reply and positive evidence age limit.");
  const sources: SearchGrade["sources"] = [];
  let reference: string;
  try {
    const rows = await bounded(timeoutMs, signal => retrieve(query, signal));
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 10) throw new Error();
    const now = Date.now();
    const texts = rows.map(({ url, retrievedAt, text }, index) => {
      if (typeof url !== "string" || url.length > 2048 || typeof retrievedAt !== "string" || typeof text !== "string" || !text.trim() || text.length > 4000) throw new Error();
      const parsed = new URL(url);
      const age = now - Date.parse(retrievedAt);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password || !Number.isFinite(age) || age < 0 || age > maxAgeMs) throw new Error();
      sources.push({ url: parsed.origin + parsed.pathname, retrievedAt });
      return { source: index + 1, text };
    });
    reference = JSON.stringify(texts);
    if (reference.length > 4000) throw new Error();
  } catch {
    const error = "Fresh cited evidence was unavailable or exceeded the reference limit.";
    return { sources: [], verdict: { pass: null, score: null, reason: error, error } };
  }
  return { sources, verdict: await grade(reply, model, reference) };
}
