/**
 * The visitor's IP address, read from the one header the hosting platform
 * sets and a client cannot forge. The app names its header; nothing here
 * guesses the platform.
 *
 * - DigitalOcean App Platform: `do-connecting-ip`. DigitalOcean's support page
 *   "Where can I find the client IP address of a request connecting to my
 *   app?" (read 2026-11-18) names this header for the client IP; keying a
 *   limit on x-forwarded-for there can put every visitor in one bucket.
 * - Vercel: `x-vercel-forwarded-for`. Vercel's request-headers doc (read
 *   2026-11-18) says Vercel overwrites X-Forwarded-For to prevent spoofing,
 *   and that x-forwarded-for can be overwritten by a proxy in front of
 *   Vercel; this header cannot.
 * - Anything else: the first x-forwarded-for entry, which a client CAN forge
 *   unless a proxy you control overwrites it. Set the right header before launch.
 *
 * With Cloudflare proxying in front, these headers hold a Cloudflare edge
 * address. Switch to `cf-connecting-ip` only once the origin refuses traffic
 * that bypasses Cloudflare; otherwise a bot sets that header itself.
 *
 * Pure: no node:* import, no next/* import.
 */

export type ClientIpHeader = 'do-connecting-ip' | 'x-vercel-forwarded-for' | 'x-forwarded-for';

export type ClientIpTarget = 'do' | 'vercel' | 'other';

interface HeadersLike {
  get(name: string): string | null;
}

export type ClientIpSource = Headers | Request | { headers: HeadersLike };

/** The header to trust on a deploy target. */
export function clientIpHeaderFor(target: ClientIpTarget): ClientIpHeader {
  switch (target) {
    case 'do':
      return 'do-connecting-ip';
    case 'vercel':
      return 'x-vercel-forwarded-for';
    default:
      return 'x-forwarded-for';
  }
}

function headersOf(src: ClientIpSource): HeadersLike {
  return typeof (src as HeadersLike).get === 'function' ? (src as HeadersLike) : (src as { headers: HeadersLike }).headers;
}

/**
 * First entry of the header's comma list; a value over 64 characters is
 * ignored. On a generic host (`x-forwarded-for`) an `x-real-ip` header is the
 * fallback, since nginx-style proxies often set it alone. Requests with none
 * of these share the 'unknown' bucket: on DigitalOcean and Vercel the platform
 * always sets its header, so that is internal traffic; on a generic host fix
 * the proxy before launch.
 */
export function clientIp(src: ClientIpSource, header: ClientIpHeader): string {
  const headers = headersOf(src);
  const names = header === 'x-forwarded-for' ? [header, 'x-real-ip'] : [header];
  for (const name of names) {
    const first = headers.get(name)?.split(',')[0]?.trim();
    if (first && first.length <= 64) return first;
  }
  return 'unknown';
}
