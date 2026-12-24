/**
 * HTTP application assembly.
 *
 * Builds the Fastify instance without starting it, so tests can drive it
 * through `app.inject()` with no open port.
 */
import { fileURLToPath } from 'node:url';
import formBody from '@fastify/formbody';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AdminSessionStore } from './admin/session-store.ts';
import type { AlertHub } from './alerts/alert-hub.ts';
import { randomUUID } from 'node:crypto';
import { createAlertPresenter, donationToAlertSource, type PresentedAlert } from './alerts/alert-presenter.ts';
import { createBannedWordFilter } from './alerts/banned-words.ts';
import { createEventPresenter } from './events/event-presenter.ts';
import { createPendingAlerts } from './alerts/pending-alerts.ts';
import type { StreamEvent } from './events/stream-event.ts';
import type { Config } from './config.ts';
import type { Donation, DonationRepository } from './donations/donation-repository.ts';
import { createPaymentReconciler } from './donations/payment-reconciler.ts';
import { createPaymentReportHandler } from './donations/payment-report-handler.ts';
import type { GoalStore } from './donations/goal.ts';
import type { LeaderboardQueries } from './donations/leaderboard.ts';
import type { ConnectionStore } from './platforms/connection-store.ts';
import { registerTwitchWebhookRoutes, twitchWebhookPath } from './routes/twitch-webhook-routes.ts';
import type { TwitchApi } from './twitch/twitch-api.ts';
import type { KickApi } from './kick/kick-api.ts';
import type { SubscriptionHealth } from './platforms/subscription-health.ts';
import { activityFromDonation, activityFromEvent } from './dashboard/activity.ts';
import { createDashboardHub, type DashboardHub } from './dashboard/dashboard-hub.ts';
import type { StreamStatusPoller } from './dashboard/stream-status.ts';
import { createChatBuffer, type ChatBuffer } from './dashboard/chat.ts';
import type { EventLog } from './events/event-log.ts';
import type { KickPublicKeySource } from './kick/kick-public-key.ts';
import { registerKickWebhookRoutes } from './routes/kick-webhook-routes.ts';
import type { NowPaymentsClient } from './nowpayments/nowpayments-client.ts';
import { registerAdminRoutes } from './routes/admin-routes.ts';
import { registerDonationRoutes, sendHtml } from './routes/donation-routes.ts';
import { registerOverlayRoutes } from './routes/overlay-routes.ts';
import { registerSoundboardRoutes } from './routes/soundboard-routes.ts';
import { publicPagePolicy } from './web/content-security-policy.ts';
import { registerWebhookRoutes } from './routes/webhook-routes.ts';
import { createRequestSerializer } from './web/request-log.ts';
import { withoutTrailingSlashes } from './web/trailing-slash.ts';
import type { AlertSpeech } from './tts/alert-speech.ts';
import { renderErrorPage } from './web/pages.ts';

/** Collaborators the routes need, injected so tests can supply their own. */
export type AppDependencies = {
  readonly donations: DonationRepository;
  /** Read-only queries behind the public leaderboard. */
  readonly leaderboard: LeaderboardQueries;
  /** The donation goal; its pages are left out when absent (tests that do not need it). */
  readonly goals?: GoalStore;
  /** Which platform channels are linked (Twitch, ...), and webhook de-duplication. */
  readonly connections: ConnectionStore;
  /** Present when Twitch is configured: its API client and the EventSub signing secret. */
  readonly twitch?: { readonly api: TwitchApi; readonly eventSubSecret: string };
  /** Fan-out to open dashboards; made here unless the server shares one with the status poller. */
  readonly dashboardHub?: DashboardHub;
  /** Recent chat for the dashboard; made here unless the server shares one with a chat client. */
  readonly chat?: ChatBuffer;
  /** The dashboard status bar's source. */
  readonly streamStatus?: Pick<StreamStatusPoller, 'current' | 'refresh'>;
  /** Stores platform events for the live dashboard's feed; absent in tests that do not need it. */
  readonly eventLog?: EventLog;
  /** Whether Twitch and Kick still hold their subscriptions, for the admin page. */
  readonly subscriptionHealth?: Pick<SubscriptionHealth, 'finding' | 'clear'>;
  /** Present when Kick is configured: its API client and where its signing key comes from. */
  readonly kick?: { readonly api: KickApi; readonly publicKey: KickPublicKeySource };
  /** Where log lines go; standard output when absent. */
  readonly logStream?: { write(line: string): void };
  readonly nowPayments: Pick<NowPaymentsClient, 'createInvoice'>;
  /** Where to ask about payments whose callbacks were missed; never asked when absent (tests). */
  readonly paymentStatus?: Pick<NowPaymentsClient, 'getPayment'>;
  /** Receives each donation's alert once, and fans it out to connected overlays. */
  readonly alertHub: AlertHub;
  /** Speech for alerts; omitted when text-to-speech is not configured. */
  readonly alertSpeech?: AlertSpeech;
  /** Signs admin session cookies; required when ADMIN_PASSWORD is set. */
  readonly adminSessionSecret?: string;
  /** Keeps admin sign-ins across restarts; in memory when absent (tests). */
  readonly adminSessionStore?: AdminSessionStore;
};

const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));

/**
 * Self-hosted fonts, served straight from their npm packages so upgrades come
 * through npm and the licences ship alongside. Only these two files are served:
 * the rest of node_modules is never reachable.
 */
const fontFiles = new Map([
  ['orbitron-latin-wght-normal.woff2', '../node_modules/@fontsource-variable/orbitron/files/'],
  ['share-tech-mono-latin-400-normal.woff2', '../node_modules/@fontsource/share-tech-mono/files/'],
]);
const fontDirectories = [...new Set(fontFiles.values())].map((directory) =>
  fileURLToPath(new URL(directory, import.meta.url)),
);

/** Applied to every response; a route may set its own policy first. */
const securityHeaders = {
  'content-security-policy': publicPagePolicy,
  'x-content-type-options': 'nosniff',
  // The thanks URL carries the donation id; never leak it to another site.
  'referrer-policy': 'no-referrer',
} as const;

/**
 * @param config Validated configuration.
 * @param dependencies Collaborators shared by the routes.
 * @returns A Fastify instance with every route registered, not yet listening.
 */
export function buildApp(config: Config, dependencies: AppDependencies): FastifyInstance {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      serializers: { req: createRequestSerializer(config.overlayToken) },
      ...(dependencies.logStream !== undefined && { stream: dependencies.logStream }),
    },
    // Behind a tunnel or reverse proxy the client address arrives in
    // X-Forwarded-For, which per-viewer rate limits need. It is believed only
    // from the proxies in TRUST_PROXY: the client is the last address in the
    // header that is not one of them, so anything a visitor puts in front of it
    // is ignored.
    trustProxy: config.trustedProxies.length > 0 && [...config.trustedProxies],
    // Generous for a three-field form, small enough to refuse junk early.
    bodyLimit: 16 * 1024,
    // An overlay's event stream never ends by itself, so without this a shutdown
    // waits on it until Docker gives up and kills the process. The overlay
    // reconnects on its own once the service is back.
    forceCloseConnections: true,
  });

  // Routes have no trailing slash; "/admin/" (often what a browser autocompletes)
  // is sent to "/admin" rather than a 404. Redirected, not served under both
  // spellings, because pages use relative links that resolve differently
  // after a trailing slash. Only GET and HEAD: a form post is never redirected.
  app.addHook('onRequest', async (request, reply) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return;
    const [path = '', query] = request.url.split('?', 2);
    if (path.length > 1 && path.endsWith('/')) {
      const trimmed = withoutTrailingSlashes(path);
      // A leading "//" would make the Location a different host.
      if (trimmed.startsWith('//')) return;
      return reply.redirect(query === undefined ? trimmed : `${trimmed}?${query}`, 301);
    }
  });

  app.addHook('onSend', async (_request, reply) => {
    // A route that needs a different policy (the overlay runs a script) sets its
    // own header, which this must not overwrite.
    for (const [name, value] of Object.entries(securityHeaders)) {
      if (!reply.hasHeader(name)) reply.header(name, value);
    }
  });

  const presentAlert = createAlertPresenter({
    bannedWords: config.filters.bannedWords,
    messageMinAmountMinor: config.filters.messageMinAmountMinor,
    speechMinAmountMinor: config.filters.speechMinAmountMinor,
    // Speech only when both configured and wired up.
    speechTemplate: config.tts !== null && dependencies.alertSpeech !== undefined ? config.tts.template : null,
    soundboardPath: (soundId) =>
      config.soundboard?.some((sound) => sound.id === soundId) === true ? `/sounds/${encodeURIComponent(soundId)}/audio` : null,
  });

  /** Starts synthesising an alert's speech, if it is to be spoken. */
  function prepareSpeech(presented: PresentedAlert): void {
    if (presented.speechText === null || dependencies.alertSpeech === undefined) return;
    dependencies.alertSpeech.prepare(presented.alert.id, presented.speechText);
  }

  /** The one way alerts reach overlays, so every alert gets its speech prepared first. */
  const presentEvent = createEventPresenter(config.events, createBannedWordFilter(config.filters.bannedWords));

  /**
   * The one way platform events reach overlays.
   * @returns false when the streamer has switched this kind of event off.
   */
  /** Live dashboard pages; see routes/live-dashboard-routes.ts. */
  const dashboardHub =
    dependencies.dashboardHub ?? createDashboardHub((error) => app.log.error({ err: error }, 'A dashboard listener failed'));
  /** Chat from every platform, kept in memory for the dashboard only. */
  const chat = dependencies.chat ?? createChatBuffer(dashboardHub);

  function publishEvent(event: StreamEvent, alertId = `event-${randomUUID()}`): boolean {
    const alert = presentEvent(event, alertId);
    // Every real event reaches the dashboard, even a kind whose alert is off.
    if (event.platform !== 'test' && dependencies.eventLog !== undefined) {
      const stored = dependencies.eventLog.record(event, alertId, alert !== null);
      dashboardHub.publish({ type: 'activity', item: activityFromEvent(stored, config.events.templates) });
    }
    if (alert === null) return false;
    dependencies.alertHub.publish(alert);
    return true;
  }

  const pendingAlerts = createPendingAlerts({
    donations: dependencies.donations,
    ...(dependencies.eventLog !== undefined && { eventLog: dependencies.eventLog }),
    presentAlert,
    presentEvent,
    replay: config.replay,
  });

  function publishAlert(presented: PresentedAlert): void {
    prepareSpeech(presented);
    dependencies.alertHub.publish(presented.alert);
  }

  app.register(formBody);
  app.register(rateLimit, {
    // Opt-in per route via `config.rateLimit`.
    global: false,
    errorResponseBuilder: (_request, context) => ({
      statusCode: context.statusCode,
      error: 'Too Many Requests',
      message: `Too many attempts. Try again in ${Math.ceil(context.ttl / 1000)} seconds.`,
    }),
  });
  app.register(fastifyStatic, { root: publicDirectory, prefix: '/static/' });
  app.register(fastifyStatic, {
    root: fontDirectories,
    prefix: '/fonts/',
    // The first registration already added reply.sendFile.
    decorateReply: false,
    allowedPath: (pathName) => fontFiles.has(pathName.replace(/^\//, '')),
    // Font files never change under the same name within a release.
    maxAge: '7d',
  });

  // Liveness probe for Docker's HEALTHCHECK and for uptime monitors.
  app.get('/healthz', async () => ({ status: 'ok' }));

  app.register(async (scope) => {
    registerDonationRoutes(scope, { config, ...dependencies });
  });
  /** The one way payments are applied, whether NOWPayments called or was asked. */
  const handleReport = createPaymentReportHandler({
    config,
    donations: dependencies.donations,
    onDonationAlert: (donation) => {
      publishAlert(presentAlert(donationToAlertSource(donation)));
      publishActivity(donation);
    },
    onDonationCredited: publishActivity,
  });
  function publishActivity(donation: Donation): void {
    const item = activityFromDonation(donation);
    if (item !== null) dashboardHub.publish({ type: 'activity', item });
  }
  app.register(async (scope) => {
    registerWebhookRoutes(scope, { config, handleReport });
  });
  if (dependencies.paymentStatus !== undefined) {
    const reconciler = createPaymentReconciler({
      donations: dependencies.donations,
      client: dependencies.paymentStatus,
      handleReport,
      log: app.log,
    });
    app.addHook('onListen', async () => reconciler.start());
    // Before onClose, where the database is closed.
    app.addHook('preClose', () => reconciler.stop());
  }
  app.register(async (scope) => {
    registerOverlayRoutes(scope, {
      // Test-page events carry a real platform for their badge, so they are kept
      // out of the dashboard here rather than by platform.
      publishEvent: (event) => {
        const alert = presentEvent(event, `test-${randomUUID()}`);
        if (alert === null) return false;
        dependencies.alertHub.publish(alert);
        return true;
      },
      config,
      donations: dependencies.donations,
      pendingAlerts,
      alertHub: dependencies.alertHub,
      leaderboard: dependencies.leaderboard,
      ...(dependencies.goals !== undefined && { goals: dependencies.goals }),
      presentAlert,
      publishAlert,
      prepareSpeech,
      ...(dependencies.alertSpeech !== undefined && { alertSpeech: dependencies.alertSpeech }),
      live: {
        hub: dashboardHub,
        chat,
        ...(dependencies.streamStatus !== undefined && { streamStatus: dependencies.streamStatus }),
      },
    });
  });

  const twitch = config.twitch !== null ? dependencies.twitch : undefined;
  if (twitch !== undefined) {
    app.register(async (scope) => {
      registerTwitchWebhookRoutes(scope, {
        connections: dependencies.connections,
        eventSubSecret: twitch.eventSubSecret,
        publishEvent,
      });
    });
  }

  const kick = config.kick !== null ? dependencies.kick : undefined;
  if (kick !== undefined) {
    app.register(async (scope) => {
      registerKickWebhookRoutes(scope, {
        connections: dependencies.connections,
        publicKey: kick.publicKey,
        publishEvent,
        onChatMessage: (message) => chat.add(message),
        onChatRemoval: (removal) => chat.remove(removal),
      });
    });
  }

  const { soundboard } = config;
  if (soundboard !== null) {
    app.register(async (scope) => {
      registerSoundboardRoutes(scope, { ...dependencies, config: { ...config, soundboard } });
    });
  }

  const { adminPassword } = config;
  if (adminPassword !== null) {
    if (dependencies.adminSessionSecret === undefined) {
      throw new Error('ADMIN_PASSWORD is set but no admin session secret was provided');
    }
    const sessionSecret = dependencies.adminSessionSecret;
    app.register(async (scope) => {
      registerAdminRoutes(scope, {
        config: { ...config, adminPassword },
        donations: dependencies.donations,
        ...(dependencies.goals !== undefined && { goals: dependencies.goals }),
        alertHub: dependencies.alertHub,
        pendingAlerts,
        presentAlert,
        publishAlert,
        sessionSecret,
        ...(dependencies.adminSessionStore !== undefined && { sessionStore: dependencies.adminSessionStore }),
        connections: dependencies.connections,
        ...(twitch !== undefined && {
          twitch: { ...twitch, callbackUrl: `${config.publicBaseUrl}${twitchWebhookPath}` },
        }),
        ...(kick !== undefined && { kick: { api: kick.api } }),
        ...(dependencies.subscriptionHealth !== undefined && { subscriptionHealth: dependencies.subscriptionHealth }),
        dashboard: {
          hub: dashboardHub,
          eventTemplates: config.events.templates,
          chat,
          ...(dependencies.streamStatus !== undefined && { streamStatus: dependencies.streamStatus }),
          ...(dependencies.eventLog !== undefined && { eventLog: dependencies.eventLog }),
        },
      });
    });
  }

  app.setNotFoundHandler((_request, reply) =>
    sendHtml(reply, 404, renderErrorPage('Page not found', 'There is nothing at this address.')),
  );

  // Visitors arrive from a form, so errors render as pages rather than JSON.
  app.setErrorHandler((error: { statusCode?: number; message?: string }, request, reply) => {
    const statusCode = error.statusCode ?? 500;
    if (statusCode === 429) {
      return sendHtml(reply, 429, renderErrorPage('Slow down a little', error.message ?? 'Too many attempts.'));
    }
    if (statusCode >= 400 && statusCode < 500) {
      request.log.info({ err: error }, 'Rejected request');
      return sendHtml(reply, statusCode, renderErrorPage('That request did not work', 'Please go back and try again.'));
    }
    request.log.error({ err: error }, 'Unhandled error');
    return sendHtml(reply, 500, renderErrorPage('Something went wrong', 'Please try again in a minute.'));
  });

  return app;
}
