---
title: Evidence for the Cyber Resilience Act
description: Which 0security files support evidence for which obligations of the EU Cyber Resilience Act, and what they do not show.
---

Regulation (EU) 2024/2847 (the Cyber Resilience Act) puts duties on manufacturers of products with digital elements. 0 produces records that can support evidence for some of them. It does not decide conformity; that is the manufacturer's responsibility, and some product classes need a notified body. Articles refer to the [Official Journal text](https://eur-lex.europa.eu/eli/reg/2024/2847/oj). Confirm requirements with your legal advisers.

## Produce the files

```bash
0security findings evidence ./evidence --repo . --check-advisories
```

Add `--sign <key>` to sign the folder (see [Sign an evidence folder](/ci/#sign-an-evidence-folder)). Evidence and proof-of-concept bodies are left out unless you pass `--include-evidence`; they can contain working exploit details. For audit records, see [Check the audit log for tampering](/server-mode/#check-the-audit-log-for-tampering).

## What each file supports

| Provision | File or command | Supports evidence for |
| --- | --- | --- |
| Annex I Part II point 1; Annex VII points 2(b) and 8 | `sbom.cdx.json` from `0security sbom generate` | Component list read from your lockfiles |
| Annex I Part II point 3; Annex VII point 6 | `findings.json`, `findings.md`, `findings.sarif` | Security tests run: findings with severity, status, triage notes and times |
| Annex I Part II point 2; Article 13(7) | `findings.json` triage and workflow times, `fixes.md` | Vulnerabilities you became aware of, when, how they were triaged, which fix branches exist |
| Article 13(5) and 13(6) | `advisories.json` from `--check-advisories` | Lookup of your components in the public OSV database on a given date |
| Article 13(12), Article 31, Annex VII | The folder with `README.md` and `manifest.json` | Records for technical documentation, with tool version, models, scan ids and git commit |
| Article 14(2) | `0security findings report-draft` | Draft early warning (24 hours), notification (72 hours) and final report, which a person completes and submits |
| Integrity of the records | `evidence.dsse.json`, `0security evidence verify` | Files unchanged since the holder of your key signed them |
| Integrity of audit records | `0security config audit-verify`, `audit-export --with-proof` | The audit log was not edited, reordered or cut |

The Regulation requires neither a signature nor an audit log. Signing, `--with-proof` export, `audit-anchor` and audit retention need an enterprise license; verifying is free.

## Agent action ledger

```bash
0security config audit-ingest trace.jsonl --agent <id>
```

Each line of a JSONL agent trace (a `redteam honeypot` trace, or events with an `action` of `agent.tool_call`, `agent.tool_result`, `agent.model_call` or `agent.decision`) becomes one chained audit event with the actor `agent:<id>`. `--session <id>` tags every event. From code, use `recordAgentEvent`.

An event holds the agent, action, tool or model name, outcome, privilege class and a `sha256` hash of the input and output, never the prompt, arguments or output. Keep those in storage you control and point to them with `payloadRef`. Deleting a payload does not break the chain, but a hash of a short or guessable payload can be guessed by anyone who can read the log.

To pin the log in time:

```bash
0security config audit-anchor --tsa-url <url> -o receipt.json
0security config audit-verify --anchor receipt.json --tsa-ca tsa-ca.pem
```

`audit-anchor` sends a SHA-256 digest of the chain head hash to the RFC 3161 time-stamp authority you name (or set `ZERO_AUDIT_TSA_URL`) and needs the `audit-anchor` feature. There is no default authority. Checking a receipt is free, offline and needs no key. `tsa-ca.pem` holds the CA certificate(s) you trust for time-stamping (or set `ZERO_AUDIT_TSA_CA`); get it from your authority, not from the receipt.

A check shows that the token is granted for this head hash and nonce, that the live log has that hash at that row, and that the token signature verifies with a time-stamping certificate valid at the stated time. With `--tsa-ca` the certificate must also chain to your CA, so a log with that row existed then, according to the authority your CA vouches for. Without it, only the certificate inside the token is used, which anyone can make; the output says the chain is untrusted.

It does not show:

- Revocation or key compromise (no CRL or OCSP), path length, name constraints or policy OIDs. A trusted chain is only as good as your CA file.
- That the agent did what the log says. The log holds what the runtime reported; events carry no per-agent signature yet.
- That nothing unreported happened. For an ingested file, event time is the trace time and chain order is ingestion order.
- Anything after the anchored row, until you anchor again.

## Bring your own CycloneDX SBOM

For a product `sbom generate` cannot read (a container image, an unsupported ecosystem), make the SBOM with another generator such as syft, cdxgen or trivy and check it with 0:

```bash
0security sbom check other-tool.cdx.json --format json -o advisories-other-tool.json
```

- Only JSON is read. `bomFormat` and `specVersion` are not checked, so CycloneDX JSON of any version works if it has a `components` array. XML and SPDX are not read. The file must be at most 50 MB.
- Only each component's `purl` is used. A component without a `pkg:` purl is skipped silently. The purl should include the version; 0 does not check that. If no component has a purl, the command stops with an error. At most 20,000 components are looked up.
- Purls are looked up in OSV. The `resolved` count at the end is the number of purls looked up; compare it with what you expect.

`findings evidence` takes no external SBOM. Keep the other tool's file and the `sbom check` output next to the evidence folder; the manifest and signature do not cover them. See [Check an SBOM from another tool](/dependency-audit/#check-an-sbom-from-another-tool).

## What it does not show

- That the code has no other weaknesses, that a finding is real, or that a fix is correct, reviewed, released or deployed.
- That the SBOM is complete. It is read from lockfiles and misses vendored code and system packages.
- That an advisory lookup is current beyond its date.
- Who signed, beyond who holds the key. A signature does not show the findings are right.
- That the audit log is honest. The chain shows it is consistent, but anyone who can rewrite the whole database can rewrite the chain. Keep a copy of the head hash elsewhere or anchor it (see [Agent action ledger](#agent-action-ledger)); an anchor shows the log existed then, not that it is true.
- Any duty not about these records: risk assessment (Article 13(2) to 13(4)), secure design (Annex I Part I), the support period, the coordinated vulnerability disclosure policy, conformity assessment (Article 32), the declaration of conformity, and notifying authorities through the single reporting platform. A person does those.

## Keep the files

Article 13(13) requires technical documentation to be kept for at least 10 years after the product is placed on the market, or for the support period, whichever is longer. Keep the evidence folders, the public key and the audit archives for at least that long.
