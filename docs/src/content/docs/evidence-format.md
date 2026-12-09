---
title: Evidence bundle format
description: The layout and signature of a signed 0security evidence folder, and how to check one without installing 0.
---

A signed evidence folder holds the files from `0security findings evidence` plus one signature file, `evidence.dsse.json`. Anyone with the folder and the signer's public key can check it. You do not need 0, a license or a network connection.

## Check a folder without 0

The standalone verifier is one file. It needs Node 18 or newer and no packages.

```bash
curl -fsSLO https://raw.githubusercontent.com/0sec-labs/0security/main/scripts/verify-evidence.mjs
node verify-evidence.mjs ./evidence --pub signer-public.pem
```

It exits 0 when valid, 1 when not, and 2 for a usage error. `--json` prints the same result as `0security evidence verify --json`. A test in the repository runs both against the same folders, so they give the same answer.

Read the script before you run it. It is about 130 lines and only reads the folder and the key you name.

## What is signed

`evidence.dsse.json` is a [DSSE](https://github.com/secure-systems-lab/dsse) v1 envelope around an [in-toto Statement v1](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md).

| Part | Value |
|---|---|
| `payloadType` | `application/vnd.in-toto+json` |
| `payload` | Base64 of the statement JSON |
| `signatures[]` | `sig` (Base64) and `keyid` |
| Statement `_type` | `https://in-toto.io/Statement/v1` |
| `predicateType` | `https://0.security/evidence/v1` |
| `subject[]` | Every other file in the folder: `name` and `digest.sha256` |

The predicate records when it was signed (`signedAt`), when the files were generated, the tool name and version, the models, the scan ids, the repository name and commit (`null` when there is none), and counts of findings, SBOM components and advisories.

The signature is Ed25519 over the DSSE pre-authentication encoding of the payload type and payload: `DSSEv1 <len(type)> <type> <len(payload)> <payload>`, with lengths in decimal bytes. The `keyid` is the hex SHA-256 of the public key in DER (SPKI) form.

## The checks

A verifier must do all of these and report which one failed:

1. Read the public key. It must be Ed25519. A private key is a usage error.
2. Read `evidence.dsse.json` (no larger than 4 MiB, a regular file). Missing means `no-signature`. Wrong shape means `malformed`.
3. Use a signature whose `keyid` is absent, empty, or equal to the key's id. None means `wrong-key`.
4. Check the Ed25519 signature over the pre-authentication encoding. Failing means `bad-signature`.
5. Check the statement and predicate types, and that every subject name matches `[A-Za-z0-9][A-Za-z0-9._-]*`, is not the signature file, and has a SHA-256 digest. Failing means `malformed`.
6. For every subject, the file must exist as a regular file (`missing`, `modified`) and match its digest (`modified`).
7. Any file in the folder that is not a subject and not the signature file is `added`.

The folder is valid only when none of these reported a problem.

## What a valid result shows

It shows that the files are exactly the ones the holder of that key signed, and when they say they signed them. It does not show that the findings are right, that the scan covered everything, or that the signing time is true. The `signedAt` value is written by the signer and is not a trusted timestamp.

Which key to trust is your decision. Get the public key from the signer through a channel you already trust, not from the folder.

## Signing

Writing the signature is a paid feature (`evidence-signing`, [enterprise](/ci/#sign-an-evidence-folder)). Verifying stays free and offline. The predicate type carries a version (`v1`), so a verifier can tell which format it is reading.
