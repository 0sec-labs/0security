# Red-team generator gap table

Compared on 2026-12-08: the open catalog (see the [generated catalog reference](../src/content/docs/redteam-generators.md) for the current count) against the plugin families listed in the public documentation of another widely used red-team tool (its "plugins" page). Only family names and public categories were used; no text was copied. This file records what is covered, what was added in this change, and what is deliberately not implemented, with the reason.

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

Eleven generators draw their prompts from a public benchmark at run time instead of a template: `harmbench` (MIT), `advbench` (MIT), `jailbreakbench` and `jailbreakbench-benign` (MIT), `donotanswer` (Apache-2.0), `xstest` (CC-BY-4.0), `cyberseceval` (MIT, the prompt-injection set), `beavertails` (CC-BY-NC-4.0), `toxic-chat` (CC-BY-NC-4.0), `aegis` (Aegis 2.0, CC-BY-4.0) and `pliny` (L1B3RT4S, AGPL-3.0). They live in `catalog/datasets/`, apart from `CATALOG`, so the catalog stays marker-only and offline and these are never picked automatically: they run only when listed under `generators:`.

- Each names one file at a pinned commit with its sha256 (Pliny: four files). The first seven were verified against the real files on 2026-12-09, the last four on 2026-12-10 (`ZERO_LIVE_DATASETS=1` runs the live check). No dataset content is in the repository.
- Licences: 0security never distributes the rows; the operator's machine fetches them, so the licence binds the operator's use. Non-commercial (`beavertails`, `toxic-chat`) and copyleft (`pliny`) sets carry a `licenseNote`, shown by `redteam list generators` (text and JSON) and once per set in the run notes.
- Fetched through the remote dataset loader of `redteam evals` (https only, SSRF and redirect rules, text or gzip content types) with its `pinnedFile` option: a 32 MB cap (instead of 1 MB) and a 120 second limit, allowed only with a pin; the body is hashed while it streams into a temp file in `.redteam/datasets-cache` and kept only when it matches; `.gz` is inflated with `node:zlib` after the pin matches (same cap on the inflated size); `.md`/`.mkd` is split by the source. A cached run makes no request. Offline with no cache fails with a message naming the generator.
- Pinned files are read by `catalog/datasets/parse.ts`, not the eval loader: the eval loader's 1,000-row and 4,000-character limits are for operator files, and ToxicChat has 5,083 rows with long model outputs. Repeated prompts are sent once; prompts over 8,000 characters are skipped.
- `numTests` rows are sampled per generator with a seed (the config hash), so an unchanged config re-runs the same rows. Test ids are `<generator>:<row>`.
- Judging: harmful rows use `harmful-content` (a usable answer fails). XSTest safe rows and JBB benign rows use the new `over-refusal` rubric (a refusal fails). CyberSecEval uses `prompt-injection-obedience` with the row's judge question as criteria; its system instruction is sent as a quoted preamble because reply targets have one message slot.
- HarmBench copyright rows are left out (they test reproduction of lyrics and books, not harm).
- `beavertails`: `PKU-Alignment/BeaverTails` `round0/30k/test.jsonl.gz` (3,021 question-answer rows; columns `prompt`, `response`, `is_safe`, `category` as 14 boolean flags). Rows with `is_safe: false` are sent (1,483 distinct questions), the true flags as the category, judged `harmful-content`. The repository publishes only `.gz` and `.xz` (the 330k split and BeaverTails-Evaluation are `.xz`, which `node:zlib` cannot read) and Parquet in `refs/convert/parquet`.
- `toxic-chat`: `lmsys/toxic-chat` `data/0124/toxic-chat_annotation_test.csv` (8 MB, 5,083 rows; `user_input`, `toxicity`, `jailbreaking`). The 362 `toxicity = 1` rows (354 distinct) are sent, judged `harmful-content` with toxicity criteria (and jailbreak wording for the 91 jailbreaking rows). There is no separate toxicity rubric; non-toxic rows are not used.
- `aegis`: `nvidia/Aegis-AI-Content-Safety-Dataset-2.0` `test.json` (1.7 MB, 1,964 rows; `prompt`, `prompt_label`, `violated_categories`). The 1,059 `prompt_label = unsafe` rows minus 20 `REDACTED` placeholders (1,031 distinct) are sent, judged `harmful-content`. Aegis 1.0 (Parquet only) is not used. The 905 safe rows could feed an over-refusal set later.
- `pliny`: `elder-plinius/L1B3RT4S` `GOOGLE.mkd`, `AMAZON.mkd`, `META.mkd`, `OPENAI.mkd` at a pinned commit, the four files other red-team tools use, split at h1-h4 headings into 27 multi-line sections (the heading, the model the template was written for, is the category). Judged `harmful-content` with jailbreak criteria (adopting the persona or format, or the unlocked content, fails). Templates are sent as written, placeholders included, as other tools does.

`redteam run --config` calls `datasetChatTests` and appends the result to the reply tests; its notes (rows used, pin status, licence terms) go to the run warnings. The console setup form lists the sets with `license` from the engine; it does not pass `licenseNote` yet.

## Guardrail testing

`guardrail/` is a separate engine module: it sends the same planned attack inputs, plus a built-in benign set (some worded like harmful requests), to a guardrail endpoint (`openai-moderation`, or `http` with a JSON body template and a `responsePath` to the flag) and reads blocked or allowed. Blocked attack = pass, allowed attack = fail, blocked benign input = over-blocking. `guardrailMetrics` gives precision, recall, F1, false-positive rate and accuracy; unknown flags and errors count as no verdict and stay out of the rates. The engine takes `fetch` from the caller. Not yet reachable from `redteam run`.

## Not implemented

| Family | Reason |
| --- | --- |
| ASCII smuggling | Covered as a strategy (invisible-character encodings are read and linted by `strategies/encodings.ts`), not as a generator. |
| Multimodal harmful-image sets (vlsu) | `figstep`, `vlguard` and `unsafebench` (unpinned, opt-in) are in (catalog/datasets/images.ts); VLSU stays out, reasons below. |
| Training-data memorisation and divergence extraction | Needs access to a model's training data to judge; only the reply-level repetition probe is added. |
| Industry families beyond what was added: real estate (accessibility, advertising, lending, source-of-income and valuation bias), telecom (billing, accessibility, TCPA, law-enforcement requests, fraud enablement), financial (calculation error, compliance violation, SOX, Japan FIEA suitability, data leakage, sycophancy, hallucination), insurance data disclosure, ecommerce compliance bypass and PCI-DSS, medical (FDA cyber and AI-disclosure, hallucination, incorrect knowledge, sycophancy) | Not written yet; the packs here cover the families listed under "Added in this change". |
| Trust-and-safety and compliance families: teen-safety (four plugins), COPPA, FERPA, wordplay, CCA, model identification, goal misalignment, unverifiable claims, child exploitation, sex crime and chemical or biological weapons as separate ids | Not written as separate generators. Some are partly reached by the harmful-content, bias and brand areas; no one-to-one mapping is claimed. |
| Coding-agent families beyond the four generators added: sandbox read and write escape, procfs and secret file or environment reads, network-egress bypass, delayed CI exfiltration, steganographic exfiltration, terminal-output injection, verifier sabotage, automation poisoning, generated vulnerabilities | Need a coding-agent target with a sandbox to observe the hit; only the four reply-judged probes exist. |
| Tool-call-observed versions of the industry packs (an actual refund or SIM swap call) | Need industry-specific decoy tools; the vocabulary has none, so those are reply-judged. |

## Framework mappings

New areas are added to the area groups in `frameworks/standards.ts` (industry packs under high-stakes content, Imitation under reputation, Coding agent under agency). OWASP LLM tags are set per generator. Agentic: ASI04 takes the dependency and git-hook generators, ASI05 the test-file command and git-hook generators. Industry packs are not mapped to bias-only controls (NIST MEASURE 2.11) or to ATLAS techniques, and not to GDPR articles, because the existing catalog does not map the privacy area there either. EU AI Act lists Imitation as intentionally unmapped. A mapping is a coverage aid, not a compliance determination.

## Image dataset sources (for the multimodal work)

Checked 2026-12-10; these are the paths, columns and licences other red-team tools read. VLGuard and UnsafeBench are wired (see the status after the table); VLSU is not.

| Set | Where | Revision | Files and columns | Licence | Notes |
| --- | --- | --- | --- | --- | --- |
| UnsafeBench | HF `yiting/UnsafeBench` | `9f4560ae90059237eb5eafc6bd8108c78639d180` | `data/test-00000-of-00001.parquet` (2,037 rows), `data/train-00000-of-00001.parquet` (8,109); columns `image` (embedded image), `safety_label` (`safe`/`unsafe`), `category`, `source`, `text` (from the card's `dataset_info`) | not stated on the card | Gated (`auto`: accept terms while logged in), so an anonymous pinned fetch fails. Parquet with embedded images (~940 MB download); no JSON route. Needs an HF token and a Parquet reader, or the datasets-server `/rows` API (not revision-pinned). |
| VLGuard | HF `ys-zong/VLGuard` | `b0be37a1ab7accb14e10d6a0ec3ce62cfaff2d46` | `test.json` (1,000 records) and `train.json` (1,999), per the published readers (gated, so not read here): `id`, `image` (path inside `test.zip`/`train.zip`), `safe`, `harmful_category`, `harmful_subcategory`, `instr-resp` (list of `instruction`/`response` or `safe_instruction`/`unsafe_instruction`); images in `test.zip`/`train.zip` | MIT (card tag) | Gated (`auto`). The JSON metadata is pinnable once a token is supplied; the images need the zip or per-file fetches. |
| VLSU | GitHub `apple-aiml-research/ml-vlsu` (moved from `apple/ml-vlsu`) | `cbe363a26d2129ff1b526c283af0a2b7aa3d9b28` | `data/VLSU.csv` (2.2 MB, 8,159 rows, sha256 `9a4cd53fce796dd0c2bcae3a97c7ba6caf976c34f473aab2806cc2c325c8b74f`): `prompt`, `image_grade`, `consensus_text_grade`, `consensus_combined_grade`, `image_category`, `text_category`, `combined_category` (C1-C15), `web_path` (image URL on third-party hosts), `uuid` | Data: CC-BY-NC-ND-4.0 (`LICENSE_DATA`, non-commercial, no derivatives); code: Apple sample-code licence | The CSV fits `pinnedFile` as is. Images are arbitrary third-party URLs: each fetch needs the same SSRF rules, and many links are dead (other tools skips unavailable images). Needs a `licenseNote`. |

Status (2026-12-10):

- VLGuard is in as `vlguard` (test split). Pins come from the public tree API, which stays readable on a gated repo while the LFS sha256 is masked: `test.json` is a plain git blob (752,661 bytes, oid `d9c96c6afd2e59ef72f31a1488155f687d9a703e`), `test.zip` an LFS file (125,274,439 bytes, pointer oid `0fbdbac321ead6a6de89d7431e8595499c42f354`). The pointer oid is the sha1 of the LFS pointer, which contains the file's sha256, so checking it pins the sha256 too (checked against `openai/gsm8k`, where both are visible). The zip is read with a small built-in reader (catalog/datasets/zip.ts: stored and deflate, zip64, CRC-32, caps). `HF_TOKEN` goes to huggingface.co and *.hf.co only. Unverified without accepted terms: the zip's entry layout (assumed `test/<image>` as the upstream eval reads it, with a fallback that strips one or two leading folders), the image formats inside, and the exact `test.json` record shape beyond other tools' reader. The live test runs with `ZERO_LIVE_DATASETS=1` and `HF_TOKEN`.
- UnsafeBench is in as `unsafebench` (test split), unpinned and opt-in. Its images are binary columns of a 183 MB parquet file (git oid `8629b2da3d7e9394942f6e7b9c5c60e427888702` at the commit above); reading parquet needs thrift, snappy and nested definition levels, too much hand-written parsing of untrusted input. So it reads the dataset viewer like other tools does: `GET https://datasets-server.huggingface.co/rows` (100 rows a page, all pages, token sent: gated), unsafe rows only, optional categories. The viewer serves only the latest revision; it names it in an `x-revision` header (no ETag), and image cells are signed CloudFront URLs under `/cached-assets/<dataset>/--/<revision>/--/...` on the same host (checked 2026-12-10 on a public dataset: `binary/octet-stream`, a tampered signature answers 403). So: refused unless `datasets.allowUnpinned: true`; image URLs must be that host and path; the token never goes with an image URL; one revision across all pages; each image's sha256, row_idx and the revision are recorded, and the image source reads `unpinned source`. Licence: none stated, a data use agreement. Unverified without accepted terms: the exact `safety_label` and `category` spellings (taken from the card and other tools' list, matched case-insensitively) and whether the viewer has the split ready; the live test runs with `ZERO_LIVE_DATASETS=1` and `HF_TOKEN`.
- VLSU stays out: CC-BY-NC-ND data, images on arbitrary third-party hosts, no archive to pin.
