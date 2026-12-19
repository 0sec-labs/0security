import { describe, expect, it } from "vitest";
import { refuseReplicaLocalWrite } from "./ha-finding-edits.js";

const replica = { ZERO_HA_DATABASE_URL: "postgres://zero@127.0.0.1:5432/zero" } as NodeJS.ProcessEnv;

describe("refuseReplicaLocalWrite", () => {
  it("refuses a host-only findings write on a server replica's host", () => {
    expect(() => refuseReplicaLocalWrite("Triage from the CLI", undefined, replica)).toThrow(/server replica with a shared database.*console or through the findings API/);
  });

  it("allows it with no shared database, or with a database named on purpose", () => {
    expect(() => refuseReplicaLocalWrite("Triage from the CLI", undefined, {})).not.toThrow();
    expect(() => refuseReplicaLocalWrite("Triage from the CLI", "/tmp/one.db", replica)).not.toThrow();
  });
});
