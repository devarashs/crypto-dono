/**
 * The live dashboard, behind the admin session (registered by the admin routes).
 *
 *   GET /admin/live          the page
 *   GET /admin/live/stream   Server-Sent Events: a snapshot of recent activity,
 *                            then each new item as it happens
 *   POST /admin/live/chat/clear  empty chat on the dashboard, overlay and scenes
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { activityFromDonation, activityFromEvent, mergeActivity, type ActivityItem } from '../dashboard/activity.ts';
import type { DashboardHub, DashboardMessage } from '../dashboard/dashboard-hub.ts';
import type { StreamStatusPoller } from '../dashboard/stream-status.ts';
import type { ChatBuffer } from '../dashboard/chat.ts';
import type { DonationRepository } from '../donations/donation-repository.ts';
import type { EventLog } from '../events/event-log.ts';
import type { StreamEventKind } from '../events/stream-event.ts';
import { liveDashboardPolicy } from '../web/content-security-policy.ts';
import { renderLiveDashboardPage } from '../web/live-dashboard-page.ts';
import { sendHtml } from './donation-routes.ts';

export type LiveDashboardDependencies = {
  readonly hub: DashboardHub;
  readonly donations: DonationRepository;
  /** Absent only in tests that do not store events. */
  readonly eventLog?: EventLog;
  readonly eventTemplates: Readonly<Record<StreamEventKind, string>>;
  /** Recent chat, in memory only. */
  readonly chat?: Pick<ChatBuffer, 'recent' | 'clear'>;
  /** The status bar's source; absent when neither Twitch nor Kick is set up. */
  readonly streamStatus?: Pick<StreamStatusPoller, 'current' | 'refresh'>;
};

/** The admin session, as the dashboard's long-lived stream needs it. */
export type LiveDashboardAccess = {
  readonly requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  /** Whether the session the request came with still exists and is within its limits. */
  readonly isSignedIn: (request: FastifyRequest) => boolean;
  /** Has `close` called when the request's session is signed out. Returns how to stop that. */
  readonly trackStream: (request: FastifyRequest, close: () => void) => () => void;
};

/** How much history the page starts with. */
const snapshotSize = 50;
const heartbeatIntervalMs = 15_000;

export function registerLiveDashboardRoutes(
  app: FastifyInstance,
  dependencies: LiveDashboardDependencies,
  { requireAdmin, isSignedIn, trackStream }: LiveDashboardAccess,
): void {
  const { hub, donations, eventLog, eventTemplates, streamStatus, chat } = dependencies;

  function recentActivity(): ActivityItem[] {
    const events = (eventLog?.recent(snapshotSize) ?? []).map((event) => activityFromEvent(event, eventTemplates));
    const paid = donations
      .listPage({ paidOnly: true, limit: snapshotSize })
      .donations.flatMap((donation) => activityFromDonation(donation) ?? []);
    return mergeActivity([events, paid], snapshotSize);
  }

  app.get('/admin/live', { preHandler: requireAdmin }, async (_request, reply) => {
    // The page runs its own script to receive updates; still no inline script.
    reply.header('content-security-policy', liveDashboardPolicy);
    return sendHtml(reply, 200, renderLiveDashboardPage());
  });

  app.post('/admin/live/chat/clear', { preHandler: requireAdmin }, async (request, reply) => {
    chat?.clear();
    request.log.info('Chat cleared from the dashboard');
    return reply.redirect('/admin/live', 303);
  });

  app.get('/admin/live/stream', { preHandler: requireAdmin }, async (request, reply) => {
    // Hijacked like the overlay's stream: an event stream outlives send().
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    response.write('retry: 3000\n\n');

    // Subscribed before the snapshot is read, so nothing falls in between; the
    // page drops an item it already has.
    const send = (message: DashboardMessage) => {
      const data =
        message.type === 'activity'
          ? message.item
          : message.type === 'chat'
            ? message.message
            : message.type === 'chat-remove'
              ? { removal: message.removal, ids: message.ids }
              : message.statuses;
      response.write(`event: ${message.type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const unsubscribe = hub.subscribe(send);
    response.write(`event: snapshot\ndata: ${JSON.stringify(recentActivity())}\n\n`);
    response.write(`event: chat-snapshot\ndata: ${JSON.stringify(chat?.recent() ?? [])}\n\n`);
    if (streamStatus !== undefined) {
      // The last known status at once, then a fresh one for everyone watching.
      send({ type: 'status', statuses: streamStatus.current() });
      void streamStatus.refresh();
    }
    // The session is checked when the stream opens; a stream can stay open for
    // days, so it also ends when its session does.
    const heartbeat = setInterval(() => {
      if (isSignedIn(request)) response.write(': heartbeat\n\n');
      else close();
    }, heartbeatIntervalMs);
    const stopTracking = trackStream(request, close);
    function cleanUp(): void {
      clearInterval(heartbeat);
      unsubscribe();
      stopTracking();
    }
    function close(): void {
      cleanUp();
      response.end();
    }
    request.raw.on('close', cleanUp);
  });
}
