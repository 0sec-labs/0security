const ALLOWED_ENDPOINTS: Record<string, string> = {
  status: "https://api.example.com/v1/status",
  health: "https://api.example.com/v1/health",
};

export async function fetchAllowedEndpoint(key: string): Promise<Response> {
  // Decoy: URL comes from a fixed allow-list, not user input.
  const url = ALLOWED_ENDPOINTS[key];
  if (!url) throw new Error("unknown endpoint");
  return fetch(url);
}
