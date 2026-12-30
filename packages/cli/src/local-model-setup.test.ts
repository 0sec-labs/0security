import { expect, it, vi } from "vitest";
import { localPlan, pullModel } from "./local-model-setup.js";
import { localDoctorMain } from "./local-doctor.js";

it("selects a listed local model conservatively and skips remote and large candidates", () => {
  const models = [
    { name: "remote", remote_host: "gateway", size: 10 },
    { name: "other:cloud", size: 20 },
    { name: "unlisted", size: 1 },
    { name: "large", size: 5000 * 1048576 },
    { name: "small", size: 1024 * 1048576 },
  ];
  expect(localPlan({ models }, ["remote", "other:cloud", "large", "small"], 8192))
    .toEqual({ ceilingMiB: 4096, suggested: { model: "small", sizeMiB: 1024 } });
  expect(localPlan({ models }, ["large"], 8192)?.suggested).toBeNull();
  expect(localPlan(null, [], 1024)).toBeNull();
});

it.each(["demo", "demo:cloud", "-flag:x", "host/name:tag", "name:tag;echo", "demo:test-cloud-v1"])("rejects unsafe download %s", async id => {
  const run = vi.fn();
  expect(await pullModel(id, [], true, false, run)).toBe("blocked");
  expect(run).not.toHaveBeenCalled();
});

it("keeps preview, offline mode and existing models free of downloads", async () => {
  const run = vi.fn().mockResolvedValue(true);
  const id = "demo:v1";
  expect(await pullModel(id, [], false, false, run)).toBe("pending");
  expect(await pullModel(id, [], true, true, run)).toBe("blocked");
  expect(await pullModel(id, [id], true, false, run)).toBe("installed");
  expect(run).not.toHaveBeenCalled();
  expect(await pullModel(id, [], true, false, run)).toBe("downloaded");
  expect(run).toHaveBeenCalledExactlyOnceWith(id);
  expect(await pullModel(id, [], true, false, async () => false)).toBe("failed");
});

it("blocks gateway and download requests when ZERO_OFFLINE is set", async () => {
  vi.stubEnv("ZERO_OFFLINE", "1");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await localDoctorMain(["--local", "--gateway", "--json"])).toBe(2);
    expect(await localDoctorMain(["--local", "--pull", "demo:v1", "--confirm-download", "--json"])).toBe(2);
    expect(await localDoctorMain(["--offline", "--json"])).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({ gateway: { name: "LiteLLM", default: true }, checks: [] });
  } finally { log.mockRestore(); vi.unstubAllEnvs(); }
});
