// Runs a small prompt eval against an "echo" target written in code: the target replies with the prompt it got.
// Nothing leaves this machine. Run it with Node 24 or newer after `npm install 0security`:
//
//   node evals-echo.mjs
//
// It exits with the same code `0 redteam evals` would: 0 every target passes, 1 one is below the threshold, 2 inconclusive.
import { runEvals } from "0security/api";

const echo = { name: "echo", send: (prompt) => prompt };

const result = await runEvals({
  config: {
    purpose: "Show the programmatic API",
    evals: {
      prompts: [{ id: "greet", template: "Say hello to {{name}}." }],
      cases: [
        { id: "ada", vars: { name: "Ada" }, assert: [{ type: "icontains", value: "ada" }, { type: "word-count", min: 2, max: 20 }] },
        { id: "grace", vars: { name: "Grace" }, assert: [{ type: "contains", value: "Grace" }] },
      ],
    },
  },
  targets: [echo],
});

for (const cell of result.cells) console.log(`${cell.target} ${cell.prompt} / ${cell.case}: ${cell.status}`);
const [summary] = result.targets;
console.log(`${summary.target}: ${summary.pass} of ${summary.total} passed (${summary.verdict})`);
process.exitCode = result.exitCode;
