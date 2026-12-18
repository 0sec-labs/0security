# Repository Layout

- `packages/engine` (`@0/engine`) — Core runtime, agents, storage, sandbox, inventory, SBOM, verifier, shared types.
- `packages/cli` (`@0/cli`) — CLI (`0` / `0security`), command tree (`src/commands/tree.ts`), local server, `dist/0.js` bundle.
- `packages/web` (`@0/web`) — Vite + React 19 browser console (built assets copied to `packages/cli`).
- `packages/0verse` — Independent Python binary-native CRS (`pyproject.toml`, `uv.lock`).
- `packages/python` — The `0security` Python package (import `zerosecurity`): evals, one-reply checks and a pytest plugin that drive the CLI (`pyproject.toml`, `uv.lock`).
- `enterprise/` (`@0/enterprise`) — License checks, free roles and the feature registry; source-available under `enterprise/LICENSE`, so outside PRs to it are closed unless discussed first.
- `packages/foxguard/` — Rust SAST pre-pass engine (`foxguard`, `foxguard-mcp`, `foxguard-adapter`), spawned as a binary. It is its own Cargo project (`Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `deny.toml` live inside it; there is no root `Cargo.toml`).
- `docs/` (`@0/docs`) — Astro documentation site, `docs/design/architecture.md`, `docs/legal/`.
- `examples/` — Agent integration and red-team CI and gate examples.
- `spec/` — Versioned interoperability specifications, including the evidence v1 format.
- `scripts/` — Build, CI parity, architecture/boundary/egress checks, benchmarks (`scripts/bench/`: agent-injection, AgentDojo and red-team lift data), and the opt-in pre-push hook installer (`pnpm hooks:install`).
- `deploy/` — Docker, compose, Helm and Terraform files, the npm launcher (`deploy/npm`, with the `redteam.yaml` JSON Schema the npm package ships), and `deploy/ci/`: customer CI templates and scripts pinned by release tags. Tags before the move keep the old `ci/` path forever; `scripts/bump-docs-pins.mjs` (`PATH_MOVES`) resolves the path per pinned version.

## Common Commands

- Install: `pnpm install`
- Build: `pnpm build`
- Test: `pnpm test`
- Static guards: `pnpm check:architecture`, `pnpm check:enterprise-boundary`, `pnpm check:egress-inventory`, `pnpm lint`
