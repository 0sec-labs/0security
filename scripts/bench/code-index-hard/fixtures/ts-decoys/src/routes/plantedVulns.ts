import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface RawDb {
  query(sql: string): Promise<unknown[]>;
}

export async function searchOrdersUnsafe(db: RawDb, term: string): Promise<unknown[]> {
  return db.query(`SELECT * FROM orders WHERE note LIKE '%${term}%'`);
}

export function downloadReportUnsafe(fileName: string): string {
  return readFileSync(join("/srv/reports", fileName), "utf8");
}
