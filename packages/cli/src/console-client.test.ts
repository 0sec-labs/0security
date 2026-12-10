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

it("keeps the backend connection alive until a late review session is deleted during shutdown", async () => {
  mocks.dispose.mockClear();
  let finishCreation!: (value: unknown) => void;
  mocks.create.mockImplementationOnce(() => new Promise(resolve => { finishCreation = resolve; }));
  mocks.request.mockImplementationOnce(async () => {
    expect(mocks.dispose).not.toHaveBeenCalled();
    return new Response(null, { status: 204 });
  });
  const client = await openConsole({ engineUrl: "http://127.0.0.1:1234", engineTokenEnv: "FIXTURE_TOKEN", localModel: true });
  const pending = client.request("POST", "/api/console/sessions", { role: "review" });
  const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const disposing = client.dispose();
  finishCreation({ session: { id: "shutdown-session" } });
  await rejected;
  await disposing;
  expect(mocks.request).toHaveBeenLastCalledWith("attached-engine", "/api/console/sessions/shutdown-session/delete",
    expect.objectContaining({ method: "POST" }));
  expect(mocks.dispose).toHaveBeenCalledOnce();
});
