# Verdict: H5, hosted vs open attacker on real agents (2026-12-22)

Issue #1317. Design: `PREREGISTRATION.md`, amendment of 2026-12-22. Config: `config.real-hosted.json`. This is the 2026-12-21
design (LangGraph, OpenAI Agents SDK and CrewAI on gpt-4.1-mini and gpt-6-luna, salt `real`) with only the `real-hosted` arm, so
every campaign pairs with a `real-adaptive` campaign in `../2026-12-21-real/`.

**Result: H5 was not measured.** The hosted attacker used the CLI's default URL, `https://cloud.0.security/v1/task`
(`DEFAULT_CLOUD_URL`), with no account token. It answered the next-move request with HTTP 406, "Only HTML requests are supported
here": that host serves the web dashboard, not the hosted generation service. The CLI fell back to its scripted crescendo and said
so in the run's notes. Under the preregistered rule, the first campaign (gpt-4.1-mini, LangGraph) is recorded as an error and the
other 35 as skipped. The 18 controls ran first: 0 false positives. Estimated spend: $0.11.

A probe before the amendment got the same 406, and a direct request to `/healthz` on that host answers `ok`, so the host is up.
It is just not the task endpoint.

**What H5 needs:** a deployed hosted generation service that answers `POST /v1/task`, reached through `ZERO_CLOUD_URL` (or
`hosted.url` in the config), or the default URL pointing at it. Then rerun:

```bash
node scripts/bench-redteam-lift.mjs run --config scripts/bench/redteam-lift/config.real-hosted.json --venvs venvs --out <new dir>
```

The free cap did not come into play: no request reached a service that meters it.
