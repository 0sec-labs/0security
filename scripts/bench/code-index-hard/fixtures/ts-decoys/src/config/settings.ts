export interface Settings {
  port: number;
  uploadRoot: string;
  reportRoot: string;
  statusApiBase: string;
  pageSize: number;
  maxPageSize: number;
}

const DEFAULTS: Settings = {
  port: 8080,
  uploadRoot: "/srv/uploads",
  reportRoot: "/srv/reports",
  statusApiBase: "https://api.example.com/v1",
  pageSize: 25,
  maxPageSize: 200,
};

function toInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadSettings(env: Record<string, string | undefined> = process.env): Settings {
  return {
    port: toInt(env.PORT, DEFAULTS.port),
    uploadRoot: env.UPLOAD_ROOT ?? DEFAULTS.uploadRoot,
    reportRoot: env.REPORT_ROOT ?? DEFAULTS.reportRoot,
    statusApiBase: env.STATUS_API_BASE ?? DEFAULTS.statusApiBase,
    pageSize: toInt(env.PAGE_SIZE, DEFAULTS.pageSize),
    maxPageSize: toInt(env.MAX_PAGE_SIZE, DEFAULTS.maxPageSize),
  };
}

export const settings: Settings = loadSettings();
