// Export only the replies and measurements for this synthetic, single-target example.
import { readFileSync } from "node:fs";

console.log("run\tprompt\tcase\tstatus\tinput_tokens\toutput_tokens\treply_json");
for (const file of process.argv.slice(2)) {
  const run = JSON.parse(readFileSync(file, "utf8"));
  const name = file.split("/").pop().replace(/\.json$/, "");
  for (const [id, cells] of Object.entries(Object.groupBy(run.cells, cell => cell.prompt))) {
    if (!cells.length || new Set(cells.map(cell => cell.case)).size !== cells.length) throw new Error("Expected unique tickets per prompt");
    let tokens = 0;
    for (const cell of cells) {
      const { prompt, completion } = cell.usage;
      tokens += prompt + completion;
      console.log([name, id, cell.case, cell.status, prompt, completion, JSON.stringify(cell.reply)].join("\t"));
    }
    console.error(name, id, cells.filter(cell => cell.status === "pass").length, "passed,", tokens, "tokens");
  }
}
