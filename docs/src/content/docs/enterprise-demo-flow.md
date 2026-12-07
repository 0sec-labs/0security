---
title: Enterprise evaluation flow without a model
description: A repeatable, model-free run for a self-hosted Java evaluation. Scan a pinned public Java project with the scanner, validate and import the SARIF, triage with reasons, compare two commits, export reports and build the Bitbucket Code Insights payload to a file.
---

One script scans a public Java project at a pinned commit with the pattern scanner only. It makes no model request and does not contact Bitbucket, AWS or an identity provider. It runs nine steps, prints what each proves and stops at the first that fails.

## Run it

You need `git`, `node`, `pnpm`, a Rust toolchain and `python3` with the `jsonschema` package. From a checkout of this repository:

```bash
bash scripts/demo/enterprise-flow.sh --keep
```

- It builds the CLI (`packages/cli`) and the scanner (`scripts/build-foxguard.sh`), then works in a temporary folder with its own `HOME`, so none of your findings or settings leak in.
- `--keep` leaves the artifacts; without it the folder is removed on exit. `--workdir <empty folder>` chooses where.
- Set `ZEROSEC_BIN` to use a CLI you built elsewhere. It must have `findings rollup --since` and `findings upload`.
- The only network use is the pinned checkout from GitHub and the pinned SARIF schema from raw.githubusercontent.com.

## The pinned inputs

- Project: [WebGoat](https://github.com/WebGoat/WebGoat), a public Maven project that is vulnerable on purpose. It stands in for a large Java code base and is not the evaluation target.
- Head commit: `4e98f1cbbf896fdd06edcc9930515ebe0ade7c69` (498 Java files). Base commit: `bf79d42ee52920b4752d9caed0e496c85d947dbb`, before a new lesson was added.
- SARIF schema: OASIS `sarif-schema-2.1.0.json` at spec commit `1742a253eb654bf8a4ed7c60eaef7412b2c23553`, checked against SHA-256 `c3b4bb2d6093897483348925aaa73af03b3e3f4bd4ca38cef26dcb4212a2682e`.

Override the project with `DEMO_REPO_URL`, `DEMO_BASE_SHA` and `DEMO_HEAD_SHA`. Counts differ; the checks that compare counts with each other still apply.

## The steps and the commands behind them

```bash
# 3. Scan with the pattern scanner only. The tier file turns the model off.
echo '{"default":"standard","tiers":{"standard":{"prepassOnly":true}}}' > tiers.json
0security scan ./webgoat --tiers tiers.json --format sarif -o head.sarif

# 5. Import into a findings database
0security findings import head.sarif --root ./webgoat --db-path findings.db

# 6. Triage with named reasons
0security findings accept <id> --db-path findings.db --reason "Lesson code, vulnerable on purpose" --expires 90d --approver "security-lead"
0security findings suppress <id> --db-path findings.db --note "Test fixture" --approver "security-lead"
0security findings list --db-path findings.db --expiring 200
0security findings show <id> --db-path findings.db

# 7. Opened and fixed since the earlier commit
0security findings rollup base.sarif --repository webgoat --export base.rollup.json
0security findings rollup head.sarif --repository webgoat --since base.rollup.json

# 8. Export
0security findings export --db-path findings.db --format html -o report.html

# 9. Code Insights payload, printed instead of posted
0security findings upload head.sarif --to bitbucket-cloud --repo workspace/repo --commit <sha> --print > code-insights.json
```

| Step | What it proves | Fails on |
| --- | --- | --- |
| 1. Build | CLI and scanner come from this checkout. | A build error, or a CLI without `findings rollup`. |
| 2. Fetch | Inputs are fixed by commit. | A commit that cannot be fetched. |
| 3. Scan | No model ran: the log says "no model review" and marks findings as pre-pass. | No findings, no SARIF file, or a log without the tier. |
| 4. Validate | The SARIF is valid 2.1.0 against the pinned schema. | A schema error or a hash mismatch. |
| 5. Import | Imported count equals the SARIF result count. | A different count or an empty database. |
| 6. Triage | Accept-risk records reason, expiry and approver, shows on `findings show` and under `--expiring`. | A wrong accepted or suppressed count, or a missing reason. |
| 7. Compare | Base plus opened minus fixed equals head, and the new-only queue is smaller than the backlog. | Any arithmetic difference. |
| 8. Export | JSON, Markdown, SARIF and HTML are written and the exported SARIF is valid. | An empty file or a schema error. |
| 9. Code Insights | Payload has a report and annotations; at most 100 per request and 1000 per report; emitted plus dropped equals total. | A limit exceeded or counts that do not add up. |

## Measured on one machine

One warm run on an Apple M1 Max, macOS 26.2, Node 26.9, CLI 0.45.0 source, Foxguard 0.14.3.

| Measure | Result |
| --- | --- |
| Whole script | 37 seconds |
| Scan, head or base | 3 seconds each (498 Java files at head) |
| Findings at head | 144: 141 high (SARIF `error`), 3 medium (`warning`) |
| Findings at base | 131 |
| Head against base | 14 opened, 1 fixed, net +13 |
| Triage | 2 accepted with expiry (90 and 180 days), 1 suppressed |
| Code Insights payload | 144 annotations in 2 requests (100 and 44), 0 dropped |
| Cold builds | Foxguard release 1 min 23 s; `pnpm install` and CLI build about 15 s |

The scan covers the whole folder, so some findings are in JavaScript; the script prints how many are in `.java` files. Counts repeat for the same commits and scanner build. If they change, compare the scanner version printed in step 1 first.

## What this does not prove

- Model-driven accuracy. Every finding is a pattern-scanner lead; WebGoat is vulnerable on purpose, so the 144 are not true positives. There is no precision, recall or false-positive rate for the agent layer.
- Fix quality. No fix was generated, built or tested. See [Java verification](/java-verification/).
- A live Bitbucket. The payload went to a file and was never sent. Annotations on a pull request, Data Center limits and token scopes are untested here; `ci/rehearsal/bitbucket-cloud.sh` is the script for that and has not been run against a live workspace.
- Jenkins, Bitbucket Pipelines or the pull request trigger. No pipeline ran.
- AWS or an identity provider. No deployment, sign-in or audit attribution happened. `--approver` is a label you type, not a login.
- Scale. 498 files in 3 seconds says nothing about a million-line repository with a build; `docs/qualification/enterprise-completion-status.md` records the Keycloak scanner timing.
- PDF export. Only JSON, Markdown, SARIF and HTML are checked.
- The report text says "triaged findings", but here they are untriaged scanner leads. Say so when you show the payload.

## Next steps for a real evaluation

1. Set `DEMO_REPO_URL` and two commits, or run the commands above on a local clone.
2. Add a model endpoint under [Models](/models/) and repeat step 3 without the tier file. Set `--budget` first.
3. Rehearse [Pull request checks](/ci/) on a real Bitbucket workspace.
