function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderGreeting(name: string): string {
  // Decoy: user input is HTML-escaped before interpolation.
  return `<p>Hello, ${escapeHtml(name)}</p>`;
}
