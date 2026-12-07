# AGENTS.md — 0verse

> Cross-tool memory for `packages/0verse`. The monorepo root `AGENTS.md`
> covers repository-wide rules; read it too.

## The one thing to internalise first

**This codebase's dominant failure mode is the silent zero: a broken
environment or a starved stage producing a clean-looking benchmark
number instead of an error.**

It is not hypothetical. Between 2026-07-28 and 2026-07-31 it happened
**six** times, each independently capable of reporting `confirmed_pov_rate:
0.00` on a working engine:

| what was actually wrong | how it presented |
|---|---|
| `pyghidra` not installed (#296) | full run "completed" in 1.3s, `ghidra=degrade`, 0/39 |
| backend requested but unavailable (#297) | `rc=0`, degraded silently, scored a zero |
| fuzz duration hardcoded to 30s (#305) | `--fuzz-seconds` a no-op, no error |
| run budget too small for the fuzz window (#305) | budget-exhausted paths return *notes*, not errors |
| candidate oracle loop ate all 12 attempts (#311) | fuzz stage returned a note that was then **discarded** |
| expired `codex` credential (#308) | every LLM call failed; findings still produced, 0 tokens reported |

Plus `afl-fuzz` absent from the host, a piped `kernel.core_pattern`
turning AFL's own hard abort into a stall (#312), and a fork-server
deadlock (#313).

**Consequences for how you work here:**

- A zero is a claim that needs evidence, exactly like a finding does.
  Before reporting one, prove the pipeline ran: check `ghidra_ok`, LLM
  `calls_ok`/`calls_failed`, and that AFL produced `fuzzer_stats` with
  advancing `execs_done`. A stage appearing in `stages_run` proves it was
  *entered*, not that it did work.
- **A code path that returns neither work nor an explanation is a
  defect.** If you add an early return, attach a note, and make sure the
  caller actually surfaces it — #311's note existed and was thrown away
  by a return that fired before the merge point.
- Prefer failing loudly to degrading. An explicitly requested backend
  that cannot start should exit non-zero, not fall back.

## Benchmark methodology — magma

`benchmarks/magma/run.py` is the credibility instrument. Treat its output
with the scepticism you would apply to someone else's claim.

- **The denominator is 53 bug-sites** across 5 built targets (lua 4,
  libpng 7, libsndfile 14, libxml2 14, libtiff 14). Numbers quoted before
  2026-07-30 used 39 because libtiff would not build (#314).
- **Never report a single run.** Confirm counts carry roughly ±1–2 sites
  of run-to-run variance — `main` once scored 4 confirmed and then 2 on
  identical code (#319). Report a median over ≥3 runs with the range. A
  bare decimal implies precision the instrument does not have.
- **Never compare across a changed invocation.** If budget, flags or
  target set differ, re-run the control at the same settings. Comparing
  a candidate at `--timeout 7200` against a baseline at `2400` produced a
  confident and wrong "regression" conclusion during #313.
- Known unconfirmable sites: libtiff ships only 12 of its 14 canary IDs
  (`TIF013` configure-disabled upstream, `TIF011` not linked). Upstream
  magma behaviour, not ours.

## The bench box

Most real work runs on `bench` (`ssh bench`). Facts that cost time to
rediscover:

- **Use `.venv/bin/python`, not `uv run`.** `pyghidra`/`jpype1` are
  installed from Ghidra's bundled wheels and are absent from `uv.lock`, so
  a sync silently removes them and every scan degrades to ingest-only.
- Required env: `GHIDRA_INSTALL_DIR=/opt/ghidra` (without it the pipeline
  degrades quietly), `ZEROVERSE_EXECUTOR=local` (else the confirm oracle
  fail-closes), and `PATH` including `/root/.cargo/bin` for `casr-gdb`.
- Magma source `/root/magma`; images `magma/aflplusplus/<target>:isan`;
  flattened seeds `/root/magma-seeds/<target>/`.
- `/tmp` is cleared on reboot — extracted binaries go, images and results
  survive.
- `kernel.core_pattern` must not be a `|pipe`. AFL aborts on one, but this
  lane sets `AFL_I_DONT_CARE_ABOUT_MISSING_CRASHES`, which downgrades that
  abort to a silent stall (#312).

## AFL version skew — a whole day, twice

`afl-fuzz` and `afl-qemu-trace` **must be the same AFLplusplus version.**
The failure is a deadlock, not an error message: 4.09c terminates the fork
server with SIGTERM, while an older `afl-compiler-rt` has an `at_exit` of
`kill(child_pid,9); ret` with no `_exit`, so the server survives and
afl-fuzz blocks forever in `waitpid` (#313).

Two traps around this:

- The Ubuntu `afl++` package **does not ship `afl-qemu-trace`** — it must
  be built from `qemu_mode/build_qemu_support.sh` (#316, #321).
- Clone qemuafl **full, not shallow**. `build_qemu_support.sh` runs
  `git checkout $(cat QEMUAFL_VERSION)`, which on a shallow clone
  degrades to a warning plus master HEAD — reintroducing the skew
  silently.

The reference build script lives on the bench box
(`/root/build-afl-qemu-trace.sh`), not in this repo.

## Verification norms

- `uv run --frozen --extra dev ruff check src tests` — **CI lints `src`
  and `tests` only.** `ruff check src benchmarks` reports ~26 pre-existing
  failures on `main`; do not "fix" those in an unrelated PR.
- `uv run --frozen --extra dev mypy`
- `uv run --frozen --extra dev pytest` — **establish the baseline failure
  set on clean `main`, on your host, before claiming no regressions.** It
  varies by machine; some hosts see ~13 pre-existing macOS failures and
  others are fully green.
- foxguard runs in CI. If it flags something, investigate rather than
  reflex-suppressing. When it is genuinely a false positive, suppress with
  a written justification — see `benchmarks/magma/run.py` for the
  convention.

## Things to never do

- Report a benchmark number without evidence the pipeline actually ran.
- Add an early return with no note, or a note the caller drops.
- Compare two runs whose invocations differ.
- `git checkout` in a shared checkout other agents are using — worktrees
  only.
- Push or open a PR without operator approval (parent `AGENTS.md`).
- Add AI/Claude/Codex attribution to commit messages.

## kernelCTF eligibility (one rule)

Submissions are 0-day only: no mainline patch commit and no public disclosure
at submission time. A bug fixed upstream (even if not backported to the
target) is a 1-day and ineligible, so do not spend exploit work on it. The
runbook, finding ledger and kernelCTF host files are not part of this
checkout (see `PUBLIC-EXPORT.md`).
