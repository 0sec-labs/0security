import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ToolContext, ToolResult } from "../types.js";
import type { AuditWorkerTree } from "../worker-tree.js";
import { resolveFolderPath } from "./folder-path.js";
import { buildStrReplaceMeta } from "./exec-helpers.js";

/**
 * str_replace — exact-string file edit (Claude text_editor `str_replace`
 * contract). More reliable than `apply_patch` for single edits: there are no
 * fragile context hunks to mismatch — matching preserves whitespace and
 * indentation, tolerates LF/CRLF for multiline blocks and, unless `replace_all` is
 * set, UNIQUELY. Refuses without a
 * `scopePath` and resolves the path through `resolveFolderPath` so the edit
 * can never escape the audit directory. Fail-soft — every error is a clear,
 * self-correctable message, never a thrown exception or a silent no-op.
 */
export function strReplace(args: Record<string, unknown>, ctx: ToolContext, workerTree: AuditWorkerTree): ToolResult {
  if (!ctx.scopePath) {
    return { success: false, output: null, error: "str_replace requires a folder" };
  }

  const rawPath = args.path;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return {
      success: false,
      output: null,
      error: "str_replace: `path` argument must be a non-empty string",
    };
  }
  if (typeof args.old_string !== "string") {
    return {
      success: false,
      output: null,
      error: "str_replace: `old_string` argument must be a string",
    };
  }
  if (typeof args.new_string !== "string") {
    return {
      success: false,
      output: null,
      error: "str_replace: `new_string` argument must be a string",
    };
  }
  const oldString = args.old_string;
  const newString = args.new_string;
  const replaceAll = args.replace_all === true;

  if (oldString.length === 0) {
    // An empty old_string creates a new file (or fills an empty one).
    let target: string;
    try {
      target = resolveFolderPath(ctx.scopePath, rawPath);
    } catch (err) {
      return { success: false, output: null, error: err instanceof Error ? err.message : String(err) };
    }
    if (existsSync(target) && readFileSync(target, "utf-8").length > 0) {
      return {
        success: false,
        output: null,
        error: `str_replace: ${rawPath} already exists and is not empty; give the exact old_string to replace, or use bash to overwrite it`,
      };
    }
    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, newString, "utf-8");
      workerTree.observeDirectWrite(ctx.scanId);
    } catch (err) {
      return { success: false, output: null, error: `str_replace: could not write ${rawPath}: ${err instanceof Error ? err.message : String(err)}` };
    }
    const lines = newString.split("\n");
    return {
      success: true,
      output: { path: rawPath, created: true },
      meta: { kind: "edit", path: rawPath, added: lines.length, removed: 0, diff: lines.map((l) => `+${l}`).join("\n") },
    };
  }
  if (oldString === newString) {
    return {
      success: false,
      output: null,
      error: "str_replace: `old_string` and `new_string` are identical; nothing to change",
    };
  }

  let abs: string;
  try {
    abs = resolveFolderPath(ctx.scopePath, rawPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, output: null, error: msg };
  }

  if (!existsSync(abs)) {
    return {
      success: false,
      output: null,
      error: `str_replace: file does not exist: ${rawPath}`,
    };
  }

  let original: string;
  try {
    original = readFileSync(abs, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, output: null, error: `str_replace: could not read ${rawPath}: ${msg}` };
  }

  // Find all non-overlapping occurrences. For single-line strings, exact
  // byte-for-byte matching is used. For multiline strings, line endings are
  // matched as LF or CRLF, including mixtures within a block. Unmatched
  // bytes are copied verbatim; replacement line endings follow the block.
  const matches: Array<{ start: number; end: number; replacement: string }> = [];

  if (!oldString.includes("\n")) {
    let pos = 0;
    while ((pos = original.indexOf(oldString, pos)) !== -1) {
      matches.push({ start: pos, end: pos + oldString.length, replacement: newString });
      pos += oldString.length;
    }
  } else {
    // Compare logical newlines, recording each removed CR at its logical
    // offset. Monotone cursors map matches back to untouched original bytes.
    const removedCrOffsets: number[] = [];
    const logicalOriginal = original.replace(/\r\n/g, (_ending, offset: number) => {
      removedCrOffsets.push(offset - removedCrOffsets.length);
      return "\n";
    });
    const logicalOld = oldString.replace(/\r\n/g, "\n");
    const crlfNew = newString.replace(/\r?\n/g, "\r\n");
    const lfNew = newString.replace(/\r?\n/g, "\n");
    const mixedExact = oldString.includes("\r\n") && oldString.replace(/\r\n/g, "").includes("\n");
    let removed = 0;
    let pos = 0;
    let hit: number;
    while ((hit = logicalOriginal.indexOf(logicalOld, pos)) !== -1) {
      while (removed < removedCrOffsets.length && removedCrOffsets[removed] < hit) removed++;
      const start = hit + removed;
      const logicalEnd = hit + logicalOld.length;
      while (removed < removedCrOffsets.length && removedCrOffsets[removed] < logicalEnd) removed++;
      const end = logicalEnd + removed;
      const matched = original.slice(start, end);
      // Preserve the prior literal replacement for an exact mixed-EOL block.
      // Otherwise the first matched newline sets the replacement's style.
      const replacement = mixedExact && matched === oldString
        ? newString
        : /\r?\n/.exec(matched)![0] === "\r\n" ? crlfNew : lfNew;
      matches.push({ start, end, replacement });
      pos = logicalEnd;
    }
  }

  const occurrences = matches.length;

  if (occurrences === 0) {
    return {
      success: false,
      output: null,
      error: `str_replace: old_string not found in ${rawPath}. It must match the file contents exactly, including whitespace and indentation.`,
    };
  }
  if (occurrences > 1 && !replaceAll) {
    return {
      success: false,
      output: null,
      error: `str_replace: old_string matches ${occurrences} locations in ${rawPath}; not unique. Add more surrounding context to make it unique, or set replace_all: true to replace every occurrence.`,
    };
  }

  // We only reach here when occurrences === 1, or replace_all is set. In both
  // cases replacing matches in a single forward pass avoids cascading substitutions
  // and preserves line endings outside the replaced regions.
  const replacements = replaceAll ? occurrences : 1;
  let updated: string;
  if (replaceAll) {
    updated = "";
    let lastIndex = 0;
    for (const m of matches) {
      updated += original.slice(lastIndex, m.start) + m.replacement;
      lastIndex = m.end;
    }
    updated += original.slice(lastIndex);
  } else {
    const m = matches[0];
    updated = original.slice(0, m.start) + m.replacement + original.slice(m.end);
  }

  try {
    writeFileSync(abs, updated, "utf-8");
    workerTree.observeDirectWrite(ctx.scanId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, output: null, error: `str_replace: could not write ${rawPath}: ${msg}` };
  }

  const editMeta = buildStrReplaceMeta(rawPath, oldString, newString, replacements);
  return {
    success: true,
    output: { path: rawPath, replacements },
    meta: editMeta,
  };
}
