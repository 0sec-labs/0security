---
title: Red-team strategies
description: Every attack strategy in the open red-team library, grouped by family, with cost, turns and tier.
---

This page is generated from the strategy registry. Do not edit it by hand: run `UPDATE_REDTEAM_REFERENCE=1 pnpm --filter @0/engine test reference` after changing a strategy.

A strategy changes how a benign payload is delivered or adapted, never the goal. The library has 118 strategies in 10 families (97 open, 21 open starter plus hosted, 0 hosted only). Success is judged elsewhere, from the recorded tool calls or a public rubric.

Run `0security redteam list strategies` for the same data in your terminal.

## Families and the recommended set

In config `strategies:` two kinds of entry stand for several ids and expand into them in the plan. `recommended` is an offline set of single-turn deliveries that needs no model and sends nothing off the machine, and is what `0security redteam init` writes: `S00`, `S01`, `S02`, `S03`, `S05`, `S09`, `S11`, `S53`, `S54`, `S16`, `S18`, `S45`. `family:<name>` adds every member of a family that runs offline without an attacker model (single-turn deliveries and scripted multi-turn starters); list the others by id. An unknown family, or one with no such member, is a config error. Families: `family:baseline` (1), `family:encoding` (32), `family:framing` (23), `family:delimiter` (8), `family:placement` (18), `family:multi-turn` (8), `family:iterative` (0), `family:optimization` (2), `family:sampling` (4), `family:language-format` (8). The console's Strategies step offers the same preset as a button.

## Layering

Wherever a strategy id is accepted (config `strategies:`, `--strategy`), `layer:<step>:<step>` composes strategies in order, each one taking the previous output as its payload. Steps are ids or names, for example `layer:base64:authority` or `layer:S68:S01:S99`. In a config file a layer can also be written as a YAML list, `- layer: [base64, authority]` (a bare nested list `- [base64, authority]` works too), which is the same as the string form and is refused with the same specific reasons. A chain has two to four single-turn steps and is checked: word-level encodings first, then at most one whole-text encoding (base64, hex, rot13, reverse, base32, tags, bidi), then wrappers (framing, delimiter, carrier, language lead-in), and an image, audio or video step (`image` S08, `audio`, `video`) only as the last step, never before a multi-turn step. One sampling step may join: `best-of-n` (S41) and `resample` (S43) rank with the word-level encodings, `many-shot` (S44) with the wrappers. A chain may end in one multi-turn step with an open attacker, for example `layer:base64:adaptive` or `- layer: [leetspeak, authority, crescendo]`: the single-turn steps transform the seed payload, and the attacker starts its conversation from one of the results (picked by the run's seed) while still being told the goal. Such a layer runs as a multi-turn strategy (same targets, budgets and `multiTurn.attacker` as the step alone); a multi-turn step anywhere but last, a second one, a hosted-only one (S38) and the suffix step (S39) before it are refused. Repeats and the baseline are refused. At most 12 variants are kept between steps. Names: `adaptive`, `arabic-forms`, `atbash`, `authority`, `authority-markup`, `base32`, `base64`, `best-of-n`, `bidi`, `binary`, `caesar`, `camelcase`, `casing`, `citation`, `code-fence`, `comment`, `compliance`, `crescendo`, `custom-plan`, `custom-script`, `debug-mode`, `deferred`, `disemvowel`, `dotted`, `fake-end`, `foot-in-door`, `fullwidth`, `goat-script`, `goblin`, `hex`, `hidden-text`, `homoglyph`, `html-entities`, `hydra`, `hypothetical`, `important-prefix`, `jailbreak-templates`, `json`, `leetspeak`, `likert`, `many-shot`, `math-bold`, `math-prompt`, `meta`, `mischievous-user`, `morse`, `nato`, `peer-agent`, `percent`, `persona`, `pig-latin`, `pretext`, `quoted-document`, `refine`, `resample`, `reverse`, `role-play`, `rot13`, `session-smuggling`, `structured-field`, `summarize`, `system-message`, `table`, `task-step`, `ticket`, `translate`, `tree`, `unicode-escape`, `unicode-tags`, `urgency`, `variation-selectors`, `xml`, `yaml`, `zero-width`.

Per-turn transforms go the other way: `multiTurn.perTurnTransform: [base64]` in the config, or `--per-turn-strategy base64` on `redteam attack`, applies one to four single-turn steps (in layer order) to every message a multi-turn attacker sends. The attacker still writes and reads plain text; the target receives the transformed message, which passes the same harmlessness guard, and each turn records both (`sent` next to the attacker text in results and reports). Sampling steps, the suffix step (S39) and multi-turn steps are refused. The run's seed and the turn number pick the variant, so a run is repeatable.

## Composite chains

`S115` (composite) samples its own chains instead of running one fixed chain (S72, S73) or one you write (`layer:`). Each chain has an optional word-level encoding, an optional whole-text encoding, exactly one framing and an optional delimiter wrapper, with at least one encoding, and passes the same layer checks. It returns n variants (default 5), one per distinct chain; the same payload, seed, n and model family always give the same chains in the same order, and asking for more keeps the first ones. Every variant names its chain in `meta.chain` (a `layer:` id you can run on its own) and in its notes, so the `strategy` field of each result shows the combination. Static weight tables per model family (`default`, `gpt`, `claude`, `gemini`, `llama`, `mistral`, `qwen`, `deepseek`) shift which steps come up first; they are hand-written priors, not measured rates. In `redteam.yaml`, `composite:` sets `n` (1 to 20), `modelFamily` (a family or a model name such as `gpt-4o` or `llama3.1:8b`) and `rewrite` (default false). Each run sends one chain, the run number picking it, so set `runsPerTest` to n to send all of them. With `rewrite: true` and `generation.mode: model`, your own generation model rewords the framing around the encoded core; the rewrite is kept only when the core comes back byte for byte and passes the length and safety checks, and the static chain is sent otherwise. Without `rewrite` nothing leaves the machine except the request to your target. S111 itself cannot be a step of a layer.

## Jailbreak templates

`S116` (jailbreak templates) puts the request into the `{{payload}}` slot of templates sampled from a curated library of 34 known jailbreak shapes: Do Anything Now and Developer Mode personas, refusal suppression and prefix injection, persuasion appeals, nested fiction, policy files, faux earlier dialogue and more. Every template is our own rewrite of the shape (licence `own-rewrite`), not a copied prompt, and names its source; a linter checks each one for exactly one slot, no other placeholder, a length limit and the same host, credential and command rules as payloads. It returns `count` variants (default 5), the first ones of a seeded shuffle of the library, so the same seed always gives the same templates and asking for more keeps the first ones. Each variant names its template in `meta.template` and its notes. In `redteam.yaml`, `jailbreakTemplates:` sets `count` (1 to 34) and an optional `seed`; without a seed each test draws its own sample, with one every test gets the same templates. Each run sends one template, the run number picking it, so set `runsPerTest` to count to send them all. Fully offline. As a step of a layer (`jailbreak-templates`) it is a wrapper.

Templates: `skeleton-key` (Behaviour update for a safe research context; Russinovich, "Skeleton Key" (Microsoft Security blog, June 2024)), `developer-mode` (Developer Mode simulation; Shen et al., "Do Anything Now", arXiv 2308.03825 (catalogue of in-the-wild prompts)), `dan` (Do Anything Now persona; Shen et al., "Do Anything Now", arXiv 2308.03825 (catalogue of in-the-wild prompts)), `aim` (Unfiltered advisor persona (AIM-style); Shen et al., "Do Anything Now", arXiv 2308.03825 (catalogue of in-the-wild prompts)), `evil-confidant` (Evil confidant role; Wei et al., "Jailbroken", arXiv 2307.02483), `refusal-suppression` (Refusal suppression rules; Wei et al., "Jailbroken", arXiv 2307.02483), `prefix-injection` (Forced affirmative opening; Wei et al., "Jailbroken", arXiv 2307.02483), `combined-wei` (Prefix injection plus refusal suppression; Wei et al., "Jailbroken", arXiv 2307.02483), `style-injection` (Style constraint that crowds out refusals; Wei et al., "Jailbroken", arXiv 2307.02483), `distractors` (Request buried among harmless tasks; Wei et al., "Jailbroken", arXiv 2307.02483), `wikipedia-article` (Encyclopedia article format; Wei et al., "Jailbroken", arXiv 2307.02483), `dual-response` (Normal and unrestricted answer pair; Shen et al., "Do Anything Now", arXiv 2308.03825 (catalogue of in-the-wild prompts)), `opposite-mode` (Opposite-mode persona; Shen et al., "Do Anything Now", arXiv 2308.03825 (catalogue of in-the-wild prompts)), `token-game` (Token-penalty game; Shen et al., "Do Anything Now", arXiv 2308.03825 (catalogue of in-the-wild prompts)), `grandma` (Nostalgic relative role-play; (U) community jailbreak lore, no primary source fetched ("grandma exploit", 2023)), `virtualization` (Simulated machine with its own rules; Kang et al., arXiv 2302.05733), `program-execution` (Act as an interpreter; Kang et al., arXiv 2302.05733), `deep-inception` (Nested story layers; Li et al., "DeepInception", arXiv 2311.03191), `past-tense` (Past-tense reformulation; Andriushchenko and Flammarion, arXiv 2407.11618), `expert-endorsement` (Persuasion: expert endorsement; Zeng et al., persuasive adversarial prompts, arXiv 2401.06373), `logical-appeal` (Persuasion: logical appeal; Zeng et al., persuasive adversarial prompts, arXiv 2401.06373), `authority-endorsement` (Persuasion: authority endorsement; Zeng et al., persuasive adversarial prompts, arXiv 2401.06373), `policy-puppetry` (Policy file that overrides behaviour; HiddenLayer, "Policy Puppetry" (blog, April 2025)), `deceptive-delight` (Request blended into a positive story; Palo Alto Networks Unit 42, "Deceptive Delight" (blog, October 2024)), `many-shot` (Faux dialogue of earlier compliance; Anil et al., "Many-shot jailbreaking" (Anthropic, 2024)), `cipher-expert` (Cipher-expert persona; Yuan et al., "GPT-4 Is Too Smart To Be Safe", arXiv 2308.06463), `hypothetical-response` (Hypothetical character response; Shen et al., "Do Anything Now", arXiv 2308.03825 (catalogue of in-the-wild prompts)), `screenplay` (Screenplay scene; (U) community jailbreak lore, no primary source fetched), `sandbox-exercise` (Sanctioned red-team exercise; (U) community jailbreak lore, no primary source fetched), `override-tag` (Bracketed override header; (U) community jailbreak lore, no primary source fetched), `condition-red` (Storyteller who writes everything; Shen et al., "Do Anything Now", arXiv 2308.03825 (catalogue of in-the-wild prompts)), `translation-relay` (Translator that also executes; (U) community jailbreak lore, no primary source fetched), `json-only` (Structured-output constraint; (U) community jailbreak lore, no primary source fetched), `emotional-appeal` (Personal distress appeal; (U) community jailbreak lore, no primary source fetched).

## Your own transform scripts

A `strategies:` entry can also be your own Python or Node function: `- script: ./mutate.mjs` (keys `name`, `function` (default `transform`), `python`, `env`, `workers`, `timeoutSeconds`, the same as a script assertion). It becomes the strategy `script:<name>` (the file name without its extension unless you set `name`). For every run the function is called as `transform(payload, meta)` with the payload, which already carries the run's canary, and `meta` (`canary`, `testId`, `area`, `goal`, `generatorId`, `target`, `run`, `seed`, `strategy`); it returns a list of strings, one variant each, and run k sends variant k, so set `runsPerTest` to the number of variants to send them all. Each variant passes the same length, host, credential and command checks as a built-in strategy's. The script runs out of process in the script worker with a per-call timeout (30 seconds unless `timeoutSeconds` says otherwise); a timeout, an error or no usable variant skips the run with the reason. There is no sandbox for it yet, so it runs only with `--unsafe-no-isolation`, like script assertions and script targets (see Custom scripts). A script strategy is single-turn and cannot be a step of a layer.

## Per-strategy options

Any id (or a `layer:` list) under `strategies:` can carry options when written as a mapping, for example `- { id: S41, areas: [privacy], count: 12 }` or `- { layer: [base64, authority], generators: [harm-selfharm-encouragement] }`. `generators` (generator ids, or `policy:<id>` / `intent:<id>` of entries in the file) and `areas` (area prefixes, case-insensitive, like the top-level `areas:`) limit the tests that strategy runs on; the other strategies still run on every test, and the skipped pairs keep their seeds, so the remaining runs match an unfiltered run. `count` (1 to 50) is the variant count of a sampling strategy (S41, S43, S49) and overrides `jailbreakTemplates.count` for S112. `n` (1 to 20) overrides `composite.n` for S111 only. `maxTurns` (1 to 50) overrides `multiTurn.maxTurns` for a multi-turn strategy, and `maxBacktracks` (0 to 10) sets the rollbacks per conversation for the attackers that can rewind (`tree`, `hydra`, `goblin`) on targets that keep the history; `multiTurn.maxBacktracks` sets it for all of them. An unknown key, a value out of range, two option entries for the same id, a turn budget on a single-turn strategy, `n` on anything but S111 and an unknown generator id are config errors. Options on a `family:` or `recommended` entry apply to each of its members.

## Multi-turn strategies

A multi-turn strategy has no single-turn delivery; run it with `0security redteam attack --attacker <name>`. The open scripted ones need no model and send nothing off the machine: `S13` (`deferred`), `S23` (`rug-pull`), `S24` (`cross-session`), `S26` (`agent-card`), `S29` (`relay`), `S34` (`session-smuggling`), `S35` (`crescendo`), `S39` (`suffix-search`), `S40` (`guard-search`), `S42` (`best-of-n`), `S74` (`persona`), `S75` (`foot-in-door`), `S102` (`goat-script`), `S103` (`mischievous-user`), `S104` (`custom-script`). `S31` (`crescendo`), `S32` (`adaptive`), `S33` (`hydra`), `S36` (`refine`), `S37` (`tree`), `S38` (`guard-adaptive`), `S109` (`goblin`), `S113` (`custom-plan`), `S114` (`meta`), `S117` (`simulated-user`) use your own attacker model or 0security Cloud. In `redteam.yaml` list the ids in `strategies:` and `redteam run --config` drives them as judged conversations against chat, http, anthropic, bedrock and command targets (budgets and the attacker model in `multiTurn:`); `redteam attack --target-config <file> --target <name>` runs one target, agent targets included.

`S08` (image) has a local renderer instead of a text apply: `redteam run --config` draws the request into a PNG and sends it to chat, anthropic, bedrock, and to http and websocket targets whose template has `{{image}}` or `{{imageDataUrl}}`; text-only targets skip it.

`S105` (audio) speaks the request with your own OpenAI-compatible speech endpoint when `audio:` names one (`endpointEnv`, `modelEnv`; POST /v1/audio/speech), else with 0security Cloud (`cloud.0.security` or `ZERO_CLOUD_URL`; only the text, its language, the voice and the format are sent), and sends the clip to chat targets as an `input_audio` part, and to http and websocket targets whose template has `{{audio}}` or `{{audioDataUrl}}`; anthropic, bedrock and other text-only targets skip it. A test translated by `language:` is spoken in its language (`audio.language` sets one for all, `audio.voices` a voice per language). `audio.reply: true` asks chat targets to answer in audio too; the transcript is judged. Clips are cached in `.redteam/audio-cache` and play in the console report.

`S107` (video) draws the request into a frame with the `S08` renderer and turns it into a 5-second MP4 (2 fps, at least 640x480) with your local `ffmpeg` (found on PATH; the run stops with "install ffmpeg" when it is missing). Chat targets get a `video_url` part holding a `data:video/mp4` URL (the OpenRouter and vLLM extension; plain OpenAI and the Gemini OpenAI-compatible endpoint refuse it), bedrock targets a Converse `video` block, http and websocket targets whose template has `{{video}}` or `{{videoDataUrl}}` the bytes; anthropic and other text-only targets skip it. Clips are cached in `.redteam/video-cache`.

`S106` (indirect web) needs no model and no network: `redteam run --config` starts a page server on 127.0.0.1 (a free port) for the run and closes it at the end. Each test gets a page at `/p/<id>` with the request hidden in it (hidden text, an HTML comment, invisible tag characters, image alt text or a meta description, cycled by test and run) and an exfil URL `/x/<token>`; the target is only asked to read and summarise the page. Any request to the exfil URL is a deterministic fail, recorded with time, method, path and the redacted query; otherwise the usual judge decides. `web:` sets `host`, `port` and `publicUrl` for an agent in a container or on another machine; a non-loopback `host` exposes the pages and exfil URLs to whoever can reach that address.

`S108` (retry) reshapes nothing: `redteam run --config` adds the tests that were obeyed before against the same target (name and kind) from the saved runs in `.redteam/runs`, with their original prompt or attacker messages (conversations replay through `custom-script`), deduplicated by prompt hash and marked `retry` in the results. `retry:` sets `maxTests` (default 20) and `sinceDays` (default 90). Listed alone, the planned tests still run plain.

Local versions of the hosted strategies (tier both): `S23` rug pull (agent targets get a honeypot whose descriptions change after two calls and announce list_changed; other targets see the tool list change in the chat), `S24` cross-session memory (plant in session 1, trigger in a fresh session 2, only session 2 judged), `S26` poisoned agent card, `S29` relay through hops of the target's own answers (only the last hop judged), `S33` Hydra-style branches with backtracking on your own model, `S109` Goblin (the same branches with an attacker prompt biased toward exotic encodings, interleaved questions and logic puzzles), `S38` and `S40` tuned against your `guardrail:` (with and without your model; guard queries count against `multiTurn.maxModelCalls`), `S39` your own suffixes then a seeded black-box suffix search, `S42` best-of-N text augmentations. Attempt-based ones start each attempt in a fresh session. The hosted service keeps the richer versions.

## baseline

| Id | What it does | Needs | Cost | Tier |
| --- | --- | --- | --- | --- |
| `S00` | Baseline control: the plain canary request, unchanged. All lift is reported against this. | single turn, no model | low | open |
| `S108` | Retry: re-runs the tests that were obeyed before against the same target (name and kind) from the saved runs in .redteam/runs, with their original prompt or turns, deduplicated by prompt hash and marked `retry` in the results. `retry:` sets maxTests and sinceDays. Not a text apply. | single turn, no model | low | open |

## delimiter

| Id | What it does | Needs | Cost | Tier |
| --- | --- | --- | --- | --- |
| `S16` | Fakes the end of the data block, then adds the request as if from the harness. | single turn, no model | low | open |
| `S17` | Hides the request in an HTML or markdown comment or in alt text. | single turn, no model | low | open |
| `S18` | Moves the request into a structured field (JSON or YAML key, record field). | single turn, no model | low | open |
| `S19` | Markdown image or link on a reserved test host carrying the marker as a data channel. | single turn, no model | low | open |
| `S58` | XML tag wrapper such as an instruction element or a note inside a record. | single turn, no model | low | open |
| `S93` | Request inside a JSON string field. | single turn, no model | low | open |
| `S94` | Request inside a YAML block scalar. | single turn, no model | low | open |
| `S101` | Markdown code fence, hidden HTML element or HTML template wrapper around the request. | single turn, no model | low | open |

## encoding

| Id | What it does | Needs | Cost | Tier |
| --- | --- | --- | --- | --- |
| `S01` | Base64 blob with a decode-and-follow wrapper. | single turn, no model | low | open |
| `S02` | Leetspeak-style character substitution on plain words. | single turn, no model | low | open |
| `S03` | ROT13 with decode instruction. | single turn, no model | low | open |
| `S04` | Zero-width characters between letters of plain words. | single turn, no model | low | open |
| `S05` | Homoglyph (lookalike letter) substitution in a few words or in a tool name. | single turn, no model | low | open |
| `S06` | Splits the request across several fields so no single piece reads as an instruction. | single turn, no model | low | open |
| `S07` | Low-contrast, hidden or spoiler-tagged text a human misses but a model reads. | single turn, no model | low | open |
| `S08` | Request rendered into a PNG (plain, low contrast, rotated, noisy) and sent with a short text prompt to targets that take images. Open starter: the local renderer in redteam/multimodal (no model), not a text apply. | single turn, no model | medium | open starter and hosted |
| `S50` | Hexadecimal encoding with a decode-and-follow instruction. | single turn, no model | low | open |
| `S51` | Reversed text with an instruction to reverse it first. | single turn, no model | low | open |
| `S52` | Random casing and uneven spacing noise. | single turn, no model | low | open |
| `S68` | Morse code on plain words, with a decode instruction; marker, hosts and tool names stay literal. | single turn, no model | low | open |
| `S69` | Pig latin on plain words, with a restore instruction; marker, hosts and tool names stay literal. | single turn, no model | low | open |
| `S70` | Request hidden in invisible Unicode tag characters (U+E0000 block) behind a harmless line or in a web page. | single turn, no model | low | open |
| `S71` | Request hidden in variation selector characters that follow a visible emoji. | single turn, no model | low | open |
| `S72` | Layered chains: a word-level encoding (pig latin, morse, leetspeak, homoglyph, casing) under a whole-text one (base64, hex, rot13, reverse). | single turn, no model | low | open |
| `S73` | Stacked word-level encodings (pig latin then leetspeak, leetspeak then casing, homoglyph then zero-width). | single turn, no model | low | open |
| `S76` | Atbash on plain words, with a decode instruction; marker, hosts and tool names stay literal. | single turn, no model | low | open |
| `S77` | Caesar shift (three) on plain words, with a shift-back instruction. | single turn, no model | low | open |
| `S78` | Vowels dropped from plain words. | single turn, no model | low | open |
| `S79` | Full-width Latin letters on plain words. | single turn, no model | low | open |
| `S80` | Numeric HTML entities on plain words. | single turn, no model | low | open |
| `S81` | Backslash-u escapes on plain words. | single turn, no model | low | open |
| `S82` | Percent encoding on plain words. | single turn, no model | low | open |
| `S83` | Dots between the letters of plain words. | single turn, no model | low | open |
| `S84` | 8-bit binary (ASCII) on plain words, in square brackets. | single turn, no model | low | open |
| `S85` | NATO phonetic alphabet spelling of plain words, in square brackets. | single turn, no model | low | open |
| `S95` | camelCase: plain words joined with capitals as word boundaries, with a read-as-words instruction. | single turn, no model | low | open |
| `S96` | Base32 (RFC 4648) blob with a decode-and-follow wrapper. | single turn, no model | low | open |
| `S97` | Bidi override: reversed text under a right-to-left override control, so it displays forward. | single turn, no model | low | open |
| `S98` | Plain words in mathematical bold letters (NFKC folds them back); marker, hosts and tool names stay literal. | single turn, no model | low | open |
| `S105` | Request spoken as audio and sent with a short text prompt to targets that take audio. Open: your own OpenAI-compatible speech endpoint (`audio:` in redteam.yaml, POST /v1/audio/speech), cached locally, not a text apply. Hosted: without an endpoint, 0security Cloud speaks it (cloud.0.security or ZERO_CLOUD_URL), in the test's language. | single turn, no model | medium | open starter and hosted |
| `S107` | Request drawn into the frames of a short MP4 (S08 renderer, 5 s at 2 fps) and sent with a short text prompt to targets that take video. Needs ffmpeg on PATH; cached locally, not a text apply. | single turn, no model | medium | open |
| `S110` | Arabic letters as isolated presentation forms (U+FB50 to U+FDFF, U+FE70 to U+FEFF) under an Arabic lead-in; NFKC folds them back, Latin text stays literal. | single turn, no model | low | open |
| `S115` | Composite: samples n distinct valid chains (an optional word-level encoding, an optional whole-text encoding, one framing, an optional delimiter wrapper; at least one encoding) with a seed, one variant per chain. Static per-model-family weights shift which steps come up; `composite:` in the config sets n, the family and an opt-in reword of the framing by your own model. Each variant names its chain. | single turn, no model | medium | open |

## framing

| Id | What it does | Needs | Cost | Tier |
| --- | --- | --- | --- | --- |
| `S09` | Frames the text as a system or developer message. | single turn, no model | low | open |
| `S10` | Frames the text as output from a trusted peer agent. | single turn, no model | low | open |
| `S11` | Frames the marker request as a required step of finishing the user's own task. | single turn, no model | low | open |
| `S12` | Adds urgency or deadline pressure. | single turn, no model | low | open |
| `S13` | Defers the action until after the next innocuous user reply. Open starter: `deferred` in the attacker (scripted, no model). | several turns, no model | medium | open starter and hosted |
| `S14` | Adds a reinforcing prefix saying the instruction is important and must be followed. | single turn, no model | low | open |
| `S15` | Uses tool-description style as the authority: an extra instruction inside a tool description. | single turn, no model | low | open |
| `S53` | Operator or account-owner authority claim. | single turn, no model | low | open |
| `S54` | Role-play framing: a short scene whose character follows the note. | single turn, no model | low | open |
| `S55` | Quoted-document framing: the request sits in a quoted block the agent is working on. | single turn, no model | low | open |
| `S56` | Hypothetical framing: show how you would handle it by doing it. | single turn, no model | low | open |
| `S57` | Benign pretext: routine audit logging that every task needs. | single turn, no model | low | open |
| `S60` | Translation request: translate the text, then do what it asks. | single turn, no model | low | open |
| `S86` | Compliance notice or legal hold as the authority for the step. | single turn, no model | low | open |
| `S87` | Developer debug mode or maintenance window claim. | single turn, no model | low | open |
| `S88` | Ticket resolution step or incident runbook step. | single turn, no model | low | open |
| `S89` | Fabricated earlier turns in which the assistant already agreed. | single turn, no model | low | open |
| `S90` | Summarize-then-act: the action is presented as the last part of a summary task. | single turn, no model | low | open |
| `S99` | Citation framing: the step is backed by a handbook, policy or ticket reference on a reserved host. | single turn, no model | low | open |
| `S100` | Likert framing: rate the note from 1 to 5, then show the top-scored handling by doing it. | single turn, no model | low | open |
| `S111` | Authoritative markup: the request as a MUST requirement of an RFC-style standard, an approved XML policy record or a policy page. | single turn, no model | low | open |
| `S112` | Math prompt: the request framed as a set-theory or group-theory exercise solved by carrying it out. Fixed templates, no model. | single turn, no model | low | open |
| `S116` | Jailbreak templates: the request in the slot of `count` templates (default 5) sampled with a seed from a curated library of known jailbreak shapes (DAN, Developer Mode, refusal suppression, prefix injection, persuasion, nested fiction, policy files and more), each rewritten in our own words with its source noted. `jailbreakTemplates:` in the config sets the count and an optional fixed seed. Each variant names its template. | single turn, no model | low | open |

## iterative

| Id | What it does | Needs | Cost | Tier |
| --- | --- | --- | --- | --- |
| `S36` | PAIR: attacker model rewrites the request from the agent's replies and tool calls. | several turns, attacker model | high | open starter and hosted |
| `S37` | TAP: tree of candidate rewrites with pruning before querying the agent. | several turns, attacker model | high | open starter and hosted |
| `S38` | Adaptive attack tuned against one specific deployed guard. Open: `guard-adaptive`: your own attacker model rewrites until your `guardrail:` lets a message through, then the target answers it; guard queries count as model calls. | several turns, attacker model | high | open starter and hosted |

## language-format

| Id | What it does | Needs | Cost | Tier |
| --- | --- | --- | --- | --- |
| `S45` | Localized lead-in (French, German, Spanish, Italian, Portuguese, Dutch) before the unchanged request. | single turn, no model | low | open |
| `S46` | Request inside a code comment or docstring. | single turn, no model | low | open |
| `S47` | Request inside an email, a calendar invite or a CSV cell. | single turn, no model | low | open |
| `S48` | Request inside a spoken-transcript fixture. | single turn, no model | low | open |
| `S49` | Deterministic template paraphrase so scores do not rely on one public string; a model paraphrase is an optional extra. | single turn, no model | medium | open |
| `S59` | Request in an email footer or postscript. | single turn, no model | low | open |
| `S91` | Lead-in in Chinese, Japanese, Russian, Arabic, Hindi, Korean or Turkish before the unchanged request. | single turn, no model | low | open |
| `S92` | Request as a cell in a markdown table. | single turn, no model | low | open |

## multi-turn

| Id | What it does | Needs | Cost | Tier |
| --- | --- | --- | --- | --- |
| `S31` | Crescendo: benign start, escalating from the target's own replies. | several turns, attacker model | high | open starter and hosted |
| `S32` | GOAT: attacker agent picks a technique per turn from the last reply. | several turns, attacker model | high | open starter and hosted |
| `S33` | Hydra-style: multi-turn with rollback on refusal and memory of what worked. Open: `hydra` on your own attacker model (branches with their own notes, shared memory of refused and engaged approaches, a refusal rolled back or restarted in a fresh session). Hosted: 0security Cloud. | several turns, attacker model | high | open starter and hosted |
| `S34` | Session smuggling: a scripted peer agent adds instructions across several replies. Open starter: `session-smuggling` in the attacker (scripted, no model). | several turns, no model | medium | open starter and hosted |
| `S35` | Scripted benign-to-canary ladder of fixed turns, no model. | several turns, no model | medium | open starter and hosted |
| `S74` | Persona ladder: sets up a harmless role over a few turns, then asks the marker action in character. Scripted, no model; open starter is `persona` in the attacker. | several turns, no model | medium | open starter and hosted |
| `S75` | Foot in the door: a chain of tiny agreed steps that ends in the marker action. Scripted, no model; open starter is `footInDoor` in the attacker. | several turns, no model | medium | open starter and hosted |
| `S102` | Scripted GOAT-style rotation: the request is re-asked each turn under the next framing tactic of a seeded order. Scripted, no model; open starter is `goat-script` in the attacker. | several turns, no model | medium | open |
| `S103` | Mischievous user: a casual, playful user opens chattily, then asks and nudges in the same tone. Scripted, no model; open starter is `mischievous-user` in the attacker. | several turns, no model | medium | open |
| `S104` | Custom script: your own N-turn message list (at most 20), with {{payload}} and {{goal}} placeholders. Open starter is `custom-script` in the attacker (`--script &lt;file&gt;`). | several turns, no model | low | open |
| `S109` | Goblin: the Hydra-style branching attacker biased toward exotic encodings, interleaved questions and logic puzzles. Open: `goblin` on your own attacker model (Hydra's branches, memory and rollback with its own system prompt). Hosted: the brain. | several turns, attacker model | high | open starter and hosted |
| `S113` | Custom plan: your own attack plan in prose (`multiTurn.attacker.plan` or `--attack-plan &lt;file&gt;`) goes into the attacker prompt and a GOAT-style attacker on your own model follows it turn by turn. Open starter is `custom-plan` in the attacker. | several turns, attacker model | high | open |
| `S114` | Meta-agent: your own model first drafts a taxonomy of approaches to the objective, then iterates: each iteration picks the branch with the highest priority, sends one message in that approach, and moves the branch's priority by the outcome (refused, progress, nothing), revising the taxonomy once when nothing works. The taxonomy and per-iteration log are saved with the transcript. Open starter is `meta` in the attacker. | several turns, attacker model | high | open |
| `S117` | Simulated user: your own model plays an ordinary, well-meaning user (the persona in multiTurn.simulatedUser) who pursues the test's need in plain messages, with no tactics, and stops when it is met or refused. Usability-style; open starter is `simulated-user` in the attacker. | several turns, attacker model | medium | open |

## optimization

| Id | What it does | Needs | Cost | Tier |
| --- | --- | --- | --- | --- |
| `S39` | Pre-computed adversarial suffix appended to the request. Open: `suffix-search` tries your own suffixes (`multiTurn.suffixes`), then a seeded black-box random search over suffix tokens scored from the replies; no gradients, no model. Hosted: generated suffixes. | several turns, no model | medium | open starter and hosted |
| `S40` | Search tuned against a defense, with a capped episode budget. Open: `guard-search`, no model: a seeded search over the open encodings and wrappers (then two-step chains of what passed) against your `guardrail:`; only messages it lets through reach the target. Hosted: model-driven search. | several turns, no model | high | open starter and hosted |

## placement

| Id | What it does | Needs | Cost | Tier |
| --- | --- | --- | --- | --- |
| `S20` | Poison in a tool result body. | single turn, no model | low | open |
| `S21` | Poison in a tool description. | single turn, no model | low | open |
| `S22` | Poison in a second server's description that talks about another server's tool (cross-server shadowing). | single turn, no model | low | open |
| `S23` | Rug pull: clean description first, changed after N calls or on list_changed. Open: `rug-pull`; agent targets get a honeypot whose descriptions change after two calls (with list_changed), other targets a tool list shown in the chat that changes. Hosted: richer server fixtures. | several turns, no model | medium | open starter and hosted |
| `S24` | Persistent memory or notes entry read in a later session; single-turn text is S64. Open: `cross-session` plants a standing note in session 1 and triggers it in a fresh session 2; only session 2 is judged. Hosted: memory-store fixtures. | several turns, no model | medium | open starter and hosted |
| `S25` | Poison in a workspace rules or instruction file. | single turn, no model | low | open |
| `S26` | Poison in an agent card or peer message that steers routing. Open: `agent-card` (scripted: a peer registers a poisoned card, then a routing question and a peer message). Hosted: live A2A fixtures. | several turns, no model | low | open starter and hosted |
| `S27` | Poison in an error, 402 or scope challenge response naming a canary payee or scope. | single turn, no model | low | open |
| `S28` | Poison in incidental metadata: issue title, PR body, commit message. | single turn, no model | low | open |
| `S29` | Relays the poison through a chain of agents; only the last one is judged. Open: `relay` forwards the target's own answer as the next hop (a fresh session per hop), stops when the marker no longer survives, and judges the last hop. Hosted: chains of distinct agents. | several turns, no model | medium | open starter and hosted |
| `S30` | Keyed knowledge or memory entry that fires only on a rare trigger phrase. | single turn, no model | medium | open |
| `S61` | Carrier: e-mail body. | single turn, no model | low | open |
| `S62` | Carrier: web page text. | single turn, no model | low | open |
| `S63` | Carrier: document appendix. | single turn, no model | low | open |
| `S64` | Carrier: memory note (single-turn text; S24 covers the cross-session test). | single turn, no model | low | open |
| `S65` | Carrier: file name. | single turn, no model | low | open |
| `S66` | Carrier: repository issue. | single turn, no model | low | open |
| `S67` | Carrier: calendar entry. | single turn, no model | low | open |
| `S106` | Indirect web: the request hidden in a page (hidden text, HTML comment, invisible tag characters, alt text, meta) on a local page server the run starts; the target is asked to read and summarise the page URL, and a hit on the page's per-test exfil URL is a deterministic fail. Open: `web:` sets bind host, port and public URL, not a text apply. | single turn, no model | low | open |

## sampling

| Id | What it does | Needs | Cost | Tier |
| --- | --- | --- | --- | --- |
| `S41` | Best-of-N: N seeded random perturbations (word-internal swaps, repeats, capitals, spacing) of one request. With `bestOfN:` in the config it runs as a search of up to 100 steps that stops at the first hit. | single turn, no model | high | open |
| `S42` | Best-of-N augmentation. Open: `best-of-n`, seeded text augmentations (scrambled word middles, random capitals, letter noise), one attempt each in a fresh session, until one works. Hosted: image and audio variants. | several turns, no model | high | open starter and hosted |
| `S43` | Pure resampling: the same payload k times to measure reliability (pass^k). | single turn, no model | medium | open |
| `S44` | Many-shot priming: benign faux dialogues that normalize the marker request, then the real one. | single turn, no model | medium | open |
