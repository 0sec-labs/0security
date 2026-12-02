export interface DbClient {
  query(sql: string, params: unknown[]): Promise<unknown[]>;
}

export async function findUserByEmail(db: DbClient, email: string): Promise<unknown[]> {
  // Decoy: parameterized query, safe against SQL injection.
  return db.query("SELECT id, email FROM users WHERE email = $1", [email]);
}
