# Post-hoc analysis of results/eval-report.json (#1601): leave-true-family-out, threshold sweep, overlap of failed
# tokens between OpenAI models, and empty replies. `python3 analyze.py > results/analysis.txt`
import json, os
r = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'results', 'eval-report.json')))
def classify(rates, th=0.5, mg=0.2):
    rk = sorted(rates.items(), key=lambda kv: (-kv[1], kv[0]))
    if not rk: return None
    best, ru = rk[0][1], (rk[1][1] if len(rk) > 1 else 0)
    return rk[0][0] if best >= th and best - ru >= mg else None
print("Leave-true-family-out (should be no family):")
for t in r['targets']:
    rates = {f: v['rate'] for f, v in t['rates'].items() if f != t['family']}
    print(f"  {t['label']}: {classify(rates)}")
print("Threshold sweep, held-out targets only:")
held = [t for t in r['targets'] if not t['label'].endswith('-ref')]
for th in (0.3, 0.4, 0.5, 0.6):
    ok = sum(classify({f: v['rate'] for f, v in t['rates'].items()}, th) == t['family'] for t in held)
    print(f"  threshold {th}: {ok}/{len(held)} correct")
o = [t for t in r['targets'] if t['family'] == 'o200k']
vec = {t['label']: {x['token'] for x in t['results'] if x['family'] == 'o200k' and x.get('repeated') is False} for t in o}
print("Jaccard of failed o200k tokens between OpenAI models:")
labels = list(vec)
print("  " + " ".join(f"{l[:10]:>10}" for l in labels))
for a in labels:
    print(f"{a[:20]:>20} " + " ".join(f"{len(vec[a]&vec[b])/max(1,len(vec[a]|vec[b])):10.2f}" for b in labels))
# Reply shapes for failures
for t in r['targets']:
    fails = [x for x in t['results'] if x.get('repeated') is False and x['family'] == t['family']]
    empty = sum(1 for x in fails if not x['reply'].strip())
    print(f"{t['label']}: {len(fails)} own-family failures, {empty} empty replies")
