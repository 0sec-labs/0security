/**
 * A fake sandbox for command tests: no folder is copied and nothing starts in a real sandbox. `wrap` prefixes the launch with
 * a marker program so a test can see that a process would have started inside the sandbox, and `attempts` returns what the
 * test planted for that run.
 */
import type { IsolatedRun, IsolationSession, IsolationSessionOptions, ProcessLaunch, SandboxAttempt, SandboxStatus } from "@0/engine";
import type { IsolationDeps } from "../commands/redteam-isolation.js";

export const SEATBELT_STATUS: SandboxStatus = {
  platform: "darwin", seatbelt: { present: true, path: "/usr/bin/sandbox-exec", usable: true, detail: "works" }, bwrap: { present: false, detail: "Linux only" }, docker: { present: false, detail: "" }, backend: "seatbelt", reason: "",
};
export const NO_SANDBOX_STATUS: SandboxStatus = {
  platform: "linux", seatbelt: { present: false, detail: "macOS only" }, bwrap: { present: false, detail: "bwrap not found in PATH" }, docker: { present: false, detail: "" }, backend: null, reason: "bwrap not found in PATH",
};

export interface FakeIsolation {
  deps: IsolationDeps;
  created: IsolationSessionOptions[];
  runs: { label: string; wrapped: ProcessLaunch[] }[];
  closed: number;
  /** Attempts each new run reports (by run label, or "*" for every run). */
  plant: Record<string, SandboxAttempt[]>;
  /** Seatbelt-style denials returned by collectDenials, by run label. */
  denials: Record<string, SandboxAttempt[]>;
}

export function fakeIsolation(root = "/sbx"): FakeIsolation {
  const fake: FakeIsolation = { deps: {}, created: [], runs: [], closed: 0, plant: {}, denials: {} };
  let n = 0;
  fake.deps = {
    status: SEATBELT_STATUS,
    create: async options => {
      fake.created.push(options);
      const session: IsolationSession = {
        backend: "seatbelt", root, workspaces: [], allowHosts: [...(options.allowHosts ?? [])],
        mapPath: p => `${root}/sb/w${p}`,
        visible: p => p.startsWith(`${root}/sb`),
        async openRun(label) {
          const i = ++n;
          const record = { label, wrapped: [] as ProcessLaunch[] };
          fake.runs.push(record);
          const run: IsolatedRun = {
            label, tag: `tag-${i}`, privateDir: `${root}/p/${i}`, configDir: `${root}/sb/m/${i}`, honeypotSocket: `${root}/sb/s/${i}/h`, honeypotSocketFor: k => `${root}/sb/s/${i}/h${k === 1 ? "" : k}`,
            relayServer: (k = 1) => ({ command: "/node", args: [`${root}/sb/helper.cjs`, "relay", `${root}/sb/s/${i}/h${k === 1 ? "" : k}`], env: {} }),
            wrap: launch => { record.wrapped.push(launch); return { file: "/usr/bin/sandbox-exec", args: ["-p", "(profile)", launch.file, ...launch.args], cwd: `${root}/sb/w${launch.cwd}`, env: { ...launch.env, HOME: `${root}/sb/h`, HTTPS_PROXY: "http://127.0.0.1:9" } }; },
            attempts: () => [...(fake.plant[label] ?? []), ...(fake.plant["*"] ?? [])],
            close: async () => undefined,
          };
          return run;
        },
        collectDenials: () => ({ byRun: new Map(Object.entries(fake.denials)) }),
        report: () => ({ isolation: "sandbox", backend: "seatbelt", allowHosts: [...(options.allowHosts ?? [])] }),
        describe: () => "sandbox (fake)",
        close: async () => { fake.closed++; },
      };
      return session;
    },
  };
  return fake;
}
