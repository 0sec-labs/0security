// Opens the real osec database and stays alive until killed or told to exit.
// mode "txn" additionally holds an open write transaction (BEGIN IMMEDIATE).
import { osecDB } from "../database.js";

const [path, mode] = process.argv.slice(2);
if (!path) throw new Error("database path required");

const db = new osecDB(path);
if (mode === "txn") (db as unknown as { sqlite: { exec(sql: string): void } }).sqlite.exec("BEGIN IMMEDIATE");
console.log(`READY ${process.pid}`);
process.stdin.resume();
process.stdin.once("data", () => {
  db.close();
  process.exit(0);
});
