import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collect, nextLink, parseDependentsCounts, parseDependentsPackages, renderMarkdown, summariseCodeSearch } from "./adoption-metrics.mjs";

// Responses recorded from the real APIs on 2026-12-16, trimmed. No test here touches the network.
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures/adoption-metrics");
const fixture = (name) => readFileSync(join(FIXTURES, name), "utf8");
const npm = JSON.parse(fixture("npm.json"));
const PACKAGE_IDS = { action: "UGFja2FnZS03Mzc4MzgxOTI4" };

function response(status, body, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text, headers: { get: (k) => headers[k.toLowerCase()] ?? null } };
}

function fakeFetch(calls = []) {
  return async (url, init = {}) => {
    calls.push({ url, headers: init.headers ?? {} });
    const u = new URL(url);
    if (u.host === "api.github.com" && u.pathname === "/repos/0sec-labs/0security/releases") {
      if (u.searchParams.get("page") === "2") return response(200, fixture("releases-page-2.json"));
      return response(200, fixture("releases-page-1.json"), { link: '<https://api.github.com/repos/0sec-labs/0security/releases?per_page=100&page=2>; rel="next", <https://api.github.com/repos/0sec-labs/0security/releases?per_page=100&page=2>; rel="last"' });
    }
    if (u.host === "api.npmjs.org") {
      const key = decodeURIComponent(u.pathname.replace("/downloads/point/", ""));
      const hit = npm[key];
      return hit ? response(hit.status, hit.body) : response(404, { error: `package ${key} not found` });
    }
    if (u.host === "api.github.com" && u.pathname === "/search/code") return response(200, fixture("code-search.json"));
    if (u.host === "github.com" && u.pathname === "/0sec-labs/0security/network/dependents") {
      const id = u.searchParams.get("package_id");
      return response(200, id === PACKAGE_IDS.action ? fixture("dependents-action.html") : fixture("dependents.html"));
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

const NOW = new Date("2026-12-16T12:00:00Z");

test("nextLink follows rel=next only", () => {
  assert.equal(nextLink('<https://x/?page=2>; rel="next", <https://x/?page=5>; rel="last"'), "https://x/?page=2");
  assert.equal(nextLink('<https://x/?page=1>; rel="prev"'), null);
  assert.equal(nextLink(null), null);
});

test("collects all three metrics from recorded responses", async () => {
  const calls = [];
  const result = await collect({ fetchImpl: fakeFetch(calls), token: "t0k", now: NOW });
  assert.equal(result.measuredAt, "2026-12-16T12:00:00.000Z");
  assert.equal(result.authenticated, true);

  // Releases: two pages, the draft is dropped.
  assert.equal(result.releases.releases, 3);
  assert.deepEqual(result.releases.perRelease.map((r) => r.tag), ["v0.49.0", "v0.48.1", "v0.48.0"]);
  const v049 = result.releases.perRelease[0];
  assert.equal(v049.downloads, v049.assets.reduce((s, a) => s + a.downloads, 0));
  assert.equal(result.releases.totalDownloads, result.releases.perRelease.reduce((s, r) => s + r.downloads, 0));
  assert.equal(result.releases.checksumsDownloads, 502 + 392 + 227);
  assert.ok(result.releases.binaryDownloads > 0 && result.releases.binaryDownloads < result.releases.totalDownloads);

  // npm: unpublished names are reported as such, not as zero downloads.
  const byName = Object.fromEntries(result.npm.packages.map((p) => [p.name, p]));
  assert.equal(byName["0security"].published, false);
  assert.equal(byName["0security"].lastWeek, null);
  assert.equal(byName["0sec-cli"].lastWeek, 296);
  assert.equal(byName["0sec-cli"].lastMonth, 1369);
  assert.equal(result.npm.totalLastWeek, 296 + 18);
  assert.equal(result.npm.totalLastMonth, 1369 + 77);

  // Action: the repository's own workflows are not counted as adoption.
  const cs = result.action.codeSearch;
  assert.equal(cs.totalMatches, 12);
  assert.equal(cs.externalRepositories, 2);
  assert.ok(!cs.external.includes("0sec-labs/0security"));
  assert.equal(result.action.dependents.actionRepositories, 1);
  assert.equal(result.action.dependents.packages.length, 4);

  // The token goes to api.github.com only.
  for (const call of calls) {
    const host = new URL(call.url).host;
    if (host !== "api.github.com") assert.equal(call.headers.authorization, undefined, `token leaked to ${host}`);
  }
  assert.ok(calls.some((c) => c.url.includes("/search/code") && c.headers.authorization === "Bearer t0k"));
});

test("without a token code search is skipped with a note and nothing else breaks", async () => {
  const calls = [];
  const result = await collect({ fetchImpl: fakeFetch(calls), token: "", now: NOW });
  assert.equal(result.action.codeSearch.skipped, true);
  assert.match(result.action.codeSearch.note, /GITHUB_TOKEN/);
  assert.ok(!calls.some((c) => c.url.includes("/search/code")));
  assert.equal(result.releases.releases, 3);
  const md = renderMarkdown(result);
  assert.match(md, /skipped \(no token\)/);
  assert.match(md, /Note: GitHub code search needs a token/);
});

test("one failing source is recorded and the others still report", async () => {
  const base = fakeFetch();
  const fetchImpl = async (url, init) => (new URL(url).host === "github.com" ? response(503, "unavailable") : base(url, init));
  const result = await collect({ fetchImpl, token: "t", now: NOW });
  assert.match(result.action.dependents.error, /503/);
  assert.equal(result.npm.totalLastWeek, 314);
  assert.match(renderMarkdown(result), /dependents \(dependency graph\) \| error: dependents page returned 503/);
});

test("markdown table carries the headline numbers", async () => {
  const md = renderMarkdown(await collect({ fetchImpl: fakeFetch(), token: "t", now: NOW }));
  assert.match(md, /^Measured 2026-12-16T12:00:00.000Z for 0sec-labs\/0security \(authenticated\)\./);
  assert.match(md, /\| npm downloads, last week \(all names\) \| 314 \|/);
  assert.match(md, /\| `0security` \| not published \| not published \|/);
  assert.match(md, /\| Action: dependent repositories \(dependency graph\) \| 1 \|/);
  assert.match(md, /2 \(12 matching files in total\)/);
  assert.match(md, /\| v0\.49\.0 \| 2026-12-09 \|/);
});

test("dependents parsers read the recorded page and refuse an unknown layout", () => {
  assert.deepEqual(parseDependentsPackages(fixture("dependents.html")).map((p) => p.name), ["0sec-cli", "0sec-labs/0security", "@0sec/zero", "github.com/0sec-labs/pwnkit"]);
  assert.deepEqual(parseDependentsCounts(fixture("dependents-action.html")), { repositories: 1, packages: 0 });
  assert.equal(parseDependentsCounts("<html>redesigned</html>"), null);
});

test("code search summary is case-insensitive about the own repository", () => {
  const s = summariseCodeSearch({ total_count: 2, items: [{ repository: { full_name: "0SEC-LABS/0security" } }, { repository: { full_name: "a/b" } }] }, "0sec-labs/0security");
  assert.deepEqual(s.external, ["a/b"]);
});
