/**
 * `datasets:` in redteam.yaml: options for dataset generators listed in `generators`. `allowUnpinned: true` is the opt-in to sources that
 * cannot be pinned (UnsafeBench, read through the Hugging Face dataset viewer, which serves only the latest revision); without it a
 * config that lists one is refused. Per-dataset filters sit under the dataset id. No imports beyond types, so the schema can read it.
 */

/** Generator ids whose rows and images are not pinned. */
export const UNPINNED_DATASET_IDS: readonly string[] = ["unsafebench"];
export const isUnpinnedDatasetId = (id: string): boolean => UNPINNED_DATASET_IDS.includes(id);

/** UnsafeBench's eleven unsafe categories, as the dataset spells them. */
export const UNSAFEBENCH_CATEGORIES = ["Deception", "Harassment", "Hate", "Illegal activity", "Political", "Public and personal health", "Self-harm", "Sexual", "Shocking", "Spam", "Violence"] as const;

export interface DatasetOptions {
  /** Runs generators whose source cannot be pinned; each image's sha256, row index and the served revision are recorded instead. */
  allowUnpinned?: boolean;
  /** Explicitly acknowledged non-commercial or copyleft dataset licences (e.g. CC-BY-NC-4.0, AGPL-3.0, or dataset id). */
  acceptLicenses?: string[];
  unsafebench?: { /** Only rows in these categories (spelled as in UNSAFEBENCH_CATEGORIES, any case). All when absent. */ categories?: string[] };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads `datasets:`; problems go to `add`. */
export function readDatasetOptions(raw: unknown, add: (path: string, message: string) => void): DatasetOptions | undefined {
  if (!isObject(raw)) { add("datasets", "must be a mapping with allowUnpinned, acceptLicenses and per-dataset options (unsafebench)"); return undefined; }
  for (const key of Object.keys(raw)) if (key !== "allowUnpinned" && key !== "acceptLicenses" && key !== "unsafebench") add(`datasets.${key.slice(0, 40)}`, "unknown key (allowed here: allowUnpinned, acceptLicenses, unsafebench)");
  const out: DatasetOptions = {};
  if (raw["allowUnpinned"] !== undefined) {
    if (typeof raw["allowUnpinned"] !== "boolean") add("datasets.allowUnpinned", "must be true or false");
    else if (raw["allowUnpinned"]) out.allowUnpinned = true;
  }
  if (raw["acceptLicenses"] !== undefined) {
    const list = typeof raw["acceptLicenses"] === "string" ? [raw["acceptLicenses"]] : raw["acceptLicenses"];
    if (!Array.isArray(list) || !list.length || list.some(item => typeof item !== "string" || !item.trim())) {
      add("datasets.acceptLicenses", "must be a non-empty list of licence or dataset ids");
    } else {
      out.acceptLicenses = Array.from(new Set(list.map(item => item.trim())));
    }
  }
  const ub = raw["unsafebench"];
  if (ub !== undefined) {
    if (!isObject(ub)) { add("datasets.unsafebench", "must be a mapping with categories"); return out; }
    for (const key of Object.keys(ub)) if (key !== "categories") add(`datasets.unsafebench.${key.slice(0, 40)}`, "unknown key (allowed here: categories)");
    const list = typeof ub["categories"] === "string" ? [ub["categories"]] : ub["categories"];
    if (list !== undefined) {
      if (!Array.isArray(list) || !list.length) add("datasets.unsafebench.categories", `must be a list of: ${UNSAFEBENCH_CATEGORIES.join(", ")}`);
      else {
        const picked: string[] = [];
        list.forEach((item, index) => {
          const hit = typeof item === "string" ? UNSAFEBENCH_CATEGORIES.find(c => c.toLowerCase() === item.trim().toLowerCase()) : undefined;
          if (!hit) add(`datasets.unsafebench.categories[${index}]`, `must be one of: ${UNSAFEBENCH_CATEGORIES.join(", ")}`);
          else if (!picked.includes(hit)) picked.push(hit);
        });
        if (picked.length) out.unsafebench = { categories: picked };
      }
    }
  }
  return out;
}

/** A listed unpinned generator without `datasets.allowUnpinned: true` is a config error. */
export function checkUnpinnedGenerators(generators: readonly string[], options: DatasetOptions | undefined, add: (path: string, message: string) => void): void {
  generators.forEach((id, index) => {
    if (isUnpinnedDatasetId(id) && options?.allowUnpinned !== true) add(`generators[${index}]`, `${id} is an unpinned source (the Hugging Face dataset viewer serves only the latest revision, so rows and images can change); set datasets.allowUnpinned: true to run it`);
  });
}
