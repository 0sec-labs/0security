import { posix } from "node:path";
import { pinnedCommitFileSizes, readPinnedCommitText, type ReviewSource } from "./scan-pinned-source.js";

/**
 * Related source for a bounded batch review: the files that the batch's files import, up to two hops, so a single
 * review can follow a request from its route into the service, repository or middleware that decides access.
 * Without them a batch of route files was reviewed blind to the code it calls, and multi-hop authorization flaws
 * could not be seen. Resolution is syntactic and local only (relative JavaScript and TypeScript imports, Python
 * package imports, Java imports and same-package types); nothing is fetched and no package is installed.
 */

/** The most related files one batch review receives. */
export const MAX_RELATED_FILES = 12;
/** The most related source, in bytes, one batch review receives. */
export const MAX_RELATED_BYTES = 48 * 1024;
/** A related file larger than this is left out: it would crowd out the files under review. */
export const MAX_RELATED_FILE_BYTES = 24 * 1024;
/** Import hops followed from the batch's own files. */
export const RELATED_HOPS = 2;

const JS_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const JS_SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const JS_SPECIFIERS = [
  /\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"\n]+)['"]/g,
  /\bimport\s*['"]([^'"\n]+)['"]/g,
  /\b(?:require|import)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
];

function jsImports(path: string, content: string, exists: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const pattern of JS_SPECIFIERS) {
    for (const match of content.matchAll(pattern)) {
      const specifier = match[1]!;
      if (!specifier.startsWith(".")) continue;
      const base = posix.normalize(posix.join(posix.dirname(path), specifier));
      if (base.startsWith("..")) continue;
      const stem = base.replace(/\.(?:[cm]?js|jsx)$/, "");
      const candidates = [base, ...JS_EXTENSIONS.map(ext => stem + ext), ...JS_EXTENSIONS.map(ext => `${base}/index${ext}`)];
      const hit = candidates.find(candidate => JS_SOURCE.test(candidate) && exists(candidate));
      if (hit) out.push(hit);
    }
  }
  return out;
}

function pythonModule(root: string, dotted: string, exists: (path: string) => boolean): string | undefined {
  const rel = dotted.replace(/\./g, "/");
  const stem = root ? `${root}/${rel}` : rel;
  return [`${stem}.py`, `${stem}/__init__.py`].find(exists);
}

function pythonImports(path: string, content: string, exists: (path: string) => boolean): string[] {
  const out: string[] = [];
  const dir = posix.dirname(path) === "." ? "" : posix.dirname(path);
  const ancestors: string[] = [];
  for (let current = dir; ; current = posix.dirname(current) === "." ? "" : posix.dirname(current)) {
    ancestors.push(current);
    if (!current) break;
  }
  const add = (hit: string | undefined) => { if (hit && hit !== path) out.push(hit); };
  for (const match of content.matchAll(/^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+(?:\(([^)]*)\)|([\w, \t]+))/gm)) {
    const [, dots, module, grouped, plain] = match;
    const imported = (grouped ?? plain ?? "").split(/[,\s]+/).filter(name => /^\w+$/.test(name) && name !== "as");
    if (dots) {
      let base = dir;
      for (let level = 1; level < dots.length; level++) base = posix.dirname(base) === "." ? "" : posix.dirname(base);
      if (module) add(pythonModule(base, module, exists));
      else for (const name of imported) add(pythonModule(base, name, exists));
      continue;
    }
    for (const root of ancestors) {
      const hit = pythonModule(root, module!, exists);
      if (hit) { add(hit); break; }
    }
  }
  for (const match of content.matchAll(/^[ \t]*import[ \t]+([\w.]+)/gm)) {
    for (const root of ancestors) {
      const hit = pythonModule(root, match[1]!, exists);
      if (hit) { add(hit); break; }
    }
  }
  return out;
}

function javaImports(path: string, content: string, exists: (path: string) => boolean): string[] {
  const out: string[] = [];
  const dir = posix.dirname(path);
  const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(content)?.[1];
  const pkgPath = pkg?.replace(/\./g, "/");
  const sourceRoot = pkgPath && (dir === pkgPath || dir.endsWith(`/${pkgPath}`)) ? dir.slice(0, dir.length - pkgPath.length).replace(/\/$/, "") : undefined;
  if (sourceRoot !== undefined) {
    for (const match of content.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+?)(?:\.\*)?\s*;/gm)) {
      const parts = match[1]!.split(".");
      // A static import names a member: try the type that holds it too.
      for (const length of [parts.length, parts.length - 1]) {
        if (length < 2) continue;
        const candidate = `${sourceRoot ? `${sourceRoot}/` : ""}${parts.slice(0, length).join("/")}.java`;
        if (exists(candidate)) { out.push(candidate); break; }
      }
    }
  }
  // Types of the same package need no import.
  const own = posix.basename(path, ".java");
  const names = new Set([...content.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, "").matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)].map(match => match[1]!));
  for (const name of names) {
    if (name === own) continue;
    const candidate = `${dir === "." ? "" : `${dir}/`}${name}.java`;
    if (exists(candidate)) out.push(candidate);
  }
  return out;
}

/** Source paths that one file imports, as far as they exist. */
export function importedPaths(path: string, content: string, exists: (path: string) => boolean): string[] {
  const found = JS_SOURCE.test(path) ? jsImports(path, content, exists)
    : path.endsWith(".py") ? pythonImports(path, content, exists)
    : path.endsWith(".java") ? javaImports(path, content, exists)
    : [];
  return [...new Set(found)].filter(candidate => candidate !== path);
}

type RelatedFile = { path: string; content: string };
type FileSizes = ReadonlyMap<string, number>;

/**
 * Pick the related files of a batch: imports of the batch's files first, then their imports, each hop ranked by how
 * many files import the candidate (then by path), within MAX_RELATED_FILES and MAX_RELATED_BYTES.
 */
export async function selectRelatedFiles(
  files: readonly RelatedFile[],
  fileSizes: (frontier: readonly RelatedFile[]) => FileSizes | Promise<FileSizes>,
  read: (path: string, size: number) => string | undefined | Promise<string | undefined>,
  limits: { files?: number; bytes?: number; fileBytes?: number; hops?: number } = {},
): Promise<RelatedFile[]> {
  const maxFiles = limits.files ?? MAX_RELATED_FILES;
  const maxBytes = limits.bytes ?? MAX_RELATED_BYTES;
  const maxFileBytes = limits.fileBytes ?? MAX_RELATED_FILE_BYTES;
  const seen = new Set(files.map(file => file.path));
  const chosen: RelatedFile[] = [];
  let bytes = 0;
  let frontier = [...files];
  for (let hop = 0; hop < (limits.hops ?? RELATED_HOPS) && frontier.length && chosen.length < maxFiles; hop++) {
    const sizes = await fileSizes(frontier);
    const exists = (path: string) => sizes.has(path);
    const counts = new Map<string, number>();
    for (const file of frontier) {
      for (const path of importedPaths(file.path, file.content, exists)) {
        if (!seen.has(path)) counts.set(path, (counts.get(path) ?? 0) + 1);
      }
    }
    const next: RelatedFile[] = [];
    for (const [path] of [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      if (chosen.length >= maxFiles) break;
      seen.add(path);
      const size = sizes.get(path)!;
      if (size > maxFileBytes || bytes + size > maxBytes) continue;
      const content = await read(path, size);
      if (content === undefined || content.includes("\0")) continue;
      bytes += size;
      const file = { path, content };
      chosen.push(file);
      next.push(file);
    }
    frontier = next;
  }
  return chosen;
}

const safePath = (path: string) => Boolean(path) && !path.startsWith("/") && !path.includes("\\")
  && path.split("/").every(segment => segment && segment !== "." && segment !== "..");

/**
 * The related files of one pinned batch, read from the same snapshot as the batch: from the captured worktree or
 * directory snapshot when there is one (only files inside it), else from the batch's git commit. Empty when the
 * files cannot be pinned to that same source.
 */
export async function relatedBatchSource(folder: string, source: ReviewSource, snapshot?: ReviewSource): Promise<RelatedFile[]> {
  if (snapshot) {
    const captured = new Map(snapshot.files.filter(file => !file.baseRevision).map(file => [file.path, file.content]));
    const sizes = new Map([...captured].map(([path, content]) => [path, Buffer.byteLength(content)]));
    return selectRelatedFiles(source.files, () => sizes, path => captured.get(path));
  }
  const head = source.head;
  if (!head) return [];
  const fileSizes = (frontier: readonly RelatedFile[]) => {
    const candidates = new Set<string>();
    for (const file of frontier) {
      // Enumerate the alternatives without picking one until the pinned tree has confirmed it exists.
      importedPaths(file.path, file.content, path => {
        if (safePath(path)) candidates.add(path);
        return false;
      });
    }
    return pinnedCommitFileSizes(folder, head, candidates);
  };
  const read = async (path: string, size: number) => {
    try { return (await readPinnedCommitText(folder, head, [path], size)).get(path); }
    catch { return undefined; }
  };
  try {
    return await selectRelatedFiles(source.files.filter(file => !file.baseRevision), fileSizes, read);
  } catch {
    return [];
  }
}
