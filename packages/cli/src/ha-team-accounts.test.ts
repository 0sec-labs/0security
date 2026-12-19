// Role changes and deprovisioning cross replicas when team accounts live in the shared store.
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { TeamAuth, hashTeamPassword } from "./web/team-auth.js";

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;
const origin = "http://127.0.0.1:48199";

describe.skipIf(!POSTGRES_URL)("HA team accounts across replicas (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });

  it("a role change on one replica is seen on another at the next session resolve", async () => {
    restores.push(applyTestLicense(["ha", "rbac"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    const hash = await hashTeamPassword("correct horse battery");
    const aHandle = (await openHaSessionStore(env(), { schema }))!;
    const bHandle = (await openHaSessionStore(env(), { schema }))!;
    const config = {
      workspace: { id: "team", name: "Team" },
      users: [
        { id: "ada", name: "Ada", role: "owner", passwordHash: hash },
        { id: "alex", name: "Alex", role: "viewer", passwordHash: hash },
      ],
    };
    const authA = new TeamAuth({ origin, config, sessions: aHandle.store, state: aHandle.state, counters: aHandle.counters });
    const authB = new TeamAuth({ origin, config, sessions: bHandle.store, state: bHandle.state, counters: bHandle.counters });
    await authA.attachStore(aHandle.teamUsers, aHandle.scim);
    await authB.attachStore(bHandle.teamUsers, bHandle.scim);
    const session = await authA.login({ userId: "alex", password: "correct horse battery" });
    expect(session.user.role).toBe("viewer");
    await authA.setAccess("alex", { role: "editor" });
    // Replica B still has the old role in its Map until resolve refreshes from the shared store.
    expect(authB.lookupUser("alex")?.role).toBe("viewer");
    const resolved = await authB.resolveSessionId(session.sessionId);
    expect(resolved?.role).toBe("editor");
    expect(resolved?.roleName).toBe("editor");
    await aHandle.store.close();
    await bHandle.store.close();
  });
});
