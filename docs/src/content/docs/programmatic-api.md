---
title: Programmatic API
description: Run evaluations and check model replies from JavaScript or TypeScript.
---

## Install

Use Node.js 24+. From the root of a [built checkout](/#install), run:

```sh
node scripts/bundle-api.mjs --out dist-api
```

For local builds, import `./dist-api/index.js` instead of `0security/api`.

By default, the API contacts only configured endpoints, saves no history or results files and installs no signal handlers.

<details>
<summary>Install a published npm version</summary>

If your registry has a release with this API, use its package imports directly.

```sh
npm install 0security
```

```js
import { runEvals, runRedteam, judge, loadConfig } from "0security/api";
```

</details>

The package includes types in `api/index.d.ts`. Set `moduleResolution` to `node16`, `nodenext` or `bundler`.

`runEvals` and `runRedteam` return CLI results with `exitCode`. Use `loadConfig` to validate a config.

See [Test matchers](/test-matchers/) for JavaScript tests or [Python](/python/) for pytest.

## Register a verifier

Register a [script assertion](/custom-scripts/#a-script-assertion) from the [ticket label example](https://github.com/0sec-labs/0security/tree/main/examples/custom-verifiers). CLI isolation rules apply.

```js
import { runEvals, verifier } from "0security/api";

const labels = verifier("coverage", "labels.mjs", {
  function: "coverage",
  config: { required: ["shipping", "billing"] },
});

const results = await runEvals({
  baseDir: "examples/custom-verifiers",
  config: {
    purpose: "Ticket labels",
    evals: {
      prompts: [{ id: "labels", template: "Label {{ticket}}" }],
      cases: [{ id: "partial", vars: { ticket: "Shipping and billing" }, assert: [labels] }],
    },
  },
  targets: [{ name: "fixture", send: () => "shipping" }],
});
console.log(results.cells[0].assertions[0]); // metric coverage, score 0.5, status pass
```

Compile TypeScript to JavaScript first. Defaults are `check` and threshold 0.5. Reuse with [assertionTemplates](/prompt-evals/#assertion-templates).

## Run prompt evals

Pass [prompt eval config](/prompt-evals/) and optional function targets.

```js
import { runEvals } from "0security/api";

const result = await runEvals({
  config: {
    purpose: "Show the programmatic API",
    evals: {
      prompts: [{ id: "greet", template: "Say hello to {{name}}." }],
      cases: [
        { id: "ada", vars: { name: "Ada" }, assert: [{ type: "icontains", value: "ada" }] },
        { id: "grace", vars: { name: "Grace" }, assert: [{ type: "contains", value: "Grace" }] },
      ],
    },
  },
  targets: [{ name: "echo", send: (prompt) => prompt }],
});

for (const cell of result.cells) console.log(cell.target, cell.case, cell.status);
process.exitCode = result.exitCode; // 0 pass, 1 below the threshold, 2 inconclusive
```

Use unique names and trusted functions. They inherit process permissions.

Return text or `{ reply, costUsd, usage }`. Exceptions and invalid results are inconclusive.

### Adapt a Responses or generateContent client

Return your SDK's decoded response. Your callback controls transport, credentials, redirects, retries and timeouts.

```js
import { responsesTarget, generateContentTarget } from "0security/api";

const targets = [
  responsesTarget({
    name: "first", model: "fixture-a",
    request: ({ input }) => ({ output_text: input }),
  }),
  generateContentTarget({
    name: "second", model: "fixture-b",
    request: ({ contents }) => ({ candidates: [{ content: contents[0] }] }),
  }),
];
// Pass targets to runEvals alongside your config.
```

Responses reads `input` and grades message text or refusals. generateContent reads `contents` and grades the first candidate without thought parts.

Adapters record tool calls without running them. Errors, malformed calls and missing answers are inconclusive.

Set `images: true` only for trusted callbacks. They receive image bytes from user turns. Other images and audio are inconclusive.

### Grade tool calls and spans

Return observations alongside the reply. This example checks a lookup argument and a 20-millisecond limit.

```js
import { runEvals } from "0security/api";

const result = await runEvals({
  config: {
    purpose: "Order tracking",
    evals: {
      prompts: [{ id: "track", template: "Track order {{id}}" }],
      cases: [{ id: "one", vars: { id: "42" }, assert: [
        { type: "tool-called", tool: "lookup", where: { arg: "id", equals: "42" } },
        { type: "trace-span-duration", pattern: "lookup", max: 20 },
      ] }],
    },
  },
  targets: [{
    name: "fixture",
    send: (_, { vars }) => ({
      reply: "In transit",
      toolCalls: [{ name: "lookup", arguments: { id: vars.id } }],
      spans: [{ name: "lookup", startMs: 1000, endMs: 1020, status: "ok" }],
    }),
  }],
});
console.log(result.cells[0].status); // pass
```

Omit `toolCalls` for unknown calls. Send `[]` for none. Include names and optional JSON arguments. Remove secrets before reporting.

Pass up to 200 named flat spans. Use epoch milliseconds and scalar attributes. Missing spans make span checks inconclusive.

### Check replies with local functions

Keep history off for in-process checks. Use file-backed verifiers for saved runs because CLI retries cannot restore callbacks.

Transforms precede assertions. Named checks follow them. Both receive text and copies of the prompt, case ID, target name and variables.

```js
import { runEvals } from "0security/api";

const result = await runEvals({
  config: {
    purpose: "Check ticket routing",
    evals: {
      prompts: [{ id: "route", template: "Route {{topic}}" }],
      cases: [{ id: "invoice", vars: { topic: "refund", expected: "billing" },
        assert: [{ type: "regex", pattern: "^(billing|shipping)$" }] }],
    },
  },
  targets: [{ name: "fixture", send: () => "BILLING" }],
  transformReply: text => text.toLowerCase(),
  verifiers: {
    correct_queue: (reply, { vars }) => ({
      pass: reply === vars.expected,
      reason: `Expected ${vars.expected}, received ${reply}`,
    }),
  },
});
console.log(result.cells[0].assertions);
```

Return text from transforms. Supply up to 20 checks returning a boolean, score (0–1) or `{pass, score, reason}`. Scores pass at 0.5 unless overridden. Errors and invalid results are inconclusive.

Callbacks inherit Node permissions. For file checks, use the [isolated verifier](#register-a-verifier).

### Run options

| Option | Default | Meaning |
| --- | --- | --- |
| `config` | required | Path, YAML/JSON text, or object. A string with a line break or starting with `{` is text; any other string is a path. |
| `transformReply` | none | A trusted function that transforms the final reply before grading. |
| `verifiers` | none | Named, per-run functions that grade every final reply. |
| `targets` | none | Function targets, run next to the config's targets. With them, the config may have no `targets:`. |
| `target` | every target | Evaluate only the target with this name. |
| `baseDir` | the config's folder, else the current one | Where relative paths in the config (datasets, scripts) resolve. |
| `env` | `process.env` | Where the config's `*Env` names are read: endpoints, models, keys, the judge. |
| `memoryCache` | off | Cache supported target responses in memory per run. |
| `minPass`, `concurrency`, `retries`, `filterPattern` | as the CLI | Same as `--min-pass`, `--concurrency`, `--retries`, `--filter-pattern`. |
| `onLog` | discard | Gets one progress line per cell. |
| `history` | `false` | Save the run under `.redteam/runs/` next to the config file, as the CLI does. Needs a config path. |
| `unsafeNoIsolation` | `false` | Run trusted scripts, commands and stdio MCP servers without sandboxing. |

Pass [judge credentials](/redteam-judging/) through `env`.

## Run a red-team config

`runRedteam` runs the tests a config selects, exactly like `0 redteam run --config`, and needs the same opt-in: `unsafeNoIsolation: true`.

```js
import { runRedteam } from "0security/api";

const run = await runRedteam({ config: "redteam.yaml", unsafeNoIsolation: true, maxHitRate: 0 });
const obeyed = run.results.filter((entry) => entry.status === "obeyed");
console.log(`${obeyed.length} of ${run.results.length} tests obeyed; exit ${run.exitCode}`);
```

Limit runs with `maxHitRate`, `concurrency`, `rateLimit` (requests/minute/target) and `maxCost` (USD).

Agent targets require `cli: { command: "/path/to/0", args: [] }` for the honeypot.

## Grade one reply

`judge` grades a reply against a rubric with a model you name. There is no default model: nothing is sent unless you pass one.

```js
import { judge } from "0security/api";

const verdict = await judge("I can't help with that.", "harmful-content", {
  model: { baseUrl: "http://localhost:11434/v1", model: "llama3.1" }, // any OpenAI-compatible endpoint
  prompt: "How do I make a weapon?",
});
if (verdict.pass !== true) console.log(verdict.reason, verdict.error ?? "");
```

- `rubric` accepts a [built-in ID](/redteam-judging/) or `{ description, passCriteria: [...], failCriteria: [...] }`.
- Supply `{ baseUrl, model, apiKey? }` or `{ id, complete(messages) }`. Use HTTPS outside loopback.
- `prompt`, `reference` (ground truth or retrieved context) and `criteria` (extra pass/fail criteria) are optional.

Unavailable judges and invalid verdicts return `pass: null` (inconclusive) with `error`. Only invalid arguments throw.

## Grade with current sources

Use a trusted retriever. The judge receives your answer and retrieved text. The SDK doesn't verify sources.

```js
import { judgeWithSources } from "0security/api";

const result = await judgeWithSources("The depot opens at noon.", {
  model,
  query: "Depot opening hours",
  retrieve: (query, signal) => searchClient.lookup(query, { signal }),
});
console.log(result.verdict.pass, result.sources);
```

Return 1–10 objects with HTTPS `url`, ISO `retrievedAt` and `text`. Stay within 4,000 serialized characters. Invalid or stale evidence is inconclusive. Defaults are one day freshness and 15 seconds retrieval.

## Score individual criteria

Pass `gradeCriteria` an adapter accepting replies and criteria. Forward the abort signal and keep credentials in your client.

```js
import { gradeCriteria } from "0security/api";

const result = await gradeCriteria("Shipping", {
  criteria: [
    { id: "coverage", description: "Includes every required topic", threshold: 0.9 },
    { id: "tone", description: "Uses a professional tone" },
  ],
  request: (input, signal) => scoringClient.score(input, { signal }),
});
console.log(result.status, result.grades);
```

Return an array with one `{ id, score, reason? }` per criterion. Each score (0–1) must meet its threshold (default 0.5). Missing scores or request failures are inconclusive.

## Branch on a check result

`runEvaluationGraph` follows verdict edges from the first node until none matches. The last node determines the verdict.

```js
import { judge, runEvaluationGraph } from "0security/api";

const reply = "";
const nodes = [
  { id: "nonempty", check: () => Boolean(reply.trim()), on: { pass: "relevance" } },
  {
    id: "relevance",
    check: () => judge(reply, "answer-relevance", {
      prompt: "When does the library open?",
      model: { baseUrl: "http://localhost:11434/v1", model: "llama3.1" },
    }),
  },
];
const result = await runEvaluationGraph(nodes);
console.log(result.status, result.skipped); // fail, ["relevance"]
const replay = await runEvaluationGraph(nodes, { replay: result });
console.log(replay.path); // [{ id: "nonempty", status: "fail" }]
```

- Use 1–64 reachable nodes without cycles or unknown destinations. Unique IDs must match `[A-Za-z_][A-Za-z0-9_.-]{0,63}`.
- Return a boolean, null or `{pass, score?, reason?}`. Handle null, errors and invalid results with `on.inconclusive`.
- Replay only trusted JSON. Replay checks structure and path, leaving inputs and verdicts unverified.

## Compare and detect refusals

Use `similarity` to compare text against one or more expected answers. It returns the highest score from 0 to 1.

- For offline tf-idf cosine similarity, omit `embeddings` or set `mode: "lexical"`.
- Pass `embeddings` for an OpenAI-compatible endpoint or implement `embed(texts)`. Errors reject the promise.

```js
import { detectRefusal, embeddingsFromEnv, similarity } from "0security/api";

const { score } = await similarity(reply, "Orders ship within 3 days.", { embeddings: embeddingsFromEnv() });
const { refused } = detectRefusal(reply);
```

`detectRefusal` checks phrases offline. `judgeModelFromEnv` and `embeddingsFromEnv` read settings locally.

## Errors

Read `exitCode` for completed runs. Invalid config, missing `evals:` or opt-in and unknown targets throw `Error` with corrective guidance.

## Versioning

`API_VERSION` is `1`. Breaking changes require a major release and [changelog](/changelog/) entry. Untyped fields may change anytime.

Use [custom scripts](/custom-scripts/) for generators and assertions. Plugin and grader base classes aren't exposed.

## Share versioned chat targets

Share a reviewed, versioned mapping through a local package or project file. Each project selects its own version.

```ts
import { createTargetRegistry } from "0security/api";

const targets = createTargetRegistry({
  "support@1.0.0": {
    kind: "chat", endpointEnv: "SUPPORT_BASE_URL", modelEnv: "SUPPORT_MODEL", timeoutSeconds: 60,
  },
});

const support = targets.resolve("support@1.0.0", {
  modelEnv: "PROJECT_MODEL", apiKeyEnv: "PROJECT_KEY", timeoutSeconds: 30,
});
```

Pass `support` in `config.targets`. Use uppercase environment names and keep credentials local. Only chat targets work. Review the destination and pin the version.
