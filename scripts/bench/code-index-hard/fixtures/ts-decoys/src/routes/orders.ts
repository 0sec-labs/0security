import { settings } from "../config/settings.js";
import { clampPageSize, paginate, type DbClient, type Page } from "../lib/db.js";
import { formatMoney } from "../lib/format.js";
import { getOrder, listOrders, searchOrderNotes, type Order } from "../repositories/orderRepo.js";

export interface OrderSummary {
  id: number;
  total: string;
  note: string;
}

const summarize = (order: Order): OrderSummary => ({
  id: order.id,
  total: formatMoney(order.totalCents),
  note: order.note,
});

export async function handleListOrders(db: DbClient, customerId: number, query: Record<string, string>): Promise<Page<OrderSummary>> {
  const pageSize = clampPageSize(Number(query.pageSize ?? settings.pageSize), settings.maxPageSize);
  const orders = await listOrders(db, customerId, query.sort ?? "created_at", pageSize * 10);
  return paginate(orders.map(summarize), Number(query.page ?? 1) || 1, pageSize);
}

export async function handleGetOrder(db: DbClient, id: number): Promise<OrderSummary | null> {
  const order = await getOrder(db, id);
  return order ? summarize(order) : null;
}

export async function handleSearchOrders(db: DbClient, query: Record<string, string>): Promise<OrderSummary[]> {
  const term = query.q ?? "";
  if (term.length < 2) return [];
  const orders = await searchOrderNotes(db, term);
  return orders.map(summarize);
}
