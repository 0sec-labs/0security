# Architecture

One page on how the repo is layered and how to keep it that way.

## Packages

```
        packages/cli (@0/cli)          packages/web (@0/web)
        commands, terminal UI,         browser app (Vite + React)
        local server, bundle              |
           |            \                 |  built output only
           |             \                v
           |              +------ copied into cli as dashboard-assets.generated.ts
           |
           v
   packages/engine (@0/engine)  <------- cli and web depend on this too
   agents, storage, shared types, templates
```

Allowed edges: `cli -> engine` and `web -> engine`. Everything else is
forbidden. The engine depends on neither of the other packages.

## Foxguard, the static analysis engine

`packages/foxguard` is a self-contained Rust project: its own Cargo workspace
root (`Cargo.toml`, `Cargo.lock`) and `rust-toolchain.toml` with an exact compiler
pin, plus `deny.toml` for the advisory audit. It is the default pre-pass scanner: `0 scan` runs the `foxguard` binary
and reads its SARIF. The TypeScript side only knows the executable name
(`packages/engine/src/shared/scanners.ts`) and finds it in `ZERO_FOXGUARD_PATH`,
next to `0`, or on `PATH`. There is no Rust-to-TypeScript API.

- `src/engine`, `src/rules`, `src/fix`: parsers, taint tracking, native rules and
  autofix. `rules/` holds the YAML rules compiled into the binary, `schemas/` the
  report contracts.
- `src/bin/foxguard_mcp.rs`: the MCP server (`docs/mcp-server.md` in the crate).
- Engine docs: `packages/foxguard/docs` (taint tracking, finding contract,
  precision, Semgrep compatibility).
- CI: the `rust` job in `.github/workflows/main.yml` runs only when
  `packages/foxguard` (crate, Cargo files, toolchain pin) changes; nightly parity and precision
  workflows are `foxguard-parity-nightly.yml` and `foxguard-precision-nightly.yml`.
- Release: `.github/workflows/release.yml` builds `foxguard` on each runner
  next to `0` and publishes `foxguard-<platform>` in the same `checksums.txt`,
  attestation and signature as `0`. `install.sh` installs both
  (`INSTALL_FOXGUARD=0` skips Foxguard).

## Layering rules

Enforced by `pnpm check:architecture` (`scripts/check-architecture.mjs`, run in
`test:public` and in `.github/workflows/main.yml`):

1. `engine` imports nothing from `@0/cli` or `@0/web`.
2. `web` imports only `@0/engine` (never `@0/cli`).
3. `cli` never imports `@0/web` or anything in `packages/web/src`; it consumes
   only the built assets (`packages/cli/scripts/generate-dashboard-assets.mjs`).
4. Cross-package imports go through a package's `exports` map. The only deep
   entries are listed in `ALLOWED_DEEP` in the check script. Relative imports
   that reach into another package are rejected.
5. Top-level directories inside `packages/engine/src` must not form import
   cycles. The baseline in `scripts/architecture-baseline.json` is empty; any
   cycle fails. Break it by moving the shared type or function to a leaf
   directory (`shared/`, `config/`, `sandbox/`), not by refreshing the baseline.
   Where a lower layer needs something a higher one owns, register it through a
   provider (see `registerExtensionSkillRootsProvider` in
   `agent/skills/agent-skills.ts`).

6. File-size ratchet: a non-test, non-generated source file (TypeScript, JavaScript
   or Rust under `packages/`, `enterprise/`, `scripts/`) over 1,200
   lines must be listed in `fileSizes` in the baseline with its size. A listed
   file may grow by at most 5 percent and any unlisted file over the limit
   fails; shrinking only warns (run `--update-baseline` to lock the lower size
   in). The baseline records what exists today and never grows to admit a new
   giant: split the file instead.

The checker reads `package.json` dependencies and every `import`, `export ...
from`, dynamic `import()` and `vi.mock()` string under `packages/*/src`,
`packages/*/test` and the top-level files of each package. Its own rules are
tested in `scripts/check-architecture.test.mjs`.

## Command tree

`packages/cli/src/commands/tree.ts` is the only place that decides where a
command lives (top level or nested under a noun group such as `findings`
or `sentinels`). Command modules export a
`registerXCommand(parent, name?)` function and never know their own path.
`packages/cli/src/index.ts` and `scripts/sync-cli-docs.mjs` both call
`registerCommandTree`, so the CLI and its generated reference cannot drift.

## Tools

The model-visible tool list is seven tools; see
[Tool philosophy](tool-philosophy.md) and [Core toolset](core-toolset.md).

## Experimental Roder runtime (opt-in)

`PiAiRuntime` (`packages/engine/src/runtime/pi/`) is the default runtime for all
providers. An experimental, strictly opt-in `RoderRuntime`
(`packages/engine/src/runtime/roder/`, activated only when `ZERO_RUNTIME=roder`)
runs on the same `runtime/providers/` layer with zero shipped binaries, loading
either an operator-provided WebAssembly core (`ZERO_RODER_WASM_PATH`) paired
with `modelFetch` or an external executable (`ZERO_RODER_PATH`); see
[Experimental Opt-In Roder Runtime](roder-experimental-runtime.md).
Binary mode makes its own network calls and is not covered by egress controls;
WASM mode is in-process code execution, not a sandbox. Neither backend is
provided by 0security, and no performance claims are made.

## Where tests live

- `packages/engine`: `src/**/*.test.ts` beside the code and `src/__tests__/`
  (vitest, `packages/engine/vitest.config.ts`).
- `packages/cli`: `src/**/*.test.{ts,tsx}`, `src/commands/__tests__/`, and the
  spawned-CLI end-to-end suite in `test/e2e/`.
- `packages/web`: `test/` (vitest, `packages/web/vitest.config.ts`).
- Repo-level: `scripts/*.test.mjs` run with `node --test`; the browser and docs
  checks are the `test:*` scripts in the root `package.json`.

## Adding a command

1. Create `packages/cli/src/commands/<name>.ts` exporting
   `register<Name>Command(parent: Command, name?: string)`.
2. Import and register it in `packages/cli/src/commands/tree.ts`, in the group
   where it belongs (use `nest(...)` for a noun group).
3. Put the logic in `@0/engine` when the web app or another surface needs it;
   keep the command a thin adapter.
4. Add a test under `src/commands/__tests__/`, then run `pnpm docs:sync` so the
   CLI reference is regenerated, and `pnpm docs:check`.
