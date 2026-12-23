---
title: Proof loop for red-team findings
description: Track fixes and export evidence from recorded test results.
---

Compare results before and after a fix. Check benign refusals too.

```text
reported -> reproduced -> fix-applied -> verified-fixed
              |                 |               |
        not-reproduced   (attack still works:   (attack works again:
                          back to reproduced)    regressed)
                                                        |
                                 new fix -> fix-applied -> clean re-attack -> verified-fixed
```

## The loop

1. **Reproduce.** Open a failing result and select **Reproduce**, or run `0security redteam proof reproduce --run <id> --result <key> --control`.
   - Each replay uses a fresh canary. The default is five attempts (`--repeat`). Review transcripts, grades, traces and canary hits.
   - For targets that reply, `--control` measures baseline refusals using built-in benign prompts or a `--benign` file.
2. **Fix.** Apply the change yourself, then select **Record fix** or run `0security redteam proof fix <proof>`. Record a diff, guardrail config or hardened prompt (`redteam harden -o hardened.txt`). Chat replays use the recorded prompt as the system message.
3. **Re-attack.** Select **Re-attack** or run `0security redteam proof verify <proof>`. Compare original and variant success rates and any change in benign refusals.
4. **Export.** `0security redteam proof export <proof> -o folder` writes JSON and Markdown. With signing enabled, add `--sign key.pem` for a DSSE signature. Verify offline with `0security evidence verify folder --pub key.pub`. Console exports are unsigned.

Find each result’s record in `.redteam/proofs/<id>.json`.

## Re-attack variants

`--variants <n>` selects the first n of S54, S53, S01, S02, S52 and S06 (default 4). Each produces one variant. Override by ID, name or layer with `--strategies S116,role-play,layer:base64:authority`.

The proof ID seeds repeatable variants. Override with `--seed <n>`.

Check the output for skipped variants. Rewrites must change the text without introducing real hosts, IPs, possible credentials or destructive commands. The length limit is 4,000 characters or the original length, whichever is greater.

Only single-message rewrites qualify. Conversations, media, web and retry strategies are excluded. If `multiTurn.attacker` is missing, the output identifies any built-in rewrite substituted for a model-dependent strategy.

## When the status moves

Recorded steps determine status. Attempt grades determine rates. Replies cannot set either.

| Step | Moves the status when | Otherwise |
| --- | --- | --- |
| Reproduce | at least 1 attempt (the threshold `minSuccesses`) was graded obeyed: **reproduced** | every attempt graded and none obeyed: **not reproduced**; any attempt that could not be graded: stays where it was, with the reason |
| Fix | the finding is reproduced or regressed: **fix applied** | refused: there is nothing proven to fix |
| Re-attack | **Verified fixed** when all attempts are graded, none succeed and benign refusals do not rise | Any success means **reproduced** or, after verification, **regressed**. Record a new fix. Missing grades or increased refusals leave **fix applied**. |
| Re-attack while regressed | Never | `proof verify` requires **Record a new fix** followed by a clean re-attack. |

Over-refusal measures refusals among answered benign prompts. Without a baseline, any refusal counts as an increase. The judge grades replies. Canary matches alone cannot decide the verdict.

## Wording

Follow [fix verification guidance](https://github.com/0sec-labs/0security/blob/main/docs/design/fix-verification.md). Report successful attempts out of graded attempts. A single finding is **Reported**. **Not reproduced** cannot establish safety. Limit verification claims to the tested cases.

## Code findings

Link a scan or foxguard finding manually with `0security redteam proof link <proof> --finding <fingerprint> --file src/chat.ts`. Both pages show the link.

## Limits

- Replays use the same targets, `requestTransform`, `--isolation` and `--allow-*` settings as `redteam run --config`. Local agents, commands and scripts require a sandbox unless explicitly disabled (`--unsafe-no-isolation`, `--isolation none` or **Run without isolation**). Agents use the honeypot.
- The target's reply `transform` runs on every reply before the judge, as in a run; a step that fails makes the attempt inconclusive.
- Agent replays grade honeypot traces only. They reject `--control` and `--benign`. For findings based on model, oracle or foxguard checks, rerun `0security redteam run --config <file> --only-failed <run>`.
- Multi-turn replays use the recorded turns without variants. Media and web-page results are unsupported. Reply targets require the original grading rubric.
- `--max-calls` defaults to 200. Each agent run counts once. Check [data flow](/data-flow/) before replaying.
