import type { DbClient } from "../lib/db.js";
import { findUserById } from "../repositories/userRepo.js";
import { renderGreeting, renderNotice } from "../views/greeting.js";

export async function handleProfilePage(db: DbClient, userId: number, query: Record<string, string>): Promise<string> {
  const user = await findUserById(db, userId);
  if (!user) return renderNotice("Not found", "No such user.");
  const banner = query.banner ? renderNotice("Heads up", query.banner) : "";
  return `${renderGreeting(user.displayName)}${banner}`;
}
