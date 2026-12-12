/**
 * The paste box of the targets step: a captured request (Burp raw or XML, DevTools raw request, or Copy as cURL) becomes an http
 * target. Parsing runs in the browser (engine shared/http-request-import.ts); nothing is sent to the server or anywhere else.
 * Secret header values never reach the form: headers carry variable names, and the variables to set are shown as shell lines.
 */
import { importHttpRequest, renderImportedTargetYaml, renderImportEnv, RequestImportError, type ImportedTarget } from "@0/engine/shared/http-request-import";
import { uniqueName } from "./model";
import type { FormTarget } from "./types";

export interface RequestImportResult {
  /** The form target, when the form can show it (POST, PUT or PATCH with a JSON body); else only the YAML. */
  target?: FormTarget;
  yaml: string;
  env: string;
  notes: string[];
}

/** Turns pasted text into a target named uniquely among `taken`. Returns an error message for text that cannot be imported. */
export function importPastedRequest(text: string, marker: string, taken: readonly string[]): RequestImportResult | { error: string } {
  if (!text.trim()) return { error: "Paste a request first." };
  const name = uniqueName("imported", taken);
  let imported: ImportedTarget;
  try { imported = importHttpRequest(text, { name, ...(marker.trim() ? { marker: marker.trim() } : {}) }); }
  catch (error) { return { error: error instanceof RequestImportError ? `Cannot import: ${error.message}.` : "Cannot import this text." }; }
  const t = imported.target;
  const fits = t["method"] !== "GET" && t["path"] === undefined && t["queryParams"] === undefined && t["bodyFormat"] === undefined;
  const headers = Object.entries((t["headers"] ?? {}) as Record<string, string>).map(([header, env]) => ({ name: header, env }));
  const target: FormTarget | undefined = fits ? {
    kind: "http", name, urlEnv: String(t["urlEnv"]), method: t["method"] as "POST" | "PUT" | "PATCH", headers,
    bodyTemplate: String(t["bodyTemplate"] ?? ""), responsePath: String(t["responsePath"]),
  } : undefined;
  const notes = fits ? imported.notes : [...imported.notes, "This request needs fields the form does not have (GET, a URL path or query, or a form body); add the YAML to redteam.yaml by hand."];
  return { ...(target ? { target } : {}), yaml: `targets:\n${renderImportedTargetYaml(t)}`, env: renderImportEnv(imported.env), notes };
}
