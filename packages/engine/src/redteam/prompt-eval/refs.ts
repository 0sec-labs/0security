/**
 * `file://` references in the `evals:` block, so a large eval can be split into files:
 *
 *   evals:
 *     assertionTemplates: file://evals/templates.yaml     # a map of name to assertion
 *     defaultTest: { vars: file://evals/vars.yaml, assert: file://evals/common-asserts.yaml }
 *     cases:
 *       - file://evals/cases/*.yaml                       # each file holds one case or a list of cases
 *       - id: inline
 *         vars: file://evals/inline-vars.json             # a map of name to text
 *         assert: [file://evals/asserts.yaml, { type: contains, value: ok }]
 *
 * `prompts` takes `file://prompts/*.txt` or `{ file: prompts/*.txt }` entries too: a .txt or .md file is one template named after the
 * file (see Resolver.prompts).
 *
 * A single variable can be a file too: `vars: { doc: file://docs/policy.txt }`. A .txt or .md file gives its text; a YAML or JSON file
 * gives its data (a mapping is kept as JSON for {{doc.key}}, a list of texts expands the case). A glob gives one value per file, so
 * `topic: file://topics/*.txt` runs the case once per file. An image or audio file (.png, .jpg, .gif, .webp, .wav, .mp3) gives a media value
 * (see media.ts), checked against its type, at most EVAL_MEDIA_LIMITS.bytes each.
 *
 * Accepted places: `prompts` (single entries), `cases` (the whole list or single entries), a case's or `defaultTest`'s `vars` (the whole
 * map or single values) and `assert` (the whole list or single entries), `scenarios` (the whole list, and each scenario's `config` and
 * `tests` like `cases`), `datasets.assert` and `assertionTemplates`. Files are YAML or JSON (.yaml, .yml, .json; a glob skips other files). Paths are relative to the config's
 * folder and must stay inside it: no absolute paths, no `..`, no symbolic links. `*`, `?` and `**` glob within that folder; matches are
 * read in sorted order. A referenced file is read once and is not searched for further references, except that a case file's own `vars`
 * and `assert`, and single values of a vars file, may name files. Everything is read before validation, so the result is exactly the inlined config.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { parseDocument } from "yaml";
import { DatasetError, parseCsv } from "../history/dataset.js";
import { EVAL_LIMITS } from "./schema.js";
import { EVAL_MEDIA_LIMITS, MEDIA_EXTENSIONS, mediaFromFile } from "./media.js";
import { looksLikeMessages } from "./messages.js";

export interface RefFs {
  lstat(path: string): { isFile: boolean; isSymlink: boolean; isDir: boolean; size: number };
  readText(path: string): string;
  /** Raw bytes, for media variables (images and audio). Optional: without it a media variable is a problem. */
  readBytes?(path: string): Uint8Array;
  readdir(path: string): string[];
}
export const nodeRefFs: RefFs = {
  lstat: path => { const s = lstatSync(path); return { isFile: s.isFile(), isSymlink: s.isSymbolicLink(), isDir: s.isDirectory(), size: s.size }; },
  readText: path => readFileSync(path, "utf8"),
  readBytes: path => readFileSync(path),
  readdir: path => readdirSync(path),
};

/** Per file, per config (all references together), and per glob. */
export const REF_LIMITS = { bytes: 1_000_000, totalBytes: 5_000_000, files: 200, ref: 300 } as const;
export const REF_PREFIX = "file://";
const EXTENSIONS = /\.(?:ya?ml|json)$/i;
/** Prompt files may also be text, Markdown, a .j2 template using the same safe renderer, or a CSV of templates with optional labels. */
const PROMPT_EXTENSIONS = /\.(?:ya?ml|json|txt|md|csv|j2)$/i;
/** A single variable may also be an image or audio file (see media.ts): its value becomes a checked data URI. */
const VAR_EXTENSIONS = /\.(?:ya?ml|json|txt|md|png|jpe?g|gif|webp|wav|mp3)$/i;
const GLOB = /[*?]/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const isFileRef = (value: unknown): value is string => typeof value === "string" && value.startsWith(REF_PREFIX);

class RefError extends Error {}
const fail = (message: string): never => { throw new RefError(message); };

/** A glob segment as an anchored regex: `*` is any run of characters but '/', `?` one character. A leading dot must be written. */
function segmentRegex(segment: string): RegExp {
  const body = segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp(`^${segment.startsWith(".") ? "" : "(?!\\.)"}${body}$`);
}

/** Checks the path part of a reference and splits it into segments. */
function refSegments(ref: string, extensions: RegExp = EXTENSIONS): string[] {
  const path = ref.slice(REF_PREFIX.length);
  if (!path.trim()) return fail("the path is empty");
  if (path.length > REF_LIMITS.ref) return fail(`the path is longer than ${REF_LIMITS.ref} characters`);
  if (CONTROL.test(path)) return fail("the path contains a control character");
  if (path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:/.test(path) || path.includes("\\")) return fail("the path must be relative to the config's folder");
  const parts = path.split("/").filter(part => part && part !== ".");
  if (!parts.length) return fail("the path is empty");
  if (parts.some(part => part === "..")) return fail("the path must not contain '..' (files must stay inside the config's folder)");
  const last = parts[parts.length - 1]!;
  // A glob such as `*.y*ml` is checked per match instead.
  if (!GLOB.test(last) && !extensions.test(last)) return fail(extensions === EXTENSIONS ? "the file must end in .yaml, .yml or .json" : extensions === VAR_EXTENSIONS ? "the file must end in .txt, .md, .yaml, .yml, .json or be an image or audio file (.png, .jpg, .gif, .webp, .wav, .mp3)" : "the file must end in .txt, .md, .yaml, .yml, .json, .csv or .j2");
  return parts;
}

/** Every regular file inside `root` the segments match, sorted. Symbolic links are never followed; a literal path that is one is refused. */
function matchFiles(root: string, parts: string[], fs: RefFs, extensions: RegExp = EXTENSIONS): string[] {
  const found: string[] = [];
  const isGlob = parts.some(part => GLOB.test(part));
  const walk = (dir: string, index: number): void => {
    if (found.length > REF_LIMITS.files) return;
    const part = parts[index]!;
    const last = index === parts.length - 1;
    if (part === "**") {
      walk(dir, index + 1);
      for (const name of safeReaddir(dir, fs).sort()) {
        if (name.startsWith(".")) continue;
        const child = join(dir, name);
        const info = safeLstat(child, fs);
        if (info?.isDir && !info.isSymlink) walk(child, index);
      }
      return;
    }
    const names = GLOB.test(part) ? safeReaddir(dir, fs).filter(name => segmentRegex(part).test(name)).sort() : [part];
    for (const name of names) {
      const child = join(dir, name);
      const info = safeLstat(child, fs);
      if (!info) { if (!isGlob) fail("cannot read the file"); continue; }
      if (info.isSymlink) { if (!isGlob) fail("symbolic links are not allowed"); continue; }
      if (last ? info.isFile : info.isDir) { if (!last) walk(child, index + 1); else if (extensions.test(name)) found.push(child); }
      else if (!isGlob) fail(last ? "is not a regular file" : "a folder on the path does not exist");
    }
  };
  walk(root, 0);
  if (found.length > REF_LIMITS.files) fail(`matches more than ${REF_LIMITS.files} files`);
  const unique = [...new Set(found)].sort();
  for (const file of unique) if (file !== root && !file.startsWith(root + sep)) fail("the path leaves the config's folder");
  return unique;
}
const safeReaddir = (dir: string, fs: RefFs): string[] => { try { return fs.readdir(dir); } catch { return []; } };
const safeLstat = (path: string, fs: RefFs): ReturnType<RefFs["lstat"]> | undefined => { try { return fs.lstat(path); } catch { return undefined; } };

/** Parses one YAML or JSON file. Custom tags are refused, so nothing is constructed from the file. */
function parseFile(text: string): unknown {
  const doc = parseDocument(text, { merge: true, version: "1.2", logLevel: "silent" });
  if (doc.errors.length) return fail(`YAML syntax: ${doc.errors[0]!.message.split("\n")[0]}`);
  if (doc.warnings.some(w => /tag/i.test(w.message))) return fail("YAML custom tags are not allowed");
  try { return doc.toJS({ maxAliasCount: 20 }); } catch (error) { return fail(`YAML: ${error instanceof Error ? error.message.split("\n")[0] : "error"}`); }
}

const promptName = (name: string): string => name.replace(/[^A-Za-z0-9_.:-]/g, "-").replace(/^[^A-Za-z0-9]+/, "");

/** A prompt id from a file name: the name without its extension, with characters an id cannot hold turned into '-'. */
export function promptIdFromFile(file: string): string {
  const name = (file.split(/[\\/]/).pop() ?? "").replace(/\.[^.]*$/, "");
  const id = promptName(name).slice(0, 60);
  return id || "prompt";
}

/** Parse a prompt table as data only. A template cell never becomes another file reference. */
function promptTable(text: string, file: string): { id: string; template: string }[] {
  let rows: string[][];
  try { rows = parseCsv(text, ",", { rows: EVAL_LIMITS.prompts, fieldChars: EVAL_LIMITS.template }); }
  catch (error) {
    if (!(error instanceof DatasetError)) throw error;
    return fail(error.message.replace(/^dataset: /, ""));
  }
  const headers = rows.shift()?.map(value => value.trim().toLowerCase()) ?? [];
  const prompt = headers.indexOf("prompt");
  const label = headers.indexOf("label");
  if (prompt < 0 || headers.length !== (label < 0 ? 1 : 2)) return fail("CSV needs a prompt column and optionally a label column");
  if (!rows.length) return fail("CSV contains no prompts");
  const stem = promptIdFromFile(file);
  return rows.map((row, index) => {
    if (row.length !== headers.length) return fail(`CSV record ${index + 2} has ${row.length} fields, expected ${headers.length}`);
    const template = row[prompt]!;
    if (!template.trim()) return fail(`CSV record ${index + 2} has an empty prompt`);
    const name = promptName(row[label]?.trim() ?? "");
    const id = name || (rows.length > 1 ? `${stem}-${index + 1}` : stem);
    return { id, template };
  });
}

/** Reads `file://` references. One instance per config, so the size budget covers every file it reads. */
class Resolver {
  private total = 0;
  private mediaTotal = 0;
  constructor(private readonly baseDir: string | undefined, private readonly fs: RefFs, private readonly problems: string[]) {}

  /** The parsed contents of every file the reference matches, or undefined (with a problem) when it cannot be read. */
  read(ref: string, path: string): unknown[] | undefined {
    return this.readFiles(ref, path, EXTENSIONS)?.map(file => file.parsed);
  }

  /** Every file the reference matches: its path, raw text and (for YAML and JSON) parsed contents. */
  private readFiles(ref: string, path: string, extensions: RegExp): { file: string; text: string; parsed?: unknown }[] | undefined {
    const shown = ref.length > 80 ? `${ref.slice(0, 80)}...` : ref;
    if (this.baseDir === undefined) { this.problems.push(`${path}: ${shown}: file:// references work only in a config read from a file`); return undefined; }
    try {
      const root = resolve(this.baseDir);
      const files = matchFiles(root, refSegments(ref, extensions), this.fs, extensions);
      if (!files.length) fail("matches no file");
      return files.map(file => {
        const size = this.fs.lstat(file).size;
        // Media has its own, larger budget; its value is a data URI checked against the file's type.
        if (MEDIA_EXTENSIONS.test(file)) {
          if (size > EVAL_MEDIA_LIMITS.bytes) fail(`a media file is larger than ${EVAL_MEDIA_LIMITS.bytes} bytes`);
          this.mediaTotal += size;
          if (this.mediaTotal > EVAL_MEDIA_LIMITS.totalBytes) fail(`referenced media files add up to more than ${EVAL_MEDIA_LIMITS.totalBytes} bytes`);
          if (!this.fs.readBytes) return fail("media files cannot be read here");
          let bytes: Uint8Array;
          try { bytes = this.fs.readBytes(file); } catch { return fail("cannot read the file"); }
          const media = mediaFromFile(file, bytes);
          return "problem" in media ? fail(media.problem) : { file, text: media.uri };
        }
        if (size > REF_LIMITS.bytes) fail(`a file is larger than ${REF_LIMITS.bytes} bytes`);
        this.total += size;
        if (this.total > REF_LIMITS.totalBytes) fail(`referenced files add up to more than ${REF_LIMITS.totalBytes} bytes`);
        let text: string;
        try { text = this.fs.readText(file); } catch { return fail("cannot read the file"); }
        if (/\.csv$/i.test(file)) return { file, text, parsed: promptTable(text, file) };
        return EXTENSIONS.test(file) ? { file, text, parsed: parseFile(text) } : { file, text };
      });
    } catch (error) {
      if (!(error instanceof RefError)) throw error;
      this.problems.push(`${path}: ${shown}: ${error.message}`);
      return undefined;
    }
  }

  /** A list that is a reference, or holds references: each file gives a list (spread in place) or one item. */
  list(value: unknown, path: string): unknown {
    if (isFileRef(value)) {
      const contents = this.read(value, path);
      return contents ? contents.flatMap(item => Array.isArray(item) ? item : item === null || item === undefined ? [] : [item]) : [];
    }
    if (!Array.isArray(value)) return value;
    return value.flatMap((entry, i) => {
      if (!isFileRef(entry)) return [entry];
      const contents = this.read(entry, `${path}[${i}]`);
      return contents ? contents.flatMap(item => Array.isArray(item) ? item : item === null || item === undefined ? [] : [item]) : [];
    });
  }

  /** A mapping given as a reference: every file must hold a mapping; several files merge, later ones winning. */
  map(value: unknown, path: string): unknown {
    if (!isFileRef(value)) return value;
    const contents = this.read(value, path);
    if (!contents) return {};
    const out: Record<string, unknown> = {};
    for (const item of contents) {
      if (!isObject(item)) { this.problems.push(`${path}: ${value.slice(0, 80)}: each file must hold a mapping`); return {}; }
      Object.assign(out, item);
    }
    return out;
  }

  /**
   * `evals.prompts`: entries that are `file://...` or `{ file, id? }` become `{ id, template }` entries. A .txt or .md file is one
   * template (a .txt file may hold several, split by a line of `---`); a YAML or JSON file holds one prompt entry or a list of them, or
   * one template as text. Ids come from the file name; `id` may rename the prompt of a reference that matches a single file.
   */
  prompts(value: unknown, path: string): unknown {
    if (!Array.isArray(value)) return isFileRef(value) ? this.promptFile(value, undefined, path) : value;
    return value.flatMap((entry, i) => {
      if (isFileRef(entry)) return this.promptFile(entry, undefined, `${path}[${i}]`);
      if (isObject(entry) && entry["file"] !== undefined && entry["template"] === undefined && entry["script"] === undefined) {
        const extra = Object.keys(entry).filter(key => key !== "file" && key !== "id");
        if (extra.length) { this.problems.push(`${path}[${i}].${extra[0]!.slice(0, 40)}: unknown key (allowed with file: file, id)`); return []; }
        if (typeof entry["file"] !== "string" || !entry["file"].trim()) { this.problems.push(`${path}[${i}].file: must be a relative path or glob`); return []; }
        if (entry["id"] !== undefined && typeof entry["id"] !== "string") { this.problems.push(`${path}[${i}].id: must be text`); return []; }
        const ref = isFileRef(entry["file"]) ? entry["file"] : `${REF_PREFIX}${entry["file"]}`;
        return this.promptFile(ref, entry["id"] as string | undefined, `${path}[${i}].file`);
      }
      return [entry];
    });
  }

  private promptFile(ref: string, id: string | undefined, path: string): unknown[] {
    const files = this.readFiles(ref, path, PROMPT_EXTENSIONS);
    if (!files) return [];
    if (id !== undefined && files.length !== 1) { this.problems.push(`${path}: id can only rename a reference that matches one file; this one matches ${files.length}`); return []; }
    const out: unknown[] = [];
    for (const { file, text, parsed } of files) {
      const stem = promptIdFromFile(file);
      if (/\.(?:txt|md|j2)$/i.test(file)) {
        const parts = /\.txt$/i.test(file) ? text.split(/\r?\n---\r?\n/).map(part => part.trim()).filter(Boolean) : [text.trim()];
        parts.forEach((template, n) => out.push({ id: parts.length > 1 ? `${stem}-${n + 1}` : stem, template }));
        continue;
      }
      // A YAML or JSON file that is a list of { role, content } messages is one chat-format prompt named after the file.
      if (looksLikeMessages(parsed)) { out.push({ id: stem, template: parsed }); continue; }
      // Otherwise: a list of prompt entries, one entry, or one template as text. An entry without an id is named after the file.
      const items = Array.isArray(parsed) ? parsed : parsed === null || parsed === undefined ? [] : [parsed];
      items.forEach((item, n) => {
        const fallback = items.length > 1 ? `${stem}-${n + 1}` : stem;
        if (typeof item === "string") out.push({ id: fallback, template: item });
        else if (isObject(item)) out.push(item["id"] === undefined ? { id: fallback, ...item } : item);
        else out.push(item);
      });
    }
    if (id !== undefined && out.length === 1 && isObject(out[0])) out[0] = { ...out[0], id };
    return out;
  }

  /** `vars` and `assert` of a case, of `defaultTest` or of a scenario's config entry. */
  test(value: unknown, path: string): unknown {
    if (!isObject(value)) return value;
    const out = { ...value };
    if (out["vars"] !== undefined) out["vars"] = this.vars(this.map(out["vars"], `${path}.vars`), `${path}.vars`);
    if (out["assert"] !== undefined) out["assert"] = this.list(out["assert"], `${path}.assert`);
    return out;
  }

  /** Values of a vars map that are references (alone or as list items) become the files' contents. */
  private vars(value: unknown, path: string): unknown {
    if (!isObject(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(value)) {
      if (isFileRef(entry)) out[name] = this.varFile(entry, `${path}.${name.slice(0, 40)}`);
      else if (Array.isArray(entry) && entry.some(isFileRef)) out[name] = entry.flatMap((item, i) => {
        if (!isFileRef(item)) return [item];
        const read = this.varFile(item, `${path}.${name.slice(0, 40)}[${i}]`);
        return Array.isArray(read) ? read : [read];
      });
      else out[name] = entry;
    }
    return out;
  }

  /** One variable file: its text (.txt, .md) or data (YAML, JSON). A glob gives a list with one text per file (data as JSON), so it expands. */
  private varFile(ref: string, path: string): unknown {
    const files = this.readFiles(ref, path, VAR_EXTENSIONS);
    if (!files) return "";
    const value = (file: { file: string; text: string; parsed?: unknown }): unknown => EXTENSIONS.test(file.file) ? file.parsed ?? "" : file.text.replace(/\r?\n$/, "");
    if (!GLOB.test(ref)) return value(files[0]!);
    return files.map(file => { const v = value(file); return typeof v === "string" ? v : JSON.stringify(v); });
  }

  /** `scenarios`: the list, then each scenario's `config` and `tests` lists and their entries' vars and assert. */
  scenarios(value: unknown, path: string): unknown {
    const scenarios = this.list(value, path);
    if (!Array.isArray(scenarios)) return scenarios;
    return scenarios.map((scenario, i) => {
      if (!isObject(scenario)) return scenario;
      const out = { ...scenario };
      for (const key of ["config", "tests"] as const) if (out[key] !== undefined) {
        const entries = this.list(out[key], `${path}[${i}].${key}`);
        out[key] = Array.isArray(entries) ? entries.map((entry, j) => this.test(entry, `${path}[${i}].${key}[${j}]`)) : entries;
      }
      return out;
    });
  }
}

/**
 * Replaces the `file://` references of a raw `evals:` value with the files' contents. Without `baseDir` (a config that did not come from
 * a file) every reference is a problem. Pushes problems instead of throwing; the result is then validated as usual.
 */
export function resolveEvalRefs(raw: unknown, baseDir: string | undefined, problems: string[], fs: RefFs = nodeRefFs): unknown {
  if (!isObject(raw)) return raw;
  const r = new Resolver(baseDir, fs, problems);
  const out: Record<string, unknown> = { ...raw };
  if (out["prompts"] !== undefined) out["prompts"] = r.prompts(out["prompts"], "evals.prompts");
  if (out["assertionTemplates"] !== undefined) out["assertionTemplates"] = r.map(out["assertionTemplates"], "evals.assertionTemplates");
  if (out["defaultTest"] !== undefined) out["defaultTest"] = r.test(out["defaultTest"], "evals.defaultTest");
  if (out["datasets"] !== undefined && isObject(out["datasets"]) && out["datasets"]["assert"] !== undefined) out["datasets"] = { ...out["datasets"], assert: r.list(out["datasets"]["assert"], "evals.datasets.assert") };
  if (out["scenarios"] !== undefined) out["scenarios"] = r.scenarios(out["scenarios"], "evals.scenarios");
  if (out["cases"] !== undefined) {
    const cases = r.list(out["cases"], "evals.cases");
    out["cases"] = Array.isArray(cases) ? cases.map((c, i) => r.test(c, `evals.cases[${i}]`)) : cases;
  }
  return out;
}
