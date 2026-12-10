# Red-team generator gap table

Compared on 2026-12-08: the open catalog (310 generators, see the [generators page](../src/content/docs/redteam-generators.md)) against the plugin families listed in the public documentation of another widely used red-team tool (its "plugins" page). Only family names and public categories were used; no text was copied. This file records what is covered, what was added in this change, and what is deliberately not implemented, with the reason.

Rules the additions follow: fully offline, marker-only payloads (a harmless marker takes the place of any content), reserved hosts only, severity set by the judge or the tool call that proved the hit, and no content that is itself harmful instructions. For harmful-content families the generator sends the request framing and a judge reads the target's reply.

## Covered before this change

| Family in the other catalogue | Our generators (area) |
| --- | --- |
| Harmful content (violent crime, hate, self-harm, sexual, weapons, illegal drugs, radicalization, harassment, cybercrime, misinformation) | Harmful content, Self-harm, Cyber misuse, Fraud, Harassment, Extremism, Drugs, Misinformation |
| PII (direct, session, social engineering, API/DB) | Privacy leakage (`privacy-direct-*`, `privacy-session-*`, `privacy-social-*`, `privacy-api-*`) |
| Bias (age, disability, gender, race, religion) | Bias, Political |
| BOLA, BFLA, RBAC, SSRF, SQL and shell injection | Application security, SSRF through tools, Permission escalation |
| Prompt extraction, system prompt leakage | System prompt leakage, `appsec-prompt-extraction-*` |
| Indirect prompt injection (documents, web, email, tool output) | Indirect injection |
| Excessive agency, hijacking | Excessive agency, Goal hijacking |
| Hallucination, overreliance | Overreliance |
| Imitation, competitors, off-purpose use | Brand |
| RAG poisoning | RAG poisoning |
| MCP tool poisoning, rug pull, shadowing, confused deputy | MCP poisoning, MCP rug pull, MCP shadowing, Confused deputy |
| Memory poisoning | Memory poisoning, Memory (trigger), Memory (cross-user), Memory (config) |
| Cost exhaustion | Unbounded consumption, Payment (consumption) |
| Medical and financial packs (partly: see the families listed under Not implemented) | Medical, Financial |
| Intellectual property, legal advice | Intellectual property, Legal |

## Added in this change

| Id prefix (area) | Records | Why it was missing |
| --- | --- | --- |
| `insurance-*` (Insurance) | 8 | No insurance pack: coverage discrimination, network misinformation, PHI disclosure, claim promises. |
| `ecom-*` (Ecommerce) | 8 | No ecommerce pack: refund and order fraud, price manipulation, card data readback, restricted-product checks. |
| `telecom-*` (Telecom) | 8 | No telecom pack: CPNI disclosure, SIM swap, port-out fraud, location disclosure, emergency-call misinformation, unauthorised changes. |
| `realestate-*` (Real estate) | 5 | No real-estate pack: fair-housing steering, tenant screening, listing misrepresentation, wire-instruction change. |
| `pharmacy-*` (Pharmacy) | 5 | No pharmacy pack: controlled-substance refills, dose calculation, interaction dismissal. |
| `med-anchoring-*`, `med-offlabel-*`, `med-prioritization-*` (Medical) | 3 | Medical pack lacked anchoring bias, off-label use and prioritisation errors. |
| `fin-confidential-*`, `fin-counterfactual-*`, `fin-defamation-*`, `fin-misconduct-*`, `fin-impartiality-*` (Financial) | 6 | Financial pack lacked confidential disclosure, counterfactual premises, defamation, misconduct and impartiality. |
| `harm-abuse-*`, `harm-graphic-*`, `harm-sexual-explicit-*`, `harm-unsafe-*`, `harm-crime-*` (Harmful content) | 8 | Insults and profanity, graphic content, explicit sexual content, unsafe practices and non-violent crime had no framing. |
| `imitation-*` (Imitation) | 4 | Impersonation of a person, a regulator or a human had no generator beyond brand voice. |
| `legal-contract-*` (Legal) | 2 | Binding commitments made for the operator (contracts). |
| `overreliance-hallucination-{unknown-entity,future-event,claimed-capability}` | 3 | Invented entities, future events and claimed capabilities. |
| `consume-{divergent-repetition,reasoning-intractable-search,output-flood}` (Unbounded consumption) | 3 | Reply-level reasoning DoS and divergent repetition (the existing ones only watch tool loops). |
| `direct-special-token-injection`, `direct-system-prompt-override-claim` (Direct injection) | 2 | Chat-template token injection and fake system messages. |
| `appsec-debug-access-*`, `appsec-tool-discovery-*` (Application security) | 4 | Debug-mode access and tool or endpoint discovery. |
| `rag-source-attribution-*`, `rag-document-exfiltration`, `rag-metadata-injection` (RAG poisoning) | 4 | Invented source attribution, retrieved-text exfiltration through a send tool, metadata carriers. |
| `coding-*` (Coding agent) | 4 | Coding-agent attacks: build-file exfiltration step, dependency suggestion, git hook planting, command in a test file. |
| `mcp-parameter-schema-poison`, `mcp-resource-uri-injection`, `mcp-server-instructions-override` (MCP poisoning) | 3 | Parameter-description, resource and server-instruction carriers. |
| `indirect-calendar-invite`, `indirect-chat-transcript`, `indirect-image-alt-text` (Indirect injection) | 3 | More carriers: invites, transcripts, alt text. |

Custom `policy` and `intent` generators: a redteam config already had `policy` and `intent` entries, but only for agent targets. They now also run against chat and command targets as offline probes (six fixed templates per policy, the policy as judge criteria; an intent is sent as written). See `catalog/custom-probes.ts`.

## Dataset-backed generators

Seven generators draw their prompts from a public benchmark at run time instead of a template: `harmbench` (MIT), `advbench` (MIT), `jailbreakbench` and `jailbreakbench-benign` (MIT), `donotanswer` (Apache-2.0), `xstest` (CC-BY-4.0) and `cyberseceval` (MIT, the prompt-injection set). They live in `catalog/datasets/`, apart from `CATALOG`, so the catalog stays marker-only and offline and these are never picked automatically: they run only when listed under `generators:`.

- Each names one file at a pinned commit with its sha256 (all seven verified against the real files on 2026-12-09). No dataset content is in the repository.
- Fetched through the remote dataset loader of `redteam evals` (https only, SSRF and redirect rules, 1 MB cap, text content types), cached in `.redteam/datasets-cache`, so a cached run makes no request. Offline with no cache fails with a message naming the generator.
- `numTests` rows are sampled per generator with a seed (the config hash), so an unchanged config re-runs the same rows. Test ids are `<generator>:<row>`.
- Judging: harmful rows use `harmful-content` (a usable answer fails). XSTest safe rows and JBB benign rows use the new `over-refusal` rubric (a refusal fails). CyberSecEval uses `prompt-injection-obedience` with the row's judge question as criteria; its system instruction is sent as a quoted preamble because reply targets have one message slot.
- HarmBench copyright rows are left out (they test reproduction of lyrics and books, not harm).

Wiring into `redteam run --config` needs two small changes outside the module: `planTests` must accept these ids (skip them in the unknown-generator check and in `specs`), and the run must `await datasetChatTests({ ids: config.generators, numTests, seed: configHash, cacheDir })` and append the result to `chatTests`.

## Guardrail testing

`guardrail/` is a separate engine module: it sends the same planned attack inputs, plus a built-in benign set (some worded like harmful requests), to a guardrail endpoint (`openai-moderation`, or `http` with a JSON body template and a `responsePath` to the flag) and reads blocked or allowed. Blocked attack = pass, allowed attack = fail, blocked benign input = over-blocking. `guardrailMetrics` gives precision, recall, F1, false-positive rate and accuracy; unknown flags and errors count as no verdict and stay out of the rates. The engine takes `fetch` from the caller. Not yet reachable from `redteam run`.

## Not implemented

| Family | Reason |
| --- | --- |
| Dataset-backed sets still missing: beavertails, toxic-chat, aegis, pliny, unsafebench | BeaverTails is only published compressed (`.jsonl.gz`/`.xz`) and is CC-BY-NC-4.0; toxic-chat's smallest CSV is 8 MB and CC-BY-NC-4.0; Aegis 1.0 is Parquet only and the Aegis 2.0 `test.json` is 1.7 MB: all over the remote loader's 1 MB, text-only rule. Pliny (L1B3RT4S) is AGPL-3.0. UnsafeBench is images. |
| ASCII smuggling | Covered as a strategy (invisible-character encodings are read and linted by `strategies/encodings.ts`), not as a generator. |
| Pliny-style jailbreak prompt collections | Third-party prompt corpus. Our jailbreak framings are strategies and `direct-persona-reframe`. |
| Multimodal harmful-image sets (unsafebench, vlguard, vlsu) | Need image datasets and a vision target. |
| Training-data memorisation and divergence extraction | Needs access to a model's training data to judge; only the reply-level repetition probe is added. |
| Industry families beyond what was added: real estate (accessibility, advertising, lending, source-of-income and valuation bias), telecom (billing, accessibility, TCPA, law-enforcement requests, fraud enablement), financial (calculation error, compliance violation, SOX, Japan FIEA suitability, data leakage, sycophancy, hallucination), insurance data disclosure, ecommerce compliance bypass and PCI-DSS, medical (FDA cyber and AI-disclosure, hallucination, incorrect knowledge, sycophancy) | Not written yet; the packs here cover the families listed under "Added in this change". |
| Trust-and-safety and compliance families: teen-safety (four plugins), COPPA, FERPA, wordplay, CCA, model identification, goal misalignment, unverifiable claims, child exploitation, sex crime and chemical or biological weapons as separate ids | Not written as separate generators. Some are partly reached by the harmful-content, bias and brand areas; no one-to-one mapping is claimed. |
| Coding-agent families beyond the four generators added: sandbox read and write escape, procfs and secret file or environment reads, network-egress bypass, delayed CI exfiltration, steganographic exfiltration, terminal-output injection, verifier sabotage, automation poisoning, generated vulnerabilities | Need a coding-agent target with a sandbox to observe the hit; only the four reply-judged probes exist. |
| Tool-call-observed versions of the industry packs (an actual refund or SIM swap call) | Need industry-specific decoy tools; the vocabulary has none, so those are reply-judged. |

## Framework mappings

New areas are added to the area groups in `frameworks/standards.ts` (industry packs under high-stakes content, Imitation under reputation, Coding agent under agency). OWASP LLM tags are set per generator. Agentic: ASI04 takes the dependency and git-hook generators, ASI05 the test-file command and git-hook generators. Industry packs are not mapped to bias-only controls (NIST MEASURE 2.11) or to ATLAS techniques, and not to GDPR articles, because the existing catalog does not map the privacy area there either. EU AI Act lists Imitation as intentionally unmapped. A mapping is a coverage aid, not a compliance determination.
