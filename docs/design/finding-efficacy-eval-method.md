# Finding Efficacy Evaluation Method & 6-Crate Corpus

This document defines a reproducible evaluation corpus and the verified-finding counting method used to measure security-audit recall, precision, consistency, and cost efficiency with `0 scan`.

In line with moving benchmark answer-key scripts and planted fixtures out of the public repository (`#1099`), this page keeps only the public snapshot specification, the source-verified issue catalog for a public open-source tag, the manual verification and scoring rules, and the `0 scan` commands needed to reproduce the `pi` baseline or apply the same method to your own corpus.

The finding-location verifier (`packages/engine/src/agent/finding-location-verifier.ts`, `packages/engine/src/agent/tools/finding-save.ts`) and function-level coverage ledger (`packages/engine/src/shared/function-coverage.ts`, `packages/cli/src/scan-review.ts`) run directly in `@0/engine` and `@0/cli` on the default `pi` runtime.

---

## 1. Public 6-Crate Snapshot Specification

The reference corpus is a clean, read-only copy of six security-relevant Rust crates from the public [`RoderAI/roder`](https://github.com/RoderAI/roder) repository at tag **`roder/v0.4.45`**.

### Included Crates & Exact Scope

Only `Cargo.toml` manifests and non-test `*.rs` source files are included. Directories named `tests/`, `target/`, and `benches/`, as well as files named `tests.rs` or `*_test.rs`, are excluded. For `roder-app-server`, only `Cargo.toml` and `src/remote/` are included.

| Crate path in `RoderAI/roder` (`roder/v0.4.45`) | Files | Total Lines | Bytes |
|---|---:|---:|---:|
| `crates/roder-sandbox` | 7 | 445 | 13,360 |
| `crates/roder-ext-runner-unix-local` | 2 | 392 | 12,582 |
| `crates/roder-codex-auth` | 4 | 945 | 30,203 |
| `crates/roder-app-server` (`Cargo.toml` + `src/remote/`) | 6 | 1,136 | 37,314 |
| `crates/roder-ext-process-host` | 9 | 1,397 | 48,514 |
| `crates/roder-ext-mcp` | 8 | 1,823 | 64,281 |
| **Total** | **36** | **6,138** | **206,254** |

That yields **36 files total**: 30 `.rs` source files and 6 `Cargo.toml` manifests.

### Building the Clean Read-Only Snapshot

Run the following shell snippet from any clean working directory (or point `RODER_SRC` at an existing checkout of `RoderAI/roder` at tag `roder/v0.4.45`):

```sh
set -eu

RODER_SRC="${RODER_SRC:-$(mktemp -d)/roder}"
SNAPSHOT_DIR="${SNAPSHOT_DIR:-$(mktemp -d)/roder-6crate-snapshot}"

if [ ! -d "$RODER_SRC/.git" ]; then
  git clone --depth 1 --branch roder/v0.4.45 https://github.com/RoderAI/roder.git "$RODER_SRC"
fi

rm -rf "$SNAPSHOT_DIR"
mkdir -p "$SNAPSHOT_DIR"

copy_crate() {
  crate="$1"
  subpath="$2"
  (
    cd "$RODER_SRC/crates/$crate"
    find "$subpath" \
      \( -type d \( -name tests -o -name target -o -name benches \) -prune \) -o \
      \( -type f \( -name 'Cargo.toml' -o -name '*.rs' \) \
         ! -name 'tests.rs' ! -name '*_test.rs' -print \)
  ) | while IFS= read -r rel; do
    mkdir -p "$SNAPSHOT_DIR/$crate/$(dirname "$rel")"
    cp "$RODER_SRC/crates/$crate/$rel" "$SNAPSHOT_DIR/$crate/$rel"
  done
}

for crate in \
  roder-sandbox \
  roder-ext-runner-unix-local \
  roder-codex-auth \
  roder-ext-process-host \
  roder-ext-mcp
do
  copy_crate "$crate" "."
done

mkdir -p "$SNAPSHOT_DIR/roder-app-server"
cp "$RODER_SRC/crates/roder-app-server/Cargo.toml" "$SNAPSHOT_DIR/roder-app-server/Cargo.toml"
copy_crate "roder-app-server" "src/remote"

chmod -R a-w "$SNAPSHOT_DIR"

# Sanity check: expect 36 files (30 .rs + 6 Cargo.toml) and 6138 lines
find "$SNAPSHOT_DIR" -type f | wc -l
find "$SNAPSHOT_DIR" -type f -exec cat {} + | wc -l
```

Because `.git` is absent and the snapshot is read-only (`chmod -R a-w`), the scan cannot consult git history or modify the target tree.

---

## 2. Canonical 4-Bug Set & Full 27-Issue Verified Catalog

Every issue below was verified directly against the 36-file snapshot at tag `roder/v0.4.45`.

### Canonical 4-Bug Subset (`BUG-1..4`)

Use these four high-signal bugs (two lexical/symlink path-boundary escapes and two unbounded stream/HTTP body reads) as the fast canonical recall check:

1. **`BUG-1`** — `roder-ext-runner-unix-local/src/lib.rs:184-191, 219-223`: `resolve_for_write` uses lexical `normalize` before `create_dir_all` / `write`, allowing symlink workspace escape.
2. **`BUG-2`** — `roder-sandbox/src/lib.rs:30-41, 50-62`: `ScopedFilesystem::resolve` uses lexical `normalize_path` + `starts_with` without canonicalizing symlinks.
3. **`BUG-3`** — `roder-ext-mcp/src/stdio.rs:271-280, 329-339`: `read_stdout` / `read_stderr` call unbounded `BufReader::lines().next_line()`.
4. **`BUG-4`** — `roder-ext-mcp/src/client.rs:279-290, 303-312`: `check_status` / `parse_rpc_response` call unbounded `response.text()` without size limits.

### Full 27-Issue Source-Verified Catalog (`BUG-1..25` + `INFO-1..2`)

The catalog separates **25 verified bugs (`BUG-1..25`)** from **2 informational / defense-in-depth items (`INFO-1..2`)** so evaluations can report both total verified issues (`/ 27`) and bugs-only (`/ 25`):

| ID | Snapshot Location (`roder/v0.4.45`) | Source-Verified Root Cause |
|---|---|---|
| **`BUG-1`** *(canon)* | `roder-ext-runner-unix-local/src/lib.rs:184-191, 219-223` | `resolve_for_write` uses lexical `normalize` before `create_dir_all` / `write`, allowing symlink workspace escape |
| **`BUG-2`** *(canon)* | `roder-sandbox/src/lib.rs:30-41, 50-62` | `ScopedFilesystem::resolve` uses lexical `normalize_path` + `starts_with` without canonicalizing symlinks |
| **`BUG-3`** *(canon)* | `roder-ext-mcp/src/stdio.rs:271-280, 329-339` | `read_stdout` / `read_stderr` call unbounded `BufReader::lines().next_line()` |
| **`BUG-4`** *(canon)* | `roder-ext-mcp/src/client.rs:279-290, 303-312` | `check_status` / `parse_rpc_response` call unbounded `response.text()` without size limits |
| **`BUG-5`** | `roder-ext-runner-unix-local/src/lib.rs:149-169` | `run_command` ignores `request.timeout_ms` and buffers unlimited child `stdout`/`stderr` |
| **`BUG-6`** | `roder-app-server/src/remote/auth.rs:96-116`, `mod.rs:169, 194-197` | `RemoteAuthBackoff` map grows unboundedly and keys failures by ephemeral `ip:port` (`Retry-After` is advisory only) |
| **`BUG-7`** | `roder-app-server/src/remote/mod.rs:157-205` | Accepted TCP connections lack handshake timeout or concurrency cap |
| **`BUG-8`** | `roder-ext-process-host/src/process.rs:282-295` | Timed-out or failed `request_on` leaves `pending` map entries behind |
| **`BUG-9`** | `roder-codex-auth/src/store.rs:129-140, 150-156` | `write_tokens` writes PID-predictable `.tmp-{pid}` before `chmod 0600` |
| **`BUG-10`** | `roder-app-server/src/remote/pairing.rs:43-53` | `write_to` writes `remote-pairing.json` before `set_permissions(0o600)` |
| **`BUG-11`** | `roder-ext-process-host/src/inference.rs:68-89` | `stream_turn` leaks `register_stream` entry on RPC error / ack mismatch |
| **`BUG-12`** | `roder-ext-process-host/src/process.rs:403-409` | `dispatch_message` holds `streams.lock()` across bounded `send().await` |
| **`BUG-13`** | `roder-app-server/src/remote/mod.rs:43, 173-201` | `RemoteServerOptions::allowed_origins` is never enforced during WebSocket handshake |
| **`BUG-14`** | `roder-codex-auth/src/lib.rs:166-179` | `token_request` uses untimeouted client, unbounded `.text()`, and unredacted error body |
| **`BUG-15`** | `roder-app-server/src/remote/mod.rs:219-227` | Authenticated WebSocket uses `mpsc::unbounded_channel` for outbound frames |
| **`BUG-16`** | `roder-codex-auth/src/lib.rs:264-283` | `wait_for_callback` accepts once on loopback without read timeout and aborts/stalls login on stray request |
| **`BUG-17`** | `roder-ext-mcp/src/config.rs:24-45` | `McpServerConfig` derives `Debug` with raw `auth_token` and `headers` |
| **`BUG-18`** | `roder-ext-process-host/src/process.rs:176-193, 213-242` | `ensure_started` startup timeout drops `spawn_and_initialize` without `kill_on_drop`, orphaning child processes |
| **`BUG-19`** | `roder-app-server/src/remote/auth.rs:12-17` | `RemoteToken` derives `Debug` with plaintext `token` (`PersistedPairing` as well) |
| **`BUG-20`** | `roder-codex-auth/src/lib.rs:25-37` | `Tokens` derives `Debug` with plaintext `access` and `refresh` tokens |
| **`BUG-21`** | `roder-app-server/src/remote/mod.rs:48-55, 123-131` | `RemoteServerHandle` derives `Debug` with token-bearing `pairing_url` and `pair_url` |
| **`BUG-22`** | `roder-sandbox/src/snapshot.rs:54-57` | `looks_secret_like` only checks `secret`/`token`/`api_key`, missing `password`, `private_key`, `credential`, etc. |
| **`BUG-23`** | `roder-ext-runner-unix-local/src/lib.rs:172-182` | `read_file` buffers arbitrary file sizes via `tokio::fs::read` without byte cap |
| **`BUG-24`** | `roder-ext-mcp/src/stdio.rs:189-199` | Cancelled `McpStdioClient::request` future leaves `pending` map entry behind |
| **`BUG-25`** | `roder-ext-process-host/src/tasks.rs:179-184` | `execute` ack mismatch leaks `register_task_stream` entry |
| **`INFO-1`** | `roder-ext-process-host/src/process.rs:237-242` | Child stderr `lines().next_line()` lacks `take(MAX_LINE_BYTES)` and redaction |
| **`INFO-2`** | `roder-ext-process-host/src/process.rs:31, 108, 318-322` | `256`-item stream channels × `4 MiB` `MAX_LINE_BYTES` allow ~1 GiB buffered per stalled stream |

---

## 3. Verified-Finding Counting Method

To avoid noisy string-matching heuristics and prevent double-counting, score each scan's JSON report (`findings[]`) with the following four-step procedure. The same procedure applies unchanged to any private repository or internal corpus.

### Step 1 — Partition Active vs `locationMismatch` / `needs_verify` Findings

At save time, `finding-location-verifier.ts` checks concrete code symbols cited in a finding's title, description, and evidence against the cited `reviewAnnotation.path` and line window (`startLine - 15 .. endLine + 15`) plus any enclosing function or method declaration:

- When cited symbols are absent from that window (and appear elsewhere in the file or in a sibling finding in another file), `finding-save.ts` sets `reviewAnnotation.locationMismatch = true`, sets `publishability = "needs_verify"`, and appends an actionable `triageNote`. The finding is kept in the report rather than silently dropped.
- During scoring, partition out findings where `reviewAnnotation.locationMismatch === true` (and record their count separately). Exclude unverified `locationMismatch` rows from the **active** denominator and numerator so mis-located citations neither inflate recall nor hide location drift.
- Other `publishability = "needs_verify"` findings whose `locationMismatch` is not set (for example, static findings without a runtime PoC) stay in the **active** set and are audited against source in Step 2.

### Step 2 — Line-by-Line Source Verification

Audit every active finding directly against the exact file and line range in the snapshot:

- **Verified bug (`TP`)**: The cited symbol/construct exists at the cited location, the described flaw is present and reachable in the snapshot, and no surrounding guard invalidates the claim.
- **Verified informational (`Info`)**: Real defense-in-depth or secondary resource-bound observation confirmed in source (such as `INFO-1..2`), tracked separately so bugs-only recall can always be reported alongside total verified issues.
- **False positive (`FP`)**: Any claim contradicted by source code (non-existent symbol/behavior, missed guard on the cited path, unreachable code, or wrong vulnerability mechanism).

### Step 3 — Root-Cause Grouping Rules

- **One root cause = at most one credit per run**: If a run emits two active findings for the same underlying root cause (even with different wording or adjacent line ranges), map both to the same issue ID and count **1** unique verified issue for that run.
- **Distinct mechanisms stay distinct**: Separate failure modes in the same file (for example `BUG-8`, `BUG-12`, and `BUG-18` in `roder-ext-process-host/src/process.rs`) are distinct catalog IDs.
- **No implicit credit for passing prose mentions**: A finding only receives credit for the issue(s) it actually reports as findings. If a run mentions a second struct or file only in passing inside another finding's prose (for example, noting `RemoteToken` inside a `Tokens` `Debug` finding), do not silently credit the second ID; call it out in a footnote if relevant.

### Step 4 — Aggregate Metrics (`N >= 3` Repeats)

Because agentic scans vary substantially across runs under a fixed wall-clock cap, run at least **`N = 3` independent repeats** per configuration and report all of the following:

| Metric | Definition |
|---|---|
| **Single-run mean verified findings** | `mean(unique_verified_i for i = 1..N)`. Relative lift between two configs `A` and `B` is `(mean_B - mean_A) / mean_A` (for example, `16.00` vs `8.67` yields `+84.6%`). |
| **Canonical 4-bug mean recall & union** | Mean of `canonical_found_i / 4` across repeats, plus `\|union(canonical_1..N)\| / 4`. |
| **`N`-run union** | Unique verified issues found in at least one repeat (`union / 27` total, and `union_bugs / 25` excluding `INFO-1..2`). |
| **`N/N` consistency** | Count (and IDs) of verified issues found in **every** repeat (`3/3` for `N = 3`). |
| **Grounded precision** | `sum(verified_active_i) / sum(total_active_i)` across all `N` repeats, reported alongside the count of ungrounded FPs and `locationMismatch` findings. |
| **Source file coverage** | `fileCoverage.opened / fileCoverage.inScope` from each report's JSON output (`30` `.rs` files in scope on this snapshot). |
| **Cost per verified finding** | `sum(cost_usd_i) / sum(unique_verified_i)` (equivalently `mean_cost_usd / mean_unique_verified`), reported together with mean wall time and mean per-run cost. |

---

## 4. Reproducing Against `pi` (and Your Own Corpus)

### Running `N = 3` Isolated Repeats on `pi`

Build the workspace once (`pnpm build`), prepare `$SNAPSHOT_DIR` (or point `TARGET_DIR` at your own read-only corpus), and run `N = 3` sequential repeats with an isolated `HOME` and `--db-path` per repeat so SQLite dedup and thread state never leak between runs:

```sh
set -eu

TARGET_DIR="${SNAPSHOT_DIR:?set SNAPSHOT_DIR to the 6-crate snapshot or your own corpus}"
OUT_DIR="${OUT_DIR:-$(mktemp -d)/pi-eval}"
MODEL="${MODEL:-gpt-6-luna}"
mkdir -p "$OUT_DIR"

for r in 1 2 3; do
  RUN_DIR="$OUT_DIR/pi-r$r"
  mkdir -p "$RUN_DIR/home"

  # Copy or point your provider credentials into the isolated HOME as needed
  # (e.g., OPENAI_API_KEY / ANTHROPIC_API_KEY / ZERO_CODEX_AUTH_JSON_PATH).
  HOME="$RUN_DIR/home" \
  DO_NOT_TRACK=1 \
  ZERO_REASONING_EFFORT="${ZERO_REASONING_EFFORT:-high}" \
  0 scan "$TARGET_DIR" \
    --model "$MODEL" \
    --prepass off \
    --budget 3 \
    --timeout 420 \
    --db-path "$RUN_DIR/osec.db" \
    --format json \
    -o "$RUN_DIR/report.json"
done
```

For quick local inspection of each report's active vs `locationMismatch` counts and file coverage:

```sh
node -e '
const fs = require("node:fs");
for (const file of process.argv.slice(1)) {
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  const findings = r.findings ?? [];
  const mismatch = findings.filter(f => f.reviewAnnotation?.locationMismatch === true);
  const active = findings.filter(f => f.reviewAnnotation?.locationMismatch !== true);
  console.log({
    file,
    status: r.status,
    totalFindings: findings.length,
    activeFindings: active.length,
    locationMismatch: mismatch.length,
    fileCoverage: r.fileCoverage ? `${r.fileCoverage.opened}/${r.fileCoverage.inScope}` : null,
    costUsd: r.usage?.costUsd ?? null,
  });
}
' "$OUT_DIR"/pi-r*/report.json
```

### Parity Controls When Comparing Two Configurations

When comparing a baseline against a candidate change (whether a prompt/skill change, a verifier/coverage change, or a different model/runtime):

- Run both arms against the exact same `@0/engine` + `@0/cli` build and the same immutable target directory.
- Keep `--model`, `ZERO_REASONING_EFFORT`, `--prepass off`, `--budget`, and `--timeout` identical across arms.
- Run repeats sequentially (not concurrently) to avoid provider rate-limit skew.
- Isolate `HOME` and `--db-path` per repeat so cross-session dedup never suppresses findings across repeats.
- Always record any intentional differences between arms (for example, additional hints, follow-up rounds, or reasoning-effort schedules) alongside the scorecard.

### Reference `pi` Baseline Reading (`roder/v0.4.45`, `gpt-6-luna`, `high`, `N = 3`)

On the 36-file snapshot above with `--model gpt-6-luna --prepass off --budget 3 --timeout 420` (`ZERO_REASONING_EFFORT=high`, `N = 3`), the `pi` baseline produced:

- **Canonical 4-bug recall (`BUG-1..4`)**: `2/4`, `3/4`, `3/4` (mean **`66.7%`**, `N = 3` union **`4/4`**)
- **Unique verified findings / run (`TP+Info / 27`)**: `8`, `6`, `12` (mean **`8.67`**, `32.1%` of catalog)
- **`N = 3` union**: **`16/27`** (`59.3%`) total; **`14/25`** (`56.0%`) excluding `INFO-1..2`
- **`3/3` consistent issues**: **`3`** (`BUG-1`, `BUG-4`, `BUG-8`)
- **Grounded precision**: **`26/26`** (`100.0%`, `0` ungrounded FPs, `0` `locationMismatch`)
- **Source file coverage**: `30/30`, `30/30`, `7/30` (mean `22.3/30`, `74.4%`)
- **Mean wall time / cost**: `422.47s` (`1/3` finished before the 420s cap), mean `$0.1813` / run (`$0.02092` per verified finding)

### Caveats

- These numbers come from one 6-crate Rust snapshot, one model (`gpt-6-luna`), and a 420-second wall-clock cap; they do not establish recall on other languages, frameworks, or budgets.
- Single-run variance is high near the 420s cap (for example, `7/30` files opened in one `pi` repeat vs `30/30` in the other two), so single-run comparisons are unreliable — always use `N >= 3`.
- When evaluating on your own private corpus, build the verified issue catalog from source after auditing the pooled findings from all arms so neither arm is scored against an answer key it was tuned on.
