/**
 * Which PyPI packages does the application's own source import? Reads Python files as text and takes the top-level
 * import name out of each `import`, `from ... import`, `importlib.import_module()` and `__import__()` call. Nothing
 * runs and nothing is downloaded.
 *
 * Distribution and import names often differ (`Pillow` is imported as `PIL`, `PyJWT` as `jwt`). When that name is known
 * the scan can say `not-imported`; for a package whose import name is not known it only reports what it saw which, when
 * there is no import at all, is `unknown` rather than `not-imported`.
 */
import { closeSync, realpathSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { openRegular, readAt } from "./ai-files.js";
import { MAX_ENTRIES, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, walkSource, type SourceKind, type WalkLimit } from "./java-usage.js";

export interface PypiImport { path: string; line: number; /** The module as written, such as `PIL.Image`. */ import: string; test: boolean }
export interface PypiUsageReport {
  /** Imports by distribution name, application code first. Only packages that were asked for and found. */ imports: Map<string, PypiImport[]>;
  filesScanned: number; truncated: boolean; /** Source files or links that were not read. */ skipped: number;
}
export interface PypiUsageOptions { /** Lower limits than the defaults, for tests of a hostile tree. */ limits?: { maxFiles?: number; maxTotalBytes?: number; maxEntries?: number } }

const PYTHON_SOURCE: SourceKind = {
  source: /\.pyi?$/,
  unread: new Set(),
  // Tool, environment and build-output folders: never the project's own source.
  ignored: new Set([".git", "node_modules", ".venv", "venv", "env", ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache", "__pycache__", "site-packages", "build", "dist", ".eggs"]),
};
const MAX_IMPORTS_PER_PACKAGE = 50;

/** Known PyPI distribution to import-name differences. Only packages whose import name cannot be derived from the distribution name. */
const KNOWN_IMPORT_NAMES: Record<string, string[]> = {
  pillow: ["PIL"],
  pyjwt: ["jwt"],
  beautifulsoup4: ["bs4"],
  "python-dateutil": ["dateutil"],
  "scikit-learn": ["sklearn"],
  pyyaml: ["yaml"],
  "python-dotenv": ["dotenv"],
  "opencv-python": ["cv2"],
  "opencv-python-headless": ["cv2"],
  "opencv-contrib-python": ["cv2"],
  pyzmq: ["zmq"],
  "psycopg2-binary": ["psycopg2"],
  mysqlclient: ["MySQLdb"],
  pycryptodome: ["Crypto"],
  pycryptodomex: ["Cryptodome"],
  "python-multipart": ["multipart"],
  pyopenssl: ["OpenSSL"],
  pypdf2: ["PyPDF2"],
  pynacl: ["nacl"],
  pygobject: ["gi"],
  grpcio: ["grpc"],
  protobuf: ["google"],
  "google-api-python-client": ["googleapiclient"],
  "python-levenshtein": ["Levenshtein"],
  "python-magic": ["magic"],
  "python-ldap": ["ldap"],
  "msgpack-python": ["msgpack"],
  "ruamel-yaml": ["ruamel"],
  setuptools: ["setuptools", "pkg_resources"],
  attrs: ["attr", "attrs"],
  pywin32: ["win32api", "win32con", "win32gui", "win32com"],
};

/** The top-level import names a distribution is known by, or the normalised guess when it is not in the table. */
export function pypiImportRoots(distribution: string): { roots: string[]; known: boolean } {
  const key = distribution.toLowerCase().replace(/[-_.]+/g, "-");
  const known = KNOWN_IMPORT_NAMES[key];
  if (known && known.length) return { roots: known, known: true };
  return { roots: [distribution.toLowerCase().replace(/[-_.]+/g, "_")], known: false };
}

/** Every module that the text of a Python file imports, with its line. Skips comment lines. */
export function parsePythonImports(text: string): Array<{ line: number; name: string }> {
  const found: Array<{ line: number; name: string }> = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#")) continue;
    const lineNumber = index + 1;
    const from = /^from\s+([A-Za-z_][\w.]*)\s+import\b/.exec(trimmed);
    if (from) { found.push({ line: lineNumber, name: from[1]! }); continue; }
    const plain = /^import\s+([^#\n]+)/.exec(trimmed);
    if (plain) {
      for (const part of plain[1]!.split(",")) {
        const name = /^\s*([A-Za-z_][\w.]*)/.exec(part)?.[1];
        if (name) found.push({ line: lineNumber, name });
      }
      continue;
    }
    for (const match of line.matchAll(/\b(?:import_module|__import__)\s*\(\s*(['"])([A-Za-z_][\w.]*)\1/g)) {
      found.push({ line: lineNumber, name: match[2]! });
    }
  }
  return found;
}

/** Find where the sources under `folder` import the PyPI packages in `names`. */
export function scanPypiUsage(folder: string, names: Iterable<string>, options: PypiUsageOptions = {}): PypiUsageReport {
  const wanted = new Set(names);
  const rootToPackages = new Map<string, Set<string>>();
  for (const name of wanted) {
    for (const root of pypiImportRoots(name).roots) {
      const packages = rootToPackages.get(root) ?? new Set<string>();
      packages.add(name);
      rootToPackages.set(root, packages);
    }
  }
  const limit: WalkLimit = { left: options.limits?.maxFiles ?? MAX_FILES, truncated: false, skipped: 0, entries: 0 };
  let root = resolve(folder);
  try { root = realpathSync(root); } catch { /* The source walker reports an unreadable folder. */ }
  const files = walkSource(root, limit, options.limits?.maxEntries ?? MAX_ENTRIES, PYTHON_SOURCE);
  const maxTotalBytes = options.limits?.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const byName = new Map<string, { app: PypiImport[]; test: PypiImport[] }>();
  let scanned = 0;
  let bytes = 0;
  const skip = (count = 1): void => { limit.truncated = true; limit.skipped += count; };
  for (const [position, file] of files.entries()) {
    const input = openRegular(file, root);
    if (!input) { skip(); continue; }
    let text: string;
    try {
      if (input.size > MAX_FILE_BYTES) { skip(); continue; }
      if (bytes + input.size > maxTotalBytes) { skip(files.length - position); break; }
      bytes += input.size;
      const content = readAt(input.fd, 0, input.size);
      if (content.length !== input.size) { skip(); continue; }
      text = content.toString("utf8");
    } catch { skip(); continue; }
    finally { try { closeSync(input.fd); } catch { /* The file was already read. */ } }
    scanned += 1;
    const path = relative(root, file).split("\\").join("/");
    const test = /(?:^|\/)(?:tests?|__tests__)\//.test(path) || /(?:^|\/)test_[^/]*\.pyi?$/.test(path) || /_test\.pyi?$/.test(path) || /(?:^|\/)conftest\.pyi?$/.test(path);
    for (const item of parsePythonImports(text)) {
      const packages = rootToPackages.get(item.name.split(".", 1)[0]!);
      if (!packages) continue;
      for (const name of packages) {
        const entry = byName.get(name) ?? { app: [], test: [] };
        byName.set(name, entry);
        const list = test ? entry.test : entry.app;
        if (list.length < MAX_IMPORTS_PER_PACKAGE) list.push({ path, line: item.line, import: item.name, test });
      }
    }
  }
  const imports = new Map<string, PypiImport[]>();
  for (const [name, entry] of byName) imports.set(name, [...entry.app, ...entry.test].slice(0, MAX_IMPORTS_PER_PACKAGE));
  return { imports, filesScanned: scanned, truncated: limit.truncated, skipped: limit.skipped };
}
