/**
 * Framework detection for a scan prompt, without a model and without running anything.
 *
 * `detectFrameworks` looks at the manifests and file names of a folder (package.json, requirements.txt, pyproject.toml,
 * Pipfile, composer.json, supabase/config.toml, wp-content markers) and returns the frameworks it recognises, each with a
 * few lines of threat highlights taken from the matching framework skill. Everything the result carries (ids, names,
 * highlights) comes from the fixed table below; text from the repository only decides which rows are picked and is never
 * copied. The skill `triggers` in skills/frameworks/*.yaml are reused as a second signal: they run over the manifest
 * text and the file names, and a skill needs two distinct trigger hits there (the threshold `matchTriggers` uses).
 */
import { lstatSync, openSync, closeSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { loadSkillRegistry, matchTriggers } from "../agent/skills/index.js";
import { SKIP_DIRS } from "./index.js";

export interface DetectedFramework {
  /** The framework skill the highlights come from (an id in skills/frameworks). */
  skillId: string;
  name: string;
  /** A few short lines. */
  highlights: readonly string[];
}

interface FrameworkRule {
  skillId: string;
  name: string;
  highlights: readonly string[];
  /** Exact package names in package.json, composer.json or a Python manifest. */
  packages: readonly string[];
  /** Name prefixes (npm scopes, composer vendors). */
  packagePrefixes?: readonly string[];
  /** A path is a marker when it equals this or ends with "/" + this. */
  markerFiles?: readonly string[];
  /** A path is a marker when it has this directory segment. */
  markerDirs?: readonly string[];
}

const RULES: readonly FrameworkRule[] = [
  {
    skillId: "nextjs-appsec", name: "Next.js", packages: ["next"], markerFiles: ["next.config.js", "next.config.mjs", "next.config.ts"],
    highlights: [
      "A \"use server\" Server Action is a public POST endpoint; auth on the page that renders the form does not protect it.",
      "Server Actions and route handlers that take an id from their arguments need an ownership check (IDOR).",
      "Spreading formData or a body into an ORM update allows mass assignment (role, isAdmin).",
      "middleware matcher gaps and path-normalisation tricks leave routes open; downstream handlers must re-check.",
    ],
  },
  {
    skillId: "supabase-appsec", name: "Supabase", packages: ["supabase", "supabase-py", "vecs", "gotrue", "postgrest"], packagePrefixes: ["@supabase/"], markerFiles: ["supabase/config.toml"],
    highlights: [
      "A table without row level security that is granted to anon or authenticated is open to anyone holding the public anon key.",
      "USING (true) or WITH CHECK (true) policies re-open a table; check tenant isolation in every policy.",
      "The service_role key bypasses RLS; it must never reach client code or a NEXT_PUBLIC_/VITE_ variable.",
      "SECURITY DEFINER functions and storage bucket policies need the same authorization checks.",
    ],
  },
  {
    skillId: "wordpress-deep", name: "WordPress", packages: ["johnpbloch/wordpress", "johnpbloch/wordpress-core", "roots/wordpress", "roots/bedrock"], packagePrefixes: ["wpackagist-plugin/", "wpackagist-theme/"], markerFiles: ["wp-config.php", "wp-config-sample.php"], markerDirs: ["wp-content", "wp-includes"],
    highlights: [
      "Plugin AJAX handlers (wp_ajax_nopriv_*) are reachable without login; check nonce and capability checks.",
      "Queries must go through $wpdb->prepare; plugin SQL injection is the most common bug.",
      "File uploads and file parameters (include, readfile) allow unrestricted upload and path traversal to wp-config.php.",
    ],
  },
  {
    skillId: "python-web-appsec", name: "Django / Flask", packages: ["django", "flask", "djangorestframework", "flask-sqlalchemy", "flask-restful"], markerFiles: ["manage.py"],
    highlights: [
      "SQL injection returns where the ORM is bypassed: .raw(), .extra(), RawSQL, cursor.execute with f-strings, text() concatenation.",
      "render_template_string with user input is server-side template injection.",
      "Serializers or forms with fields = '__all__' and Model(**request.POST) allow mass assignment of is_staff and similar.",
      "Views that load objects by id without an ownership check are IDOR; csrf_exempt needs a reason.",
    ],
  },
  {
    skillId: "graphql-introspection", name: "GraphQL", packages: ["graphql", "apollo-server", "apollo-server-express", "graphql-yoga", "type-graphql", "graphene", "graphene-django", "strawberry-graphql", "ariadne", "webonyx/graphql-php"], packagePrefixes: ["@apollo/server", "@graphql-tools/", "@nestjs/graphql", "@pothos/"], markerFiles: ["schema.graphql"],
    highlights: [
      "Object-level authorization is often missing in resolvers: check every argument id against the caller.",
      "Batched queries and aliases can bypass per-request auth and rate limits.",
      "Introspection left on in production exposes the schema; deep or cyclic queries need depth and cost limits.",
    ],
  },
];

const MAX_ENTRIES = 6000;
const MAX_DEPTH = 5;
const MAX_MANIFESTS = 40;
const MAX_MANIFEST_BYTES = 256 * 1024;
const PY_MANIFEST = /^(requirements[\w.-]*\.txt|Pipfile|pyproject\.toml|setup\.py|setup\.cfg)$/;

function readCapped(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(MAX_MANIFEST_BYTES);
    const read = readSync(fd, buffer, 0, MAX_MANIFEST_BYTES, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally { closeSync(fd); }
}

/** Package names a manifest declares. A manifest that does not parse gives no names; nothing here throws. */
function packageNames(file: string, text: string): string[] {
  const base = file.split("/").pop()!;
  if (base === "package.json" || base === "composer.json") {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      const keys = base === "package.json" ? ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] : ["require", "require-dev"];
      return keys.flatMap(key => (json[key] && typeof json[key] === "object" ? Object.keys(json[key] as object) : []));
    } catch { return []; }
  }
  if (PY_MANIFEST.test(base)) {
    const names = new Set<string>();
    const add = (name: string) => names.add(name.toLowerCase().replace(/_/g, "-"));
    // A requirement line or Pipfile/TOML key at the start of a line, and any quoted requirement string.
    for (const match of text.matchAll(/^\s*["']?([A-Za-z][A-Za-z0-9_.-]*)\s*(?:\[[^\]]*\])?\s*(?:[=<>!~;"',]|$)/gm)) add(match[1]!);
    for (const match of text.matchAll(/["']([A-Za-z][A-Za-z0-9_.-]*)\s*(?:\[[^\]]*\])?\s*(?:[=<>!~;][^"']*)?["']/g)) add(match[1]!);
    return [...names];
  }
  return [];
}

/** Relative paths (forward slashes; directories end in "/") and the manifests among them, skipping the inventory's skipped directories. */
function surveyFolder(folder: string): { paths: string[]; manifests: Array<{ path: string; text: string }> } {
  const paths: string[] = [];
  const manifests: Array<{ path: string; text: string }> = [];
  const walk = (dir: string, rel: string, depth: number): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (paths.length >= MAX_ENTRIES) return;
      if (entry.isSymbolicLink()) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        paths.push(`${path}/`);
        if (depth < MAX_DEPTH) walk(join(dir, entry.name), path, depth + 1);
      } else if (entry.isFile()) {
        paths.push(path);
        const isManifest = entry.name === "package.json" || entry.name === "composer.json" || PY_MANIFEST.test(entry.name);
        if (isManifest && manifests.length < MAX_MANIFESTS) {
          try { if (lstatSync(join(dir, entry.name)).size > 0) manifests.push({ path, text: readCapped(join(dir, entry.name)) }); } catch { /* unreadable: skip */ }
        }
      }
    }
  };
  walk(folder, "", 0);
  return { paths, manifests };
}

/** Frameworks the folder uses, in table order. Empty when none is recognised or the folder cannot be read. */
export function detectFrameworks(folder: string): DetectedFramework[] {
  let survey: ReturnType<typeof surveyFolder>;
  try { survey = surveyFolder(folder); } catch { return []; }
  const { paths, manifests } = survey;
  const names = new Set<string>();
  for (const manifest of manifests) for (const name of packageNames(manifest.path, manifest.text)) names.add(name.toLowerCase());

  // Second signal: the skills' own trigger patterns over the manifests and file names (two distinct hits, as matchTriggers requires).
  let triggered = new Set<string>();
  try {
    const skills = [...loadSkillRegistry().values()].filter(skill => RULES.some(rule => rule.skillId === skill.id));
    triggered = matchTriggers([...paths, ...manifests.map(manifest => manifest.text)], skills);
  } catch { /* the registry is optional here */ }

  const found: DetectedFramework[] = [];
  for (const rule of RULES) {
    const byPackage = rule.packages.some(name => names.has(name)) || (rule.packagePrefixes ?? []).some(prefix => [...names].some(name => name.startsWith(prefix)));
    const byFile = (rule.markerFiles ?? []).some(marker => paths.some(path => path === marker || path.endsWith(`/${marker}`)));
    const byDir = (rule.markerDirs ?? []).some(dir => paths.some(path => path === `${dir}/` || path.startsWith(`${dir}/`) || path.includes(`/${dir}/`)));
    if (byPackage || byFile || byDir || triggered.has(rule.skillId)) found.push({ skillId: rule.skillId, name: rule.name, highlights: rule.highlights });
  }
  return found;
}
