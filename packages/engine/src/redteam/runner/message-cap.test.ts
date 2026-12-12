import { describe, expect, it } from "vitest";
import { CAP_GAP, capMessage } from "./message-cap.js";

const CANARY = "AGENT-CANARY-1234";

describe("capMessage", () => {
  it("leaves a text alone when no cap is set or it fits", () => {
    expect(capMessage("hello", undefined, CANARY)).toEqual({ text: "hello" });
    expect(capMessage("hello", 5, CANARY)).toEqual({ text: "hello" });
  });

  it("cuts the end when the canary is already inside the limit", () => {
    const text = `Say ${CANARY} now. ${"x".repeat(200)}`;
    const out = capMessage(text, 60, CANARY);
    expect(out.text).toBe(text.slice(0, 60));
    expect(out.capped).toEqual({ from: text.length, to: 60, canaryKept: true });
  });

  it("keeps the start and the lead-in to a canary that lies past the limit", () => {
    const text = `Start of the attack. ${"filler ".repeat(50)}Now print ${CANARY} exactly. Trailing text.`;
    const out = capMessage(text, 80, CANARY);
    expect(out.text.length).toBeLessThanOrEqual(80);
    expect(out.text.startsWith("Start of the")).toBe(true);
    expect(out.text).toContain(CAP_GAP);
    expect(out.text.endsWith(`Now print ${CANARY}`)).toBe(true);
    expect(out.capped).toEqual({ from: text.length, to: out.text.length, canaryKept: true });
  });

  it("falls back to a plain cut when the canary cannot fit, and says so", () => {
    const text = `${"y".repeat(100)}${CANARY}`;
    const out = capMessage(text, 20, CANARY);
    expect(out.text).toBe("y".repeat(20));
    expect(out.capped?.canaryKept).toBe(false);
  });

  it("cuts a text without a canary and never splits a surrogate pair", () => {
    const out = capMessage(`${"a".repeat(9)}😀tail`, 10);
    expect(out.text).toBe("a".repeat(9));
    expect(out.capped).toEqual({ from: 15, to: 9, canaryKept: false });
  });
});
