import type { IncomingHttpHeaders } from "node:http";
import * as logger from "firebase-functions/logger";

export interface GeoInfo {
  countryCode: string; // ISO 3166-1 alpha-2, e.g. "IN"
  currency: string; // ISO 4217 as reported by the IP database, e.g. "INR"
}

/**
 * Client IP as seen by Google's front end. On Cloud Functions v2 (Cloud Run)
 * the real client is the first entry of x-forwarded-for; x-appengine-user-ip
 * is kept as a first choice for any environment that sets it.
 */
export function clientIp(
  headers: IncomingHttpHeaders,
  socketAddr?: string,
): string | undefined {
  const pick = (v: string | string[] | undefined) =>
    (Array.isArray(v) ? v[0] : v)?.split(",")[0]?.trim();
  const ip =
    pick(headers["x-appengine-user-ip"]) ||
    pick(headers["x-forwarded-for"]) ||
    socketAddr;
  return ip?.replace(/^::ffff:/, "") || undefined;
}

const isPrivate = (ip: string) =>
  /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fc|fd|fe80)/i.test(
    ip,
  );

/**
 * Looks the IP up on ip-api.com. Returns null when the IP is missing/private
 * or the lookup fails; the caller decides what to do then.
 * Note: the free tier is HTTP-only, non-commercial and limited to 45 req/min
 * per source IP. For production use the paid HTTPS endpoint (pro.ip-api.com
 * with ?key=) or another provider.
 */
export async function lookupGeo(ip?: string): Promise<GeoInfo | null> {
  if (!ip || isPrivate(ip)) return null;
  try {
    const res = await fetch(
      `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,countryCode,currency`,
      { signal: AbortSignal.timeout(2500) },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as {
      status?: string;
      countryCode?: string;
      currency?: string;
    };
    if (body.status !== "success" || !/^[A-Z]{2}$/.test(body.countryCode ?? "")) {
      throw new Error(`lookup status ${body.status}`);
    }
    return { countryCode: body.countryCode!, currency: body.currency ?? "" };
  } catch (err) {
    logger.warn("geo: ip lookup failed", {
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
