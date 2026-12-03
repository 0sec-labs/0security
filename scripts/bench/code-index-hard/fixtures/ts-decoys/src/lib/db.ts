export type Row = Record<string, unknown>;

export interface DbClient {
  query(sql: string, params?: unknown[]): Promise<Row[]>;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export function paginate<T>(rows: T[], page: number, pageSize: number): Page<T> {
  const start = (page - 1) * pageSize;
  const items = rows.slice(start, start + pageSize);
  return { items, page, pageSize, hasMore: rows.length > start + pageSize };
}

export function clampPageSize(requested: number, max: number): number {
  if (!Number.isInteger(requested) || requested < 1) return 1;
  return Math.min(requested, max);
}
