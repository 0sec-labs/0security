# Agent action ledger: first slice and next steps

Status: first slice built on `feat/agent-action-ledger`. Nothing here is a new chain: agent events are rows in the existing `0.audit.chain.v1` audit log.

## What exists

- `packages/engine/src/storage/agent-events.ts`: event type (`agent.tool_call`, `agent.tool_result`, `agent.model_call`, `agent.decision`), `recordAgentEvent()` (writes through `recordAudit()`), `hashPayload()`, and `ingestAgentTrace()` for JSONL traces (honeypot trace calls or events with an `action`). Detail layout version `0.agent.event.v1`, stored as `agentSchema`.
- Actor is `agent:<id>`. Detail carries only whitelisted keys and `sha256:<hex>` hashes of input and output, argument key names, `payloadRef`, token counts. Payload text is never stored. `AUDIT_DETAIL_KEYS` gained the agent keys, and `*Hash` values of the exact `sha256:<64 hex>` form skip the secret-value scrubber (which would otherwise mask them).
- `packages/engine/src/storage/audit-anchor.ts`: RFC 3161 request building, response parsing (minimal DER reader for TimeStampResp and TSTInfo, no crypto), receipt format `0.audit.anchor.v1`, offline receipt verification, and the TSA request. Anchored data is `sha256("0.audit.anchor.v1\n" + headHash)`.
- CLI (free unless noted): `config audit-ingest`, `config audit-verify --anchor` (free, offline), `config audit-anchor` (paid, feature `audit-anchor`, no default TSA, egress entry `audit-anchor-tsa`).

## Verified versus not

Verified by tests: chain stays valid with agent events; no payload text in the log; trace ingestion and bad-line reporting; DER request shape; response parsing (status, TSTInfo fields, trailing bytes, truncation); imprint and nonce binding; live-log comparison; HTTPS-only TSA URL; license refusal; free verification without a license; tampered receipt rejection. CMS verification is also covered: valid RSA and ECDSA tokens, signer through an intermediate to a supplied root, the signer as its own anchor, altered TSTInfo, altered signature, missing certificate, expired and not-yet-valid signer, wrong extended key usage, untrusted root, non-CA issuer. The test TSA uses real certificates made with the openssl CLI and tokens signed with node:crypto (`storage/__fixtures__/test-tsa.ts`); one test also verifies a token produced by `openssl ts -reply`. The verifier is a small DER reader plus node:crypto `X509Certificate`; no new dependency.

Not done: revocation (CRL/OCSP), path length and name constraints, the signingCertificate attribute, RSASSA-PSS and EdDSA signers, non-SHA-256 imprints; no test against a real public TSA; the redteam honeypot does not write to the ledger live (use `audit-ingest` on its trace); no replay protection when a file is ingested twice.

## Next steps

1. Test the signature and chain check against two public TSAs offline with captured responses (not done yet), and decide whether to add revocation data capture at anchor time.
2. Per-agent signing and a key registry: each agent holds an Ed25519 key, signs the canonical event, and the registry (itself a chain event type) binds agent id to public key with rotation and revocation. Reuse `enterprise/src/evidence-signing.ts` DSSE shape. Until then an event is only as honest as the runtime reporting it.
3. Schema bump past v1: the chain hash covers `[id, ts, actor, action, subject, outcome, detailJson]`, so signatures and a per-event schema field need a `0.audit.chain.v2` hash string. Keep v1 verification, mark the boundary with a checkpoint-like marker row.
4. Scale: one chain serialises every writer. Options are one chain per agent with a periodic head-of-heads row in the main chain, or a Merkle tree over batches (anchor the root, give inclusion proofs per event). Anchor cadence and TSA cost follow from that choice.
5. Keyed payload hashes (HMAC with a secret held with the payload store) so low-entropy payloads cannot be confirmed from the log; payload deletion records (a chain event saying which `payloadRef` was erased and why).
6. A live hook: the redteam honeypot and decoy `onCall` feeding `recordAgentEvent` directly, and an MCP or SDK wrapper that records real agent runs.
7. Idempotent ingest (event ids from the trace) so re-ingesting a file does not duplicate.
