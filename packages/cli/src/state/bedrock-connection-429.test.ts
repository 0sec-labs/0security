import { describe, expect, it } from "vitest";
import { classifyBedrockFailure } from "./bedrock-connection.js";

describe("classifyBedrockFailure port 429 handling", () => {
  it("does not misclassify port 429 connection errors as throttling", () => {
    expect(classifyBedrockFailure("connect ECONNREFUSED [::1]:429").kind).toBe("unreachable");
    expect(classifyBedrockFailure("connect ECONNREFUSED 127.0.0.1:429").kind).toBe("unreachable");
    expect(classifyBedrockFailure("connect ECONNREFUSED localhost:429").kind).toBe("unreachable");
    expect(classifyBedrockFailure("getaddrinfo ENOTFOUND api.example.com:429").kind).toBe("unreachable");
  });

  it("still classifies real throttling errors that mention port 429", () => {
    expect(classifyBedrockFailure("ThrottlingException from 127.0.0.1:429").kind).toBe("throttled");
    expect(classifyBedrockFailure("HTTP 429 Too Many Requests").kind).toBe("throttled");
    expect(classifyBedrockFailure("HTTP 429 from api.example.com:429").kind).toBe("throttled");
    expect(classifyBedrockFailure("status code:429 from [::1]:429").kind).toBe("throttled");
  });
});
