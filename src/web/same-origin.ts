/**
 * Tells a form posted from this site's own pages from one posted by another
 * site, including another subdomain, which cookies treat as the same site.
 */
import type { FastifyRequest } from 'fastify';

/**
 * @param request A request that changes something.
 * @param publicBaseUrl PUBLIC_BASE_URL, for a proxy that rewrites the Host header.
 * @returns false when the browser says the request came from another origin.
 *   True when it says nothing: every current browser does, so that is a tool such
 *   as curl, which has no signed-in browser's cookie to misuse.
 */
export function isSameOriginRequest(request: FastifyRequest, publicBaseUrl: string): boolean {
  // Sent over HTTPS and on localhost. "none" is the user's own doing, such as a reload.
  const site = request.headers['sec-fetch-site'];
  if (site !== undefined) return site === 'same-origin' || site === 'none';

  const { origin } = request.headers;
  if (origin === undefined) return true;
  // Includes "null", which a browser sends when it withholds the origin.
  if (!URL.canParse(origin)) return false;
  return origin === new URL(publicBaseUrl).origin || new URL(origin).host === request.host;
}
