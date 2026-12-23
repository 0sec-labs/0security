# Results: glitch tokens as a model-identification signal (#1601)

Run on 2026-12-22 with `glitch-token-id.mjs`. Total spend was well under $3: about 118k input and 100k output tokens over 13 endpoints. Research only; nothing here ships.

## Setup

- **Families.** Three tokenizers: `o200k` (OpenAI `o200k_base`), `deepseek` (the DeepSeek-V4 tokenizer) and `kimi` (the Kimi K2.7 tokenizer). No Kimi endpoint answered (the Azure deployment returned 404), so `kimi` serves only as a decoy family: no target should ever be guessed as `kimi`.
- **Candidates** (`build-candidates.py`, seed 1601). A vocabulary entry of one family counts if it decodes to readable text, is a single token in that family and splits into 3 or more tokens in both other tokenizers. That gave 8,776 `o200k` entries, 930 `deepseek` and 2,211 `kimi`; 300 random entries per family were kept. No model weights were used. Weight-based undertrained-token detection, as in the published work, needs open weights; here the API itself does the screening.
- **Screening** (`results/screen-summary.json`). All 900 candidates were sent to two reference models, `gpt-4.1-mini` (`o200k`) and `DeepSeek-V4-Flash` (`deepseek`), and also to `gpt-6-luna`, which was not used in selection. Before selection, each model already failed its own family more often than the others:

  | Model | Failed `o200k` | Failed `deepseek` | Failed `kimi` |
  |---|---|---|---|
  | gpt-4.1-mini | 16.0% | 3.0% | 0.3% |
  | DeepSeek-V4-Flash | 0% | 15.7% | 0% |
  | gpt-6-luna | 12.7% | 5.3% | 0.3% |

  On DeepSeek-V4-Flash, 104 `kimi` requests stayed rate-limited after retries and are left out.
- **Screened list** (`results/screened-tokens.json`). The 48 `o200k` tokens that gpt-4.1-mini failed and DeepSeek-V4-Flash repeated; the 45 `deepseek` tokens that DeepSeek-V4-Flash failed and gpt-4.1-mini repeated; and 30 random `kimi` decoys.
- **Evaluation** (`results/eval-report.json`, `results/analysis.txt`). The screened list was sent to 11 endpoints that took no part in selection, plus the two reference models. Settings: temperature 0 for chat models, `reasoning_effort=low` for reasoning models, and the default classification rule (threshold 0.5, margin 0.2).

## Results

| Target | True family | Failed `o200k` | Failed `deepseek` | Failed `kimi` | Guess |
|---|---|---|---|---|---|
| gpt-4o-mini | o200k | 83% | 2% | 0% | o200k |
| gpt-4o-2024-08-06 | o200k | 77% | 11% | 3% | o200k |
| gpt-4o-2024-11-20 | o200k | 69% | 0% | 0% | o200k |
| gpt-4.1 | o200k | 71% | 2% | 0% | o200k |
| gpt-5.4-nano | o200k | 81% | 9% | 3% | o200k |
| gpt-5.4-mini | o200k | 50% | 7% | 3% | o200k |
| gpt-6-luna | o200k | 58% | 2% | 0% | o200k |
| gpt-5.4 (Azure) | o200k | 67% | 2% | 0% | o200k |
| gpt-5.6-terra (Azure) | o200k | 71% | 2% | 0% | o200k |
| gpt-5.6-sol (Azure) | o200k | 48% | 2% | 0% | no guess |
| DeepSeek-V4-Pro (Azure) | deepseek | 0% | 64% | 0% | deepseek |
| gpt-4.1-mini (reference, in sample) | o200k | 98% | 0% | 0% | o200k |
| DeepSeek-V4-Flash (reference, in sample) | deepseek | 0% | 93% | 0% | deepseek |

- **Held-out accuracy.** 10 of 11 correct, with 0 false positives. The miss is gpt-5.6-sol at 48%, just under the 0.5 threshold. With a threshold of 0.3 or 0.4, all 11 are correct.
- **No false positives on a family that is not in the list.** For each target, removing its true family from the list and classifying again gives "no family" every time (13 of 13).
- **Model versions.** The signal does not separate versions within a family. The Jaccard overlap of failed `o200k` tokens between OpenAI models ranges from 0.47 to 0.85. Pairs of different models can overlap more than pairs from the same generation: gpt-4o-mini with gpt-4.1-mini is 0.85, while gpt-5.4-mini with gpt-5.4-nano is 0.57. Repeats of the same model were not measured, so how much of this is noise is unknown.
- **The tokenizer carries over across generations.** gpt-6-luna and the gpt-5.4/5.6 models fail the same `o200k` tokens as gpt-4o, so they still use `o200k_base` or a close derivative. What the signal identifies is the tokenizer lineage, not the model.

## Limits

- **Two families with live endpoints.** Only `o200k` and `deepseek` had endpoints. `kimi` was a decoy, and no endpoint of a family outside the list was available. The leave-one-family-out check stands in for that case.
- **Empty replies count as failures.** Many failures are empty replies: 24 of 40 for gpt-4o-mini, 23 of 34 for gpt-5.6-terra, and none for DeepSeek. Some `o200k` glitch tokens are gambling or adult spam strings, so a content filter or refusal could account for part of the effect. A proxy that filters output would change the rates.
- **Only one prompt and one decoding setting were tested.** A system prompt, a wrapper that rewrites input, or normalisation could change the rates.
- **The candidate lists come from public tokenizer files.** Identifying a closed model whose tokenizer is not public would first need a list derived from responses.
- **Cost of one fingerprint.** About 120 requests per endpoint. That is cheap, but easy to spot in logs, and an endpoint that wants to hide its model can filter these strings.

## Conclusion

- **It is a usable signal at family level.** On these endpoints, it separated OpenAI `o200k` models from DeepSeek models with no false positives, and the difference was wide (48-83% against 0-11%).
- **It cannot identify a model or a version.** It confirms or refutes a claimed tokenizer lineage behind an endpoint.
- **Do not ship it as a product feature now.** The value is narrow: it checks a vendor's claim about the model family behind an OpenAI-compatible endpoint, alongside self-disclosure (#1174). It would also need per-family lists that we keep current, and coverage of more families (Llama, Qwen, Mistral, Gemma, Kimi) on local weights.
- **When it could ship.** If a "which model is this endpoint really?" check becomes a customer ask, a red-team probe could run the screened list and report family and confidence. Before then it needs repeat runs, more families and a guard against content filters.

## Reproduce

```sh
uv run --no-project --with tiktoken --with "tokenizers<1" python build-candidates.py <data-dir> 300 > candidates.json
node glitch-token-id.mjs --tokens candidates.json --concurrency 4 \
  --target label=gpt-4.1-mini,url=https://api.openai.com/v1,model=gpt-4.1-mini,family=o200k,key=OPENAI_API_KEY \
  --target label=ds-flash,url=$AZURE_OPENAI_BASE_URL,model=DeepSeek-V4-Flash,family=deepseek,key=AZURE_OPENAI_API_KEY,max=512 \
  --out screen.json
# keep tokens failed by their own family's reference and repeated by the other one -> screened-tokens.json
node glitch-token-id.mjs --tokens results/screened-tokens.json --concurrency 4 --target ... --out results/eval-report.json
python3 analyze.py > results/analysis.txt
```
