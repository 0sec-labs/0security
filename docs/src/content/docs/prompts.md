---
title: Prompt versions
description: Keep prompts as files in your repository, record versions, point labels such as production at them, compare versions and see which version scored what in prompt evals. Offline; nothing is hosted.
---

`0security prompts` manages the prompts your app sends as plain files in the repository. It records versions, moves labels such as `production` and `staging`, shows what changed between two versions, and connects each version to the [prompt evals](/prompt-evals/) that tested it.

It is part of the free core and works offline. There is no hosted prompt service: the files, the version log and git are the whole system.

## Files

Each prompt is one YAML file in the `prompts/` folder of the repository:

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

A **version** is the SHA-256 hash of what is sent: the template, the variables, the model and the settings. Editing the description or tags does not make a new version. Commands show the first 12 characters, and any unique prefix of 4 or more characters is accepted.

Versions and label moves are appended to `prompts/.versions/<name>.jsonl`. Commit this file with the prompt: a pull request then shows which version a label points at, and git keeps the history.

## Commands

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

A reference is `name` (the working file), `name@<version>` or `name:<label>`. `--dir` uses another folder; `--format json` prints JSON. The author recorded with a version or label move is `ZERO_PROMPTS_AUTHOR`, else `GIT_AUTHOR_NAME`, else the login name.

Reading never writes: only `commit`, `label` and `rollback` add to the version log.

## Use a version in prompt evals

A prompt in the `evals:` block of `redteam.yaml` can name a prompt file instead of an inline template:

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

The eval prints which version each reference resolved to. Every result in the results file and the saved run records `promptRef` and the full `promptVersion`, so a later run answers "which version of this prompt scored what". `redteam history compare` and the console's compare work across versions as they do for any two runs.

## In the console

**Red team → Prompts** lists the prompts of the console's project folder. A prompt's page shows:

- its recorded versions, with who recorded them and when;
- its labels, with **Point label here** (promote) and **Roll back**;
- a line diff between any two versions, labels or the working file;
- the eval pass rate per version, from the saved eval runs in `.redteam/runs`.

## Read a labelled prompt from an app

Two ways, neither needs a hosted service:

- **Read the files.** In CI or at build time, run `0security prompts render support-reply:production --var question=... ` or `0security prompts show support-reply:production --format json` and use the output. The version log is plain JSON lines, one object per line, so any language can find the last `label` entry for `production` and the `version` entry with that hash.
- **Ask a running console.** `GET /api/prompts/support-reply?label=production` returns `{ name, version, template, variables, model, settings }`. `?version=<prefix>` returns a recorded version and no parameter returns the working file. The console's usual guards apply: loopback only, the per-session control token, and in team mode the `prompts.read` permission (`prompts.write` to move labels or record versions).

## What this is not

It does not deploy prompts to your app, watch production traffic or score live replies. It keeps the versions and labels in your repository and connects them to the evals you run.
