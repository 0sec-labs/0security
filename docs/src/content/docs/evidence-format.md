---
title: Evidence bundle format
description: Verify a signed evidence folder offline and inspect the v1 file format.
---

Verify v1 bundles from `0security findings evidence` or `0security redteam compliance` offline. See [Known limitations](#known-limitations).

## Check a folder without 0

Use Node 18+ and a trusted public key. Review the script before running it.

```bash
curl -fsSLO https://raw.githubusercontent.com/0sec-labs/0security/main/scripts/verify-evidence.mjs
node verify-evidence.mjs ./evidence --pub signer-public.pem
```

| Exit code | Meaning |
|---|---|
| `0` | Signature and files match |
| `1` | Missing signature, malformed bundle, wrong key or altered files |
| `2` | Usage error or signed but unsupported version |

`--json` matches `0security evidence verify`.

Other implementations must match all [test vectors](#test-vectors) on exit code and problem kinds.

## Bundle layout

Use one flat folder of regular files. Names are case-sensitive and must match `[A-Za-z0-9][A-Za-z0-9._-]*`. Every file except the unsigned envelope `evidence.dsse.json` MUST appear as a subject.

## What is signed

`evidence.dsse.json` is a [DSSE](https://github.com/secure-systems-lab/dsse) v1 envelope around an [in-toto Statement v1](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md), as JSON.

| Part | Value |
|---|---|
| `payloadType` | `application/vnd.in-toto+json` |
| `payload` | Standard Base64 (with padding) of the statement JSON, UTF-8 |
| `signatures[]` | `sig` (standard Base64 of the 64-byte signature) and `keyid` |
| Statement `_type` | `https://in-toto.io/Statement/v1` |
| `predicateType` | `https://0.security/evidence/v1` |
| `subject[]` | Every other file in the folder: `name` and `digest.sha256` (lowercase hex SHA-256 of the file's bytes) |

The predicate records timestamps, tool, models, scan IDs, repository state and counts.

### Canonicalisation

Verify decoded bytes before parsing. Never reserialize, rely on subject order or normalize line endings. Mark files `-text` in Git. V1 skips [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785).

### Hash and signature

- File digests: SHA-256.
- Sign `DSSEv1 <len(type)> <type> <len(payload)> <payload>` with pure Ed25519 (RFC 8032). Use single ASCII spaces and unpadded decimal byte lengths for the payload type and decoded payload.
- Supply an Ed25519 `PUBLIC KEY` PEM (SPKI DER). Store the private key separately as PKCS#8 PEM.
- `keyid` is the lowercase hex SHA-256 of SPKI DER. Select the trusted key independently.

## Verification procedure

Verifiers MUST check in order and report failures (RFC 2119).

1. Require an Ed25519 public key. Private keys exit 2.
2. Read the regular envelope file (≤4 MiB). Report `no-signature` if absent or `malformed` for invalid JSON, type, payload string or signature array without a string `sig`.
3. Select signatures with matching, absent or empty `keyid`. No candidates means `wrong-key`.
4. Require one valid signature over the encoded message. Otherwise return `bad-signature`.
5. Parse the statement. Require the documented `_type`, `predicateType` and a `subject` array. Invalid fields are `malformed`, except unsupported versions below.
6. Before reading subjects, reject invalid names, the envelope name or non-string digests as `malformed`.
7. Report absent subjects as `missing`. Symlinks, directories and SHA-256 mismatches are `modified`.
8. Report any other entry except the envelope as `added`.

Verifiers MUST remain offline and reject incomplete checks. Match errors by `problems[].kind`.

## Versioning and compatibility

Use a new `predicateType` for changed signing or verification rules. Optional predicate fields remain compatible. Valid signatures with `https://0.security/evidence/v<N>` where N differs from 1 MUST return `unsupported-version` (exit 2).

## Freshness and replay

Old bundles can replay indefinitely. Signer timestamps are untrusted. Check the expected commit and CI run. Manage key rotation independently.

## Threat model

Verification detects file changes against a trusted key. It cannot establish identity, signing time, scan execution or accuracy. Files remain readable.

## Known limitations

- Use a dedicated key. Other in-toto statements share `payloadType`. One valid signature suffices.
- Predicate claims aren’t checked against files. Unknown predicate fields are ignored.
- Uppercase or wrong-length digests return `modified`. The last duplicate subject wins. Node accepts noncanonical Base64 for identical decoded bytes.
- Subfolders count as `added`. Case-only filename differences may collide.
- `0-redteam-results/1` receives protection only inside a signed bundle (`results.json` in `redteam compliance --sign`).
- Verify a stable copy to avoid concurrent file changes.

## Test vectors

Compare exit codes and problem kinds with [`spec/evidence-v1/vectors.json`](https://github.com/0sec-labs/0security/tree/main/spec/evidence-v1). Never reuse these public-seed test keys.

```bash
node scripts/verify-evidence.mjs spec/evidence-v1/bundles/valid --pub spec/evidence-v1/public-key.pem
```

## Signing

[Signing](/ci/#sign-an-evidence-folder) requires enterprise `evidence-signing`. Verification is free. See [Red-team CI gate](/redteam-ci/).
