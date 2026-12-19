import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { checkWorkflows } from "./check-workflow-triggers.mjs";

const repo = new URL("..", import.meta.url);
const real = Object.fromEntries(["main", "release", "docker-publish"].map((n) => [`${n}.yml`, readFileSync(new URL(`.github/workflows/${n}.yml`, repo), "utf8")]));

const good = {
  ...real,
  "windows.yml": "on:\n  push:\n    paths:\n      - a\n  workflow_dispatch:\n",
  "deps.yml": "on:\n  push:\n    branches: [main]\n    paths:\n      - a\n",
};

test("the intended trigger layout passes", () => assert.deepEqual(checkWorkflows(good), []));
test("an unfiltered every-branch push is rejected", () => {
  assert.equal(checkWorkflows({ ...good, "w.yml": 'on:\n  push:\n    branches: ["**"]\n' }).length, 1);
  assert.equal(checkWorkflows({ ...good, "w.yml": "on:\n  push:\n" }).length, 1);
});
test("a tag-only push is fine", () => assert.deepEqual(checkWorkflows({ ...good, "w.yml": 'on:\n  push:\n    tags: ["v*"]\n' }), []));
test("docker publish must not follow plain main", () => {
  const onMain = good["docker-publish.yml"].replace('branches: ["v*"]', "branches: [main]");
  assert.ok(checkWorkflows({ ...good, "docker-publish.yml": onMain }).some((e) => /limited to v\* release tags/.test(e)));
  const pushy = good["docker-publish.yml"].replace("on:\n", "on:\n  push:\n    branches: [main]\n    paths: [a]\n");
  assert.ok(checkWorkflows({ ...good, "docker-publish.yml": pushy }).some((e) => /must not trigger on push/.test(e)));
});
test("release and main keep their tag triggers", () => {
  const noTag = good["release.yml"].replace('tags: ["v*"]', "tags: []");
  assert.ok(checkWorkflows({ ...good, "release.yml": noTag }).some((e) => /release\.yml: push tags/.test(e)));
  const mainNoTag = good["main.yml"].replace('tags: ["v*"]', "tags: []");
  assert.ok(checkWorkflows({ ...good, "main.yml": mainNoTag }).some((e) => /main\.yml: push tags/.test(e)));
});

// The shipped workflows are the fixture for the release-gate and image-name guards.
test("the shipped workflows pass every guard", () => assert.deepEqual(checkWorkflows(real), []));
test("release.yml cannot lose its Main gate", () => {
  const noGate = real["release.yml"].replace(/^  main-gate:/m, "  main-gate-renamed:");
  assert.ok(checkWorkflows({ ...real, "release.yml": noGate }).some((e) => /main-gate/.test(e)));
  const unneeded = real["release.yml"].replace("needs: [build, main-gate]", "needs: build");
  assert.ok(checkWorkflows({ ...real, "release.yml": unneeded }).some((e) => /must need both/.test(e)));
  const wrongRun = real["release.yml"].replace("--commit \"$sha\"", "");
  assert.ok(checkWorkflows({ ...real, "release.yml": wrongRun }).some((e) => /main-gate must look up/.test(e)));
  const soft = real["release.yml"].replace("  main-gate:\n", "  main-gate:\n    continue-on-error: true\n");
  assert.ok(checkWorkflows({ ...real, "release.yml": soft }).some((e) => /continue on error/.test(e)));
});
test("a workflow cannot push another image name or an unpinned action", () => {
  const other = { ...real, "x.yml": "on:\n  workflow_dispatch:\njobs:\n  a:\n    steps:\n      - run: docker push ghcr.io/acme/0\n" };
  assert.ok(checkWorkflows(other).some((e) => /not ghcr\.io\/<owner>\/0security/.test(e)));
  const unpinned = { ...real, "x.yml": "on:\n  workflow_dispatch:\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v6\n" };
  assert.ok(checkWorkflows(unpinned).some((e) => /pinned by a full commit SHA/.test(e)));
  const pushes = { ...real, "main.yml": real["main.yml"] + "\n        with:\n          push: true\n" };
  assert.ok(checkWorkflows(pushes).some((e) => /only docker-publish\.yml may push/.test(e)));
  const refusal = real["docker-publish.yml"].replace("Refuse any tag outside", "Allow any tag outside");
  assert.ok(checkWorkflows({ ...real, "docker-publish.yml": refusal }).some((e) => /refusal guard/.test(e)));
});

test("release.yml may not publish another image", () => {
  const extra = real["release.yml"] + "\n      IMAGE: ghcr.io/0sec-labs/0security-pipe\n";
  assert.ok(checkWorkflows({ ...real, "release.yml": extra }).some((e) => e.includes("image ghcr.io/0sec-labs/0security-pipe")));
});

test("the image must stay multi-platform, with the post-publish manifest check", () => {
  const amd64Only = real["docker-publish.yml"].replaceAll("linux/arm64", "linux/other");
  assert.ok(checkWorkflows({ ...real, "docker-publish.yml": amd64Only }).some((e) => /linux\/amd64 and linux\/arm64/.test(e)));
  const unchecked = real["docker-publish.yml"].replace("Verify the staged manifest lists", "Skipped");
  assert.ok(checkWorkflows({ ...real, "docker-publish.yml": unchecked }).some((e) => /lists both platforms is missing/.test(e)));
});
test("moving tags cannot be pushed before the platform check, and release tags get their own concurrency group", () => {
  const w = real["docker-publish.yml"];
  const swapped = w.replace("Promote moving and version tags", "Verify the staged manifest lists").replace("Verify the staged manifest lists linux/amd64", "Promote moving and version tags linux/amd64");
  assert.ok(checkWorkflows({ ...real, "docker-publish.yml": swapped }).length > 0);
  const early = w.replace("docker buildx imagetools create -t", "docker buildx imagetools create -t \"x\" ; docker buildx imagetools create -t");
  assert.ok(checkWorkflows({ ...real, "docker-publish.yml": early }).some((e) => /only the staging manifest/.test(e)));
  const shared = w.replace(/group: 0-docker-publish-.*\n/, "group: 0-docker-publish-${{ github.ref }}\n");
  assert.ok(checkWorkflows({ ...real, "docker-publish.yml": shared }).some((e) => /concurrency group/.test(e)));
});

test("a pull_request_target workflow may not check out or run PR code", () => {
  const ok = "on:\n  pull_request_target:\njobs:\n  a:\n    steps:\n      - run: echo hi\n";
  assert.deepEqual(checkWorkflows({ ...real, "x.yml": ok }), []);
  const checkout = ok + "      - uses: actions/checkout@" + "a".repeat(40) + "\n";
  assert.ok(checkWorkflows({ ...real, "x.yml": checkout }).some((e) => /pull_request_target/.test(e)));
  const head = ok.replace("echo hi", "echo ${{ github.event.pull_request.head.sha }}");
  assert.ok(checkWorkflows({ ...real, "x.yml": head }).some((e) => /pull_request_target/.test(e)));
});
test("the e2e test license key cannot reach a shipped binary through the workflows", () => {
  const rel = good["release.yml"];
  const leak = rel.replace(/(  build:\n[\s\S]*?    env:\n)/, '$1      ZERO_E2E_TEST_LICENSE: "1"\n');
  assert.ok(checkWorkflows({ ...good, "release.yml": leak }).some((e) => /only appear in the e2e-license-gates job/.test(e)));
  const other = checkWorkflows({ ...good, "main.yml": `${good["main.yml"]}\n# ZERO_E2E_TEST_LICENSE=1\n` });
  assert.ok(other.some((e) => /main\.yml: ZERO_E2E_TEST_LICENSE/.test(e)));
  const always = rel.replace(/(  e2e-license-gates:[\s\S]*?)    if: [^\n]*\n/, "$1");
  assert.ok(checkWorkflows({ ...good, "release.yml": always }).some((e) => /skipped for real releases/.test(e)));
});

test("PyPI publishing stays in one trusted-publishing job for real stable releases", () => {
  const rel = real["release.yml"];
  const fails = (text, re) => assert.ok(checkWorkflows({ ...real, "release.yml": text }).some((e) => re.test(e)), `expected ${re}`);
  fails(rel.replace(/^  pypi-publish:/m, "  pypi-upload:"), /pypi-publish` job is missing/);
  fails(rel.replace("needs: [release, pypi-build]", "needs: [pypi-build]"), /must need `release` and `pypi-build`/);
  fails(rel.replace("needs.pypi-build.outputs.publish == 'true' && ", ""), /skip when pypi-build says not to publish/);
  fails(rel.replace("vars.PYPI_PUBLISH_ENABLED == 'true' && needs.pypi-build", "needs.pypi-build"), /behind vars\.PYPI_PUBLISH_ENABLED/);
  fails(rel.replace(/^( {4}if: \$\{\{ vars\.PYPI_PUBLISH_ENABLED == 'true' && needs\.pypi-build\.outputs\.publish == 'true') && .*$/m, "$1 }}"), /only for a tag push/);
  fails(rel.replace("      name: pypi\n", "      name: release\n"), /`pypi` environment/);
  const job = rel.slice(rel.indexOf("\n  pypi-publish:"));
  fails(rel.replace(job, job.replace("      id-token: write\n", "")), /id-token: write/);
  fails(rel.replace("          skip-existing: true\n", "          skip-existing: true\n          password: ${{ secrets.PYPI_API_TOKEN }}\n"), /must not use a token/);
  fails(rel.replace("  pypi-publish:\n", "  pypi-publish:\n    # x\n").replace("          packages-dir: pypi-dist\n", "          packages-dir: pypi-dist\n      - run: uv build\n"), /must not run commands/);
  fails(rel.replace("  pypi-build:\n", "  pypi-build:\n    steps:\n      - run: uv publish dist/*\n"), /only allowed in the pypi-publish job/);
  assert.ok(checkWorkflows({ ...real, "x.yml": "on:\n  workflow_dispatch:\njobs:\n  a:\n    steps:\n      - run: twine upload dist/*\n" }).some((e) => /x\.yml: PyPI uploads/.test(e)));
});
