import { describe, expect, it } from "vitest";
import { causeOf, classifyFailure, failureJson, scanFailure, scrubFailureText, threadRefusal } from "./scan-failure.js";

describe("causeOf", () => {
  it.each([
    ["OpenAI API error: OpenAI transport failure [UND_ERR_SOCKET]: The connection closed before a complete response was received. Request outcome may be unknown. Automatic replay is disabled", "provider_connection", true],
    ["OpenRouter API error: OpenRouter transport failure [ECONNRESET]: read ECONNRESET", "provider_connection", true],
    ["OpenAI API request timed out; request outcome may be unknown. Automatic replay is disabled", "provider_timeout", true],
    ["OpenRouter request timed out", "provider_timeout", true],
    ["OpenAI Responses stream ended before a terminal response event", "provider_connection", true],
    ["OpenAI API error 429: Rate limit reached for requests per minute", "provider_rate_limit", true],
    ["OpenAI API error 500: The server had an error", "provider_server", true],
    ["OpenAI API error 503: overloaded", "provider_server", true],
    ["OpenAI API error 401: Incorrect API key provided", "provider_auth", false],
    ["OpenAI API error 403: forbidden", "provider_auth", false],
    ["OpenAI API error 429: You exceeded your current quota (insufficient_quota)", "provider_quota", false],
    ["OpenAI API error 400: Invalid request: unsupported parameter", "provider_invalid_request", false],
    ["This model's maximum context length is 128000 tokens", "provider_invalid_request", false],
    ["Provider refusal: chatgpt-codex, model gpt-6.1-sol declined the request (error code cyber_policy on a failed response). cyber_policy: request refused", "provider_refusal", false],
    ["OpenAI API error: 400 This request has been flagged for possible cybersecurity risk.", "provider_refusal", false],
    ["Stopped at the $0.5 cost ceiling.", "budget", false],
    ["Thread cancelled by the operator", "cancelled", false],
    ["Lost contact with the console while scanning: Backend response exceeds the transport limit.", "console_lost", false],
    ["The console this scan starts for itself stopped: it exited with code 1", "console_crashed", false],
    ["The pending change could not be applied: Host session initialization failed", "host_session", true],
    ["scan thread failed", "host_session", true],
    ["OpenAI API error 401: Incorrect API key provided: transport failure", "provider_auth", false],
    ["No model is configured. Pick one with --model", "no_model", false],
    ["SQLiteError: database disk image is malformed", "database_corrupt", false],
    ["SQLITE_CORRUPT: database disk image is malformed (connection closed, retry after 2s)", "database_corrupt", false],
    ["Tree 5 page 5 cell 3: 2nd reference to page 12", "database_corrupt", false],
    ["/Users/a/.0/0.db is damaged. Usual causes: the file was copied while a 0 process was using it ... a socket", "database_corrupt", false],
    ["row 4 missing from index idx_findings_scan_id", "database_corrupt", false],
    ["database is locked", "unknown", false],
    ["something nobody has seen before", "unknown", false],
    [undefined, "unknown", false],
  ] as const)("%s", (text, cause, transient) => {
    expect(causeOf(text)).toBe(cause);
    expect(classifyFailure(text).transient).toBe(transient);
  });
});

describe("database_corrupt", () => {
  it("has its own plain message and is never transient", () => {
    const failure = classifyFailure("SQLiteError: database disk image is malformed");
    expect(failure).toMatchObject({ cause: "database_corrupt", transient: false });
    expect(failure.message).toMatch(/database is corrupt/);
    expect(failureJson(failure).cause).toBe("database_corrupt");
  });

  it("wins over a budget or time limit stop as the scan's failure cause", () => {
    const batchFailures = [{ batch: 2, cause: "database_corrupt" as const, message: "The scan database is corrupt" }];
    for (const stop of [{ budgetExhausted: true, timedOut: false }, { budgetExhausted: false, timedOut: true }]) {
      expect(scanFailure({ failed: false, ...stop, batchFailures })?.cause).toBe("database_corrupt");
    }
  });
});

describe("classifyFailure", () => {
  it("surfaces a bad API key as an authentication error with the provider and a fix, never as a transport error", () => {
    const failure = classifyFailure("OpenAI API error 401: Incorrect API key provided: sk-abcdefghijklmnopqrstuvwxyz");
    expect(failure.cause).toBe("provider_auth");
    expect(failure.transient).toBe(false);
    expect(failure.message).toMatch(/^OpenAI refused the API key or credentials \(HTTP 401\): this is an authentication error, not a network problem/);
    expect(failure.message).toMatch(/Fix: check that the OpenAI API key is set/);
    expect(failure.message).not.toMatch(/sk-abc|transport|connection/i);
    expect(classifyFailure("Anthropic API error 403: forbidden").message).toMatch(/^Anthropic refused/);
    expect(classifyFailure("model gpt-x not found").cause).toBe("provider_invalid_request");
  });

  it("never names OpenAI for an OpenAI-compatible provider, and names the provider's key variable", () => {
    const compat = classifyFailure('OpenAI-compatible API error: 401: {"message":"Authentication Fails, Your api key: ****0000 is invalid"}');
    expect(compat.cause).toBe("provider_auth");
    expect(compat.message).not.toMatch(/OpenAI/);
    const deepseek = classifyFailure("DeepSeek API error: 401: Authentication Fails");
    expect(deepseek.message).toMatch(/^DeepSeek refused the API key or credentials \(HTTP 401\)/);
    expect(deepseek.message).toMatch(/\(DEEPSEEK_API_KEY\)/);
  });

  it("says what happened in plain words, without the engine's retry policy text", () => {
    const failure = classifyFailure("OpenAI API error: OpenAI transport failure [UND_ERR_SOCKET]: The connection closed. Request outcome may be unknown. Automatic replay is disabled");
    expect(failure.message).toBe("The model provider dropped the connection: OpenAI transport failure [UND_ERR_SOCKET]: The connection closed");
  });

  it("uses the label alone for a budget stop or a cancellation", () => {
    expect(classifyFailure("Stopped at the $5 cost ceiling.").message).toBe("The scan reached its budget");
    expect(classifyFailure(undefined, "batch_timeout").message).toBe("A batch reached its time limit");
  });

  it("keeps messages short", () => {
    expect(classifyFailure(`API error 500: ${"x ".repeat(500)}`).message.length).toBeLessThan(320);
  });
});

describe("scrubFailureText", () => {
  // Built at run time: a provider-shaped key must not sit in the repository.
  const key = ["s", "k"].join("") + "-" + "A1b2C3d4E5f6G7h8I9j0";
  it("removes keys, bearer tokens, URL credentials and query secrets", () => {
    const text = scrubFailureText(`Incorrect API key ${key}; Authorization: Bearer abcdefgh12345678; https://user:pass@host.example/v1?api_key=${key}&x=1`);
    expect(text).not.toContain(key);
    expect(text).not.toContain("abcdefgh12345678");
    expect(text).not.toContain("user:pass");
    expect(text).not.toContain("pass@");
    expect(text).toContain("host.example");
  });

  it("replaces absolute home and workspace paths and keeps the cause readable", () => {
    const text = scrubFailureText("ENOENT: no such file '/Users/ann/work/app/src/db.ts' at /home/runner/work/repo/repo/x.js:12:3 via file:///private/var/tmp/a/b.ts; C:\\Users\\ann\\p\\q.ts; ~/code/z.ts");
    expect(text).not.toMatch(/ann|runner|private|Users|\/home/);
    expect(text).toContain("ENOENT: no such file");
    expect(text).toContain("[path]/db.ts");
    expect(text).toContain("[path]/x.js:12:3");
    expect(text).toContain("[path]/z.ts");
  });

  it("does not touch URLs or API routes", () => {
    expect(scrubFailureText("POST https://api.example.com/data/v1/x failed at /v1/chat/completions")).toBe("POST https://api.example.com/data/v1/x failed at /v1/chat/completions");
  });

  it("leaves nothing a pull request comment would act on", () => {
    expect(scrubFailureText("ping @someone, see #123 <img src=x>")).not.toMatch(/@\w|#\d|[<>]/);
  });
});

describe("a provider refusal", () => {
  const text = "Provider refusal: openai, model gpt-6.1-sol declined the request (request flagged for possible cybersecurity risk). OpenAI API error: 400 flagged for possible cybersecurity risk";
  it("says which model refused and that nothing was reviewed, so no findings is not a clean result", () => {
    const failure = classifyFailure(text);
    expect(failure.cause).toBe("provider_refusal");
    expect(failure.transient).toBe(false);
    expect(failure.message).toContain("gpt-6.1-sol");
    expect(failure.message).toContain("no findings does not mean the code is clean");
    expect(failure.message).toContain("another model or provider");
  });
  it("exposes the stable refusal record next to the cause, from the failure message and from the thread error", () => {
    const expected = { provider: "openai", model: "gpt-6.1-sol", signal: "openai_flagged_cybersecurity" };
    expect(failureJson(classifyFailure(text))).toMatchObject({ cause: "provider_refusal", refusal: expected });
    expect(threadRefusal(text)).toEqual(expected);
    expect(threadRefusal("Provider refusal: azure declined the request (content filter or responsible AI policy violation). ResponsibleAIPolicyViolation")).toEqual({ provider: "azure", model: null, signal: "azure_content_filter" });
  });
  it("adds no refusal record to any other failure", () => {
    expect(failureJson(classifyFailure("OpenAI API error 429: Rate limit reached"))).toEqual({ cause: "provider_rate_limit", message: expect.any(String) });
    expect(threadRefusal("OpenAI API error 401: Incorrect API key")).toBeUndefined();
  });
});

describe("scanFailure: the cause names why the scan stopped", () => {
  const drop = [{ batch: 5, cause: "provider_connection" as const, message: "The model provider dropped the connection" }];
  const base = { failed: false, budgetExhausted: false, timedOut: false, batchFailures: drop };
  it("does not put a network drop next to a budget stop, a time limit or a ceiling stop", () => {
    expect(scanFailure({ ...base, budgetExhausted: true })?.cause).toBe("budget");
    expect(scanFailure({ ...base, timedOut: true })?.cause).toBe("timeout");
    expect(scanFailure({ ...base, ceilingHits: [3] })?.cause).toBe("batch_ceiling");
  });
  it("reports the failed batch only when failure is why the scan stopped", () => {
    expect(scanFailure(base)?.cause).toBe("provider_connection");
    expect(scanFailure({ ...base, failed: true })?.cause).toBe("provider_connection");
  });
  it("keeps a provider refusal whatever else stopped the scan, because it comes again", () => {
    const refusal = [{ batch: 2, cause: "provider_refusal" as const, message: "The model provider refused the request" }];
    expect(scanFailure({ ...base, batchFailures: refusal, budgetExhausted: true })?.cause).toBe("provider_refusal");
  });
});
