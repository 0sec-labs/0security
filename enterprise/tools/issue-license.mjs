#!/usr/bin/env node
// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// Sign a license token. The private key is read from the file path only, never from the environment,
// never printed and never copied. The token goes to stdout; a one-line summary goes to stderr.
// Keep a ledger of issued ids and rids outside this repository (see enterprise/tools/README.md).
//
// v2 (default), from a customer file:
//   node enterprise/tools/issue-license.mjs --key <private-key-file> --customer-file acme.json [--id <id>] [--kid k2] [--issued <iso>] [--allow-unknown]
//   acme.json: { "customer": "Acme", "tenant": "<hub organisation id>", "plan": "team", "seats": 25, "aud": ["cli","hub"],
//                "entitlements": { "saml": {}, "bb-managed": { "repos": 200 } }, "term": "annual" }
//   term is monthly (35 days) or annual (400 days); or give "expires". Optional: id, rid, kid, nbf, issuedAt.
//   tenant is required: every new token is bound to one organisation or hub tenant, and a hub organisation with
//   another id refuses it (#3775).
//
// Trial (30 days, every feature in the registry, plan "trial", marked trial: true):
//   node enterprise/tools/issue-license.mjs --key <private-key-file> --trial --tenant <org id> [--org <name>] [--seats <n>] [--ledger <file>]
//   node enterprise/tools/issue-license.mjs --key <private-key-file> --trial --tenant <org id> --extend --org <name> --reason "<text>"
//   --force --reason "<text>" overrides the one-trial-per-org and one-extension rules; the reason goes to the ledger.
// The ledger (default trial-ledger.jsonl next to the key, else --ledger or ZERO_TRIAL_LEDGER) must be outside the repository.
//
// Entitlement names and limit keys are checked against enterprise/tools/feature-registry.mjs. A name or
// key outside it is refused unless --allow-unknown is given; older verifiers ignore such names.
//
// v1 tokens are no longer issued: they cannot carry the organisation binding. Verifiers still read v1 tokens issued
// earlier until they expire. The v1 flags (--customer, --seats, --features, --expires) without --trial are refused.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { TRIAL_SEATS, appendLedger, planTrial, readLedger, resolveLedgerPath } from "./trial-lib.mjs";
import { ToolError, buildV2Payload, isoNow, readPrivateKey, signToken } from "./license-lib.mjs";

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(2);
}

try {
  const { values } = parseArgs({
    options: {
      key: { type: "string" },
      "customer-file": { type: "string" },
      customer: { type: "string" },
      seats: { type: "string" },
      features: { type: "string" },
      expires: { type: "string" },
      issued: { type: "string" },
      id: { type: "string" },
      kid: { type: "string" },
      "allow-unknown": { type: "boolean" },
      trial: { type: "boolean" },
      extend: { type: "boolean" },
      force: { type: "boolean" },
      org: { type: "string" },
      tenant: { type: "string" },
      reason: { type: "string" },
      ledger: { type: "string" },
      operator: { type: "string" },
    },
    strict: true,
  });
  const allowUnknown = values["allow-unknown"] === true;
  let payload;
  let ledgerPath;
  let ledgerEntry;
  const trialOnly = ["extend", "force", "org", "tenant", "reason", "ledger", "operator"].filter((f) => values[f] !== undefined);
  if (values.trial) {
    for (const flag of ["customer-file", "features", "expires"]) if (values[flag] !== undefined) throw new ToolError(`--${flag} cannot be combined with --trial`);
    let seats = TRIAL_SEATS;
    if (values.seats !== undefined) {
      seats = Number(values.seats);
      if (!Number.isInteger(seats) || seats < 1) throw new ToolError("--seats must be a whole number of 1 or more");
    }
    ledgerPath = resolveLedgerPath({ flag: values.ledger, keyFile: values.key });
    const planned = planTrial(readLedger(ledgerPath), { org: values.org, tenant: values.tenant, customer: values.customer, seats, extend: values.extend === true, force: values.force === true, reason: values.reason, issuedAt: values.issued ?? isoNow(), id: values.id ?? `lic_${randomBytes(8).toString("hex")}`, kid: values.kid ?? "k2", operator: values.operator });
    payload = planned.payload;
    ledgerEntry = planned.entry;
  } else if (trialOnly.length > 0) {
    throw new ToolError(trialOnly[0] === "tenant" ? "--tenant only goes with --trial; put \"tenant\" in the customer file" : `--${trialOnly[0]} only goes with --trial`);
  } else if (values["customer-file"]) {
    for (const flag of ["customer", "seats", "features", "expires"]) if (values[flag] !== undefined) throw new ToolError(`--${flag} belongs to v1; put it in the customer file`);
    let file;
    try {
      file = JSON.parse(readFileSync(values["customer-file"], "utf8"));
    } catch {
      throw new ToolError("could not read JSON from --customer-file");
    }
    payload = buildV2Payload(file, { issuedAt: values.issued ?? isoNow(), id: values.id ?? `lic_${randomBytes(8).toString("hex")}`, kid: values.kid ?? "k2" }, { allowUnknown });
  } else {
    throw new ToolError("v1 tokens are no longer issued because they cannot carry the organisation binding; write a customer file with \"tenant\" and use --customer-file (or --trial --tenant)");
  }
  const token = signToken(payload, readPrivateKey(values.key));
  if (ledgerEntry) {
    // Record before handing the token over: a token that is not in the ledger must not exist.
    try {
      appendLedger(ledgerPath, ledgerEntry);
    } catch {
      throw new ToolError(`could not write the trial ledger at ${ledgerPath}; no token was printed`);
    }
  }
  process.stdout.write(`${token}\n`);
  if (ledgerEntry) {
    const names = Object.keys(payload.entitlements);
    console.error([
      `trial ${ledgerEntry.kind === "extension" ? "extension" : "key"} ${payload.id}`,
      `  org:      ${payload.org ?? "(none)"}`,
      `  tenant:   ${payload.tenant}`,
      `  issued:   ${payload.issuedAt}`,
      `  expires:  ${payload.expires}`,
      `  seats:    ${payload.seats}`,
      `  features: ${names.length} (${names.join(", ")})`,
      ...(ledgerEntry.forced ? [`  forced:   ${ledgerEntry.forceReason}`] : []),
      `  ledger:   ${ledgerPath}`,
    ].join("\n"));
    process.exit(0);
  }
  const what = `${payload.plan}, ${payload.seats} seats, ${Object.keys(payload.entitlements).join(",")}, aud ${payload.aud.join(",")}, rid ${payload.rid}, tenant ${payload.tenant}`;
  console.error(`issued v${payload.v} ${payload.id} for ${payload.customer}: ${what}, expires ${payload.expires}`);
} catch (e) {
  fail(e instanceof ToolError || e?.code?.startsWith?.("ERR_PARSE_ARGS") ? e.message : "unexpected failure");
}
