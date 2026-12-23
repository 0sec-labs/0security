#!/usr/bin/env node
// Test-only license for scripts/ha-kind.e2e.sh with ZERO_KIND_TEST_LICENSE=1. Signs a license with the features ha
// and rbac using the checked-in e2e test key (enterprise/test-vectors/e2e-test-key.json), which only a bundle built
// with ZERO_E2E_TEST_LICENSE=1 trusts. Release builds and the published image refuse it ("unknown-key").
//
//   node scripts/ha-kind-test-license.mjs <output-file>
import { createPrivateKey } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const out = process.argv[2];
if (!out) { console.error('usage: node scripts/ha-kind-test-license.mjs <output-file>'); process.exit(2); }
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { buildV2Payload, signToken } = await import(pathToFileURL(join(root, 'enterprise', 'tools', 'license-lib.mjs')).href);
const key = JSON.parse(readFileSync(join(root, 'enterprise', 'test-vectors', 'e2e-test-key.json'), 'utf8'));
const issuedAt = new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
const payload = buildV2Payload(
  { customer: 'ha-kind-test', tenant: 'ha-kind-test', plan: 'team', seats: 10, aud: ['cli'], term: 'monthly', kid: key.kid,
    entitlements: { ha: {}, rbac: {} } },
  { issuedAt, id: 'lic_hakindtest', kid: key.kid },
);
writeFileSync(out, `${signToken(payload, createPrivateKey(key.privateKeyPem))}\n`, { mode: 0o600 });
