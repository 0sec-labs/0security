/**
 * The protocol wrappers, embedded as strings so nothing is read from disk or fetched. Each one is started as
 * `<interpreter> <code> <absolute script file> <function name>` (`python -c`, `node -e`), loads the operator's file once, answers
 * `{"type":"ready"}` (or a load error), then reads one JSON request per stdin line and writes one JSON response per line.
 *
 * Responses are written on stdout behind SCRIPT_PREFIX after a newline, and the script's own stdout (print, console.log) is sent to
 * stderr, so a script that prints can never corrupt a response. The host ignores any stdout line without the prefix.
 */
export const SCRIPT_PREFIX = "@@0sec-script@@ ";

export const PYTHON_WRAPPER = String.raw`
import sys, os, json, inspect, asyncio, importlib.util, traceback
PFX = "@@0sec-script@@ "
_out = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
os.dup2(2, 1)
sys.stdout = sys.stderr
try:
    sys.stdin.reconfigure(encoding="utf-8")
except Exception:
    pass

def send(obj):
    try:
        text = json.dumps(obj, ensure_ascii=True, allow_nan=False, default=str)
    except Exception as e:
        text = json.dumps({"id": obj.get("id"), "ok": False, "error": "result is not JSON serialisable: " + str(e)[:200]})
    _out.write("\n" + PFX + text + "\n")
    _out.flush()

def main():
    path, name = sys.argv[1], sys.argv[2]
    sys.path.insert(0, os.path.dirname(path))
    try:
        spec = importlib.util.spec_from_file_location("zerosec_user_script", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        fn = getattr(mod, name, None)
        if not callable(fn):
            raise RuntimeError("the file has no function named " + name)
    except BaseException as e:
        send({"type": "ready", "ok": False, "error": type(e).__name__ + ": " + str(e)[:500]})
        return 1
    send({"type": "ready", "ok": True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            rid = req["id"]
            args = req.get("args", [])
        except Exception:
            continue
        try:
            res = fn(*args)
            if inspect.isawaitable(res):
                async def _wait(r=res):
                    return await r
                res = asyncio.run(_wait())
            send({"id": rid, "ok": True, "result": res})
        except BaseException as e:
            if isinstance(e, (KeyboardInterrupt, SystemExit)):
                raise
            tb = traceback.format_exc().strip().splitlines()[-3:]
            send({"id": rid, "ok": False, "error": (type(e).__name__ + ": " + str(e))[:500], "trace": "\n".join(tb)[:800]})
    return 0

sys.exit(main())
`;

export const NODE_WRAPPER = String.raw`
const path = require("node:path");
const readline = require("node:readline");
const { pathToFileURL } = require("node:url");
const PFX = "@@0sec-script@@ ";
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => process.stderr.write(...args);
const send = obj => {
  let text;
  try { text = JSON.stringify(obj === undefined ? null : obj); } catch (e) { text = JSON.stringify({ id: obj && obj.id, ok: false, error: "result is not JSON serialisable: " + String(e.message).slice(0, 200) }); }
  realWrite("\n" + PFX + text + "\n");
};
process.on("unhandledRejection", e => { process.stderr.write("unhandled rejection: " + String(e && e.stack || e).slice(0, 800) + "\n"); });
process.on("uncaughtException", e => { process.stderr.write("uncaught exception: " + String(e && e.stack || e).slice(0, 800) + "\n"); });
(async () => {
  const file = process.argv[1], name = process.argv[2];
  let fn;
  try {
    const ns = await import(pathToFileURL(path.resolve(file)).href);
    fn = typeof ns[name] === "function" ? ns[name] : ns.default && typeof ns.default[name] === "function" ? ns.default[name] : undefined;
    if (!fn) throw new Error("the file has no function named " + name);
  } catch (e) {
    send({ type: "ready", ok: false, error: String(e && e.message || e).slice(0, 500) });
    process.exit(1);
  }
  send({ type: "ready", ok: true });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let req;
    try { req = JSON.parse(line); if (req.id === undefined) continue; } catch { continue; }
    try {
      const result = await fn(...(Array.isArray(req.args) ? req.args : []));
      send({ id: req.id, ok: true, result });
    } catch (e) {
      send({ id: req.id, ok: false, error: String(e && e.name || "Error") + ": " + String(e && e.message || e).slice(0, 500), trace: String(e && e.stack || "").split("\n").slice(0, 4).join("\n").slice(0, 800) });
    }
  }
  process.exit(0);
})();
`;

/** The same line protocol as the Python and Node workers. Only file-backed checks use Ruby. */
export const RUBY_WRAPPER = String.raw`
require "json"
protocol = STDOUT.dup
protocol.sync = true
STDOUT.reopen(STDERR)
emit = ->(payload) { protocol.puts("@@0sec-script@@ " + JSON.generate(payload)) }
begin
  file, name = ARGV
  load file
  fn = method(name)
  source = fn.source_location&.first
  raise "expected a method defined in the verifier file" unless source && File.identical?(source, file)
  emit.call(type: "ready", ok: true)
rescue StandardError, ScriptError => error
  emit.call(type: "ready", ok: false, error: error.message[0, 500])
  exit 1
end
STDIN.each_line do |line|
  req = JSON.parse(line)
  begin
    result = fn.call(*req.fetch("args"))
    emit.call(id: req["id"], ok: true, result: result)
  rescue StandardError, ScriptError => error
    emit.call(id: req["id"], ok: false, error: error.message[0, 500])
  end
end
`;
