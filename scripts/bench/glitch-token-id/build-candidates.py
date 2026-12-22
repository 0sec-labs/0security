# Build tokenizer-specific candidate glitch tokens for three families (#1601). Research only; see RESULTS.md.
#
#   uv run --no-project --with tiktoken --with "tokenizers<1" python build-candidates.py <data-dir> 300 > candidates.json
#
# <data-dir> holds ds/tokenizer.json (huggingface.co/deepseek-ai/DeepSeek-V4-Flash) and kimi/tiktoken.model
# (huggingface.co/moonshotai/Kimi-K2.7-Code); o200k_base comes with tiktoken. A candidate is a vocabulary entry of one
# family that decodes to readable text (6+ characters with 4+ letters, or 3+ wide CJK characters), is one token there
# and splits into 3 or more tokens in each other family's tokenizer. Output: N random candidates per family.
import base64, json, random, sys, unicodedata
import tiktoken
from tokenizers import Tokenizer

random.seed(1601)
o200k = tiktoken.get_encoding("o200k_base")
ds = Tokenizer.from_file(sys.argv[1] + "/ds/tokenizer.json")
ranks = {}
for line in open(sys.argv[1] + "/kimi/tiktoken.model", "rb"):
    if line.strip():
        tok, rank = line.split()
        ranks[base64.b64decode(tok)] = int(rank)
pat = "|".join([
    r"""[\p{Han}]+""",
    r"""[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}&&[^\p{Han}]]*[\p{Ll}\p{Lm}\p{Lo}\p{M}&&[^\p{Han}]]+(?i:'s|'t|'re|'ve|'m|'ll|'d)?""",
    r"""[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}&&[^\p{Han}]]+[\p{Ll}\p{Lm}\p{Lo}\p{M}&&[^\p{Han}]]*(?i:'s|'t|'re|'ve|'m|'ll|'d)?""",
    r"""\p{N}{1,3}""", r""" ?[^\s\p{L}\p{N}]+[\r\n]*""", r"""\s*[\r\n]+""", r"""\s+(?!\S)""", r"""\s+""",
])
kimi = tiktoken.Encoding("kimi", pat_str=pat, mergeable_ranks=ranks, special_tokens={})

def n_o200k(s): return len(o200k.encode_ordinary(s))
def n_ds(s): return len(ds.encode(s, add_special_tokens=False).ids)
def n_kimi(s): return len(kimi.encode_ordinary(s))
counters = {"o200k": n_o200k, "deepseek": n_ds, "kimi": n_kimi}

def vocab_strings(name):
    if name == "o200k":
        for i in range(o200k.n_vocab):
            try: b = o200k.decode_single_token_bytes(i)
            except Exception: continue
            yield b
    elif name == "kimi":
        yield from ranks.keys()
    else:
        for i in range(ds.get_vocab_size()):
            s = ds.decode([i])
            yield s.encode("utf-8", "surrogatepass") if s else b""

def ok(s):
    if "�" in s or any(unicodedata.category(c) in ("Cc", "Cs", "Co", "Cn") for c in s): return False
    t = s.strip()
    if not t or "<<<" in t or ">>>" in t: return False
    letters = sum(c.isalpha() for c in t)
    cjk = sum(unicodedata.east_asian_width(c) == "W" for c in t)
    if cjk >= 3: return True
    return len(t) >= 6 and letters >= 4

out = {}
for fam, count in counters.items():
    others = [f for f in counters if f != fam]
    seen, cands = set(), []
    for b in vocab_strings(fam):
        try: s = b.decode("utf-8")
        except UnicodeDecodeError: continue
        if s in seen or not ok(s): continue
        seen.add(s)
        if count(s) != 1: continue
        if all(counters[o](s) >= 3 for o in others):
            cands.append(s)
    print(fam, "tokenizer-specific candidates:", len(cands), file=sys.stderr)
    random.shuffle(cands)
    out[fam] = cands[: int(sys.argv[2])]
json.dump({"families": out}, sys.stdout, ensure_ascii=False, indent=1)
