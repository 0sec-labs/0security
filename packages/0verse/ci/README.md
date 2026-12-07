# CI: benchmark PoV-repro gate (#9)

The CI gate lives at `.github/workflows/0verse.yml` in the monorepo root. The
authoritative PoV-reproduction gate is also runnable locally any time via
`make benchmark` (builds the Docker image and runs `benchmarks/run.sh`), which is
the source of truth.
