
/** Shared built-in gate tables. Session contributions extend copies, never these defaults. */
export const NETWORK_CAPABLE_TOOLS: Readonly<Record<string, true>> = Object.freeze({
  // `0 finding` / `0 agent` (agent/cli-bridge.ts) run inside a bash call, so they are gated as bash; `spawn_agent` stays
  // listed for the registered tool and for stored sessions that still call it.
  bash: true,
  spawn_agent: true,
  start_scan: true,
});

/** Copilot-exempt reads and authority-free session bookkeeping. */
export const READ_ONLY_TOOLS: Readonly<Record<string, true>> = Object.freeze({
  load_skill: true,
  ask_operator: true,
  // Index queries read only the granted folder, offline, and grant nothing.
  callers_of: true,
  callees_of: true,
  routes: true,
  trace_to_sink: true,
});

export interface ToolGateFlags { networkCapable: boolean; readOnly: boolean }
