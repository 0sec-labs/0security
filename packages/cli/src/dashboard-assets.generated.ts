export type EmbeddedDashboardAsset = readonly [relativePath: string, contentBase64: string];

/**
 * Filled only by the former standalone-binary build, which releases no longer
 * use. Source and Node-distribution dashboards serve `packages/web/dist`
 * directly, so they intentionally keep this checked-in stub empty.
 */
export const DASHBOARD_ASSETS: readonly EmbeddedDashboardAsset[] = [];
