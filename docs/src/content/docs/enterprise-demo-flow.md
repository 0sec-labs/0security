---
title: Enterprise evaluation flow without a model
description: A repeatable, model-free run for a self-hosted Java evaluation. Scan a pinned public Java project with the scanner, validate and import the SARIF, triage with reasons, compare two commits, export reports and build the Bitbucket Code Insights payload to a file.
---

Run it with the released binaries, no source build:

```bash
bash scripts/demo/enterprise-flow.sh --released --keep
```

Or from a checkout, building the CLI and scanner from source:

```bash
bash scripts/demo/enterprise-flow.sh --keep
```

Released mode needs `git`, `node`, `python3` with `jsonschema` and `curl`. Source mode also needs `pnpm` and Rust. No API key, model, account or login is needed in either mode. It scans a pinned public Java project with the pattern scanner only, in nine steps, and stops at the first failure. It makes no model request and does not contact Bitbucket, AWS or an identity provider.

- `--released` installs the latest release into the work folder with `install.sh`, which verifies the release SHA-256 checksums (and the signature or attestation when `cosign` or `gh` is available). `--released --version 0.48.1` pins a release. Nothing is installed outside the work folder.
- Without `--released` it builds the CLI and scanner from this checkout. Both modes work in a temporary folder with their own `HOME`.
- Set `ZEROSEC_BIN` and `FOXGUARD_BIN` to binaries you already installed and the script uses them (same as `--released`, no download). The CLI needs `findings rollup --since` and `findings upload`, which v0.48.1 has.
- Without `--keep` the folder is removed on exit. `--workdir <empty folder>` chooses the folder.
- The only network use is the pinned GitHub checkout and the pinned SARIF schema.

## Pinned inputs

- [WebGoat](https://github.com/WebGoat/WebGoat), vulnerable on purpose, at head `4e98f1cbbf896fdd06edcc9930515ebe0ade7c69` and base `bf79d42ee52920b4752d9caed0e496c85d947dbb`.
- OASIS SARIF 2.1.0 schema at spec commit `1742a253eb654bf8a4ed7c60eaef7412b2c23553`, SHA-256 `c3b4bb2d6093897483348925aaa73af03b3e3f4bd4ca38cef26dcb4212a2682e`.

Override the project with `DEMO_REPO_URL`, `DEMO_BASE_SHA` and `DEMO_HEAD_SHA`.

## Steps

```bash
echo '{"default":"standard","tiers":{"standard":{"prepassOnly":true}}}' > tiers.json
0security scan ./webgoat --tiers tiers.json --format sarif -o head.sarif
0security findings import head.sarif --root ./webgoat --db-path findings.db
0security findings accept <id> --db-path findings.db --reason "Lesson code, vulnerable on purpose" --expires 90d --approver "security-lead"
0security findings suppress <id> --db-path findings.db --note "Test fixture" --approver "security-lead"
0security findings rollup base.sarif --repository webgoat --export base.rollup.json
0security findings rollup head.sarif --repository webgoat --since base.rollup.json
0security findings export --db-path findings.db --format html -o report.html
0security findings upload head.sarif --to bitbucket-cloud --repo workspace/repo --commit <sha> --print > code-insights.json
```

Flags: [CLI reference](/commands/).

1. Install the released CLI and scanner, or build them from the checkout; the script prints both versions.
2. Fetch both commits.
3. Scan with no model; the log says "no model review".
4. Validate the SARIF against the pinned schema.
5. Import; the count must equal the SARIF result count.
6. Triage; accept-risk records reason, expiry and approver.
7. Compare; base plus opened minus fixed must equal head.
8. Export JSON, Markdown, SARIF and HTML; the SARIF must be valid.
9. Build the Code Insights payload (at most 100 annotations per request, 1000 per report) and print it instead of posting.

Measured on 2026-12-07 with the released v0.48.1, on one repository (the pinned WebGoat commits above) and one machine class: an idle 4-CPU arm64 VM, about 5 seconds and 196 MB peak memory per scan. It also passed on amd64. All nine steps passed in 70 to 81 seconds, most of it fetching and installing. Head had 157 findings in 498 Java files, base 151: 7 opened, 1 fixed. The SARIF had 0 schema errors and the Code Insights payload held 157 annotations in 2 requests. Counts repeat for the same commits and scanner version and change when the scanner rules change. Timing on other hardware or repositories is not measured here.

Free and key-gated: this whole flow is free and keyless. The scan uses the pattern scanner only (`prepassOnly`), so it needs no model key. Model review, fix proposals and the paid review path need a model key or a paid plan and are not run here.

## Not proven

- Model-driven accuracy. Every finding is a pattern-scanner lead, and WebGoat is vulnerable on purpose, so none are true positives.
- Fix quality. See [Java verification](/java-verification/).
- A live Bitbucket, Jenkins, Bitbucket Pipelines or pull request trigger in this flow. The payload is built to a file and never posted. Separately, `deploy/ci/rehearsal/bitbucket-cloud.sh` uploaded a fixture report to one Bitbucket Cloud test repository on 2026-11-25 and all its checks passed. Bitbucket Data Center and a live Jenkins or Bitbucket Pipelines run are still untested; see [What ran live](/ci/#what-ran-live).
- AWS or an identity provider. `--approver` is a label, not a login.
- Bedrock or any other model provider, and the paid review path. No model is called.
- Scale. Measured on one repository only.
- PDF export.
- The payload text says "triaged findings", but here they are untriaged leads. Say so when you show it.

## Next

1. Set `DEMO_REPO_URL` and two commits.
2. Add a model under [Models](/models/) and repeat step 3 without the tier file; set `--budget` first.
3. Rehearse [Pull request checks](/ci/) on a real Bitbucket workspace.
