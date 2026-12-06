// A CI template or the CI docs must not tell people to pull an image that is not published.
// The list lives in ci/published-images.json; pipe.yml is metadata that names where the release job publishes the Pipe.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const IMAGE_LINE = /^\s*(?:-\s*)?(?:pipe:\s*docker:\/\/|image:\s*)(ghcr\.io\/0sec-labs\/[a-z0-9][a-z0-9._-]*)(?=[:@\s]|$)/;

function templateFiles() {
  const files = [join(root, "docs/src/content/docs/ci.md")];
  const walk = (folder) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ya?ml|md|groovy)$/.test(name) || name === "Jenkinsfile") files.push(path);
    }
  };
  walk(join(root, "ci"));
  return files;
}

/** One problem per `pipe:` or `image:` line that names a ghcr.io/0sec-labs image that is not published. */
function badImageReferences(registry, sources) {
  const problems = [];
  for (const [rel, text] of sources) {
    if (registry.metadataOnly.includes(rel)) continue;
    text.split("\n").forEach((line, i) => {
      const image = line.match(IMAGE_LINE)?.[1];
      if (!image || registry.published.includes(image)) return;
      const why = registry.unpublished[image];
      problems.push(`${rel}:${i + 1}: ${image} ${why ? `is not published. ${why}` : "is not listed in ci/published-images.json"}`);
    });
  }
  return problems;
}

const registry = () => JSON.parse(readFileSync(join(root, "ci/published-images.json"), "utf8"));

test("no CI template or CI doc points a pipe: or image: line at an unpublished image", () => {
  const sources = templateFiles().map((file) => [relative(root, file), readFileSync(file, "utf8")]);
  assert.ok(sources.length > 5);
  assert.deepEqual(badImageReferences(registry(), sources), []);
});

test("the contract catches an unpublished image, an unknown image and ignores published and foreign ones", () => {
  const text = [
    "- pipe: docker://ghcr.io/0sec-labs/0security-pipe:0.48.0",
    "image: ghcr.io/0sec-labs/other:1",
    "image: ghcr.io/0sec-labs/0security:0.48.0",
    "image: node:22",
  ].join("\n");
  const problems = badImageReferences(registry(), [["ci/x.yml", text]]);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /ci\/x\.yml:1: ghcr\.io\/0sec-labs\/0security-pipe is not published/);
  assert.match(problems[1], /ci\/x\.yml:2: .* is not listed/);
  assert.deepEqual(badImageReferences(registry(), [["ci/bitbucket-pipe/pipe.yml", text]]), []);
});
