import { describe, expect, it } from "vitest";
import { invokedProgramName } from "./program-name.js";

describe("invokedProgramName", () => {
  it("shows 0security when started as 0security, including through node or npx", () => {
    expect(invokedProgramName("0security")).toBe("0security");
    expect(invokedProgramName("/usr/local/bin/0security")).toBe("0security");
    expect(invokedProgramName("C:\\bin\\0security.exe")).toBe("0security");
    expect(invokedProgramName("node")).toBe("0security");
    expect(invokedProgramName("bun")).toBe("0security");
    expect(invokedProgramName(undefined)).toBe("0security");
  });
  it("shows 0 only for the short alias", () => {
    expect(invokedProgramName("0")).toBe("0");
    expect(invokedProgramName("/home/u/.0/bin/0")).toBe("0");
    expect(invokedProgramName("C:\\bin\\0.exe")).toBe("0");
    expect(invokedProgramName("node", {}, "/home/u/.0/bin/0")).toBe("0");
  });
  it("reads the npm bin link name when Node.js starts the script", () => {
    expect(invokedProgramName("node", {}, "/home/u/.0/bin/0security")).toBe("0security");
    expect(invokedProgramName("node", {}, "/home/u/.0/bin/0.js")).toBe("0security");
  });
  it("lets ZERO_PROGRAM_NAME force the name and ignores other values", () => {
    expect(invokedProgramName("node", { ZERO_PROGRAM_NAME: "0security" })).toBe("0security");
    expect(invokedProgramName("0security", { ZERO_PROGRAM_NAME: "0" })).toBe("0");
    expect(invokedProgramName("0security", { ZERO_PROGRAM_NAME: "other" })).toBe("0security");
  });
});
