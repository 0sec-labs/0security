// Test setup: let license checks also trust the throwaway keys that tests make (see src/web/__fixtures__/test-license.ts).
// This is a mock of the enterprise module for tests. The product has no way to add a trusted signing key.
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { vi } from "vitest";

// On Windows the runner's temp folder is reported by its 8.3 short name (C:\Users\RUNNER~1), while the product
// canonicalises paths to the long name. Point TEMP/TMP at the long form so tests that compare a temp path with a
// canonical one see the same spelling. Child processes inherit it.
if (process.platform === "win32") {
  const longTemp = realpathSync.native(tmpdir());
  process.env.TEMP = longTemp;
  process.env.TMP = longTemp;
}

vi.mock("@0/enterprise", async (importOriginal) => {
  const real = await importOriginal<typeof import("@0/enterprise")>();
  const { testPublicKeys } = await import("./src/web/__fixtures__/test-license.js");
  const merged = () => ({ ...real.PRODUCTION_PUBLIC_KEYS, ...testPublicKeys });
  return {
    ...real,
    hasFeature: (name: Parameters<typeof real.hasFeature>[0], env?: Parameters<typeof real.hasFeature>[1], now?: Date, keys?: Parameters<typeof real.hasFeature>[3]) => real.hasFeature(name, env, now, keys ?? merged()),
    featureMode: (name: Parameters<typeof real.featureMode>[0], env?: Parameters<typeof real.featureMode>[1], now?: Date, keys?: Parameters<typeof real.featureMode>[3]) => real.featureMode(name, env, now, keys ?? merged()),
    requireFeature: (name: Parameters<typeof real.requireFeature>[0], env?: Parameters<typeof real.requireFeature>[1], now?: Date, keys?: Parameters<typeof real.requireFeature>[3]) => real.requireFeature(name, env, now, keys ?? merged()),
    licenseStatus: (env?: Parameters<typeof real.licenseStatus>[0], now?: Date, keys?: Parameters<typeof real.licenseStatus>[2]) => real.licenseStatus(env, now, keys ?? merged()),
    teamSeats: (env?: Parameters<typeof real.teamSeats>[0], now?: Date, keys?: Parameters<typeof real.teamSeats>[2]) => real.teamSeats(env, now, keys ?? merged()),
    loadLicense: (env?: Parameters<typeof real.loadLicense>[0], now?: Date, keys?: Parameters<typeof real.loadLicense>[2]) => real.loadLicense(env, now, keys ?? merged()),
  };
});

// The enterprise code's own functions with no key parameter (for example the audit export and prune) check the
// compiled-in keys. In tests that set is a live view that also holds the throwaway test keys. The product has no
// way to add a key.
vi.mock("../../enterprise/src/license.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../enterprise/src/license.js")>();
  const { testPublicKeys } = await import("./src/web/__fixtures__/test-license.js");
  const live = () => ({ ...real.PRODUCTION_PUBLIC_KEYS, ...testPublicKeys });
  const view = new Proxy({} as typeof real.PRODUCTION_PUBLIC_KEYS, {
    get: (_t, key) => (live() as Record<string | symbol, unknown>)[key],
    has: (_t, key) => key in live(),
    ownKeys: () => Reflect.ownKeys(live()),
    getOwnPropertyDescriptor: (_t, key) => ({ value: (live() as Record<string | symbol, unknown>)[key], enumerable: true, configurable: true, writable: false }),
  });
  return { ...real, PRODUCTION_PUBLIC_KEYS: view };
});
