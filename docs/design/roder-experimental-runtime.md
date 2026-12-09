# Experimental Opt-In Roder Runtime (`ZERO_RUNTIME=roder`)

`RoderRuntime` (`packages/engine/src/runtime/roder/`) is a small, strictly opt-in experimental backend behind `ApiRuntime` on the shared `runtime/providers/` layout.

- **Default unchanged:** `ZERO_RUNTIME` unset, `auto`, `pi`, `pi-ai`, and `legacy` (which keeps its existing one-time deprecation warning) always run on `PiAiRuntime`.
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

## Evaluation Benchmarks

Two archived evaluation charts from earlier A/B testing on the external `roder-0sec` prototype are preserved here for reference when evaluating the experimental runtime:

### Runtime Efficiency & Concurrency

![Roder vs Pi-AI Runtime Efficiency & Speed](./assets/roder-vs-pi-runtime-efficiency.jpg)

### 6-Crate Security Efficacy (`N = 3`, `gpt-6-luna`)

![Roder vs Pi Security Audit Efficacy Comparison](./assets/roder-vs-pi-security-efficacy.jpg)

*Note:* The 6-crate security efficacy runs compared two complete scan configurations (the Roder arm included hotspot hints, Wave 2 guidance, and phase-dependent reasoning effort), so those counts do not isolate the wire transport alone or establish recall across other repositories.
