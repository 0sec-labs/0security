# Experimental Opt-In Roder Runtime (`ZERO_RUNTIME=roder`)

`RoderRuntime` (`packages/engine/src/runtime/roder/`) is a small, strictly opt-in experimental backend behind `ApiRuntime` on the shared `runtime/providers/` layout.

- **Default unchanged:** `ZERO_RUNTIME` unset or any value other than `roder` (`auto`, `pi`, `pi-ai`, `legacy`) always runs on `PiAiRuntime`.
- **Zero shipped binaries or `.wasm` artifacts:** `0security` does not build, vendor, or distribute a `roder-0sec` native binary or a compiled `.wasm` blob, and never searches `PATH` or local build directories.
- **Self-contained adapter:** Reuses `runtime/providers/` (`detectProvider`, `normalizeModelForProvider`, `codex-auth.ts`, `fallback.ts`, `retry.ts`, `transport.ts`, `worker-binding.ts`) without modifying `runtime/pi/`.

---

## Activation & Backend Selection

Set `ZERO_RUNTIME=roder` together with one of two explicit operator-supplied backends:

1. **Embedded WebAssembly core (`ZERO_RODER_WASM_PATH`)** — preferred long-term embedding path (evaluated first when set):
   ```sh
   ZERO_RUNTIME=roder ZERO_RODER_WASM_PATH=/path/to/roder_runtime_wasm.js 0 scan .
   ```
2. **External headless binary (`ZERO_RODER_PATH`)** — strict path-only discovery for an operator-built `roder-0sec` executable:
   ```sh
   ZERO_RUNTIME=roder ZERO_RODER_PATH=/path/to/roder-0sec 0 scan .
   ```

When neither variable is configured, `RoderRuntime` fails fast (and reports invalid configuration diagnostics) naming both `ZERO_RODER_PATH` and `ZERO_RODER_WASM_PATH`.

---

## WebAssembly Embedding Architecture

Upstream `RoderAI/roder` already embeds Rust core logic into Node/TypeScript SDK packages via `wasm-bindgen --target nodejs` (`crates/roder-edit-wasm` + `packages/edit-tools/src/wasm.ts`), using a lazy `createRequire` loader and a uniform `{ ok, value, error }` JSON envelope.

`packages/engine/src/runtime/roder/wasm.ts` brings that exact pattern to the experimental runtime adapter:

```
NativeRuntime turn (RoderRuntime)
        │
        ├─ 1. map_request_json (+ optional enhance_responses_turn_json)   [in-process WASM]
        │         └─► { url, method, headers, body, stream_state }
        │
        ├─ 2. modelFetch(url, { method, headers, body, signal })          [0security transport.ts]
        │         └─► dedicated HTTP/1.1 pool, proxies, egress policy, AbortSignal
        │
        └─ 3. parse_stream_chunk_json / finish_stream_json                [in-process WASM]
                  └─► streaming deltas + terminal RoderDoneEvent / RoderErrorEvent
```

### Why WebAssembly over shipping a second native binary

- **Single portable artifact:** A `wasm-bindgen --target nodejs` core eliminates per-OS/arch native binary release matrices (`darwin-arm64`, `linux-x64`, `linux-arm64`, `win32-x64`) and avoids spawning a second long-lived subprocess.
- **Transport stays in `0security`:** Because the WASM core only performs pure request mapping, Responses-turn shaping, and SSE/JSON stream parsing while HTTP I/O runs through `modelFetch` (`packages/engine/src/runtime/providers/transport.ts`), TLS session isolation, corporate proxies, egress inventory enforcement, and operator cancellation remain owned by `0security`.
- **Optional extension hooks:** The typed `RoderWasmCore` contract supports optional `enhance_responses_turn_json` and `scan_hotspot_dossier_json` exports without coupling the TypeScript runtime to any specific upstream Roder version.

---

## External Binary Mode (`ZERO_RODER_PATH`)

When evaluating an external `roder-0sec` binary, `binary.ts` validates that `ZERO_RODER_PATH` points to an existing executable file (no `PATH` lookup, no `~/.0/bin`, no repo-local fallback). `client.ts` multiplexes concurrent `infer`, `cancel`, `info`, and `list_models` calls over NDJSON stdio (`roder-0sec serve`) with hardened framing (64 MiB byte-bounded stdout buffer, UTF-8 split-chunk safety, `stdin` error handling, pending ID collision guard, abort grace timer, and `close` drain before rejection).

---

## Evaluation Benchmarks (`0security v0.49.0`, `roder` vs `pi`)

All measurements below were run head-to-head on `0security v0.49.0`, comparing default `PiAiRuntime` (`ZERO_RUNTIME=pi`) against `RoderRuntime` (`ZERO_RUNTIME=roder` via `ZERO_RODER_PATH` and the in-process WASM seam).

### Tier 1: Runtime Efficiency & Concurrency (Isolated Subprocesses, Mock SSE Server)

![Roder vs Pi-AI Runtime Efficiency & Speed](./assets/roder-vs-pi-runtime-efficiency.jpg)

| Metric | `pi` (`PiAiRuntime`) | `roder` (`ZERO_RODER_PATH`) | `roder` (WASM seam mock) | `roder` (`stdio`) vs `pi` |
|---|---:|---:|---:|---|
| Cold import + init + 1st turn | `367.62 ms` | **`138.34 ms`** | **`126.38 ms`** | **`-62.4%`** (`-65.6%` WASM) |
| Warm sequential p50 / p99 | `0.97 / 1.79 ms` | **`0.51 / 0.80 ms`** | **`0.46 / 0.93 ms`** | **`-47.4% / -55.3%`** |
| Warm sequential throughput | `1,001.79 turns/s` | **`1,915.17 turns/s`** | **`2,011.14 turns/s`** | **`1.91x`** (`2.01x` WASM) |
| 50 KB / 200-chunk stream p50 | `4.06 ms` | `4.14 ms` | `3.94 ms` | Parity (`-3.0%` WASM) |
| 64-concurrent burst throughput | `2,459.56 req/s` | **`9,863.10 req/s`** | **`4,404.65 req/s`** | **`4.01x`** (`1.79x` WASM) |
| Burst event-loop lag (p99) | `10.83 ms` | **`2.41 ms`** | **`4.86 ms`** | **`4.5x` lower lag** |
| Node `heapUsed` / RSS | `32.32 / 145.11 MB` | **`22.16 / 102.23 MB`** | `27.61 / 132.80 MB` | **`-31.4%` / `-29.6%`** |

### Tier 3: Live `N = 3` 6-Crate Security Efficacy (`gpt-6-luna`, `high`, `--budget 3 --timeout 420`)

Both arms ran against the same clean 36-file / 6,138-line snapshot of 6 `RoderAI/roder` crates (`roder/v0.4.45`), using identical `v0.49.0` minimal-harness scan settings (`#1114`). Every emitted finding was verified line-by-line against source.

![Roder vs Pi Security Audit Efficacy Comparison](./assets/roder-vs-pi-security-efficacy.jpg)

| Metric | `pi` (`N = 3`, `v0.49.0`) | `roder` (`N = 3`, `ZERO_RODER_PATH`) | `roder` vs `pi` |
|---|---:|---:|---|
| Canonical 4-bug recall (`BUG-1..4`) | `41.7%` (`1/4, 3/4, 1/4`) | **`91.7%`** (`3/4, 4/4, 4/4`) | **`+50.0 pp` (`+120%`, `2.20x`)** |
| Canonical 4-bug union (`N = 3`) | `3 / 4` (`75.0%`) | **`4 / 4` (`100.0%`)** | **`+25.0 pp`** |
| Avg unique verified issues / run | `4.33` (`5, 4, 4`) | **`14.33`** (`14, 16, 13`)* | **`+230.8%` (`3.31x`)** |
| Union of verified issues (`N = 3`) | `9` (`9` bugs, `0` info) | **`22`** (`21` bugs, `1` info) | **`+144.4%` (`2.44x`)** |
| Union of verified bugs (`N = 3`) | `9` | **`21`** | **`+133.3%` (`2.33x`)** |
| Consistent issues (`3/3` repeats) | `1` (`BUG-1`) | **`7`** | **`7.0x`** |
| Grounded precision (source-verified) | `100%` (`13/13`) | **`100%`** (`44/44`) | **`0` false positives** |
| Mean wall time / completed | `296.28s` (`3/3` complete) | `423.98s` (`0/3` complete at `420s` cap) | `+127.7s` (Wave 1 + Wave 2 depth) |
| Mean input / cached (`%`) / output | `1,877,534` (`76.27%`) / `24,305` | `2,422,399` (`67.20%`) / `40,439` | `+29.0%` in / `-9.07 pp` / `+66.4%` out |
| Mean cost / run (USD) | `$0.068974` | `$0.114297` | `+$0.0453` (`+65.7%`) |
| Cost / unique verified issue (USD) | `$0.01592` | **`$0.00797`** | **`-49.9%` lower cost / finding** |

#### Honest Caveats & Observations
- **Attribution vs pure transport:** Tier 1 isolates pure runtime overhead; Tier 3 compares `pi` (`v0.49.0` minimal harness `#1114`) against `roder-0sec` with its security-extension stack (cached static hotspot dossier + Wave 1/Wave 2 subagent guidance). Under `v0.49.0`, `roder` fanned out both Wave 1 crate workers and Wave 2 cross-cutting specialist workers across all 3 runs (`5–8` child dispatches in parent turns) while `pi` completed shallower scans earlier (`265.8s–327.4s`, `4–5` findings/run).
- **Precision & deduplication:** All `44/44` findings emitted by `roder` and `13/13` by `pi` were source-verified real issues (`0` false positives). `roder` `r3` emitted `14` records (`13` unique verified bugs + `1` cross-file duplicate of `BUG-6` between `auth.rs` and `mod.rs`), because PR #1129's finding-location verifier and semantic deduplicator live in a separate PR.
- **Turn-5 transient retry in `roder` `r1`:** One Codex WebSocket turn (`Invalid previous_response_id`) triggered an automatic retry on `roder` `r1` turn 5 and recovered cleanly (`14` verified findings).
