---
title: Evidence for the Cyber Resilience Act
description: Which 0security files support evidence for which obligations of the EU Cyber Resilience Act, and what they do not show.
---

The Cyber Resilience Act (Regulation (EU) 2024/2847) puts duties on manufacturers of products with digital elements. 0 produces records that can support evidence for some of them. This page maps the files to the duties.

0 does not decide whether a product conforms, and no file here says it does. Conformity is the manufacturer's responsibility. Some product classes need a notified body. The references below are to the [Official Journal text on EUR-Lex](https://eur-lex.europa.eu/eli/reg/2024/2847/oj). Confirm current requirements with your legal and compliance advisers.

## Produce the files

```bash
0security findings evidence ./evidence --repo . --check-advisories
```

To sign the folder with your key, see [Sign an evidence folder](/ci/#sign-an-evidence-folder). To keep audit records, see [Check the audit log for tampering](/server-mode/#check-the-audit-log-for-tampering).

## What each file supports

| Provision | File or command | Supports evidence for |
| --- | --- | --- |
| Annex I Part II point 1; Annex VII points 2(b) and 8 | `sbom.cdx.json` from `0security sbom generate` | A machine-readable component list read from your lockfiles |
| Annex I Part II point 3; Annex VII point 6 | `findings.json`, `findings.md`, `findings.sarif` | Security tests that were run: what they found, with severity, status, triage notes and times |
| Annex I Part II point 2; Article 13(7) | `findings.json` triage and workflow times, `fixes.md` | Vulnerabilities you became aware of, when they were recorded, how they were triaged, and which fix branches exist |
| Article 13(5) and 13(6) | `advisories.json` from `--check-advisories` | A lookup of your third-party components in the public OSV database on a given date |
| Article 13(12), Article 31, Annex VII | The whole folder with its `README.md` and `manifest.json` | Records you can attach to technical documentation, with tool version, models, scan ids and git commit |
| Article 14(2) | `0security findings report-draft` | A draft of the early warning (24 hours), the vulnerability notification (72 hours) and the final report that a person completes and submits |
| Integrity of the records above | `evidence.dsse.json` and `0security evidence verify` | The files are unchanged since the holder of your key signed them |
| Integrity of your own audit records | `0security config audit-verify`, `audit-export --with-proof` | The audit log was not edited, reordered or cut |

The Regulation does not require a signature or an audit log. The last two rows help you show that your own records were not altered. Signing and retention of audit records are paid features. Verifying is free.

## Agent action ledger

If an AI agent works on or near your product, you can put what it did into the same audit chain. `0security config audit-ingest trace.jsonl --agent <id>` records each line of a JSONL agent trace (a `redteam honeypot` trace, or events with an `action` of `agent.tool_call`, `agent.tool_result`, `agent.model_call` or `agent.decision`) as one chained event with the actor `agent:<id>`. From code, `recordAgentEvent` does the same.

An event holds the agent, the action, the tool or model name, the outcome, the privilege class and a `sha256` hash of the input and of the output. It never holds the prompt, the arguments or the output. Keep those in storage you control, for example encrypted, and point to them with `payloadRef`. You can delete a payload later and the chain still verifies. The hash then proves only that a payload you still hold is the one that was recorded. A hash of a short or guessable payload can be guessed by anyone who can read the log.

To pin the log in time, `0security config audit-anchor --tsa-url <url> -o receipt.json` sends a SHA-256 digest of the chain head hash to an RFC 3161 time-stamp authority that you name and stores its answer. There is no default authority, and requesting a timestamp needs the `audit-anchor` feature. Checking a receipt is free, runs offline and needs no key: `0security config audit-verify --anchor receipt.json --tsa-ca tsa-ca.pem`, where `tsa-ca.pem` holds the CA certificate(s) you trust for time-stamping (also settable with `ZERO_AUDIT_TSA_CA`). Get that certificate from your authority through a channel you trust, not from the receipt.

What a receipt check shows: the receipt holds a granted RFC 3161 token for this head hash and the nonce that was sent, with the time the authority gave, and the live log has the same hash at that row. The token is also signed: the signature (RSA or ECDSA) verifies with the certificate inside the token, that certificate carries the time-stamping extended key usage and was valid at the stated time. When you pass `--tsa-ca`, that certificate also chains to your CA through certificates marked as CAs, each valid at the stated time, and the check reports the chain as trusted. Then a log with that row existed at that time, according to the authority your CA vouches for.

Without `--tsa-ca` the check still verifies the signature, but only against the certificate embedded in the token. Anyone can make such a certificate, so the output says the chain is untrusted and that this does not show who the authority is.

What it does not show:

- Revocation or later compromise of the authority's key: the check is offline and does not read CRLs or OCSP. It also does not check path length or name constraints, certificate policies or the authority's policy OID. A trusted chain is only as good as the CA file you supplied.
- That the authority is who it claims, when you did not pass `--tsa-ca`.
- That the agent did what the log says. The log records what the agent runtime reported. A compromised or dishonest runtime can report anything, and events carry no per-agent signature yet.
- That nothing happened that was not reported, that the payload is still available, or the order of events before they were ingested. For an ingested file, the event time is the time in the trace and the chain order is the order of ingestion.
- Anything about the log after the anchored row, until you anchor again.

## Bring your own CycloneDX SBOM

`0security sbom generate` reads lockfiles. For a product it cannot read, such as a container image or an ecosystem it does not support, make the SBOM with another generator (for example syft, cdxgen or trivy) and check it with 0:

```bash
0security sbom check other-tool.cdx.json --format json -o advisories-other-tool.json
```

What the command does with that file:

- It reads JSON only. It does not check `bomFormat` or `specVersion`, so a CycloneDX JSON file of any version is accepted if it has a `components` array. CycloneDX XML and SPDX files are not read.
- It uses only each component's `purl`. A component with no `pkg:` purl, or a purl without the version in it, is skipped without a message. If no component has a purl, the command stops with an error. It looks up at most 20,000 components.
- It looks the purls up in OSV, as for a generated SBOM. The `resolved` count at the end of the output is the number of purls it looked up, so compare it with what you expect.

`findings evidence` writes `sbom.cdx.json` from your lockfiles and does not take an external SBOM. Keep the other tool's file and the `sbom check` output next to the evidence folder yourself. They are not covered by the folder's manifest or signature. See [Check an SBOM from another tool](/dependency-audit/#check-an-sbom-from-another-tool).

## What it does not show

- That the code has no other weaknesses. The files hold what the scans found and nothing else.
- That a finding is real, that a fix is correct, reviewed or released, or what is deployed.
- That the SBOM is complete. It is read from lockfiles and misses vendored code and system packages.
- That an advisory lookup is current beyond its date.
- Who signed, beyond who holds the key. A signature does not show the findings are right.
- That the audit log is honest. The chain shows it is consistent. Someone who can rewrite the whole database can rewrite the chain, so keep a copy of the head hash elsewhere or anchor it with a time-stamp authority (see [Agent action ledger](#agent-action-ledger)). An anchor shows the log existed then, not that it is true.
- Any duty that is not about these records: the cybersecurity risk assessment (Article 13(2) to 13(4)), secure design (Annex I Part I), the support period, the coordinated vulnerability disclosure policy, the conformity assessment (Article 32), the declaration of conformity, and notifying the authorities through the single reporting platform. A person does those.

## Keep the files

Article 13(13) requires the technical documentation to be kept for at least 10 years after the product is placed on the market, or for the support period, whichever is longer. Keep the evidence folders, the public key and the audit archives for at least that long.
