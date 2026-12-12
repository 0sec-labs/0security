/**
 * The model-scan readers by name, so a scan can run only some of them (`--scanners`) or leave some out
 * (`--exclude-scanners`). A file whose reader is turned off is reported as not scanned, never as clean.
 */
export const MODEL_SCANNERS = [
  { id: "pickle", description: "Pickle streams: .pkl, .joblib, old .pt, PyTorch zip members, numpy object arrays and gzip or zlib wrapped pickles" },
  { id: "keras", description: "Keras configs in .keras archives, HDF5 (.h5) files and config.json: Lambda layers and custom objects" },
  { id: "savedmodel", description: "TensorFlow SavedModel graphs (saved_model.pb): PyFunc and file-system ops" },
  { id: "onnx", description: "ONNX graphs: custom-domain operators and external data outside the model folder" },
  { id: "gguf", description: "GGUF metadata: the embedded Jinja2 chat template" },
  { id: "chat-template", description: "Tokenizer files (tokenizer_config.json, chat_template.json, chat_template.jinja): Jinja2 template injection" },
  { id: "skops", description: "skops schemas: code-running references and loaders with known vulnerabilities" },
  { id: "archive", description: "Plain zip and tar archives (.zip, .tar, .tgz): opened in place, members scanned, traversal, link and bomb checks" },
  { id: "metadata", description: "Configs, model cards and YAML next to the weights: credentials, suspicious links and blocklist patterns" },
] as const;

export type ModelScannerId = typeof MODEL_SCANNERS[number]["id"];
export const MODEL_SCANNER_IDS: readonly ModelScannerId[] = MODEL_SCANNERS.map(item => item.id);

/** Raised for a scanner id that does not exist. */
export class UnknownScannerError extends Error {}

const check = (ids: readonly string[]): ModelScannerId[] => {
  const unknown = ids.filter(id => !(MODEL_SCANNER_IDS as readonly string[]).includes(id));
  if (unknown.length) throw new UnknownScannerError(`Unknown scanner${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Known: ${MODEL_SCANNER_IDS.join(", ")}.`);
  return ids as ModelScannerId[];
};

/**
 * The scanners that run: `only` (all when empty or missing) minus `exclude`. Throws UnknownScannerError for a name
 * that is not a scanner, and when nothing would be left to run.
 */
export function selectModelScanners(only: readonly string[] = [], exclude: readonly string[] = []): ModelScannerId[] {
  const picked = only.length ? check(only) : [...MODEL_SCANNER_IDS];
  const left = new Set(check(exclude));
  const result = MODEL_SCANNER_IDS.filter(id => picked.includes(id) && !left.has(id));
  if (!result.length) throw new UnknownScannerError("No scanner is left to run: --exclude-scanners removes every scanner --scanners picked.");
  return result;
}
