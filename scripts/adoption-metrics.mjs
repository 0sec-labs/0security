#!/usr/bin/env node
// Adoption metrics for the red-team gate (#1135). Three numbers, as decided on 2026-12-16:
//   1. GitHub release downloads: download_count of every asset of every published release.
//   2. npm downloads: last-week and last-month counts for each published package name.
//   3. GitHub Action usage: code search for `uses: 0sec-labs/0security` (needs a token) and the
//      dependents count from the repository's dependency graph page.
//
//   node scripts/adoption-metrics.mjs [--repo 0sec-labs/0security] [--json out.json] [--md out.md]
//
// No dependencies. Public, unauthenticated APIs; GITHUB_TOKEN is used when set (higher rate limit,
// and required for code search). Every source fails on its own: a failed source is recorded with
// its error and the others still report. Release counts are cumulative since each release was
// published; npm counts are rolling windows ending the day before the run.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULT_REPO = "0sec-labs/0security";

// Published names, from scripts/npm-pack.mjs (MAIN_PACKAGE, ALIAS_PACKAGE, the platform packages)
// plus the earlier name still listed on the repository's dependents page.
export const NPM_PACKAGES = [
  { name: "0security", role: "main package (launcher, API, matchers)" },
  { name: "@0security/cli-linux-x64", role: "platform binary" },
  { name: "@0security/cli-linux-arm64", role: "platform binary" },
  { name: "@0security/cli-darwin-arm64", role: "platform binary" },
  { name: "@0security/cli-win32-x64", role: "platform binary" },
  { name: "0sec-cli", role: "old name, forwards to 0security" },
  { name: "@0sec/zero", role: "earlier name, no longer published" },
];

const USER_AGENT = "0security-adoption-metrics";

function githubHeaders(token) {
  const headers = { accept: "application/vnd.github+json", "user-agent": USER_AGENT, "x-github-api-version": "2022-11-28" };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function getJson(fetchImpl, url, headers) {
  const res = await fetchImpl(url, { headers });
  const body = await res.text();
  let json = null;
  try { json = JSON.parse(body); } catch { /* not JSON */ }
  return { ok: res.ok, status: res.status, json, link: res.headers?.get?.("link") ?? null };
}

/** The `rel="next"` URL of a GitHub Link header, or null. */
export function nextLink(link) {
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (m) return m[1];
  }
  return null;
}

/** Per-release and total asset downloads. Drafts are skipped; prereleases are kept and flagged. */
export function summariseReleases(releases) {
  const rows = releases
    .filter((r) => !r.draft)
    .map((r) => {
      const assets = (r.assets ?? []).map((a) => ({ name: a.name, downloads: a.download_count ?? 0 }));
      return {
        tag: r.tag_name,
        published: r.published_at,
        prerelease: Boolean(r.prerelease),
        downloads: assets.reduce((sum, a) => sum + a.downloads, 0),
        assets,
      };
    });
  const byAsset = (pattern) => rows.reduce((sum, r) => sum + r.assets.filter((a) => pattern.test(a.name)).reduce((s, a) => s + a.downloads, 0), 0);
  return {
    releases: rows.length,
    totalDownloads: rows.reduce((sum, r) => sum + r.downloads, 0),
    // checksums.txt is fetched once per verified install (install script, Action, npm-pack), so it is the
    // closest single proxy for installs; binaries count each platform download.
    checksumsDownloads: byAsset(/^checksums\.txt$/),
    binaryDownloads: byAsset(/^(0|0sec|0security|foxguard)-(linux|darwin|windows)-[a-z0-9]+(\.exe)?$/),
    perRelease: rows,
  };
}

export async function releaseDownloads({ fetchImpl, repo, token }) {
  const releases = [];
  let url = `https://api.github.com/repos/${repo}/releases?per_page=100`;
  while (url) {
    const res = await getJson(fetchImpl, url, githubHeaders(token));
    if (!res.ok || !Array.isArray(res.json)) throw new Error(`GitHub releases API returned ${res.status}${res.json?.message ? `: ${res.json.message}` : ""}`);
    releases.push(...res.json);
    url = nextLink(res.link);
  }
  return summariseReleases(releases);
}

async function npmPoint(fetchImpl, period, name) {
  const res = await getJson(fetchImpl, `https://api.npmjs.org/downloads/point/${period}/${name}`, { "user-agent": USER_AGENT });
  if (res.status === 404) return { published: false };
  if (!res.ok || typeof res.json?.downloads !== "number") throw new Error(`npm downloads API returned ${res.status} for ${name}`);
  return { published: true, downloads: res.json.downloads, start: res.json.start, end: res.json.end };
}

export async function npmDownloads({ fetchImpl, packages = NPM_PACKAGES }) {
  const rows = [];
  for (const pkg of packages) {
    try {
      const week = await npmPoint(fetchImpl, "last-week", pkg.name);
      if (!week.published) { rows.push({ ...pkg, published: false, lastWeek: null, lastMonth: null }); continue; }
      const month = await npmPoint(fetchImpl, "last-month", pkg.name);
      rows.push({ ...pkg, published: true, lastWeek: week.downloads, lastMonth: month.downloads ?? null, weekRange: `${week.start}..${week.end}`, monthRange: month.published ? `${month.start}..${month.end}` : null });
    } catch (error) {
      rows.push({ ...pkg, error: error.message });
    }
  }
  const sum = (key) => rows.reduce((total, r) => total + (typeof r[key] === "number" ? r[key] : 0), 0);
  return { packages: rows, totalLastWeek: sum("lastWeek"), totalLastMonth: sum("lastMonth") };
}

/** Workflow files outside the repository itself that reference the Action, from a code search result. */
export function summariseCodeSearch(json, repo) {
  const items = json.items ?? [];
  const repos = [...new Set(items.map((i) => i.repository?.full_name).filter(Boolean))].sort();
  const external = repos.filter((r) => r.toLowerCase() !== repo.toLowerCase());
  return { totalMatches: json.total_count ?? items.length, incompleteResults: Boolean(json.incomplete_results), repositories: repos.length, externalRepositories: external.length, external };
}

export async function actionCodeSearch({ fetchImpl, repo, token }) {
  if (!token) return { skipped: true, note: "GitHub code search needs a token; set GITHUB_TOKEN to count workflow files that use the Action." };
  const q = encodeURIComponent(`"uses: ${repo}"`);
  const res = await getJson(fetchImpl, `https://api.github.com/search/code?q=${q}&per_page=100`, githubHeaders(token));
  if (!res.ok || !res.json) throw new Error(`GitHub code search returned ${res.status}${res.json?.message ? `: ${res.json.message}` : ""}`);
  return { query: `"uses: ${repo}"`, ...summariseCodeSearch(res.json, repo) };
}

const decode = (s) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

/** The package selector of a dependents page: [{ id, name }]. */
export function parseDependentsPackages(html) {
  const out = [];
  const re = /href="[^"]*\/network\/dependents\?package_id=([A-Za-z0-9=_-]+)"[\s\S]*?<span class="select-menu-item-text">\s*([^<]+?)\s*<\/span>/g;
  for (const m of html.matchAll(re)) out.push({ id: m[1], name: decode(m[2]) });
  return out;
}

/** The Repositories and Packages counts of a dependents page, or null when the page has no counts. */
export function parseDependentsCounts(html) {
  const count = (type, label) => {
    const m = html.match(new RegExp(`dependent_type=${type}[^"]*">(?:\\s*<svg[\\s\\S]*?<\\/svg>)?\\s*([0-9,]+)\\s*${label}\\b`));
    return m ? Number(m[1].replace(/,/g, "")) : null;
  };
  const repositories = count("REPOSITORY", "Repositories");
  const packages = count("PACKAGE", "Packages");
  return repositories === null && packages === null ? null : { repositories, packages };
}

/**
 * Dependents from the dependency graph page (HTML; GitHub has no API for it). Best effort: the page
 * layout can change, in which case this source reports an error rather than a wrong number.
 */
export async function dependents({ fetchImpl, repo }) {
  const base = `https://github.com/${repo}/network/dependents`;
  const headers = { "user-agent": USER_AGENT, accept: "text/html" };
  const first = await fetchImpl(base, { headers });
  if (!first.ok) throw new Error(`dependents page returned ${first.status}`);
  const html = await first.text();
  const packages = parseDependentsPackages(html);
  if (packages.length === 0) throw new Error("dependents page has no package list (layout changed or graph disabled)");
  const rows = [];
  for (const pkg of packages) {
    const res = await fetchImpl(`${base}?package_id=${encodeURIComponent(pkg.id)}`, { headers });
    const counts = res.ok ? parseDependentsCounts(await res.text()) : null;
    rows.push({ package: pkg.name, ...(counts ?? { error: res.ok ? "no counts on the page" : `HTTP ${res.status}` }) });
  }
  const action = rows.find((r) => r.package.toLowerCase() === repo.toLowerCase()) ?? null;
  return { source: base, packages: rows, actionRepositories: action?.repositories ?? null };
}

async function guarded(fn) {
  try { return await fn(); } catch (error) { return { error: error.message }; }
}

export async function collect({ fetchImpl = globalThis.fetch, repo = DEFAULT_REPO, token = process.env.GITHUB_TOKEN || "", now = new Date() } = {}) {
  const [releases, npm, codeSearch, deps] = [
    await guarded(() => releaseDownloads({ fetchImpl, repo, token })),
    await guarded(() => npmDownloads({ fetchImpl })),
    await guarded(() => actionCodeSearch({ fetchImpl, repo, token })),
    await guarded(() => dependents({ fetchImpl, repo })),
  ];
  return { measuredAt: now.toISOString(), repo, authenticated: Boolean(token), releases, npm, action: { codeSearch, dependents: deps } };
}

const n = (v) => (typeof v === "number" ? v.toLocaleString("en-US") : "n/a");

export function renderMarkdown(result, { topReleases = 10 } = {}) {
  const lines = [`Measured ${result.measuredAt} for ${result.repo}${result.authenticated ? " (authenticated)" : " (unauthenticated)"}.`, ""];
  const { releases, npm, action } = result;

  lines.push("| Metric | Value |", "| --- | --- |");
  if (releases.error) lines.push(`| GitHub release downloads | error: ${releases.error} |`);
  else {
    lines.push(`| GitHub release downloads, all assets (${releases.releases} releases, cumulative) | ${n(releases.totalDownloads)} |`);
    lines.push(`| GitHub release downloads, binaries only | ${n(releases.binaryDownloads)} |`);
    lines.push(`| GitHub release downloads, checksums.txt (install proxy) | ${n(releases.checksumsDownloads)} |`);
  }
  if (npm.error) lines.push(`| npm downloads | error: ${npm.error} |`);
  else {
    lines.push(`| npm downloads, last week (all names) | ${n(npm.totalLastWeek)} |`);
    lines.push(`| npm downloads, last month (all names) | ${n(npm.totalLastMonth)} |`);
  }
  const cs = action.codeSearch;
  if (cs.error) lines.push(`| Action: workflow files found by code search | error: ${cs.error} |`);
  else if (cs.skipped) lines.push("| Action: workflow files found by code search | skipped (no token) |");
  else lines.push(`| Action: repositories referencing it in code search, outside ${result.repo} | ${n(cs.externalRepositories)} (${n(cs.totalMatches)} matching files in total) |`);
  const dep = action.dependents;
  if (dep.error) lines.push(`| Action: dependents (dependency graph) | error: ${dep.error} |`);
  else lines.push(`| Action: dependent repositories (dependency graph) | ${n(dep.actionRepositories)} |`);

  if (!npm.error) {
    lines.push("", "| npm package | Last week | Last month |", "| --- | --- | --- |");
    for (const p of npm.packages) {
      if (p.error) lines.push(`| \`${p.name}\` | error: ${p.error} | |`);
      else if (!p.published) lines.push(`| \`${p.name}\` | not published | not published |`);
      else lines.push(`| \`${p.name}\` | ${n(p.lastWeek)} | ${n(p.lastMonth)} |`);
    }
  }
  if (!releases.error && releases.perRelease.length) {
    lines.push("", `| Release (latest ${Math.min(topReleases, releases.perRelease.length)}) | Published | Downloads |`, "| --- | --- | --- |");
    for (const r of releases.perRelease.slice(0, topReleases)) lines.push(`| ${r.tag}${r.prerelease ? " (pre)" : ""} | ${(r.published ?? "").slice(0, 10)} | ${n(r.downloads)} |`);
  }
  if (!dep.error && dep.packages.length) {
    lines.push("", "| Dependency graph package | Dependent repositories | Dependent packages |", "| --- | --- | --- |");
    for (const p of dep.packages) lines.push(`| ${p.package} | ${p.error ? `error: ${p.error}` : n(p.repositories)} | ${p.error ? "" : n(p.packages)} |`);
  }
  if (cs.skipped) lines.push("", `Note: ${cs.note}`);
  if (!cs.skipped && !cs.error && cs.external.length) lines.push("", `Repositories found by code search: ${cs.external.join(", ")}.`);
  return `${lines.join("\n")}\n`;
}

function parseArgs(argv) {
  const args = { repo: DEFAULT_REPO, json: null, md: null };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--repo") args.repo = argv[++i];
    else if (flag === "--json") args.json = argv[++i];
    else if (flag === "--md") args.md = argv[++i];
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  return args;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: node scripts/adoption-metrics.mjs [--repo owner/name] [--json out.json] [--md out.md]");
    process.exit(0);
  }
  const result = await collect({ repo: args.repo });
  const md = renderMarkdown(result);
  if (args.json) writeFileSync(args.json, `${JSON.stringify(result, null, 2)}\n`);
  if (args.md) writeFileSync(args.md, md);
  process.stdout.write(md);
  // Fail only when no source worked at all, so a weekly run still uploads partial numbers.
  const failed = [result.releases, result.npm, result.action.codeSearch, result.action.dependents].filter((s) => s.error).length;
  if (failed === 4) process.exit(1);
}
