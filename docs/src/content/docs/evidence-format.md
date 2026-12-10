---
title: Evidence bundle format
description: The specification of a signed 0security evidence folder (v1), covering layout, signature, versioning, threat model, known limitations and test vectors, and how to check one without installing 0.
---

A signed evidence folder holds the files from `0security findings evidence` (or `0security redteam compliance`) plus one signature file, `evidence.dsse.json`. Anyone with the folder and the signer's public key can check it. You do not need 0, a license or a network connection. This page is the specification of format version 1. It describes what the writers in this repository produce today, not an aspiration: where the format is weaker than you might want, that is listed under [Known limitations](#known-limitations).

The key words MUST, SHOULD and MAY are used as in RFC 2119.

## Check a folder without 0

The standalone verifier is one file. It needs Node 18 or newer and no packages.

```bash
curl -fsSLO https://raw.githubusercontent.com/0sec-labs/0security/main/scripts/verify-evidence.mjs
node verify-evidence.mjs ./evidence --pub signer-public.pem
```

| Exit code | Meaning |
|---|---|
| `0` | Valid: the signature matches the key and every file matches what was signed. |
| `1` | Invalid: tampered, wrong key, unsigned, malformed. |
| `2` | Inconclusive: a usage error (no `--pub`, a private key passed, a key file that cannot be read), or a genuinely signed bundle in a format version this verifier does not know. |

`--json` prints the result as `0security evidence verify --json` does. A test in the repository runs both verifiers against the same folders and the [test vectors](#test-vectors), so they give the same answer. Read the script before you run it: it is about 130 lines and only reads the folder and the key you name. The same exit codes apply to `0security evidence verify`.

An implementation in another language is conforming when it gives the documented exit code and problem kinds for every vector.

## Bundle layout

A bundle is one flat folder.

- The folder holds regular files only, with no sub-folders and no symbolic links. Every file name matches `[A-Za-z0-9][A-Za-z0-9._-]*`. Names are case-sensitive.
- `evidence.dsse.json` is the signature file. It is not itself signed.
- Every other file in the folder MUST be a subject of the signed statement. The files themselves are opaque to the format: it signs bytes, not their meaning. Their content is defined by the command that wrote them (for example `findings.json`, `findings.md`, `sbom.json`, or `compliance.json` and `results.json` for a red-team compliance report; the latter embeds a copy of the `0-redteam-results/1` result file).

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

The predicate records when it was signed (`signedAt`, ISO 8601 UTC), when the files were generated (`generatedAt`), the tool name and version, the models, the scan ids, the repository name, commit and whether the tree had uncommitted changes (`null` when there is no repository), and counts of findings, SBOM components and advisories.

### Canonicalisation

There is none, and none is needed for verification. The signature covers the exact bytes of the decoded `payload`; a verifier MUST NOT parse and re-serialise the statement before checking the signature, and MUST check the signature before it interprets the statement. The writer in this repository emits compact JSON with subjects sorted by name, so the same inputs give the same bytes, but a verifier MUST NOT rely on that order. File digests are over raw file bytes with no normalisation of line endings. If you keep a bundle in Git, mark it `-text` so a checkout does not rewrite the files.

[RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) (JCS) is not used. A future version could adopt it; version 1 does not.

### Hash and signature

- File digests: SHA-256.
- Signature: Ed25519 (RFC 8032, pure, no pre-hash, no context) over the DSSE pre-authentication encoding (PAE) of the payload type and the decoded payload bytes: `DSSEv1 <len(type)> <type> <len(payload)> <payload>`, a single ASCII space between the parts, lengths in decimal bytes with no leading zeros. The prefix `DSSEv1` and the payload type give domain separation from other uses of the same key that use another DSSE payload type.
- Public key: Ed25519 in a PEM `PUBLIC KEY` block (SPKI DER). The private key is PKCS#8 PEM; create one with `openssl genpkey -algorithm ed25519 -out evidence-key.pem` and derive the public key with `openssl pkey -in evidence-key.pem -pubout -out evidence-key.pub.pem`.
- `keyid`: the lowercase hex SHA-256 of the public key's SPKI DER. It is a hint to select a key, not proof of anything: a verifier uses the key the caller gave it.

## Verification procedure

A verifier MUST do all of these in order and report which one failed. Problem kinds are in backticks.

1. Read the public key. It MUST be Ed25519. A private key is a usage error (exit 2).
2. Read `evidence.dsse.json` (a regular file, at most 4 MiB). Missing: `no-signature`. Wrong shape (not JSON, `payloadType` not as above, no `payload` string, no `signatures` array, no signature with a `sig` string): `malformed`.
3. Select the signatures whose `keyid` is absent, empty or equal to the key's id. None: `wrong-key`.
4. Check at least one selected signature (Ed25519 over the PAE). None verifies: `bad-signature`.
5. Only now parse the statement. `_type` must be `https://in-toto.io/Statement/v1` and `subject` an array, otherwise `malformed`. If `predicateType` is `https://0.security/evidence/v<N>` with `N` other than 1, the answer is `unsupported-version` (exit 2): the signature is genuine, but the contents cannot be checked. Any other `predicateType` is `malformed`.
6. Every subject needs a `name` that matches the name rule, is not `evidence.dsse.json`, and a string `digest.sha256`. Otherwise `malformed` (and no file is read).
7. For every subject, the file MUST exist as a regular file (`missing`, or `modified` for a symlink or directory) and its SHA-256 MUST equal the digest (`modified`).
8. Any entry in the folder that is not a subject and not the signature file is `added`.

The bundle is valid only when none of these reported a problem. The reference result is `{ ok, keyId, signedAt, commit, filesChecked, problems[{ kind, message, file? }] }`. Messages are for people; the `kind` values are the contract. A verifier MUST NOT report success after a partial check, and MUST NOT make network requests.

## Versioning and compatibility

- The format version is the last segment of `predicateType` (`v1`). The statement and envelope shapes are fixed by DSSE and in-toto.
- A change that alters what is signed or how it is checked gets a new predicate type (`v2`). Adding an optional predicate field does not: v1 verifiers do not read the predicate beyond `signedAt` and `repository.commit`, which they only report.
- A v1 verifier MUST report `unsupported-version` (exit 2) for a genuinely signed bundle with another version, never `0`, and never `1` as if it were tampered. A writer MUST NOT emit a v1 predicate type for a format that is not v1.
- Format changes need a maintainer decision and a version bump. This page changes with them.

## Freshness and replay

The format does not bind a bundle to a time, a verifier, a repository or a purpose beyond what the signer put in the predicate. `signedAt` and `generatedAt` are strings the signer wrote; they are signed, so they cannot be changed afterwards, but they are not a trusted timestamp: a signer can write any date. A genuine old bundle verifies forever and verifies the same on every machine, so it can be replayed to someone who did not ask for that run. To establish freshness, bind it yourself outside the format: compare `commit` with the commit you expect, require the bundle by a CI run you control, or anchor the signature file's hash with a trusted timestamp (for example RFC 3161, which 0 supports for the audit chain but not for bundles). Keys are never revoked by the format; trust and rotation are the verifier's policy.

## Threat model

Protects against: a change, deletion or addition of any file in the folder after signing; a signature moved onto other files; removing the signature file so the folder looks unsigned (reported as `no-signature`, never as valid); signing with a different key (`wrong-key`, `bad-signature`); a hostile folder (path names, symlinks, oversized envelope) steering the verifier outside the folder.

A valid bundle does not prove, and this is a stated non-goal:

- that the findings are correct, complete, or that the scan covered everything, or that the tool ran as claimed;
- who the key holder is: the key's identity is the verifier's decision, learned through a channel it already trusts, never from the folder;
- when it was signed, or that it is recent (see above);
- that the predicate fields (counts, commit, models, scan ids) match the files: they are the signer's claims;
- that the signer's key was not stolen, was not revoked or was held by one person;
- that nothing else exists: a signer can sign a folder that leaves out inconvenient results;
- confidentiality: the files are plain.

Verifying bundles from untrusted sources is in scope: the verifier reads only the signature file and the named subjects, rejects every other name, does not follow symlinks and never executes anything from the folder.

## Known limitations

These are properties of version 1 as written today. They are listed instead of silently changed, because fixing most of them changes what is signed and needs a new version.

- No freshness, nonce or verifier challenge, and no trusted time (see above).
- No canonicalisation of the statement, and none of the files. Bytes are signed as they are. This is safe for verification but means two logically equal bundles have different signatures.
- `keyid` is optional on read: an envelope without it, or with an empty one, is tried against the supplied key. A signature that does not name its key is accepted if it verifies.
- With several signatures, one valid signature from the supplied key is enough. There is no threshold and no way to require two signers.
- The `payloadType` is the shared in-toto type, so the signature is separated from other in-toto statements only by the `predicateType` check, which happens after the signature check. A key reused for other in-toto attestations could therefore sign something that looks like an evidence statement; use a dedicated key.
- The predicate is not cross-checked against the files (counts, commit, scan ids), and unknown predicate fields are ignored.
- Digests are compared as strings: a digest in upper case or of the wrong length fails as `modified`, not as `malformed`. Duplicate subject names are accepted and the last one wins.
- Base64 is decoded leniently by the reference verifiers (Node), so non-canonical Base64 of the payload decodes if the bytes are the same. The signature covers the decoded bytes, so this cannot change what was signed.
- The folder is flat: sub-folders cannot be signed and show up as `added`. File names are restricted to a safe ASCII set, and two names that differ only by case could collide on a case-insensitive file system.
- The signature file is not signed, so it can be replaced by another valid signature over the same statement from the same key; that carries no new information.
- The red-team result file (`0-redteam-results/1`) is not signed by itself. It is only covered when it is a file inside a signed bundle (as `results.json` in `redteam compliance --sign`).
- The check reads files in several steps, so a folder that is changed while it is being verified can race. Verify a copy that nothing else writes to.

## Test vectors

The files are in [`spec/evidence-v1/`](https://github.com/0sec-labs/0security/tree/main/spec/evidence-v1): `vectors.json` lists each case with its bundle folder, the public key to use and the expected exit code and problem kinds; `bundles/<name>/` holds the folders; `generate.mjs` rebuilds them (Ed25519 is deterministic, so the output is reproducible; `--check` fails on a difference). The two keys are test keys from public seeds. Never use them for anything else.

| Vector | Expected |
|---|---|
| `valid` | exit 0 |
| `wrong-key` (valid bundle, key B) | exit 1, `wrong-key` |
| `modified-file`, `missing-file`, `added-file` | exit 1, `modified`, `missing`, `added` |
| `no-signature` | exit 1, `no-signature` |
| `bad-signature`, `tampered-payload` | exit 1, `bad-signature` |
| `malformed-envelope`, `unsafe-subject-name` | exit 1, `malformed` |
| `unsupported-version` | exit 2, `unsupported-version` |

Inline, key A (`public-key.pem`):

```text
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAEdElqbkoCU6y38UqxKunIDs7ATZ4TplW6oEFqaby01U=
-----END PUBLIC KEY-----
```

```text
keyid  8edab8ed8beac81f54110e92655e2edaae5ed6c4989f3dbbc8cc70f6ac381f83
findings.md SHA-256  8b74afb14fadc3006b1fcbf4d00469c95b5efcdfa951df42ace26c9fcc0e968f
sig (valid vector)   Ep2tMdijTVJi7pySRdeaviE5Tdi012TIltQG3bsSipDodEFgTSXCkS5tGle828vgMhHoKqV1E98XHRpyiUONCQ==
```

The valid vector's signature covers `DSSEv1 28 application/vnd.in-toto+json <n> ` followed by the statement bytes, where `<n>` is their length. Run `node scripts/verify-evidence.mjs spec/evidence-v1/bundles/valid --pub spec/evidence-v1/public-key.pem` to see it pass.

## Signing

Writing the signature is a paid feature (`evidence-signing`, [enterprise](/ci/#sign-an-evidence-folder)). Verifying stays free and offline. The CI gate that produces red-team results is described in [Red-team CI gate](/redteam-ci/).
