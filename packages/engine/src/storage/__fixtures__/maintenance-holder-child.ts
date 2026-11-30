// Holds the same exclusive maintenance claim used by reset and repair.
import { acquireDatabaseMaintenance } from "../database-ownership.js";

const [path] = process.argv.slice(2);
if (!path) throw new Error("database path required");

const release = acquireDatabaseMaintenance(path, "repair");
console.log("READY");
process.stdin.resume();
process.stdin.once("data", () => {
  release();
  process.exit(0);
});
