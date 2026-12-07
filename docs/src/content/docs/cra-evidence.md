---
title: Evidence for the Cyber Resilience Act
description: Which 0security files support evidence for which obligations of the EU Cyber Resilience Act, and what they do not show.
---

```bash
0security findings evidence ./evidence --repo . --check-advisories
```

These files can support evidence for duties in [Regulation (EU) 2024/2847](https://eur-lex.europa.eu/eli/reg/2024/2847/oj). They do not decide conformity; ask your legal advisers.

`--sign <key>` signs the folder ([Sign an evidence folder](/ci/#sign-an-evidence-folder)). Evidence and proof-of-concept bodies are left out unless you pass `--include-evidence`; they can contain working exploit details.

## What each file supports

| Provision | File or command | Supports evidence for |
| --- | --- | --- |
| Annex I Part II point 1; Annex VII 2(b), 8 | `sbom.cdx.json` | Lockfile components |
| Annex I Part II point 3; Annex VII 6 | `findings.json`, `.md`, `.sarif` | Security tests run, with triage and times |
| Annex I Part II point 2; Art. 13(7) | `findings.json` times, `fixes.md` | Vulnerabilities found, when, triage, fix branches |
| Art. 13(5), 13(6) | `advisories.json` | OSV lookup on a given date |
| Art. 13(12), 31; Annex VII | `README.md`, `manifest.json` | Tool version, models, scan ids, commit |
| Art. 14(2) | `0security findings report-draft` | Draft reports (24 h, 72 h, final); a person submits |
| Record integrity | `evidence.dsse.json`, `0security evidence verify` | Files unchanged since signing |
| Audit integrity | `config audit-verify`, `audit-export --with-proof` | Log not edited or cut ([details](/server-mode/#check-the-audit-log-for-tampering)) |

Signing, `--with-proof`, `audit-anchor` and retention need an enterprise license. Verifying is free.

## Agent action ledger

```bash
0security config audit-ingest trace.jsonl --agent <id>
```

Each JSONL line (a `redteam honeypot` trace, or an event whose `action` is `agent.tool_call`, `agent.tool_result`, `agent.model_call` or `agent.decision`) becomes one chained audit event with actor `agent:<id>`. Ingesting a file twice records its events twice.

Events hold a `sha256` hash of input and output, never the text; reference stored payloads with `payloadRef`. Short or guessable payloads can be recovered from their hashes.

Pin the log in time with an RFC 3161 authority:

```bash
0security config audit-anchor --tsa-url <url> -o receipt.json
0security config audit-verify --anchor receipt.json --tsa-ca tsa-ca.pem
```

No default authority. `ZERO_AUDIT_TSA_URL` and `ZERO_AUDIT_TSA_CA` replace the flags. Only a SHA-256 digest of the head hash is sent. Take `tsa-ca.pem` from your authority, not the receipt; without it the chain is untrusted. Checking is free.

An anchor does not show revocation, that the agent did what the log says (no per-agent signature), or anything after the anchored row.

## Bring your own CycloneDX SBOM

```bash
0security sbom check other-tool.cdx.json --format json -o advisories-other-tool.json
```

CycloneDX JSON only (max 50 MB; no SPDX or XML). Components without a `pkg:` purl are skipped silently; at most 20,000 are looked up. Check the `resolved` count. `findings evidence` takes no external SBOM; the signature does not cover this file. See [Check an SBOM](/dependency-audit/#check-an-sbom-from-another-tool).

## What it does not show

- That a finding is real, a fix is correct or deployed, or nothing else is weak.
- That the SBOM is complete: it misses vendored code and system packages.
- That advisories are current after the lookup date, or who signed beyond the key holder.
- That the log is honest. Anyone who can rewrite the database can rewrite the chain; anchor it.
- Other duties: risk assessment, secure design, support period, disclosure policy, conformity assessment, declaration of conformity, reporting submissions.

## Keep the files

Article 13(13): keep technical documentation 10 years after market placement or for the support period, whichever is longer. Keep evidence, public key and audit archives that long.
