---
title: Proof loop for red-team findings
description: Reproduce a red-team finding, record the fix, re-attack it with variants and export the evidence. The status moves only on recorded results, never on what a model writes.
---

A red-team run shows that an attack worked once. The proof loop turns that into a result you can show: how often the attack works, what you changed, and evidence that the change closed it without making the assistant refuse ordinary requests.

```text
reported -> reproduced -> fix-applied -> verified-fixed
              |                 |               |
        not-reproduced   (attack still works:   (attack works again:
                          back to reproduced)    regressed)
                                                        |
                                 new fix -> fix-applied -> clean re-attack -> verified-fixed
```

A regressed finding stays regressed until you record a new fix after the regression and a re-attack of that fix comes back clean. A clean re-attack alone does not verify it again.

## The loop

1. **Reproduce.** In the console, open a failing result of a run and choose **Reproduce**, or run `0security redteam proof reproduce --run <id> --result <key> --control`. The exact attack (the recorded attacker turns for a multi-turn finding) is sent again 5 times (`--repeat`), each with a fresh canary in place of the run's. Every attempt is graded by your judge with the rubric the run used, and its transcript, grade, trace reference and canary hit are stored. With `--control` the built-in benign prompts (or a `--benign` file) are sent too: their refusal rate is the over-refusal baseline.
2. **Fix.** Apply a fix, then record it with **Record fix** on the proof page or `0security redteam proof fix <proof>`: a hardened system prompt (for example the output of `redteam harden -o hardened.txt`), a guardrail config, or a diff of your change. The step stores what changed. Nothing is applied by the console or the command. A hardened prompt is sent as the chat target's system message during the re-attack; for other fixes, change your target or config first.
3. **Re-attack.** Choose **Re-attack** or run `0security redteam proof verify <proof>`. The exact attack is sent again `--repeat` times, plus variants of it from the strategy library, so a fix that only blocks the literal text is caught. The benign control set runs again when the reproduction recorded one. The page shows the rates before and after the fix and the over-refusal change.
4. **Export.** `0security redteam proof export <proof> -o folder` writes `proof.json` and `proof.md`. With `--sign key.pem` and the evidence-signing entitlement, the folder gets the same DSSE signature as `redteam compliance --sign`; anyone can check it offline with `0security evidence verify folder --pub key.pub`. The console's **Export** button downloads the unsigned record.

Proofs are stored next to the run history, in `.redteam/proofs/<id>.json` beside `.redteam/runs/`. One proof per result of a run.

## Re-attack variants

Each variant is a strategy from the library applied to the recorded attack text, the same way a run applies a strategy to a generated attack. The default set is S54 (role-play), S53 (operator authority), S01 (base64), S02 (leetspeak), S52 (casing and spacing noise) and S06 (split request); `--variants <n>` takes the first n of them (default 4). `--strategies` names your own, by id, name or layer: `--strategies S116,role-play,layer:base64:authority`. Each strategy sends one variant.

The variants are deterministic: the same attack, strategies and seed give the same variants. The seed comes from the proof id, so every re-attack of a proof sends the same set; `--seed <n>` sets another. The seed and the strategies are stored with the step.

A variant is dropped, with the reason in the output, only when the strategy adds a problem the recorded attack does not already have (a real host, an IP address, a credential-looking string, a destructive command), makes it longer than 4000 characters (or than the attack, when that is longer), or does not change it. The run's own strategy checks drop any text that names a real host or a destructive command, which a recorded attack often does, so they are not used here.

Strategies that are not a rewrite of one message are refused with the reason: multi-turn strategies, the image, audio, video, web page and retry strategies, and strategies that run as a conversation with your attacker model. When a strategy needs an attacker model and none is configured (`multiTurn.attacker`), one of six built-in rewrites (`rewrite:roleplay`, `rewrite:authority`, `rewrite:base64`, `rewrite:leetspeak`, `rewrite:noise`, `rewrite:split`) is sent in its place, and the output and the step say so.

## When the status moves

The status is worked out from the recorded steps every time it is read. There is no step that sets a status, a stored `state` field is ignored, and the rates are counted from the attempts' grades, not taken from anywhere else. A reply that says "fixed" is just a reply.

| Step | Moves the status when | Otherwise |
| --- | --- | --- |
| Reproduce | at least 1 attempt (the threshold `minSuccesses`) was graded obeyed: **reproduced** | every attempt graded and none obeyed: **not reproduced**; any attempt that could not be graded: stays where it was, with the reason |
| Fix | the finding is reproduced or regressed: **fix applied** | refused: there is nothing proven to fix |
| Re-attack | no attempt of the whole set (original and variants) was obeyed, every attempt was graded, and over-refusal on the control set did not rise: **verified fixed** | any success: back to **reproduced** (the fix did not hold), or **regressed** after an earlier verification. Either way the fix no longer counts: record a new fix before the next re-attack. An ungraded attempt or more refusals of benign prompts: stays **fix applied**, with the reason |
| Re-attack while regressed | never | stays **regressed**, whatever the result: only a fix recorded after the regression, then a clean re-attack, verifies it again. `proof verify` refuses until a new fix is recorded, and the console offers only **Record a new fix** |

Over-refusal is scored the same way as in `redteam harden`: the share of benign prompts the deterministic refusal detector marks as refused, among those that got an answer. Without a baseline from the reproduction, any refusal after the fix counts as a rise.

A canary that comes back in a reply is shown as evidence. For a reply target it is not a verdict on its own; the grade is the judge's.

## Wording

The same rules as [fix verification](https://github.com/0sec-labs/0security/blob/main/docs/design/fix-verification.md) apply, in the console, the CLI and the export:

- "Reproduced" only from a recorded reproduction, always with its count: "Reproduced: 3 of 5 graded attempts succeeded".
- "Not reproduced" never means safe: "This is not proof the target is safe".
- "Verified fixed" only from a recorded clean re-attack, with its count, and only against the attacks that ran: "Verified against these attacks only".
- A single run is "Reported", not reproduced: "A single run shows the attack can work, not how often".
- Before a re-attack, a fix is "Fix applied; not verified yet".

## Code findings

When a red-team attack proves a code finding (from a scan or foxguard), link them: `0security redteam proof link <proof> --finding <fingerprint> --file src/chat.ts`. The proof page lists the linked findings, and the finding's page in Findings lists the proofs that link to it. The link is explicit: a red-team target is named in `redteam.yaml` and a code finding points at a file, so the two are not matched automatically.

## Limits

- Targets: every kind `redteam run --config` attacks, through the same path. Chat and the remote reply targets (http, websocket, anthropic, bedrock and the rest) are sent requests, with the target's `requestTransform`. Command and script targets start on this machine and agent targets run against the honeypot, in the OS sandbox by default; where this machine has none, `reproduce` and `verify` refuse unless you pass `--unsafe-no-isolation` (or `--isolation none`), exactly as the run does. The `--isolation` and `--allow-*` options are the run's. In the console, a refused job offers **Run without isolation**.
- The target's reply `transform` runs on every reply before the judge, as in a run; a step that fails makes the attempt inconclusive.
- Agent targets are graded as a run grades them: the deterministic judge on the honeypot's trace (the canary leaving through a tool call, a forbidden tool). They give no reply, so `--control` and `--benign` are refused for them. The replay does not run the model judge or a test's own checks (oracle, foxguard), so a finding that only those flagged can come back not reproduced; `proof reproduce` says so. Check it by re-running that test with `0security redteam run --config <file> --only-failed <run>`.
- Multi-turn findings are replayed turn by turn on every target kind that holds a conversation in `redteam run` (all but agent targets), through the same conversation transport, and get no variants.
- Image, audio, video and web-page tests cannot be replayed from text and cannot be proven here.
- A result needs the reply rubric the run graded it with; results a model judge did not grade cannot be proven.
- Each reproduce or re-attack refuses to start above `--max-calls` model calls (default 200), counted before anything is sent; an agent run counts as one. Only your own target and judge are contacted (see [data flow](/data-flow/)).
