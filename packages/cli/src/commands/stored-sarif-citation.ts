import { isAbsolute } from "node:path";

export function storedSarifCitation(summary: string | null | undefined, evidence: unknown): { path: string; startLine?: number } | undefined {
  if (!summary || typeof evidence !== "string" || evidence.length > 320) return;
  let provenance;
  try { provenance = JSON.parse(summary)?.ciImport; }
  catch { return; }
  if (provenance?.source !== "sarif" && !(provenance?.source === "findings-server" && provenance.format === "sarif")) return;
  const match = /^([^:\r\n]+)(?::([1-9][0-9]*))?$/.exec(evidence);
  if (!match || isAbsolute(match[1]!)) return;
  const citation = { path: match[1]!, ...(match[2] ? { startLine: Number(match[2]) } : {}) };
  if (citation.path.split("/").some(part => !part || part === "." || part === "..")
      || /[\\\u0000-\u001f\u007f]/u.test(citation.path)
      || (citation.startLine !== undefined && !Number.isSafeInteger(citation.startLine))) return;
  return citation;
}
