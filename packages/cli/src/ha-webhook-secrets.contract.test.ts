import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, describe } from "vitest";
import { FileWebhookSecretBackend, MemoryWebhookSecretBackend } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { webhookSecretStoreContract, type WebhookSecretHarness } from "./web/__fixtures__/webhook-secret-store-contract.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

webhookSecretStoreContract("memory", async () => {
  const store = new MemoryWebhookSecretBackend();
  return { open: async () => store };
});

webhookSecretStoreContract("file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-webhook-secrets-"));
  dirs.push(dir);
  return { open: async () => new FileWebhookSecretBackend(dir) };
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("Postgres webhook secrets (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });
  const harness = async (): Promise<WebhookSecretHarness> => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    return { open: async () => (await openHaSessionStore(env(), { schema }))!.webhookSecrets };
  };
  webhookSecretStoreContract("Postgres", harness, !POSTGRES_URL);
});
