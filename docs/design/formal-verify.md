# Refutation-first formal verification (`0 verify`)

Additive high-depth tier for security-critical boundaries. Distinct from:

- `0 findings verify` — post-hoc LLM triage of already-discovered findings
- Foxguard — fast deterministic AST/dataflow rules
- `packages/0verse` — binary-only AFL++/angr concolic loop

Design source: `0sec-labs/0security-private#3859`.

## Pipeline

1. **Target & invariants** — load built-in security cases (or `formal.verify.json` case ids)
2. **Backend selection** — `z3` for single-step SMT; `quint` / `tlc` / `apalache` for multi-step state machines (`--backend auto` picks an installed solver)
3. **Counterexample search** — solvers return `sat` / `unsat` / `unknown` / `timeout`
4. **Mandatory replay gate** — every `sat` witness/trace is replayed against the real unmodified target code
5. **Finding emission** — **only** `replay_confirmed` counterexamples become findings

Hard invariant: solver timeouts, `UNKNOWN`, `UNSAT`, missing binaries, and `spurious_model_mismatch` **never** emit findings. Spurious hits may refine the model up to `--max-refinements` (default 3) times, then drop.

## Solvers

| Backend | Role | Binary / override |
|---------|------|-------------------|
| Z3 | SMT-LIB2 refutation | `z3` or `ZERO_Z3_PATH` |
| Quint | Typed TLA+-style specs | `quint` or `ZERO_QUINT_PATH` |
| TLC | TLA+ model checking | `tlc` wrapper / `ZERO_TLC_JAR` |
| Apalache | Bounded TLA+/Quint checking | `apalache-mc` or `ZERO_APALACHE_PATH` |

Probe without running cases:

```bash
0 verify --check-solvers
```

## Usage

```bash
# Built-in cases against vulnerable fixture handlers (default variant)
0 verify .

# Patched handlers must produce zero findings
0 verify . --variant patched

# Restrict cases / backend
0 verify . --cases tenant-idor,billing-arithmetic --backend z3 --json
```

Optional `formal.verify.json` in the target directory:

```json
{ "schemaVersion": 1, "cases": ["tenant-idor", "mfa-session"], "variant": "vulnerable" }
```

## Evidence

Confirmed findings carry `formalVerify` evidence: backend, invariant, concrete witness or ordered trace, refinement count, and replay outcome. The harness id is `0security-formal-verify/1`; parsers refuse forged `replay_confirmed` records without a counterexample.
