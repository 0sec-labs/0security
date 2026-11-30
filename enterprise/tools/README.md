# tools/

`feature-registry.mjs` exports the feature registry as plain data for scripts. `test-vectors/generate.mjs` uses it to write `test-vectors/license-vectors.json`.

The tools that issue and revoke licenses are not in this repository. They hold no secrets, but they only make sense with the private signing key, so they live in the closed repository next to it.
