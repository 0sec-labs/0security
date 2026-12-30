// Side-effect module: imported first by the CLI entry so deprecated environment
// names are mapped onto their replacements before any other module reads env.
// The host console worker is spawned as `index.js --host-console-worker`, so it
// passes through the same entry.
// A narrow subpath, not the engine barrel: this runs before `0 --version` and `0 --help`.
import { applyEnvAliases } from "@0/engine/config/deprecated-env";

applyEnvAliases();

// Offline CLI sessions also opt out of automatic background traffic (telemetry,
// crash reporting, updates and catalog sync). This is not a network firewall.
if (/^(?:1|true|yes|on)$/i.test(process.env["ZERO_OFFLINE"]?.trim() ?? "")) process.env["DO_NOT_TRACK"] = "1";
