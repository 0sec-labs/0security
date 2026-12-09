// Child for database-concurrency-policy.test.ts: prints integrity_check and the finding count of a database, under Bun.
import { createRequire } from "node:module";

const { Database } = createRequire(import.meta.url)("bun:sqlite") as { Database: new (path: string, options: { readonly: boolean }) => { query(sql: string): { all(): unknown[]; get(): unknown } } };

const db = new Database(process.argv[2]!, { readonly: true });
const integrity = (db.query("PRAGMA integrity_check").all() as Array<Record<string, string>>).map(row => Object.values(row)[0]);
const findings = (db.query("SELECT count(*) AS n FROM findings").get() as { n: number }).n;
console.log(JSON.stringify({ integrity, findings }));
