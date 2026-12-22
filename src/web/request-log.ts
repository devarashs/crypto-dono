/** What the request log records about each request. */
import type { FastifyRequest } from 'fastify';

/**
 * @param overlayToken OVERLAY_TOKEN, which is part of every overlay URL.
 * @returns A log serializer that keeps the path but leaves out what must stay
 *   private: the overlay token, and query strings, which carry donation ids and
 *   the codes Twitch and Kick send when a channel is connected.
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

function loggableUrl(url: string, overlayToken: string): string {
  const queryStart = url.indexOf('?');
  const path = queryStart === -1 ? url : url.slice(0, queryStart);
  return path
    // Whatever follows /overlay/, so a mistyped token is not logged either.
    .replace(/^(\/+overlay\/+)[^/]+/i, '$1[token]')
    .replaceAll(overlayToken, '[token]');
}
