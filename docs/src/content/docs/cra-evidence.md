---
title: Evidence for the Cyber Resilience Act
description: Map 0security evidence to EU Cyber Resilience Act requirements and identify gaps.
---

```bash
0security findings evidence ./evidence --repo . --check-advisories
```

Use these records for [Regulation (EU) 2024/2847](https://eur-lex.europa.eu/eli/reg/2024/2847/oj). Consult legal advisers about conformity.

[Sign the folder](/ci/#sign-an-evidence-folder) with `--sign <key>`. `--include-evidence` can expose working exploit details.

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

[Import JSONL actions](/commands/#config-audit-ingest) once. Reimports duplicate events. Short inputs may remain guessable from their hashes.

[Timestamp the log](/commands/#config-audit-anchor) through an RFC 3161 authority.

```bash
0security config audit-anchor --tsa-url <url> -o receipt.json
0security config audit-verify --anchor receipt.json --tsa-ca tsa-ca.pem
```

Get `tsa-ca.pem` directly from the authority. Only a digest leaves the machine. The receipt covers events through the anchored row without proving agent actions or revocation.

## Bring your own CycloneDX SBOM

```bash
0security sbom check other-tool.cdx.json --format json -o advisories-other-tool.json
```

Use CycloneDX JSON ≤50 MB. Check `resolved`. Lookup skips missing `pkg:` purls and stops at 20,000 components.

`findings evidence` excludes [external SBOMs](/dependency-audit/#check-an-sbom-from-another-tool) from signed bundles.

## What it does not show

Records cannot establish correctness, deployment, signer identity, log honesty or current advisory coverage. Lockfiles omit vendored and system packages. Assess design, support, disclosure, reporting and conformity separately.

## Keep the files

Under Article 13(13), retain documentation for 10 years after market placement or the support period, whichever is longer. Include evidence, public key and logs.
