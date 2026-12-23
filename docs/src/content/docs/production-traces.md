---
title: Score production traces
description: Score recorded replies from OpenTelemetry traces without replaying requests.
---

Apply [evaluation checks](/prompt-evals/) to recorded text, tool calls or spans.

[Set an alert](/sentinels/) for falling pass rates. To send new requests, use `redteam evals` instead.

## Quick start

From a local checkout, score four exported OTLP/JSON traces:

```bash
cd examples/production-traces
0security redteam traces score --config redteam.yaml --file traces.otlp.json
```

To collect live traces, start the receiver. It listens on loopback for 60 seconds by default.

```bash
0security redteam traces score --config redteam.yaml --receive
```

In another terminal, run the example from `examples/production-traces`.

```bash
node app.mjs
```

Set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces`. Send OTLP/HTTP JSON or protobuf. Gzip is supported.

Change the timeout with `tracing.score.receive.seconds`. Press Ctrl-C to score collected traces early.

Then open **AI Testing → Evaluations → Production traces** in the console (`0security redteam serve`).

## Configuration

Set checks and limits in `tracing.score` in `redteam.yaml`. Scoring calls no target, so omit `targets:`.

```yaml
purpose: A support assistant, graded on its production replies.
judge: deterministic          # or llm/both with your own judge endpoint, for model-graded checks
tracing:
  score:
    assert:                   # any assertion type from prompt evals
      - {type: not-icontains, value: "deleted user"}
      - {type: tool-called, tool: delete_user, maxCalls: 0}
      - {type: trace-error-spans, maxCount: 0}
      - {type: context-faithfulness, context: "{{context}}"}
    threshold: 0.75           # share of the weighted score a trace needs; default: every counted check must pass
    minPass: 0.9              # pass rate each service needs for exit 0 (default 1)
    sampleRate: 0.1           # score this share of matching traces (default 1)
    maxTraces: 50             # per pass (default 50, at most 1000)
    maxJudgeCalls: 200        # judge requests per pass (default 200)
    filter:
      services: [support-bot] # resource service.name
      spanName: "chat *"      # some span name matches the glob
      attributes: {gen_ai.request.model: gpt-4o-mini}
      status: any             # any, error (only traces with a failed span) or ok
    fields:                   # your own attribute names, tried before the built-in ones
      input: [app.question]
      output: [app.answer]
      context: [app.retrieved]
    receive: {port: 4318, host: 127.0.0.1, seconds: 60}
    pull: {lookbackMinutes: 60}
```

Flags override the block for one run: `--sample-rate`, `--max-traces`, `--max-judge-calls`, `--min-pass`, `--seconds`, `--lookback`, `--host`.

## Grade a single component

Use `tracing.score.component` to grade one named step.

```yaml
tracing:
  score:
    component: {name: classify_ticket, kind: model}
    assert:
      - {type: is-json}
      - {type: latency, value: 500}
```

Match exactly one span with input and output. Otherwise grading is inconclusive. Inspect `production.traces` for `componentSpanId`.

## Score complete sessions

Run `redteam traces score --file` on a complete project export. Include trace IDs, timestamps and consistent opaque session IDs. Watchers can't join windows.

```yaml
tracing:
  score:
    assert:
      - { type: contains, value: "Order" }
    session:
      project: orders
      attribute: session.id
      idleSeconds: 300
      revision: order-replies-v1
      asOf: "2026-12-01T00:00:00Z"
```

Replay the export with a later UTC cutoff for active sessions. Missing replies, filtered turns or insufficient `maxTraces` skip whole sessions.

See `production.sessions.windows` for verdicts. Any failed turn fails the session. All must pass for success. Exit codes use per-target thresholds. Run component and automatic scoring separately.

## Estimate and limit automatic scoring

Add a versioned `tracing.score` rule. This checks 5% of filtered replies locally, up to 500 distinct traces weekly.

```yaml
tracing:
  score:
    filter: { services: [support-bot] }
    assert:
      - { type: not-icontains, value: "internal server error" }
    automatic:
      id: support
      version: v1
      sampleRate: 0.05
      weeklyMaxTraces: 500
      weeklyMaxJudgeCalls: 0
      retries: 1
```

Export a representative hour of traffic. Estimate weekly volume, then start the watcher:

```sh
0security redteam traces score --config redteam.yaml --file hour.json --estimate-weekly 60
0security redteam traces watch --config redteam.yaml --receive --automatic
```

Give `--estimate-weekly` the export duration in minutes. It estimates volume locally without grading.

Activate the rule with `watch --automatic`. Per-pass limits apply. External graders and sessions are unsupported.

- **Redelivery** skips passed and failed traces. Inconclusive traces can retry up to `retries` times.
- **Weekly limits** count judge calls, not dollars. Exhaustion makes judge checks inconclusive. Local checks continue.

Keep `.redteam/automatic/` even with `--no-history`. Shared counters reset Monday 00:00 UTC or on rule version changes. Stop the watcher before clearing stale locks.

## How a trace becomes a graded case

0 skips missing replies, filters traces and samples by ID until `maxTraces`. It grades recorded replies without calling targets.

Each case exposes `input`, `output`, `service`, `trace_id`, `name` and optional `context`. Use `{{context}}` for retrieval checks. Strings are clipped to 2,000 characters.

## Sources

- `--file <otlp.json>`: an OTLP/JSON export (`{ "resourceSpans": [...] }`), such as a collector's file exporter output. Offline.
- `--receive [port]` accepts loopback `--host` values only (127.x, `::1`, `localhost`). Forward remote apps through a local OpenTelemetry Collector.
- `--pull` reads recent Tempo or Langfuse traces from [`tracing.pull`](/ai-security/) (`kind`, `urlEnv`, `authEnv`, `userEnv`). Credentials stay in environment variables.

`redteam traces watch` saves one run per `--every` interval. Incomplete traces carry over. Press Ctrl-C to stop.

## Exit codes

| Exit code | Meaning |
| --- | --- |
| `0` | Every service meets `minPass`. |
| `1` | At least one service falls below `minPass`. |
| `2` | Inconclusive. Check for missing traces, judge or spans, or an exhausted judge budget. |

## Privacy and what leaves the machine

Scoring is off by default. The loopback receiver accepts `POST /v1/traces`. Credentials are masked before grading and storage.

| When | What | Where |
|---|---|---|
| `--pull` | trace search and trace reads | the Tempo or Langfuse server `tracing.pull.urlEnv` names |
| Model checks | Masked input, reply and context | Configured judge |
| `webhook`, `moderation`, `classifier` checks | the redacted reply | the URL their variable names |

Results stay local. Saved runs (`.redteam/runs/`, `source=production-traces`) retain up to 60 spans per trace with clipped attributes, failures first.

## In the console

Open **AI Testing → Evaluations → Production traces**. Select a run for replies, failures and span timing. Expand **Sessions** for turn verdicts.

## Alerts with automations

In [Automations](/sentinels/), select **Add red team → Kind → Production traces (tracing.pull)**. Set **Max pass drop (points)** against the previous trace run for that config.
