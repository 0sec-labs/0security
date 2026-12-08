import { isMap, parseDocument } from "yaml";
import { MAX_IAC_YAML_BYTES } from "./iac-yaml.js";

export function isGitHubWorkflowPath(path: string): boolean {
  return /^\.github\/workflows\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.ya?ml$/.test(path);
}

export function isReviewableGitHubWorkflow(text: string): boolean {
  if (Buffer.byteLength(text) > MAX_IAC_YAML_BYTES || text.includes("\0")) return false;
  const doc = parseDocument(text, { schema: "core", strict: true });
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents) || !doc.has("on")) return false;
  const jobs = doc.get("jobs", true);
  return isMap(jobs) && jobs.items.length > 0;
}
