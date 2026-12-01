#!/usr/bin/env node
// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// Sign a license token. The private key is read from the file path only, never from the environment,
// never printed and never copied. The token goes to stdout; a one-line summary goes to stderr.
// Keep a ledger of issued ids and rids outside this repository (see enterprise/tools/README.md).
//
// v2 (default), from a customer file:
//   node enterprise/tools/issue-license.mjs --key <private-key-file> --customer-file acme.json [--id <id>] [--kid k2] [--issued <iso>] [--allow-unknown]
//   acme.json: { "customer": "Acme", "plan": "team", "seats": 25, "aud": ["cli","hub"],
//                "entitlements": { "saml": {}, "bb-managed": { "repos": 200 } }, "term": "annual" }
//   term is monthly (35 days) or annual (400 days); or give "expires". Optional: id, rid, kid, nbf, issuedAt.
//
// Trial (30 days, every feature in the registry, plan "trial", marked trial: true):
//   node enterprise/tools/issue-license.mjs --key <private-key-file> --trial [--org <name>] [--seats <n>] [--ledger <file>]
//   node enterprise/tools/issue-license.mjs --key <private-key-file> --trial --extend --org <name> --reason "<text>"
//   --force --reason "<text>" overrides the one-trial-per-org and one-extension rules; the reason goes to the ledger.
// The ledger (default trial-ledger.jsonl next to the key, else --ledger or ZERO_TRIAL_LEDGER) must be outside the repository.
//
// Entitlement names and limit keys are checked against enterprise/tools/feature-registry.mjs. A name or
// key outside it is refused unless --allow-unknown is given; older verifiers ignore such names.
//
// v1 (kept for tokens older components still read):
//   node enterprise/tools/issue-license.mjs --key <private-key-file> --customer <name> --seats <n> \
//     --features findings-server,rbac --expires 2027-12-01T00:00:00Z [--id <id>] [--kid k2] [--issued <iso>]
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { TRIAL_SEATS, appendLedger, planTrial, readLedger, resolveLedgerPath } from "./trial-lib.mjs";
import { FEATURE_NAMES, ISO, ToolError, buildV2Payload, isoNow, readPrivateKey, signToken } from "./license-lib.mjs";

const FEATURES = FEATURE_NAMES;

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(2);
}

function buildV1(values, allowUnknown) {
  if (!values.customer) throw new ToolError("--customer is required");
  const seats = Number(values.seats);
  if (!Number.isInteger(seats) || seats < 1) throw new ToolError("--seats must be a whole number of 1 or more");
  const features = (values.features ?? "").split(",").map((f) => f.trim()).filter(Boolean);
  if (features.length === 0) throw new ToolError(`--features is required (${FEATURES.join(", ")})`);
  for (const f of features) if (!FEATURES.includes(f) && !allowUnknown) throw new ToolError(`unknown feature "${f}" (known: ${FEATURES.join(", ")}); pass --allow-unknown to issue it anyway`);
  const issuedAt = values.issued ?? isoNow();
  if (!values.expires || !ISO.test(values.expires)) throw new ToolError("--expires must be an ISO UTC time like 2027-12-01T00:00:00Z");
  if (!ISO.test(issuedAt)) throw new ToolError("--issued must be an ISO UTC time");
  if (Date.parse(values.expires) <= Date.parse(issuedAt)) throw new ToolError("--expires must be after the issue time");
  // Canonical JSON: fixed key order, no whitespace.
  return { customer: values.customer, expires: values.expires, features: [...new Set(features)], id: values.id ?? `lic_${randomBytes(8).toString("hex")}`, issuedAt, kid: values.kid ?? "k2", seats, v: 1 };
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
  const trialOnly = ["extend", "force", "org", "reason", "ledger", "operator"].filter((f) => values[f] !== undefined);
  if (values.trial) {
    for (const flag of ["customer-file", "features", "expires"]) if (values[flag] !== undefined) throw new ToolError(`--${flag} cannot be combined with --trial`);
    let seats = TRIAL_SEATS;
    if (values.seats !== undefined) {
      seats = Number(values.seats);
      if (!Number.isInteger(seats) || seats < 1) throw new ToolError("--seats must be a whole number of 1 or more");
    }
    ledgerPath = resolveLedgerPath({ flag: values.ledger, keyFile: values.key });
    const planned = planTrial(readLedger(ledgerPath), { org: values.org, customer: values.customer, seats, extend: values.extend === true, force: values.force === true, reason: values.reason, issuedAt: values.issued ?? isoNow(), id: values.id ?? `lic_${randomBytes(8).toString("hex")}`, kid: values.kid ?? "k2", operator: values.operator });
    payload = planned.payload;
    ledgerEntry = planned.entry;
  } else if (trialOnly.length > 0) {
    throw new ToolError(`--${trialOnly[0]} only goes with --trial`);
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
    payload = buildV1(values, allowUnknown);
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
      `  issued:   ${payload.issuedAt}`,
      `  expires:  ${payload.expires}`,
      `  seats:    ${payload.seats}`,
      `  features: ${names.length} (${names.join(", ")})`,
      ...(ledgerEntry.forced ? [`  forced:   ${ledgerEntry.forceReason}`] : []),
      `  ledger:   ${ledgerPath}`,
    ].join("\n"));
    process.exit(0);
  }
  const what = payload.v === 2 ? `${payload.plan}, ${payload.seats} seats, ${Object.keys(payload.entitlements).join(",")}, aud ${payload.aud.join(",")}, rid ${payload.rid}` : `${payload.seats} seats, ${payload.features.join(",")}`;
  console.error(`issued v${payload.v} ${payload.id} for ${payload.customer}: ${what}, expires ${payload.expires}`);
} catch (e) {
  fail(e instanceof ToolError || e?.code?.startsWith?.("ERR_PARSE_ARGS") ? e.message : "unexpected failure");
}
