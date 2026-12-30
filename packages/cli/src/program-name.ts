/**
 * The command name to show in help and usage text: `0security`, including when Node.js or npx starts the
 * package, and `0` only when the user invoked the short `0` alias. `argv1` names the npm bin link under Node.js
 * (where `argv0` is `node` up to the kernel's executable name); `argv0` covers a standalone binary. `ZERO_PROGRAM_NAME=0security|0`
 * forces the name; it exists for tests and for generating the docs, not for users.
 */
export function invokedProgramName(
  argv0: string | undefined = process.argv0,
  env: Record<string, string | undefined> = process.env,
  argv1: string | undefined = process.argv[1],
): "0security" | "0" {
  const forced = env["ZERO_PROGRAM_NAME"];
  if (forced === "0security" || forced === "0") return forced;
  const names = [argv0, argv1].map((value) => (value ?? "").split(/[\\/]/).pop()!.replace(/\.exe$/i, "").toLowerCase());
  return names.includes("0") ? "0" : "0security";
}
