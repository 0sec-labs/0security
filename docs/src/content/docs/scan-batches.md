---
title: Scan large repositories
description: Split a scan into batches and resume unfinished work.
tableOfContents:
  maxHeadingLevel: 2
---

Start with a [coverage plan](/scan-code/#large-repositories). Reserve at least $0.05 per batch. `--batch-ceiling` limits all attempts together.

A batch stays pending if its thread times out or skips files. Transient failures retry twice by default. Failed attempts still count toward cost.

## Running batches in parallel

Above 10 batches, four run at once. Smaller scans run one at a time. Set `--concurrency` up to 8 or raise the ceiling to 16 with `ZERO_SCAN_MAX_CONCURRENCY`.

A provider rate limit halves concurrency. It rises again as batches succeed. Check your provider’s quota before adding more.

[Anthropic](https://platform.claude.com/docs/en/api/rate-limits) · [OpenAI](https://developers.openai.com/api/docs/guides/rate-limits) · [Azure OpenAI](https://learn.microsoft.com/en-us/azure/foundry/openai/quotas-limits) · [GMI Cloud](https://docs.gmicloud.ai/inference-engine/api-reference/rate-limit) · [Bedrock](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas.html) · [Together AI](https://docs.together.ai/docs/serverless/rate-limits) · [OpenRouter](https://openrouter.ai/docs/api_reference/limits) · [xAI](https://docs.grok.com/developers/rate-limits)

### Several workers: one budget, one provider quota

`--workers <n>` shares one `--budget` and provider quota. Each active batch can overspend by one turn. Set a provider limit for a hard cap. `--resume` starts a fresh budget for pending batches.

## Workers in other processes or on other machines (`--join`)

Start one coordinator with `--serve-ledger` or `--workers <n>`. Join from the same commit.

```bash
# on the coordinator
0security scan ./repo --batches on --serve-ledger --budget 20
# scan scan-1a2b3c4d: ...

# on each worker, at the coordinator's commit
export ZERO_LEDGER_TOKEN=<the coordinator's engine token, or its console's control token>
0security scan ./repo --join http://127.0.0.1:4000 --scan-id scan-1a2b3c4d
```

Match the coordinator’s Git commit. Uncommitted changes still affect results. Workers send complete findings, including evidence, to the coordinator.

Use the engine token for server mode. A worker that stops renewing its lease returns its batch to the queue after 17 minutes by default.

Never resume the same scan twice concurrently. This can corrupt coverage and duplicate costs. See the [worker design](https://github.com/0sec-labs/0security/blob/main/docs/design/scan-concurrency.md).

## Entry-point matchers

Add entry points for unsupported frameworks with these opt-in flags.

| Flag | Reads |
|---|---|
| `--matchers <file>` | A YAML or JSON file you name, usually outside the checkout. |
| `--repo-matchers` | Load `.0/matchers.{yaml,yml,json}`. PR authors can influence coverage. In CI use `--matchers` outside the checkout. |
| `--propose-matchers` | Review `.0/matchers.proposed.yaml`, then rename it to `.0/matchers.yaml` or pass `--matchers`. |

`scan`, `scan --plan`, `--min-coverage` and `threat-model --interview --scan` reject symlinks, invalid files and files over 256 KB.

```yaml
version: 1
webhookNamePattern: "payhook"            # adds to the built-in pattern
webhookNameExamples: { match: ["POST /payhook/x"], noMatch: ["GET /users"] }
lineMatchers:
  - kind: http-route    # http-route, webhook, queue-consumer, cron, cli-main, deserialization, file-upload, exec
    exts: [ts, js]                 # optional
    pathPattern: "^src/api/"       # optional
    linePattern: "defineEndpoint\\(\"([^\"]+)\""
    stopPattern: "^// end"         # optional
    perFile: 25                    # optional, up to 50
    nameTemplate: "ENDPOINT ${1}"  # ${n}, ${n:upper}, ${n|fallback}
    examples:
      match: ["defineEndpoint(\"/orders\")"]
      noMatch: ["defineEndpoint(name)"]
pathMatchers:
  - kind: webhook
    pathPattern: "^hooks/"
    name: hook
    examples: { match: ["hooks/a.ts"], noMatch: ["src/a.ts"] }
```

Rules checked on load:

- Supply 1–10 passing examples each for `examples.match` and `examples.noMatch` (300 characters each maximum).
- Use simple regexes with `i`, `m` or `u`. Repeat counts stop at 100. Avoid backreferences, lookaround, named groups, lazy quantifiers, empty matches, catch-alls and nested repetition.
- Each matcher returns at most 500 units, skips lines and paths over 500 characters and stops after a one-second input timeout. Check the summary for disabled matchers. Worker startup failure is a usage error.

## More scan options

See [scan flags](/commands/#scan) for file lists, batch sizes, retries, triage costs and timeouts.
