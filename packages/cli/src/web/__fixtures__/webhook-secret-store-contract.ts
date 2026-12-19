import { describe, expect, it } from "vitest";
import type { WebhookSecretBackend, WebhookSecretFile } from "@0/engine/storage";

export interface WebhookSecretHarness {
  open(): Promise<WebhookSecretBackend>;
}

const file = (current: string): WebhookSecretFile => ({
  version: 1,
  current,
  createdAt: "2026-01-01T00:00:00.000Z",
});

/** One behaviour suite for every WebhookSecretBackend. */
export function webhookSecretStoreContract(name: string, harness: () => Promise<WebhookSecretHarness>, skip = false): void {
  const suite = skip ? describe.skip : describe;
  suite(`WebhookSecretBackend contract: ${name}`, () => {
    const each = async (fn: (a: WebhookSecretBackend, b: WebhookSecretBackend) => Promise<void>) => {
      const h = await harness();
      const a = await h.open();
      const b = await h.open();
      try { await fn(a, b); } finally { await a.close(); await b.close(); }
    };

    it("writes a secret and another handle reads it", () => each(async (a, b) => {
      const secret = "a".repeat(64);
      await a.write("github-webhook-secret.json", file(secret));
      expect(await b.read("github-webhook-secret.json")).toMatchObject({ version: 1, current: secret });
      expect(await b.read("missing.json")).toBeNull();
    }));

    it("overwrites an existing secret", () => each(async (a, b) => {
      await a.write("signed-webhook-t1.json", file("b".repeat(64)));
      await a.write("signed-webhook-t1.json", {
        version: 1,
        current: "c".repeat(64),
        createdAt: "2026-02-01T00:00:00.000Z",
        previous: { secret: "b".repeat(64), until: 1_800_000_000_000 },
      });
      expect(await b.read("signed-webhook-t1.json")).toMatchObject({
        current: "c".repeat(64),
        previous: { secret: "b".repeat(64), until: 1_800_000_000_000 },
      });
    }));
  });
}
