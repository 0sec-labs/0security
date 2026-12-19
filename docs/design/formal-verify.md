# Refutation-first formal verification (`0 verify`)

Additive high-depth tier for security-critical boundaries. Distinct from:

- `0 findings verify` — post-hoc LLM triage of already-discovered findings
- Foxguard — fast deterministic AST/dataflow rules
- `packages/0verse` — binary-only AFL++/angr concolic loop

Design source: `0sec-labs/0security-private#3859`.

## Status: demo only

0 cannot yet build a formal model of a user's own code or replay a counterexample against it. Every built-in case models and replays against example handlers bundled in `packages/engine/src/formal-verify/__fixtures__/`. So:

- `0 verify <folder>` checks nothing, prints that it cannot model the code, and exits 2.
- `0 verify --demo` runs the bundled cases. The output is labelled as a demo, emits no findings, never uses "verified", and exits 0 whatever the solvers report.

## Pipeline

1. **Cases & invariants**: the bundled demo cases (`--cases` restricts them)
2. **Backend selection**: `z3` for single-step SMT; `quint` / `tlc` / `apalache` for multi-step state machines (`--backend auto` picks an installed solver)
3. **Counterexample search**: solvers return `sat` / `unsat` / `unknown` / `timeout`
4. **Mandatory replay gate**: every `sat` witness/trace is replayed exactly as reported against the handler code the case models
5. **Result**: only `replay_confirmed` counterexamples count

Hard invariants:

- Solver timeouts, `UNKNOWN`, `UNSAT`, missing binaries and `spurious_model_mismatch` never count. Spurious hits may refine the model up to `--max-refinements` (default 3) times, then drop.
- Replay never substitutes input. A witness missing a value the replay reads, a trace action with no handler mapping, or a trace with no replayable steps is a `replay_error`. Solver output that mentions a violation but has no parseable trace is a solver `error`, never `sat`.
- The Quint simulator (`quint run`) samples random traces. "No violation" from it is `unknown` with reason `no-counterexample-found (sampled)`, reported apart from UNSAT and not counted in `summary.unsat`.
- `--budget` bounds the run: a case starts only with budget left, each solver call is capped at the remaining budget, and solver processes run in their own process group, which is stopped (SIGTERM, then SIGKILL) on timeout so JVM grandchildren cannot outlive it.
- A case that cannot be set up (for example a missing spec file) fails alone with `case_setup_failed`; the other cases still run.

## Solvers

| Backend | Role | Binary / override |
|---------|------|-------------------|
| Z3 | SMT-LIB2 refutation | `z3` or `ZERO_Z3_PATH` |
| Quint | Typed TLA+-style specs | `quint` or `ZERO_QUINT_PATH` |
| TLC | TLA+ model checking | `tlc` wrapper / `ZERO_TLC_JAR` |
| Apalache | Bounded TLA+/Quint checking | `apalache-mc` or `ZERO_APALACHE_PATH` |

`quint verify` (Quint handing the spec to Apalache) runs only when `ZERO_QUINT_VERIFY=1` is set: Quint downloads Apalache from GitHub the first time it has no local copy, and 0 makes no network call you did not opt in to. Without it the Quint backend uses the simulator alone.

Probe without running cases:

```bash
0 verify --check-solvers
```

## Usage

```bash
# Bundled cases against the vulnerable example handlers (default variant)
0 verify --demo

# Patched example handlers: expect no replayed counterexample
0 verify --demo --variant patched

# Restrict cases / backend
0 verify --demo --cases tenant-idor,billing-arithmetic --backend z3 --json
```

The `.qnt` specs ship in the CLI bundle as `dist/formal-verify-specs/`.

## Evidence

When real targets are supported, a replay-confirmed result carries `formalVerify` evidence: backend, invariant, concrete witness or ordered trace, refinement count, and replay outcome. The harness id is `0security-formal-verify/1`; parsers refuse forged `replay_confirmed` records without a counterexample.
