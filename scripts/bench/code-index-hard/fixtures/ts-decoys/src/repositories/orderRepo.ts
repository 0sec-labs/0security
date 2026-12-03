import type { DbClient, Row } from "../lib/db.js";

export interface Order {
  id: number;
  customerId: number;
  note: string;
  totalCents: number;
  createdAt: string;
}

const SORTABLE = new Set(["created_at", "total_cents", "id"]);

const toOrder = (row: Row): Order => ({
  id: Number(row.id),
  customerId: Number(row.customer_id),
  note: String(row.note ?? ""),
  totalCents: Number(row.total_cents),
  createdAt: String(row.created_at),
});

export async function listOrders(db: DbClient, customerId: number, sortBy: string, limit: number): Promise<Order[]> {
  const column = SORTABLE.has(sortBy) ? sortBy : "created_at";
  const rows = await db.query(
    `SELECT id, customer_id, note, total_cents, created_at FROM orders WHERE customer_id = $1 ORDER BY ${column} DESC LIMIT ${Math.trunc(limit)}`,
    [customerId],
  );
  return rows.map(toOrder);
}

export async function getOrder(db: DbClient, id: number): Promise<Order | null> {
  const rows = await db.query("SELECT id, customer_id, note, total_cents, created_at FROM orders WHERE id = $1", [id]);
  return rows.length ? toOrder(rows[0]!) : null;
}

export async function searchOrderNotes(db: DbClient, term: string): Promise<Order[]> {
  const rows = await db.query(`SELECT id, customer_id, note, total_cents, created_at FROM orders WHERE note LIKE '%${term}%' ORDER BY id`);
  return rows.map(toOrder);
}
