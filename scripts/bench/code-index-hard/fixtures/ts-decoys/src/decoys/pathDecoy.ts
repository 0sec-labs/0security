import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";

const BASE_DIR = resolve("/srv/uploads");

export function readSafeUpload(name: string): string {
  // Decoy: canonicalized and confined to BASE_DIR.
  const target = resolve(BASE_DIR, name);
  if (!target.startsWith(BASE_DIR + sep)) {
    throw new Error("invalid path");
  }
  return readFileSync(target, "utf8");
}
