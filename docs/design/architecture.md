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

Foxguard is the default pre-pass scanner: `0 scan` runs the `foxguard` binary
and reads its SARIF. It is a Rust project developed in its own repository,
[0sec-labs/foxguard](https://github.com/0sec-labs/foxguard) (engine, rules, MCP
server, its own CI, parity and precision benchmarks, and its release workflow
`foxguard-release.yml`). This repository compiles no Rust and has no Rust CI.

The TypeScript side only knows the executable name
(`packages/engine/src/shared/scanners.ts`) and finds it in `ZERO_FOXGUARD_PATH`
or on `PATH` (`packages/engine/src/code-index/foxguard.ts`). There is no
Rust-to-TypeScript API.

- Pin: `deploy/foxguard.pin` names one `foxguard-vX.Y.Z` release and the SHA-256
  of each asset (`foxguard-darwin-arm64`, `-linux-x64`, `-linux-arm64`,
  `-windows-x64.exe`). `scripts/fetch-foxguard.sh` downloads assets from that
  release and refuses any whose checksum differs. Moving to a new foxguard
  release is a reviewed change to the pin file.
- CI: `.github/actions/setup-ci` fetches the pinned Linux asset and puts it on
  `PATH` for the tests that run the real binary.
- Release: `.github/workflows/release.yml` fetches the pinned assets, checks them
  against the pin and the foxguard release's build-provenance attestation, and
  publishes them next to `0security.tgz` in the same `checksums.txt`,
  attestation and signature. `install.sh` installs the platform's asset next to
  `0security` (`INSTALL_FOXGUARD=0` skips it), npm users get it through the
  optional `@0security/foxguard-<platform>` packages, and the container image
  fetches the asset for its architecture.

## Distribution

0security ships as one Node.js package (`0security` on npm, Node.js 24 or
newer): the bundle `scripts/bundle-cli.mjs` writes to `dist/` (CLI, web console
assets), the programmatic API (`0security/api`, `0security/matchers`) and a
launcher in `deploy/npm/`. The release publishes the same tarball as
`0security.tgz`, plus `install.sh`, the container image and the source tree.
There are no standalone compiled binaries (the last release with them is
v0.49.0).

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
   or Rust under `packages/` (only `packages/0verse` has Rust), `enterprise/`, `scripts/`) over 1,200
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

## Formal verification

Refutation-first formal verification (`0 verify`) lives in
`packages/engine/src/formal-verify/` and is documented in
[formal-verify.md](formal-verify.md). It is distinct from `0 findings verify`.

## Tools

The model-visible tool list is seven tools; see
[Tool philosophy](tool-philosophy.md) and [Core toolset](core-toolset.md).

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
