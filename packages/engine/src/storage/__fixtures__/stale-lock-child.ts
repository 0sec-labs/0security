// Opens the database, takes the VFS lock with an open write transaction (or, with "read", a read-only connection's
// read transaction), reports and then idles until killed.
import { createShimmedDatabase } from "../wasm-shim.js";

const [path, mode] = process.argv.slice(2);
if (mode === "read") {
  const db = createShimmedDatabase(path!, { readOnly: true });
  db.exec("BEGIN");
  db.prepare("SELECT count(*) AS n FROM t").get();
} else {
  const db = createShimmedDatabase(path!);
  db.exec("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT)");
  db.exec("BEGIN IMMEDIATE");
  const insert = db.prepare("INSERT INTO t (v) VALUES (?)");
  for (let i = 0; i < 50; i++) insert.run("x".repeat(200));
}
process.stdout.write("locked\n");
setInterval(() => {}, 1000);
