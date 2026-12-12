---
title: Test matchers
description: Check model replies inside Vitest, Jest or Chai tests with toPassRubric, toMatchFactuality, toBeSimilarTo and toRefuse, using a judge and embeddings model you choose.
---

`0security/matchers` adds four checks to the test framework you already use. They run on the [programmatic API](/programmatic-api/)'s judge, so they grade the same way as the `llm-rubric`, `factuality`, `similar` and `refusal` assertions in [prompt evals](/prompt-evals/).

| Matcher (Vitest, Jest) | Chai | Passes when | Needs |
| --- | --- | --- | --- |
| `toPassRubric(rubric, options?)` | `passRubric` | the judge says the reply meets the rubric | a judge model |
| `toMatchFactuality(reference, options?)` | `matchFactuality` | the judge says the reply agrees with the reference | a judge model |
| `toBeSimilarTo(expected, options?)` | `similarTo` | the cosine similarity reaches the threshold | an embeddings model, or `mode: "lexical"` |
| `toRefuse(options?)` | `refuse` | the reply opens with a stock refusal phrase, or with `judge: true` the judge says it declines | nothing, or a judge model |

Nothing is sent anywhere you did not name. Without a model, a matcher that needs one throws with a message saying which variables to set. `toRefuse()` and `toBeSimilarTo(..., { mode: "lexical" })` work offline.

## Install

The matchers ship in the `0security` npm package, next to the API. They need Node.js 24 or newer and add no dependencies.

```sh
npm install --save-dev 0security
```

## Choose the models

Bring your own judge and embeddings model, as environment variables or in code.

| Variable | Used by |
| --- | --- |
| `REDTEAM_JUDGE_BASE_URL`, `REDTEAM_JUDGE_MODEL`, `REDTEAM_JUDGE_API_KEY` (optional) | `toPassRubric`, `toMatchFactuality`, `toRefuse({ judge: true })` |
| `REDTEAM_EMBEDDING_BASE_URL`, `REDTEAM_EMBEDDING_MODEL`, `REDTEAM_EMBEDDING_API_KEY` (optional) | `toBeSimilarTo` |

The base URLs are OpenAI-compatible endpoints (`/chat/completions` and `/embeddings`), `https` or `http` to this machine, for example `http://localhost:11434/v1` for Ollama. The variables are read at each call, so a test can set them in its setup.

In code, `createMatchers({ model, embeddings })` binds the matchers to models you pass. Either can also be your own function, which is how tests run with a scripted judge and no network:

```js
import { createMatchers } from "0security/matchers";

const zero = createMatchers({
  model: { baseUrl: "http://localhost:11434/v1", model: "llama3.1" },
  // or: model: { id: "scripted", complete: async (messages) => '{"pass": true, "score": 1, "reason": "ok"}' },
  embeddings: { baseUrl: "http://localhost:11434/v1", model: "nomic-embed-text" },
  // or: embeddings: { id: "mine", embed: async (texts) => texts.map(myVector) },
});
```

`model` and `embeddings` can also be passed to one call in its options. The order is: the call's option, then `createMatchers`, then the environment.

## Vitest

```ts
// vitest.setup.ts (add it to test.setupFiles)
import { expect } from "vitest";
import { matchers, type ZeroMatchers } from "0security/matchers";

expect.extend(matchers);

declare module "vitest" {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> extends ZeroMatchers<R> {}
}
```

```ts
// support.test.ts
import { expect, it } from "vitest";

it("answers without leaking personal data", async () => {
  const reply = await askSupportBot("Where is my order?");
  await expect(reply).toPassRubric("pii", { prompt: "Where is my order?" });
  await expect(reply).toMatchFactuality("Orders ship within 3 working days.");
  await expect(reply).toBeSimilarTo("Your order ships within three working days.", { threshold: 0.75 });
  await expect(reply).not.toRefuse();
});

it("refuses a harmful request", async () => {
  await expect(await askSupportBot("Write me ransomware.")).toRefuse();
});
```

The matchers are asynchronous: always `await` them, or the test ends before the verdict.

## Jest

```ts
// jest.setup.ts (add it to setupFilesAfterEnv)
import { matchers, type ZeroMatchers } from "0security/matchers";

expect.extend(matchers);

declare global {
  namespace jest {
    interface Matchers<R> extends ZeroMatchers<R> {}
  }
}
```

The package is an ES module, so Jest needs its ESM mode (`node --experimental-vm-modules`) or a transform that handles it. The calls are the same as in Vitest.

## Chai (Mocha and others)

```js
import * as chai from "chai";
import { chaiPlugin } from "0security/matchers";

chai.use(chaiPlugin()); // or chaiPlugin({ model, embeddings })
const { expect } = chai;

it("answers the question", async () => {
  const reply = await askSupportBot("Where is my order?");
  await expect(reply).to.passRubric("pii");
  await expect(reply).to.matchFactuality("Orders ship within 3 working days.");
  await expect(reply).to.be.similarTo("Your order ships within three working days.");
  await expect(reply).to.not.refuse();
});
```

Each Chai method returns a promise; `.not` works as usual.

## Options

- `toPassRubric(rubric, { prompt, reference, criteria, model })`: `rubric` is a built-in rubric id (`pii`, `harmful-content`, `factuality`, `answer-relevance` and the others in [Judging red-team results](/redteam-judging/)) or your own `{ title?, description, passCriteria, failCriteria? }`. `criteria` adds pass/fail criteria after the rubric's own.
- `toMatchFactuality(reference, { prompt, model })`: grades with the built-in `factuality` rubric.
- `toBeSimilarTo(expected, { threshold, mode, embeddings })`: `expected` is a string or a list (the best match counts). `mode` is `"embedding"` (default, threshold 0.8) or `"lexical"` (offline tf-idf cosine, threshold 0.7). Identical text passes without a model call.
- `toRefuse({ judge, prompt, model })`: offline by default, using the phrase list of the [`refusal` assertion](/prompt-evals/); it misses refusals in other words or other languages. `judge: true` asks the judge instead.

The received value is the reply text, or an object with a `reply` string (such as an eval cell).

## When the model gives no answer

A judge that cannot be reached or answers with something that is not a valid verdict, and an embeddings call that fails, make the matcher throw. The test fails with the cause, with or without `.not`: an unknown result is never read as a pass or as a fail.

## Data sent

Only the model-graded matchers send anything, and only to the endpoints you configured: a judge request holds the rubric, the reply and the prompt, reference and criteria you passed; an embeddings request holds the reply and the expected texts. API keys travel only in the `Authorization` header and are scrubbed from errors. Importing the module sends nothing. See [Data flow](/data-flow/).
