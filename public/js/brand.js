// The name in the app header and the browser tab: the company name, unless the admin hid it
// ("showCompanyName" in /api/config) or none is set; then "" and the caller shows the tool's name.

/** @param {{ companyName?: string, showCompanyName?: boolean }} cfg */
export function brandName(cfg) {
  return cfg.showCompanyName !== false && cfg.companyName ? cfg.companyName : "";
}
