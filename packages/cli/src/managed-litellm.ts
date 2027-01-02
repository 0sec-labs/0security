import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export const version = "1.113.2";
const execute = promisify(execFile);
const root = join(homedir(), ".local", "share", "0security", "local-runtime");
const runtime = join(root, "litellm-" + version + "-py312");
const interpreter = join(runtime, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const probe = `import importlib.metadata as m, sys
assert sys.version_info[:2] == (3,12)
assert m.version("litellm") == "${version}"
import litellm
print("ready")`;

// The check can only issue a fixed synthetic request. No inherited API credentials,
// project .env, proxy routing, model price downloads or HTTP redirects.
const verify = `${probe}
import httpx, json, openai
litellm.telemetry = False
litellm.suppress_debug_info = True
base, model = sys.argv[1:]
with httpx.Client(trust_env=False, follow_redirects=False, timeout=30) as transport:
    client = openai.OpenAI(base_url=base, api_key="local-placeholder", max_retries=0, http_client=transport)
    try:
        result = litellm.completion(model="openai/"+model, custom_llm_provider="openai",
            client=client, api_base=base, api_key="local-placeholder", num_retries=0, timeout=30,
            messages=[{"role":"user","content":"Reply with only the word OK."}], max_tokens=8, stream=False)
    except (litellm.Timeout, httpx.TimeoutException, openai.APITimeoutError):
        print(json.dumps({"timeout": True}))
        sys.exit(0)
    except Exception as exc:
        status = getattr(exc, "status_code", None)
        print(json.dumps({"status": status if isinstance(status,int) else None}))
        sys.exit(0)
    text = result.choices[0].message.content
    print(json.dumps({"reply": isinstance(text,str) and bool(text.strip()),
        "tokens": getattr(getattr(result, "usage", None), "completion_tokens", None)}))`;

async function python(code: string, args: string[] = []) {
  const { SystemRoot, TMPDIR, TEMP, PATH } = process.env;
  const { stdout } = await execute(interpreter, ["-I", "-B", "-c", code, ...args], {
    cwd: runtime, timeout: 45000, maxBuffer: 65536, windowsHide: true, killSignal: "SIGKILL",
    env: { SystemRoot, TMPDIR, TEMP, PATH, HOME: runtime, USERPROFILE: runtime, PYTHON_DOTENV_DISABLED: "1",
      LITELLM_LOCAL_MODEL_COST_MAP: "True", LITELLM_MODE: "PRODUCTION", DO_NOT_TRACK: "1", LITELLM_TELEMETRY: "False" },
  });
  return stdout.trim().split("\n").at(-1);
}

export function managedPresent() { return existsSync(interpreter); }

export async function setupLiteLLM(offline: boolean) {
  const result = (state: string, next: string, ok = false) => ({ name: "LiteLLM", version, state, ok, next });
  const ready = () => result("ready", "Managed LiteLLM is ready for local verification.", true);
  if (managedPresent()) {
    try { if (await python(probe) === "ready") return ready(); } catch { /* keep existing files */ }
    return result("invalid", "The managed environment failed its import check. Inspect the local runtime directory.");
  }
  const uv = async (args: string[]) => {
    const { PATH, HOME, USERPROFILE, SystemRoot, TEMP, TMPDIR, UV_CACHE_DIR } = process.env;
    await execute("uv", ["--no-config", ...(offline ? ["--offline", "--no-python-downloads"] : []), ...args], {
      cwd: root, timeout: 300000, windowsHide: true, env: { PATH, HOME, USERPROFILE, SystemRoot, TEMP, TMPDIR, UV_CACHE_DIR },
    });
  };
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await uv(["--version"]);
  } catch { return result("prerequisite", "Check that uv is on PATH and your local data directory is writable."); }
  try { await mkdir(runtime, { mode: 0o700 }); }
  catch { return result("busy", "The managed directory already exists. Check for another setup in progress."); }
  try {
    await uv(["venv", "--python", "3.12", runtime]);
    await uv(["pip", "install", "--python", interpreter, "--only-binary", ":all:", "--link-mode", "copy", "litellm==" + version]);
    if (await python(probe) === "ready") return ready();
  } catch { /* Diagnostic output must never contain private paths or installer settings. */ }
  await rm(runtime, { recursive: true, force: true });
  return result("failed", offline ? "Check the offline Python 3.12 and LiteLLM wheel cache." : "Check Python 3.12 availability, disk space and package registry access.");
}

export async function verifyLiteLLM(base: string, model: string) {
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d{1,5}\/v1$/.test(base)) throw new Error("Loopback required");
  const raw = await python(verify, [base, model]).catch((error: unknown) => {
    if (error instanceof Error && "killed" in error && error.killed) throw new Error("deadline");
    throw new Error("runtime");
  });
  const data = JSON.parse(raw ?? "{}");
  if (data.timeout === true) throw new Error("deadline");
  if (Number.isInteger(data.status) && data.status >= 300 && data.status <= 599) return { status: Number(data.status), data: null };
  if (typeof data.reply !== "boolean") throw new Error("provider");
  return { status: 200, data: { choices: [{ message: { content: data.reply === true ? "verified" : "" } }], usage: { completion_tokens: data.tokens } } };
}
