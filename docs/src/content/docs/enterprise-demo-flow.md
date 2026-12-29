---
title: Enterprise evaluation flow without a model
description: Evaluate two revisions of a Java project locally using SARIF and no model.
---

Compare two WebGoat scans and preview Code Insights locally. The demo stops at the first failure.

Install `git`, `node`, `python3`, `jsonschema` and `curl`.

```bash
bash scripts/demo/enterprise-flow.sh --released --keep
```

To build from source, also install `pnpm` and Rust.

```bash
bash scripts/demo/enterprise-flow.sh --keep
```

No account or model key required.

- `--released` verifies checksums and available signatures or attestations. Pin with `--released --version 0.48.1`.

- Reuse compatible binaries via `ZEROSEC_BIN` and `FOXGUARD_BIN` (v0.48.1 supports the required commands).
- Choose `--workdir <empty folder>` and `--keep` to retain files.
- After installation, the demo downloads only the pinned GitHub checkout and SARIF schema.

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

Check that SARIF validates, imports match result counts and base + opened − fixed equals head. The script prints Code Insights without posting (100 annotations per request, 1,000 per report).

v0.48.1 passed on arm64 and amd64 (2026-12-07). Measurements use one idle four-CPU arm64 VM.

| Measurement | Result |
| --- | --- |
| Total time | 70–81 seconds, mostly downloads and installation |
| Per scan on arm64 | About 5 seconds and 196 MB peak memory |
| Findings | 151 at base, 157 at head across 498 Java files (7 opened, 1 fixed) |
| SARIF validation | 0 schema errors |
| Code Insights | 157 annotations in 2 requests |

Counts depend on scanner version and commit.

## Not proven

- Model accuracy. Treat each match as an unverified lead, even in deliberately vulnerable WebGoat.
- Fix quality. See [Java verification](/java-verification/).
- Live CI or PR triggers. Only a separate Bitbucket Cloud rehearsal ran live. See [What ran live](/ci/#what-ran-live).
- Authentication (`--approver` is a label), AWS, model or paid reviews, scale and PDF export.
- Triage status. The payload labels unverified leads “triaged findings”.

## Next

1. Set `DEMO_REPO_URL` and two commits.
2. Configure a model under [Models](/models/). Repeat the scan without `--tiers` and set `--budget`.
3. Rehearse [Pull request checks](/ci/) on a real Bitbucket workspace.
