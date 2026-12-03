import type { DbClient, Row } from "../lib/db.js";

export interface User {
  id: number;
  email: string;
  displayName: string;
}

const toUser = (row: Row): User => ({
  id: Number(row.id),
  email: String(row.email),
  displayName: String(row.display_name ?? ""),
});

export async function findUserByEmail(db: DbClient, email: string): Promise<User | null> {
  const rows = await db.query("SELECT id, email, display_name FROM users WHERE email = $1", [email.toLowerCase()]);
  return rows.length ? toUser(rows[0]!) : null;
}

export async function findUserById(db: DbClient, id: number): Promise<User | null> {
  const rows = await db.query("SELECT id, email, display_name FROM users WHERE id = $1", [id]);
  return rows.length ? toUser(rows[0]!) : null;
}

export async function countUsers(db: DbClient): Promise<number> {
  const rows = await db.query("SELECT COUNT(*) AS n FROM users");
  return Number(rows[0]?.n ?? 0);
}
