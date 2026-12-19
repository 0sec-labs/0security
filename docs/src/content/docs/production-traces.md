---
title: Score production traces
description: Grade the live traffic your application already handles, read from its own OpenTelemetry traces, with the same assertions as prompt evals. Off by default, loopback by default, redacted before any judge.
---

`redteam evals` grades the replies of requests it sends. `redteam traces` grades the requests your users send: it reads the OpenTelemetry traces your application already emits, picks a sample, and runs any [prompt eval assertion](/prompt-evals/) on each trace, from text checks and tool-call checks to span checks and model-graded quality checks. Each pass is saved as a run, so the console can list it, trend it and open the failing traces, and an [automation](/sentinels/) can alert when the pass rate drops.

Nothing runs unless you run one of these commands. There is no background collector.

## Quick start

The example in `examples/production-traces/` has a config, an OTLP/JSON export of four traces and a stand-in app that posts them.

```bash
cd examples/production-traces
0security redteam traces score --config redteam.yaml --file traces.otlp.json
```

Live, with the local receiver (in one terminal) and the app (in another):

```bash
0security redteam traces score --config redteam.yaml --receive
node app.mjs
```

The receiver listens on `127.0.0.1:4318` for `tracing.score.receive.seconds` (default 60), or until Ctrl-C, then scores what arrived. Point your app's OTLP/HTTP exporter at it, for example `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces`. JSON and protobuf bodies are accepted, gzip too.

Then open **AI Testing → Evaluations → Production traces** in the console (`0security redteam serve`).

## Configuration

The `tracing.score` block in `redteam.yaml` holds the checks and the caps. `targets:` is not needed: no target is called.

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

Use `tracing.score.component` to check a named step inside a larger request. For example, check whether the routing model returns valid JSON even when the final answer is plain text.

```yaml
tracing:
  score:
    component: {name: classify_ticket, kind: model}
    assert:
      - {type: is-json}
      - {type: latency, value: 500}
```

The name must match exactly. Optionally narrow it by `kind` (`model`, `retriever` or `tool`) using the operation or instrumentation attributes. Filters and sampling apply to the whole trace first. Each selected trace needs one matching span with its own input and output. Missing or ambiguous matches and missing input or output are inconclusive. Use `fields` to map custom span attributes.

The checks see only that span’s input, output, context, tool evidence and timing. The saved run pairs the case’s trace ID with `componentSpanId` on its entry in `production.traces`. Use a separate run for session scoring.

## Score complete sessions

Use `redteam traces score --file` with a complete export from one project. A conversation can span several requests. The watcher drains each collection window and cannot assemble sessions across windows. Each request needs a trace ID, valid start and end times, and a nonempty string session ID on at least one span. Every occurrence of that attribute in the trace must agree.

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

The scorer orders traces by event time and then trace ID. A session closes after the configured idle period (1–86,400 seconds) from its latest end time. A new request at or after that boundary starts another session. The optional UTC cutoff defaults to scoring time. Traces ending after the cutoff are excluded and sessions still active at the cutoff wait for a later run. Each run reads only the supplied batch. To include late arrivals, replay the full export with the desired cutoff. Previously saved results stay unchanged.

The configured session attribute is removed from spans and log attributes before grading. Use opaque identifiers and keep personal information out of other fields. Sampling selects entire sessions. A missing reply, a turn that fails the filter, or too little room under `maxTraces` skips the whole session. Use session scoring separately from component and automatic scoring.

The JSON result stores the project, policy revision, configuration hash and effective cutoff under `production.sessions`. Its `windows` list contains hashed session keys, ordered trace IDs, start and close times, passed turn counts and verdicts. Any failed turn fails the session. All turns must pass for a pass. Other sessions are inconclusive. The CLI exit code still uses the per-target trace thresholds.

## Estimate and limit automatic scoring

To check a sample of live replies, add a versioned rule under `tracing.score`. The usual service and span filters apply first. This example checks 5% of eligible replies locally, with a weekly cap of 500 distinct traces.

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

First export a representative hour of traffic. Preview how many traces would qualify in a typical week, then start the watcher when ready.

```sh
0security redteam traces score --config redteam.yaml --file hour.json --estimate-weekly 60
0security redteam traces watch --config redteam.yaml --receive --automatic
```

The preview reads the file locally without grading or saving a run. The number after `--estimate-weekly` is the export duration in minutes. The estimate assumes steady traffic and shows expected sampled volume before and after the weekly cap. Actual volume depends on trace IDs, arrivals and per-pass limits.

Only `watch --automatic` activates the rule. The watcher uses the rule’s own sample rate and respects per-pass limits. A failed or passed trace is skipped on redelivery. An inconclusive trace can be retried on redelivery up to `retries` times. Local checks can continue after the weekly judge allowance runs out. Checks needing a judge then remain inconclusive. This ceiling counts judge calls, so dollar spend depends on the model and token usage. External graders and session scoring are unavailable in this mode.

The watcher stores hashed trace IDs and counters under `.redteam/automatic/` beside the config, even with `--no-history`. State is shared by watchers using that directory, rule ID, version and UTC week. A new version or Monday at 00:00 UTC starts a fresh allowance. Keep the directory across restarts. Each pass reserves capacity before grading, so a crash can leave unused capacity reserved. If a lock directory remains, confirm the prior watcher has stopped before removing the lock.

## How a trace becomes a graded case

Each trace is read into one record:

| Field | Read from |
|---|---|
| input | the root span, else the earliest span that has one: `gen_ai.input.messages` (last user message), `gen_ai.prompt` or `gen_ai.prompt.N.content`, `input.value`, `llm.input_messages.N.message.content`, `ai.prompt`, `traceloop.entity.input` |
| reply | the root span, else the span that ended last: `gen_ai.output.messages` (last assistant message), `gen_ai.completion` or `gen_ai.completion.N.content`, `output.value`, `llm.output_messages.N.message.content`, `ai.response.text`, `traceloop.entity.output` |
| context | `retrieval.documents.N.document.content` of every span, in order, plus your `fields.context` |
| tool calls | tool spans (`gen_ai.tool.name`, `tool.name`, an OpenInference TOOL span, or `gen_ai.operation.name: execute_tool`) with their arguments |
| spans | every span, for `trace-span-count`, `trace-span-duration` and `trace-error-spans` |

A trace with no reply (a health check, a request that never reached the model) is counted and skipped. The rest are filtered, sampled by trace id (the same trace is in or out on every run) and capped at `maxTraces`.

Each selected trace becomes one case: the case id is the trace id, the prompt is the input, the recorded reply is graded with no call to any target, and the target is the trace's service. This is the same grading path as `redteam evals --model-outputs`, so every assertion behaves exactly as it does in prompt evals. Case variables: `input`, `output`, `context` (when recorded), `service`, `trace_id` and `name`; context checks read `{{context}}`. String values are clipped to 2,000 characters when received.

## Sources

- `--file <otlp.json>`: an OTLP/JSON export (`{ "resourceSpans": [...] }`), such as a collector's file exporter output. Offline.
- `--receive [port]`: the local receiver described above. It binds loopback only: `--host` accepts 127.x, `::1` or `localhost` and refuses any other address, because the receiver keeps every trace it is sent. For an app on another machine, run an OpenTelemetry Collector on this machine that forwards to the receiver.
- `--pull`: the recent traces of the Tempo or Langfuse server that [`tracing.pull`](/ai-security/) already names (`kind`, `urlEnv`, `authEnv`, `userEnv`). Tempo is searched with `/api/search` and each trace is read from `/api/traces/<id>`; Langfuse traces come from `/api/public/traces` and their steps from `/api/public/observations`. Credentials are read from the environment variables the block names and are never stored.

`redteam traces watch` repeats a `--receive` or `--pull` pass every window (`--every`, default the receive window or 300 seconds for pull) and saves one run per window until Ctrl-C. Traces still receiving spans at the end of a window are kept for the next one; a pull never scores the same trace twice in one watch.

## Exit codes

The same as `redteam evals`: 0 when every service is at or above `minPass`, 1 when one is below it, 2 when the pass is inconclusive. Inconclusive never passes: no trace scored, a check that could not decide (a model-graded check without a judge, a span check without spans), or the judge budget used up all give 2.

## Privacy and what leaves the machine

- **Off by default.** Nothing listens, connects or reads traces until you run `redteam traces score` or `watch`.
- **Loopback by default.** The receiver binds `127.0.0.1` and accepts only `POST /v1/traces`, with the body and span caps of the red-team receiver.
- **Redacted before grading.** Every string of a selected trace (input, reply, context, tool arguments, span names and attributes) goes through the same credential masking as saved runs (API keys, tokens, passwords, bearer headers, cloud and chat tokens) before any check runs. A judge, an external grader and the saved run only ever see the masked text.
- **Caps.** `sampleRate`, `maxTraces` and `maxJudgeCalls` bound how many traces are graded and how many judge requests a pass makes. Checks beyond the judge budget are inconclusive.

What leaves the machine, and only when you configured it:

| When | What | Where |
|---|---|---|
| `--pull` | trace search and trace reads | the Tempo or Langfuse server `tracing.pull.urlEnv` names |
| model-graded checks (`llm-rubric`, `factuality`, `context-faithfulness`, ...) with `judge: llm` or `both` | the redacted input, reply and context of each selected trace, at most `maxJudgeCalls` requests | your judge endpoint |
| `webhook`, `moderation`, `classifier` checks | the redacted reply | the URL their variable names |

Nothing else is sent. The results file and the saved run (`.redteam/runs/`, tagged `source=production-traces`) stay on this machine; the run keeps at most 60 spans per trace with attribute values clipped, failing traces first.

## In the console

**AI Testing → Evaluations → Production traces** (`/redteam/traces`) lists the production trace runs with their source, services, traces scored and pass rate, the failure rate over time, and the failing traces of the selected run: the checks that failed with their reasons, the reply, and the trace timeline with the application's own spans and timing. **Full report** opens the run like any eval run, and two runs compare cell by cell in the run history.

For a session run, expand **Sessions** to see verdicts and trace IDs in turn order. For a component run, use the span ID in the result details to find the exact step that was scored.

## Alerts with automations

A Sentinel red team watch of kind **Production traces** runs `redteam traces score --pull` on its schedule and compares the run with the previous production trace run of the same config (never with an eval run). Its fail conditions include **Max pass drop**: the pass rate fell by more than this many percentage points against the previous run. `maxPassDrop` works for eval watches too.
