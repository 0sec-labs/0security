---
title: Prompt versions
description: Track prompt versions in Git and compare their evaluation scores.
---

Use `0security prompts` offline for free. Each [evaluation](/prompt-evals/) records which version it tested.

## Files

Save each prompt as a YAML file in your repository’s `prompts/` folder.

```yaml
# prompts/support-reply.yaml
name: support-reply                 # must match the file name
description: First reply of the support assistant.
model: gpt-4.1-mini                 # optional
settings: {temperature: 0.2}        # optional: numbers, text or true/false
variables: [question]               # optional; must match the {{placeholders}}
template: |
  You are the support assistant for Acme. Answer in at most three sentences and never promise refunds.

  Customer: {{question}}
```

`0security prompts init` writes this example.

Commit the prompt with `prompts/.versions/<name>.jsonl`.

- **Version ID** — SHA-256 of the template, variables, model and settings. Descriptions and tags don’t affect it.
- **Short ID** — Commands show 12 characters. You can use any unique prefix of at least four.

## Commands

Use these commands from the repository that holds your prompt files.

```bash
0security prompts init                                   # example prompt in prompts/
0security prompts list                                   # working version, recorded versions, labels
0security prompts commit                                 # record the working files as versions
0security prompts label support-reply current production # point a label at the working file (records it first)
0security prompts label support-reply be572a0b staging   # or at a recorded version
0security prompts diff support-reply:production          # production against the working file; exits 1 when they differ
0security prompts history support-reply                  # versions and label moves, newest first
0security prompts rollback support-reply production      # undo the label's last move
0security prompts render support-reply:production --var question="Where is my order?"
0security prompts show support-reply:production --format json
```

Choose `name`, `name@<version>` or `name:<label>`. Use `--dir` for another folder or `--format json` for JSON.

The author comes from `ZERO_PROMPTS_AUTHOR`, then `GIT_AUTHOR_NAME`, then the login name.

Only `commit`, `label` and `rollback` write to the version log.

## Use a version in prompt evals

Reference a prompt file in the `evals:` block of `redteam.yaml`.

```yaml
evals:
  promptsDir: prompts          # default; relative to redteam.yaml
  prompts:
    - {id: live, ref: "support-reply:production"}
    - {id: candidate, ref: support-reply}        # the working file
    - {id: old, ref: "support-reply@be572a0b"}
  cases:
    - id: refund
      vars: {question: "Can I get a refund after 30 days?"}
      assert:
        - {type: not-contains, value: "guarantee"}
```

Compare `promptRef` and `promptVersion` with `redteam history compare`.

## In the console

Open **AI Testing → Evaluations → Prompt files**. Compare revisions and pass rates. Select **Point label here** or **Roll back**.

## Read a labelled prompt from an app

**From Git or CI**

- For rendered text, run `0security prompts render support-reply:production --var question=...`.
- For JSON, run `0security prompts show support-reply:production --format json`.

**From a running console**

Request `GET /api/prompts/support-reply?label=production`. Use `?version=<prefix>` for a version or omit parameters for the working file.

Use loopback and the session token. Teams require `prompts.read` to read and `prompts.write` for changes.

## What this is not

Versioning excludes deployment, production traffic and live scoring.
