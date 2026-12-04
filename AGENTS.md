# Repository Layout

- `packages/engine` (`@0/engine`) — Core runtime, agents, storage, sandbox, inventory, SBOM, verifier, shared types.
- `packages/cli` (`@0/cli`) — CLI (`0` / `0security`), command tree (`src/commands/tree.ts`), local server, `dist/0.js` bundle.
- `packages/web` (`@0/web`) — Vite + React 19 browser console (built assets copied to `packages/cli`).
- `packages/0verse` — Independent Python binary-native CRS (`pyproject.toml`, `uv.lock`).
- `enterprise/` (`@0/enterprise`) — License checks, free roles and the feature registry; source-available under `enterprise/LICENSE`, so outside PRs to it are closed unless discussed first.
- `crates/foxguard/` — Rust SAST pre-pass engine (`foxguard`, `foxguard-mcp`, `foxguard-adapter`), spawned as a binary.
- `docs/` (`@0/docs`) — Astro documentation site, `docs/design/architecture.md`, `docs/legal/`.
- `scripts/` — Build, CI parity, architecture/boundary/egress checks, benchmarks, and git hooks (`scripts/hooks/`).
- `deploy/` — Dockerfiles and compose files.
- `ci/` — CI rehearsal scripts (pinned by released CI templates).

## Common Commands

- Install: `pnpm install`
- Build: `pnpm build`
- Test: `pnpm test`
- Static guards: `pnpm check:architecture`, `pnpm check:enterprise-boundary`, `pnpm check:egress-inventory`, `pnpm lint`
