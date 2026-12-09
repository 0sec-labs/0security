// Child for database-concurrency-policy.test.ts: runs under Bun, alternates writes and read-only reads on one database.
import { osecDB } from "../database.js";

const [path, tag, countArg] = process.argv.slice(2);
const count = Number(countArg);
const writer = new osecDB(path);
for (let i = 0; i < count; i++) {
  const scanId = `${tag}-scan-${i}`;
  writer.createScan({ target: `https://${tag}.example/${i}`, depth: "default", format: "json" } as never, scanId);
  writer.saveFinding(scanId, { id: `${tag}-f-${i}`, templateId: "t", title: `T ${tag} ${i}`, description: "d", severity: "low", category: "xss", status: "discovered", evidence: { request: "r", response: "p" }, timestamp: Date.now() } as never);
  const reader = new osecDB(path, { readOnly: true });
  reader.listScans(50);
  reader.close();
}
const integrity = writer.checkIntegrity();
writer.close();
console.log(JSON.stringify(integrity));
