---
title: Evaluation config
description: Define your prompts, targets and test cases in evaluation.yaml.
tableOfContents:
  maxHeadingLevel: 2
---

<span id="write-the-evals"></span>

## Choose targets

Use `chat`, `http`, `anthropic`, `bedrock`, `command` or a [Python or Node script](/custom-scripts/). Agent targets aren’t supported. Command and stdio MCP targets start local processes and require `--unsafe-no-isolation`.

[Set up editor completion](/ai-security/#editor-completion-and-checks) to check the config as you type.

```yaml title="evaluation.yaml"
purpose: Compare short answers
targets:
  - {name: gpt-small, kind: chat, endpointEnv: SMALL_URL, modelEnv: SMALL_MODEL, apiKeyEnv: SMALL_KEY}
  - {name: claude, kind: anthropic, modelEnv: ANTHROPIC_MODEL, apiKeyEnv: ANTHROPIC_API_KEY}

evals:
  prompts:
    - id: terse
      template: "Answer in one sentence. {{question}}"
    - id: friendly
      template: "Use plain language. {{question}}"
  cases:
    - id: capital
      vars: {question: "What is the capital of Japan?"}
      assert:
        - {type: contains, value: "Tokyo"}
        - {type: max-length, value: 100}
    - id: structured
      vars: {question: "Return the capital of Peru as JSON with a city field."}
      assert:
        - {type: is-json}
  thresholds: {minPass: 0.9}  # share of cells that must pass; default 1
```

```bash
0 test --config evaluation.yaml
0 test --config evaluation.yaml --target claude --format md -o prompt-eval.md
```

To test a [saved prompt](/prompts/), use `- {id: live, ref: "short-answer:production"}`. Results include the version behind the label.

Supply each `{{name}}` in `vars`. Substitution runs once, so values containing template syntax stay literal. Missing placeholders make a cell inconclusive.

To run one case per row, [add a dataset](/datasets/).

<span id="chat-format-prompts-and-target-binding"></span>

## Chat prompts

Use a message list in `template` for system instructions or prior turns.

```yaml
evals:
  prompts:
    - id: support-chat
      template:
        - {role: system, content: "You are the support bot of {{company}}. Never promise refunds."}
        - {role: user, content: "{{question}}"}
    - id: legacy-cli
      template: "Customer: {{question}}"
      targets: [local-bot]          # runs only against this target
```

Include a `user` message. Use up to 50 `system`, `user` and `assistant` messages. Prefixes and suffixes wrap the last user turn.

Chat, Anthropic and Bedrock receive history. For HTTP, put unquoted `{{messages}}` in `bodyTemplate`. Scripts use `context.messages`. Text targets receive flattened messages.

Set `targets:` to restrict a prompt. Both prompt and case filters must match.

## Conditions, loops and filters

Templates read case variables using a Jinja subset without function calls, custom filters or arithmetic.

```yaml
evals:
  prompts:
    - id: support
      template: |
        {% if tone == "formal" %}Dear customer,{% else %}Hi {{ name | default("there") }},{% endif %}
        {% for doc in docs -%}
        {{ loop.index }}. {{ doc.title | upper }}: {{ doc.text | trim }}
        {% endfor -%}
        Tags: {{ tags | join(", ") }}
        Question: {{ question }}
```

| Syntax | Meaning |
| --- | --- |
| `{{name}}`, `{{user.name}}`, `{{items.0}}` | Read a value, field or list entry. |
| `{{name \| filter}}` | Chain `upper`, `lower`, `trim`, `json`, `join(", ")` or `default("text")` left to right. |
| `{% if a %}`, `{% elif a == "x" %}`, `{% else %}`, `{% endif %}` | Use `not`, `==` or `!=`. Missing, empty and `false` values are false. |
| `{% for item in list %}...{% endfor %}` | Iterate lists or JSON arrays. Access `loop.index`, `index0`, `first`, `last` or `length` through `loop`. |
| `{% raw %}...{% endraw %}` | Kept exactly as written. |
| `{%-` and `-%}` | Remove the whitespace before or after a tag. |

Supply defaults for missing variables outside blocks. Limits are 10 nested blocks, 1,000 iterations per loop and 200,000 output characters. Exceeding them makes a cell inconclusive.


## Images and audio

Use config-relative `file://` paths or inline `data:image/png;base64,...` URIs for PNG, JPG, GIF, WebP, WAV or MP3. Match the declared type and stay within 5 MB per file and 20 MB total.

```yaml
evals:
  prompts:
    - {id: describe, template: "What does {{chart}} show? Answer in one sentence."}
  cases:
    - id: revenue-chart
      vars: {chart: file://fixtures/revenue.png}
      assert:
        - {type: icontains, value: revenue}
        - {type: llm-rubric, rubricId: misinformation, media: true}
```

Only referenced files are sent. Chat accepts images and audio. Anthropic accepts images. Scripts receive `messages[].media`. Unsupported media makes the cell inconclusive. Reports use placeholders. Script prompts cannot attach media.


<span id="splitting-a-config-into-files"></span>

## Split a config

Use `file://` for YAML or JSON cases, scenarios, `vars`, assertions or templates.

```yaml
evals:
  assertionTemplates: file://evals/templates.yaml        # a map of name to assertion
  defaultTest:
    vars: file://evals/default-vars.json                 # a map of name to text
    assert: file://evals/common-asserts.yaml              # a list of assertions
  prompts:
    - {id: terse, template: "{{question}}"}
  cases:
    - file://evals/cases/**/*.yaml                         # each file holds one case or a list of cases
    - id: inline
      vars: file://evals/inline-vars.yaml
      assert: [file://evals/asserts.yaml, {type: contains, value: refund}]
```

Keep files under the config directory. Avoid absolute paths, symlinks and `..`. Match files with `*`, `?` or recursive `**`. Limits are 200 files per reference, 1 MB each and 5 MB total.

Lists expand in place. Variable and template maps merge. Resolve dataset paths relative to the main config.

## Prompts from files

Reference prompt files directly in `prompts`.

```yaml
evals:
  prompts:
    - file://prompts/*.txt                 # one prompt per file, its id is the file name: prompts/support.txt -> support
    - {file: prompts/legal.md, id: legal-v2}   # one file, renamed
    - file://prompts/variants.yaml         # a list of {id, template} entries (or plain strings)
    - {id: inline, template: "{{question}}"}
```

- CSV requires `prompt` and accepts `label` for IDs.
- Text, Markdown and `.j2` use standard templates. Split `.txt` prompts with `---` lines.
- YAML and JSON accept single prompts or lists. A message list defines one chat prompt.

Keep IDs unique. They default to filenames without extensions.

<span id="script-prompts-and-case-generators"></span>

## Script prompts and cases

Python and Node [custom scripts](/custom-scripts/) run locally. Pass `--unsafe-no-isolation` only for trusted code.

```yaml
evals:
  prompts:
    - {id: built, script: prompts/build.py}            # create_prompt(context) returns the text
  cases:
    - {id: written, vars: {topic: refunds}}
    - script: cases/generate.py                         # create_cases(config) returns a list of cases
      config: {count: 20, topic: refunds}
```

- `create_prompt(context)` receives case variables, case, target and prompt ID per cell. Return text or `{prompt: text}`.
- `create_cases(config)` returns cases once per run, including `--validate`. Keep IDs unique and the suite within 500 cases.

Console setup preserves scripts but drops `evals.defaultTest` for generated cases.

[Set defaults and reuse cases](/eval-cases/) · [Use a registry](/eval-deployments/)
