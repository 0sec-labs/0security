/** Case 4 — Path traversal / parser differential. */
export type PathToken = "p_safe" | "p_escape" | "p_other";

/**
 * Map abstract SMT tokens onto concrete path strings used by the real checker.
 * Vulnerable checker looks at the raw string; patched looks at normalized.
 */
export const PATH_MAP: Record<PathToken, { raw: string; normalized: string }> = {
  p_safe: { raw: "/safe/readme.txt", normalized: "/safe/readme.txt" },
  // Raw looks under /safe/ but normalizes outside via ..
  p_escape: { raw: "/safe/../secret/key", normalized: "/secret/key" },
  p_other: { raw: "/other/x", normalized: "/other/x" },
};

export function normalizePath(raw: string): string {
  const parts: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return "/" + parts.join("/");
}

/** Vulnerable: prefix check on raw path. */
export function allowReadVulnerable(raw: string): boolean {
  return raw.startsWith("/safe/");
}

/** Patched: prefix check on normalized path. */
export function allowReadPatched(raw: string): boolean {
  return normalizePath(raw).startsWith("/safe/");
}

export function tokenFromSmt(value: string | number | boolean): PathToken {
  const s = String(value);
  if (s === "p_safe" || s === "p_escape" || s === "p_other") return s;
  // Z3 sometimes prints constructor names differently
  if (/safe/i.test(s)) return "p_safe";
  if (/escape/i.test(s)) return "p_escape";
  return "p_other";
}

/** Abstract class of a concrete path, as the SMT model's Path enum sees it. */
export function pathClass(path: string): PathToken {
  if (path.startsWith("/safe/")) return "p_safe";
  if (path.startsWith("/other/")) return "p_other";
  return "p_escape";
}

/** Concrete candidate paths the replay may use to realize an abstract witness. */
const CANDIDATES = [
  "/safe/readme.txt",
  "/other/x",
  "/secret/key",
  "/safe/../secret/key",
  "/safe/../other/x",
  "/other/../safe/readme.txt",
];

/**
 * A concrete raw path whose raw form has class `rawToken` and whose normalized form has
 * class `normalizedToken`, or undefined when no candidate has both.
 */
export function concretePathFor(rawToken: string, normalizedToken: string): string | undefined {
  const known = (t: string): t is PathToken => t === "p_safe" || t === "p_escape" || t === "p_other";
  if (!known(rawToken) || !known(normalizedToken)) return undefined;
  const raw = rawToken;
  const norm = normalizedToken;
  return CANDIDATES.find((p) => pathClass(p) === raw && pathClass(normalizePath(p)) === norm);
}
