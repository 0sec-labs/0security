import { expect, it, vi } from "vitest";
import { openConsole } from "./console-client.js";

const mocks = vi.hoisted(() => ({ create: vi.fn(), release: vi.fn(), request: vi.fn(), dispose: vi.fn() }));
vi.mock("./web/backend-connections.js", () => ({
  BackendConnectionRegistry: class {
    request = mocks.request;
    dispose = mocks.dispose;
  },
}));
vi.mock("./web/local-provider-sessions.js", () => ({
  LocalProviderSessions: class {
    create = mocks.create;
    release = mocks.release;
    dispose = async () => {};
  },
}));

it("cleans up a relayed session created after its caller cancels", async () => {
  const abort = new AbortController();
  const reason = new Error("Operator cancelled");
  mocks.create.mockImplementationOnce(async () => {
    abort.abort(reason);
    return { session: { id: "late-session" } };
  });
  mocks.request.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const client = await openConsole({ engineUrl: "http://127.0.0.1:1234", engineTokenEnv: "FIXTURE_TOKEN", localModel: true });
  try {
    await expect(client.request("POST", "/api/console/sessions", {}, abort.signal)).rejects.toBe(reason);
    expect(mocks.release).toHaveBeenCalledExactlyOnceWith("attached-engine", "late-session");
    expect(mocks.request).toHaveBeenCalledExactlyOnceWith("attached-engine", "/api/console/sessions/late-session/delete",
      expect.objectContaining({ method: "POST", signal: expect.objectContaining({ aborted: false }) }));
  } finally {
    await client.dispose();
  }
});
