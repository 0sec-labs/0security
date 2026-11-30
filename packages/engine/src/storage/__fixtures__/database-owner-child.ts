// Opens the real osec database path and remains idle until its parent asks it to close.
import { osecDB } from "../database.js";

const [path] = process.argv.slice(2);
if (!path) throw new Error("database path required");

const db = new osecDB(path);
console.log(`READY ${process.pid}`);
process.stdin.resume();
process.stdin.once("data", chunk => {
  if (String(chunk).trim() === "exit") process.exit(0);
  db.close();
  process.exit(0);
});
