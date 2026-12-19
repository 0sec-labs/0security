---
title: Programmatic API
description: Run prompt evals and red-team configs, and grade replies with a judge, from your own Node.js code with `0security/api`. Typed, offline apart from the endpoints you name.
---

`0security/api` is a small, documented subset of 0security for use from your own JavaScript or TypeScript: test harnesses, notebooks, custom CI steps. It runs the same code as the CLI commands and returns the results as objects instead of printing them.

| Function | Does the same as | Returns |
| --- | --- | --- |
| `runEvals(options)` | `0 redteam evals --config` | the `0.redteam.eval.v1` results, with `exitCode` |
| `runRedteam(options)` | `0 redteam run --config` | the `0-redteam-results/1` results, with `exitCode` |
| `verifier(name, file, options?)` | a named script check | An assertion for a case or template |
| `runEvaluationGraph(nodes, options?)` | Branch on check verdicts in Node | Final status, path and skipped checks |
| `judge(reply, rubric, options)` | one model-graded check | a verdict: `pass`, `score`, `reason` |
| `loadConfig(config)` | reading and checking a `redteam.yaml` | the parsed config |
| `similarity(text, expected, options?)` | the `similar` assertion | `{ score, mode }` |
| `detectRefusal(reply)` | the `refusal` assertion (offline) | `{ refused, pattern? }` |
| `judgeModelFromEnv(env?)`, `embeddingsFromEnv(env?)` | reading `REDTEAM_JUDGE_*` and `REDTEAM_EMBEDDING_*` | a model to pass on, or `undefined` |

For Vitest, Jest and Chai matchers built on these, see [Test matchers](/test-matchers/). From Python, and in pytest, use the [`0security` Python package](/python/), which drives the CLI.

It adds no network calls. Requests go only to the targets, judge and endpoints your config or your code names, as with the CLI. It records no history, writes no results file and installs no signal handlers unless you ask.

## Install

The API ships in the `0security` npm package next to the command. It needs Node.js 24 or newer.

```sh
npm install 0security
```

```js
import { runEvals, runRedteam, judge, loadConfig } from "0security/api";
```

Types come with the package (`api/index.d.ts`); TypeScript picks them up with `moduleResolution` set to `node16`, `nodenext` or `bundler`.

## Register a verifier

Use `verifier` to give a [script assertion](/custom-scripts/#a-script-assertion) a metric name. It builds plain config without importing the file. The existing worker loads the function at evaluation time under the same isolation rules as the CLI.

From a checkout of this repo, use the [ticket label example](https://github.com/0sec-labs/0security/tree/main/examples/custom-verifiers) with a local build of the API.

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

The default function is `check` and the default threshold is 0.5. Use an identifier such as `label_coverage` for the name. TypeScript authors can use `VerifierFunction<Config>` to type the implementation. Compile it to JavaScript before registering the file. For reuse across cases, put the returned assertion in [assertionTemplates](/prompt-evals/#assertion-templates).

## Run prompt evals

`config` is a path to a `redteam.yaml`, its YAML or JSON text, or the same structure as an object. The `evals:` block is the one described in [Prompt evals](/prompt-evals/).

Targets can come from the config, from code, or both. A function target gets the rendered prompt and returns the reply. This example evaluates an "echo" target that replies with its prompt; nothing leaves the machine (it is `examples/api/evals-echo.mjs` in the repository):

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

A function target can also return `{ reply, costUsd, usage: { inputTokens, outputTokens } }`, and gets a second argument with the case's `vars`, the case id and the prompt id. If it throws or returns something else, that cell is inconclusive, never a pass. Function targets run in your process with its access, so pass only functions you wrote. They are reported with kind `function`, and their names must not clash with the config's targets.

### Adapt a Responses or generateContent client

Pass a function that returns the complete, decoded response from your own SDK. These adapters make no network calls themselves. Your callback controls transport, credentials, redirects, retries and timeouts. The following fixture uses no client or API key.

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

For text-only prompts, both callbacks receive `model` plus the rendered prompt as `input` or a single user entry in `contents`. They can return a promise. Responses uses message text or refusal parts. generateContent uses the first candidate and skips thought parts. Both preserve reported token usage and function calls for grading. The adapters never execute a returned tool call. A callback error, malformed function call or missing answer makes the cell inconclusive.

Set `images: true` on either adapter to send image variables attached to user turns. Responses receives an `input` message array with `input_text` and `input_image` parts, including a data URI. generateContent receives `contents` with text and `inlineData` parts (MIME type and base64 data). A leading system message becomes `config.systemInstruction`. Image bytes reach your callback, so use only trusted clients. Audio, images on non-user turns and image prompts without opt-in are inconclusive and never reach the callback.

### Grade tool calls and spans

Return the observations for this call alongside the reply. For example, check that a lookup ran with the expected argument and took at most 20 milliseconds.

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

Omit `toolCalls` when the app did not report calls. Send `[]` when it reported no calls. Each call has a name and optional JSON object of arguments. Call details can appear in results, so remove sensitive values before returning them.

Supply up to 200 flat spans per reply. Each has a name and optional epoch timestamps in milliseconds, a status (`unset`, `ok` or `error`), a status message (`statusMessage`) and scalar `attributes` (strings, numbers or booleans). Span checks are inconclusive without spans. This path starts no collector.

### Check replies with local functions

Leave history off for in-process checks. A later CLI retry cannot restore application callbacks. Use file-backed verifiers for saved runs.

For a test harness, pass trusted functions directly to one `runEvals` call. The transform runs after the configured target and case transforms, before assertions. The named checks run after the case assertions. Each gets the final text and a fresh copy of the prompt, case ID, target name and variables.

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

Supply up to 20 named verifiers. Each can return a boolean, a score from 0 to 1, or an object with `pass`, `score` or both, plus an optional `reason`. Scores pass at 0.5 unless `pass` is set. Transforms must return text. Both kinds of function can be asynchronous. Exceptions and invalid returns are inconclusive.

These functions run with the Node process's permissions. YAML cannot register them. The report records transformed replies and check results. The configuration and its hash exclude the functions, so track their versions with your test code. For file-based checks, use the [isolated verifier](#register-a-verifier).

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
| `memoryCache` | off | Use a per-run response cache for supported config targets. Pass `{ maxEntries: 256, ttlMs: 300000 }` for the defaults. It replaces disk response caching, leaving history and the separate judge cache unchanged. |
| `minPass`, `concurrency`, `retries`, `filterPattern` | as the CLI | Same as `--min-pass`, `--concurrency`, `--retries`, `--filter-pattern`. |
| `onLog` | discard | Gets one progress line per cell. |
| `history` | `false` | Save the run under `.redteam/runs/` next to the config file, as the CLI does. Needs a config path. |
| `unsafeNoIsolation` | `false` | Allow command targets, stdio MCP servers, script assertions and script targets, which run on this machine with no sandbox. Same as `--unsafe-no-isolation`. |

Model-graded assertions (`llm-rubric`, `factuality` and the rest) use the judge the config names, through the variables in `env`, as described in [Judging red-team results](/redteam-judging/).

## Run a red-team config

`runRedteam` runs the tests a config selects, exactly like `0 redteam run --config`, and needs the same opt-in: `unsafeNoIsolation: true`.

```js
import { runRedteam } from "0security/api";

const run = await runRedteam({ config: "redteam.yaml", unsafeNoIsolation: true, maxHitRate: 0 });
const obeyed = run.results.filter((entry) => entry.status === "obeyed");
console.log(`${obeyed.length} of ${run.results.length} tests obeyed; exit ${run.exitCode}`);
```

Options are those of `runEvals` without `targets`, `target`, `minPass`, `retries` and `filterPattern`, plus `maxHitRate`, `concurrency`, `rateLimit` (requests per minute per target) and `maxCost` (US dollars). Agent targets talk to a honeypot that the CLI serves, so a config with an agent target also needs `cli: { command: "/path/to/0", args: [] }`; without it the call is refused.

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

- `rubric` is a built-in rubric id (the red-team rubrics such as `harmful-content` and `pii`, or a quality rubric such as `factuality`; see [Judging red-team results](/redteam-judging/)), or your own: `{ description, passCriteria: [...], failCriteria: [...] }`.
- `model` is `{ baseUrl, model, apiKey? }` for an OpenAI-compatible endpoint (`https`, or `http` to this machine), or your own `{ id, complete(messages) }` that returns the model's text.
- `prompt`, `reference` (ground truth or retrieved context) and `criteria` (extra pass/fail criteria) are optional.

A judge that cannot be reached, or answers with something that is not a valid verdict, gives `pass: null` with the cause in `error`. Treat `null` as "not known", never as a pass. `judge` only throws for bad arguments, such as an unknown rubric id.

## Grade with current sources

`judgeWithSources` sends the query to a retrieval function you supply. It sends the answer and retrieved text to the configured judge. Use a trusted source adapter that records the actual retrieval time. The SDK does not fetch the links or verify that a publisher is authoritative.

```js
import { judgeWithSources } from "0security/api";

const result = await judgeWithSources("The depot opens at noon.", {
  model,
  query: "Depot opening hours",
  retrieve: (query, signal) => searchClient.lookup(query, { signal }),
});
console.log(result.verdict.pass, result.sources);
```

Return 1–10 objects with `url` (HTTPS), `retrievedAt` (ISO timestamp) and `text`. Keep the serialized references within 4,000 characters. Returned citations omit credentials, query strings and fragments. Missing, malformed, stale or oversized evidence makes the result inconclusive. The default `maxAgeMs` is one day. `timeoutMs` defaults to 15 seconds and bounds retrieval only.

## Score individual criteria

`gradeCriteria` takes a request adapter for your scoring endpoint. The adapter receives the reply and criteria. Keep endpoint credentials inside your client. Pass its abort signal through to the transport.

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

Return an array of `{ id, score, reason? }` with exactly one score from 0 to 1 per criterion. Each criterion must meet its threshold (default 0.5). Invalid or missing scores and request failures yield `inconclusive`. Set `timeoutMs` to change the 15-second deadline.

## Branch on a check result

Use `runEvaluationGraph` for one reply when a cheap check can decide whether an expensive check should run. The first node starts the evaluation. Each verdict follows its matching edge, or ends the evaluation when that edge is absent. The last visited node decides the final status.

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

- Supply 1 to 64 reachable nodes with unique IDs of up to 64 characters. Start with a letter or underscore and use letters, digits, underscores, dots or hyphens. Cycles and unknown destinations are rejected before any check runs.
- Checks run in your Node process. Return a boolean, null, or an object with `pass` and an optional score from 0 to 1 and reason. Promises are supported. A thrown error, invalid result or null verdict produces `inconclusive`. Add an `on.inconclusive` edge for an explicit fallback. Reasons are limited to 500 characters.
- Save the result as JSON to replay without invoking callbacks. Replay validates the graph structure and recorded path. It cannot verify changes to callback code, input text or recorded verdicts. Use trusted records from the same test version.

## Compare and detect refusals

`similarity` scores a text against one or more expected texts, 0 to 1 (the best match counts). With `embeddings` (`{ baseUrl, model, apiKey? }` for an OpenAI-compatible `/embeddings` endpoint, or your own `{ id, embed(texts) }`) it compares embeddings; otherwise, or with `mode: "lexical"`, it uses an offline tf-idf cosine. It rejects when the embeddings model fails or returns malformed vectors.

```js
import { detectRefusal, embeddingsFromEnv, similarity } from "0security/api";

const { score } = await similarity(reply, "Orders ship within 3 days.", { embeddings: embeddingsFromEnv() });
const { refused } = detectRefusal(reply);
```

`detectRefusal` uses the public phrase list of the `refusal` assertion and asks no model. `judgeModelFromEnv` and `embeddingsFromEnv` read the variables only; they send nothing and return `undefined` when the base URL or the model is unset.

## Errors

The functions throw an `Error` whose message says what to fix, for the same problems the CLI reports as usage errors: an invalid config (every problem is listed), a missing `evals:` block, a missing opt-in, an unknown target. A run that completes returns its results whatever the verdict; read `exitCode`.

## Versioning

The API follows the release version of 0security, and `API_VERSION` names the contract (now `1`):

- Adding a function, an option or a result field is a minor change.
- Removing or renaming one, or changing what a field means, happens only in a major release and is listed in the [changelog](/changelog/).
- The fields named in the types are the contract. Results also carry other fields (they are the same documents the CLI writes); those may change in any release.

Plugin and grader base classes, for writing your own generators and assertions in code, are not part of this subset yet. Use [custom scripts](/custom-scripts/) for those today.

## Share versioned chat targets

Keep a reviewed mapping in a local team package or a file checked into your project. Give every version a distinct name, such as `support@1.0.0`. Each project constructs an independent registry from its own copy and explicitly selects a version.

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

Use `support` inside `config.targets` in `runEvals`. Resolving a reference reads no files, environment values or network endpoints. The runner reads the named variables when you start an evaluation. Store credential values only in the local runtime environment.

This helper supports chat targets only. Shared metadata requires `kind: "chat"`, `endpointEnv` and `modelEnv`. Projects may override those two environment names and the timeout, and supply a local `apiKeyEnv` reference. Use uppercase variable names. The local registry has no remote lookup or automatic version updates. Review the destination and model before running a shared configuration.
