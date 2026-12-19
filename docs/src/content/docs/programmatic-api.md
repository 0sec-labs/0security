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

Options:

| Option | Default | Meaning |
| --- | --- | --- |
| `config` | required | Path, YAML/JSON text, or object. A string with a line break or starting with `{` is text; any other string is a path. |
| `targets` | none | Function targets, run next to the config's targets. With them, the config may have no `targets:`. |
| `target` | every target | Evaluate only the target with this name. |
| `baseDir` | the config's folder, else the current one | Where relative paths in the config (datasets, scripts) resolve. |
| `env` | `process.env` | Where the config's `*Env` names are read: endpoints, models, keys, the judge. |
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
