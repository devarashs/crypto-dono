/** What the log records about requests and donations. */
import type { FastifyRequest } from 'fastify';

/**
 * A donation's id is enough to open its thank-you page, so logs hold only the
 * start of it. To find the donation:
 *   SELECT * FROM donations WHERE substr(public_id, 1, 8) = '<the 8 characters>'
 */
export function shortDonationId(publicId: string | null | undefined): string | null {
  return publicId === null || publicId === undefined ? null : publicId.slice(0, 8);
}

/**
 * @param overlayToken OVERLAY_TOKEN, which is part of every overlay URL.
 * @returns A log serializer that keeps the path but leaves out what must stay
 *   private: the overlay token, full donation ids, and query strings, which carry
 *   donation ids and the codes Twitch and Kick send when a channel is connected.
 */
export function createRequestSerializer(overlayToken: string) {
  return (request: FastifyRequest) => ({
    method: request.method,
    url: loggableUrl(request.url, overlayToken),
    host: request.host,
    remoteAddress: request.ip,
    ...(request.socket?.remotePort !== undefined && { remotePort: request.socket.remotePort }),
  });
}

const encodedAscii = /%[0-7][0-9a-f]/gi;

/**
 * Undoes percent-encoding of ASCII, which is all a token, an id or a route is
 * made of. Anything else, malformed encodings included, stays as it is, so this
 * never throws.
 */
function decodeAscii(text: string): string {
  return text.replace(encodedAscii, (code) => String.fromCharCode(Number.parseInt(code.slice(1), 16)));
}

function withoutQuery(url: string): string {
  const queryStart = url.indexOf('?');
  return queryStart === -1 ? url : url.slice(0, queryStart);
}

function loggableUrl(url: string, overlayToken: string): string {
  // Twice, for a URL encoded by one tool and then again by another. No real
  // client goes further, so the rest is not worth reading, or logging.
  const path = withoutQuery(decodeAscii(decodeAscii(withoutQuery(url))));
  if (path.search(encodedAscii) !== -1) return '[encoded path]';
  return path
    // Whatever follows /overlay/, so a mistyped token is not logged either.
    .replace(/^(\/+overlay\/+)[^/]+/i, '$1[token]')
    .replaceAll(overlayToken, '[token]')
    .replace(/(\/(?:alerts|donations)\/+)([^/]+)/gi, (_match, route: string, id: string) => `${route}${shortDonationId(id)}`);
}
