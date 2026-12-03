import { initials } from "../lib/format.js";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderGreeting(name: string): string {
  return `<p class="greeting" title="${escapeHtml(initials(name))}">Hello, ${escapeHtml(name)}</p>`;
}

export function renderBadge(label: string, count: number): string {
  return `<span class="badge">${escapeHtml(label)}: ${count}</span>`;
}

export function renderNotice(title: string, message: string): string {
  return `<div class="notice"><h3>${title}</h3><p>${message}</p></div>`;
}
