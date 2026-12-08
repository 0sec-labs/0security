---
title: Enterprise evaluation flow without a model
description: A repeatable, model-free run for a self-hosted Java evaluation. Scan a pinned public Java project with the scanner, validate and import the SARIF, triage with reasons, compare two commits, export reports and build the Bitbucket Code Insights payload to a file.
---

```bash
bash scripts/demo/enterprise-flow.sh --keep
```

Needs `git`, `node`, `pnpm`, Rust and `python3` with `jsonschema`. It scans a pinned public Java project with the pattern scanner only, in nine steps, and stops at the first failure. It makes no model request and does not contact Bitbucket, AWS or an identity provider.

- It builds the CLI and scanner from this checkout and works in a temporary folder with its own `HOME`.
- Without `--keep` the folder is removed on exit. `--workdir <empty folder>` chooses the folder.
- `ZEROSEC_BIN` uses a CLI you built elsewhere. It needs `findings rollup --since` and `findings upload`.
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

1. Build the CLI and scanner.
2. Fetch both commits.
3. Scan with no model; the log says "no model review".
4. Validate the SARIF against the pinned schema.
5. Import; the count must equal the SARIF result count.
6. Triage; accept-risk records reason, expiry and approver.
7. Compare; base plus opened minus fixed must equal head.
8. Export JSON, Markdown, SARIF and HTML; the SARIF must be valid.
9. Build the Code Insights payload (at most 100 annotations per request, 1000 per report) and print it instead of posting.

One warm run on an M1 Max took 37 seconds. Head had 144 findings, base 131: 14 opened, 1 fixed. Counts repeat for the same commits and scanner build.

## Not proven

- Model-driven accuracy. Every finding is a pattern-scanner lead, and WebGoat is vulnerable on purpose, so none are true positives.
- Fix quality. See [Java verification](/java-verification/).
- A live Bitbucket, Jenkins, Bitbucket Pipelines or pull request trigger. `deploy/ci/rehearsal/bitbucket-cloud.sh` covers Bitbucket and has not run against a live workspace.
- AWS or an identity provider. `--approver` is a label, not a login.
- Scale. See `docs/qualification/enterprise-completion-status.md`.
- PDF export.
- The payload text says "triaged findings", but here they are untriaged leads. Say so when you show it.

## Next

1. Set `DEMO_REPO_URL` and two commits.
2. Add a model under [Models](/models/) and repeat step 3 without the tier file; set `--budget` first.
3. Rehearse [Pull request checks](/ci/) on a real Bitbucket workspace.
