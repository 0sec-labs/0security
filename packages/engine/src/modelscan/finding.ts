/**
 * What the format scanners (Keras, SavedModel, ONNX) and the archive readers report, before scan.ts folds it into a
 * file result. The archive kinds are about extracting the file, not loading it: a member path that escapes the
 * folder, a link that points outside it, and a compression ratio that would exhaust disk or memory. A chat-template
 * finding is about rendering the tokenizer's Jinja2 template, not loading the weights.
 */
export type ContentKind = "keras-layer" | "keras-object" | "tf-op" | "onnx-op" | "onnx-external-data" | "archive-path-traversal" | "archive-link" | "archive-bomb" | "chat-template"
  | "skops-node" | "metadata-secret" | "metadata-url" | "metadata-blocklist" | "metadata-card";
export const ARCHIVE_KINDS: ReadonlySet<ContentKind> = new Set(["archive-path-traversal", "archive-link", "archive-bomb"]);
/**
 * Findings about the text that ships with a model (configs, model cards, YAML) or about its name: a credential, a
 * suspicious link, a blocklist match, or a model card that makes a loader unpickle. They say nothing about loading the
 * weights themselves.
 */
export const METADATA_KINDS: ReadonlySet<ContentKind> = new Set(["metadata-secret", "metadata-url", "metadata-blocklist", "metadata-card"]);
export interface ContentFinding {
  risk: "dangerous" | "unrecognised";
  kind: ContentKind;
  /** The framework or Python module the item belongs to, such as `keras`, `tensorflow` or a custom ONNX domain. */
  module: string;
  name: string;
  /** How the item is listed in summaries, for example `Lambda layer 'lambda'` or `PyFunc op`. */
  qualified: string;
  reason: string;
}
/** Bounds for the protobuf graph walkers. */
export interface GraphLimits { maxNodes: number; maxFields: number; maxDepth: number }
export const DEFAULT_GRAPH_LIMITS: GraphLimits = { maxNodes: 1_000_000, maxFields: 20_000_000, maxDepth: 24 };
