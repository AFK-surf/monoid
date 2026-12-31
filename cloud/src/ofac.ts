import { requestGeo } from "./guests.ts";

const BLOCKED_COUNTRIES = new Set(["CU", "IR", "KP", "SY", "RU", "BY"]);
const BLOCKED_UA_REGIONS = new Set(["09", "14", "40", "43"]);

export const REGION_UNAVAILABLE_MESSAGE = "This service is not available in your region due to U.S. sanctions and export control restrictions.";

export function isLoginRegionBlocked(request: Request): boolean {
  const geo = requestGeo(request);
  // A positive match is required. Missing, unknown, and malformed country codes pass.
  if (!geo.country || !/^[A-Za-z]{2}$/.test(geo.country)) return false;
  const country = geo.country.toUpperCase();
  if (country === "UA") return BLOCKED_UA_REGIONS.has(geo.regionCode?.trim().toUpperCase() ?? "");
  return BLOCKED_COUNTRIES.has(country);
}
