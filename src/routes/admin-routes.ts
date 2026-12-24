/**
 * Password-protected admin pages, enabled only when ADMIN_PASSWORD is set.
 *
 *   GET  /admin/login                     sign-in form
 *   POST /admin/login                     check the password, start a session
 *   POST /admin/logout                    end the session
 *   POST /admin/logout-everywhere         end every session, on every device
 *   GET  /admin                           donation history (?before=<id>&all=1)
 *   GET  /admin/donations.csv             the whole history, for a spreadsheet
 *   GET  /admin/goal                      the donation goal and its form
 *   POST /admin/goal                      set or change it
 *   POST /admin/goal/remove               take it off the overlay
 *   POST /admin/donations/:id/replay      show a donation's alert again
 *   POST /admin/donations/:id/skip        drop a pending alert, also from live overlays
 *   POST /admin/events/:id/skip           drop a waiting follow, sub, ... alert
 *   POST /admin/events/skip-all           drop all of them; donations stay
 *   GET  /admin/{twitch,kick}/connect     start linking a channel (redirects to the platform)
 *   GET  /admin/{twitch,kick}/callback    where the platform sends the streamer back
 *   POST /admin/{twitch,kick}/disconnect  unlink the channel and stop its alerts
 *
 * Sessions are @fastify/session's, kept in the database (admin/session-store.ts)
 * so restarts and deploys do not sign the admin out; they end after 14 days
 * without a visit (rolling: each admin request extends them), 90 days after
 * signing in, or when ADMIN_PASSWORD changes (admin/admin-session.ts). The
 * cookie is scoped to /admin and HttpOnly. Over HTTPS it is Secure and
 * SameSite=Strict; over plain HTTP (localhost) the library lowers it to
 * SameSite=Lax. Both keep the cookie off cross-site POST requests, and every
 * state-changing admin action is a POST, so another site cannot submit them.
 * Posts from another origin, which includes other subdomains, are refused too.
 */
import fastifyCookie from '@fastify/cookie';
import fastifySession from '@fastify/session';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isCorrectAdminPassword } from '../admin/admin-auth.ts';
import { createAdminSessionPolicy, type AdminSignIn } from '../admin/admin-session.ts';
import { createSqliteSessionStore, type AdminSessionStore } from '../admin/session-store.ts';
import { openDatabase } from '../database.ts';
import type { ConnectionStore } from '../platforms/connection-store.ts';
import type { TwitchApi } from '../twitch/twitch-api.ts';
import { connectTwitch, disconnectTwitch } from '../twitch/twitch-connection.ts';
import { createPkcePair, type KickApi } from '../kick/kick-api.ts';
import { connectKick, disconnectKick } from '../kick/kick-connection.ts';
import type { ConnectablePlatform } from '../platforms/connection-store.ts';
import type { HealthPlatform, SubscriptionHealth } from '../platforms/subscription-health.ts';
import { registerLiveDashboardRoutes, type LiveDashboardDependencies } from './live-dashboard-routes.ts';
import type { PlatformStatus } from '../web/admin-pages.ts';
import type { AlertHub } from '../alerts/alert-hub.ts';
import type { PendingAlerts } from '../alerts/pending-alerts.ts';
import { donationToAlertSource, type AlertPresenter, type PresentedAlert } from '../alerts/alert-presenter.ts';
import type { Config } from '../config.ts';
import { donationCsv } from '../donations/donation-csv.ts';
import type { DonationRepository } from '../donations/donation-repository.ts';
import { validateGoalForm, type GoalStore } from '../donations/goal.ts';
import { currencyFractionDigits, formatMinorUnits } from '../money.ts';
import { renderAdminDashboard, renderGoalPage, renderLoginPage } from '../web/admin-pages.ts';
import { renderErrorPage } from '../web/pages.ts';
import { isSameOriginRequest } from '../web/same-origin.ts';
import { sendHtml } from './donation-routes.ts';

declare module 'fastify' {
  interface Session {
    admin?: AdminSignIn;
  }
}

export type AdminRouteDependencies = {
  readonly config: Config & { readonly adminPassword: string };
  readonly donations: DonationRepository;
  /** The donation goal; not offered when absent. */
  readonly goals?: GoalStore;
  readonly alertHub: AlertHub;
  readonly pendingAlerts: PendingAlerts;
  readonly presentAlert: AlertPresenter;
  readonly publishAlert: (presented: PresentedAlert) => void;
  /** Signs the session cookie; at least 32 characters. */
  readonly sessionSecret: string;
  /** Where sign-ins are kept; in memory when absent (tests). */
  readonly sessionStore?: AdminSessionStore;
  readonly connections: ConnectionStore;
  /** Present when TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are set. */
  readonly twitch?: {
    readonly api: TwitchApi;
    readonly eventSubSecret: string;
    /** Absolute URL of this server's EventSub webhook. */
    readonly callbackUrl: string;
  };
  /** Present when KICK_CLIENT_ID and KICK_CLIENT_SECRET are set. */
  readonly kick?: { readonly api: KickApi };
  /** The live dashboard's feed sources. */
  readonly dashboard: Omit<LiveDashboardDependencies, 'donations'>;
  /** The last subscription health check, shown with each connected platform. */
  readonly subscriptionHealth?: Pick<SubscriptionHealth, 'finding' | 'clear'>;
  readonly now?: () => number;
};

/** How long a Connect click stays valid while the streamer is on the platform's site. */
const oauthStateLifetimeMs = 10 * 60 * 1000;

/** Signed out after this long without a visit; each admin request restarts it. */
const sessionLifetimeMs = 14 * 24 * 60 * 60 * 1000;
const donationsPerPage = 25;

/** Fixed messages, chosen by code, so nothing from the URL is echoed onto the page. */
const notices: Readonly<Record<string, string>> = {
  replayed: 'Alert sent to the overlay again.',
  skipped: 'Alert skipped. It will not be shown or replayed.',
  'not-found': 'That donation no longer exists.',
  'no-alert': 'That donation has not been paid, so it has no alert.',
  'twitch-connected': 'Twitch connected. Follows, subs, bits and raids will alert on stream.',
  'twitch-partial': 'Twitch connected, but some event types were refused. Check the server log, then reconnect.',
  'twitch-denied': 'Twitch access was not granted, so nothing changed.',
  'twitch-failed': 'Twitch could not be reached or refused the request. Check the server log and try again.',
  'twitch-expired': 'That Twitch sign-in took too long or was already used. Click Connect Twitch again.',
  'twitch-disconnected': 'Twitch disconnected. Its alerts have stopped.',
  'kick-connected': 'Kick connected. Follows, subs and Kicks will alert on stream.',
  'kick-partial': 'Kick connected, but some event types were refused. Check the server log, then reconnect.',
  'kick-denied': 'Kick access was not granted, so nothing changed.',
  'kick-failed': 'Kick could not be reached or refused the request. Check the server log and try again.',
  'kick-expired': 'That Kick sign-in took too long or was already used. Click Connect Kick again.',
  'kick-disconnected': 'Kick disconnected. Its alerts have stopped.',
  'event-skipped': 'Event skipped. It will not be shown.',
  'goal-saved': 'Goal saved. The overlay shows it within a few seconds.',
  'goal-removed': 'Goal removed. The overlay is empty until you set another.',
  'events-skipped': 'All waiting events skipped. Donations are still shown.',
};

export function registerAdminRoutes(app: FastifyInstance, dependencies: AdminRouteDependencies): void {
  const { config, donations, goals, alertHub, pendingAlerts, presentAlert, publishAlert, connections, twitch, kick, subscriptionHealth } = dependencies;
  const now = dependencies.now ?? Date.now;
  const twitchRedirectUri = `${config.publicBaseUrl}/admin/twitch/callback`;
  const kickRedirectUri = `${config.publicBaseUrl}/admin/kick/callback`;

  /**
   * One-time values linking a "Connect Twitch" click to Twitch's redirect back.
   * In memory: one admin, and a restart only means clicking Connect again.
   */
  const pendingTwitchStates = new Map<string, number>();
  function takeTwitchState(state: string | undefined): boolean {
    for (const [key, expiresAt] of pendingTwitchStates) if (expiresAt < now()) pendingTwitchStates.delete(key);
    if (state === undefined || !pendingTwitchStates.has(state)) return false;
    pendingTwitchStates.delete(state);
    return true;
  }

  /**
   * Kick's sign-in uses PKCE: each Connect click gets a verifier that only this
   * server knows, kept with its state until Kick sends the streamer back.
   */
  const pendingKickStates = new Map<string, { expiresAt: number; codeVerifier: string }>();
  function takeKickVerifier(state: string | undefined): string | undefined {
    for (const [key, pending] of pendingKickStates) if (pending.expiresAt < now()) pendingKickStates.delete(key);
    if (state === undefined) return undefined;
    const pending = pendingKickStates.get(state);
    pendingKickStates.delete(state);
    return pending?.codeVerifier;
  }

  function platformStatus(platform: ConnectablePlatform & HealthPlatform, configured: boolean): PlatformStatus {
    if (!configured) return { state: 'not-configured' };
    const connection = connections.find(platform);
    if (connection === undefined) return { state: 'disconnected' };
    if (connection.status !== 'active') {
      return { state: 'revoked', login: connection.accountLogin, reason: connection.statusReason ?? 'unknown' };
    }
    const problem = subscriptionHealth?.finding(platform)?.problem ?? null;
    return { state: 'connected', login: connection.accountLogin, ...(problem !== null && { problem }) };
  }

  const sessionStore = dependencies.sessionStore ?? createSqliteSessionStore(openDatabase(':memory:'));
  const sessionPolicy = createAdminSessionPolicy(config.adminPassword, dependencies.sessionSecret, now);

  /** Open live dashboards: how to close each, and the session it belongs to. */
  const openStreams = new Map<() => void, string>();
  function closeStreams(belongsToSession: (sessionStoreId: string) => boolean): void {
    for (const [close, sessionStoreId] of openStreams) if (belongsToSession(sessionStoreId)) close();
  }

  app.addHook('onRequest', async (request, reply) => {
    // The site-wide "no-referrer" would make browsers withhold the origin from
    // this site's own forms as well, and the check below needs it.
    reply.header('referrer-policy', 'same-origin');
    if (request.method === 'POST' && !isSameOriginRequest(request, config.publicBaseUrl)) {
      request.log.warn('Refused an admin request from another origin');
      return sendHtml(reply, 403, renderErrorPage('That request was refused', 'Open the admin page and try again from there.'));
    }
  });

  app.register(fastifyCookie);
  app.register(fastifySession, {
    secret: dependencies.sessionSecret,
    cookieName: 'crypto_dono_admin',
    store: sessionStore,
    // Saved, with a fresh expiry, on every admin response: the expiry slides.
    rolling: true,
    // No cookie at all until someone signs in.
    saveUninitialized: false,
    cookie: {
      path: '/admin',
      httpOnly: true,
      sameSite: 'strict',
      // Secure over HTTPS (the tunnel or a proxy), still usable on http://localhost,
      // where the library lowers SameSite to Lax (see the header comment).
      secure: 'auto',
      maxAge: sessionLifetimeMs,
    },
  });

  async function requireAdmin(request: FastifyRequest, reply: FastifyReply) {
    if (sessionPolicy.isValid(request.session.admin)) return;
    // Opened with an earlier password, or too old: gone for good, not just refused.
    if (request.session.isPersisted()) await request.session.destroy();
    return reply.redirect('/admin/login', 303);
  }

  app.get('/admin/login', async (request, reply) => {
    if (sessionPolicy.isValid(request.session.admin)) return reply.redirect('/admin', 303);
    return sendHtml(reply, 200, renderLoginPage());
  });

  app.post(
    '/admin/login',
    // Slows password guessing to a crawl without bothering the one real user.
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = request.body as Record<string, unknown> | undefined;
      const password = typeof body?.password === 'string' ? body.password : '';
      if (!isCorrectAdminPassword(password, config.adminPassword)) {
        request.log.warn('Failed admin sign-in');
        return sendHtml(reply, 401, renderLoginPage({ error: 'That password is not right.' }));
      }
      // A fresh session id on sign-in, so an id planted before login is useless.
      await request.session.regenerate();
      request.session.admin = sessionPolicy.signIn();
      request.log.info('Admin signed in');
      return reply.redirect('/admin', 303);
    },
  );

  app.post('/admin/logout', async (request, reply) => {
    const { sessionStoreId } = request.session;
    await request.session.destroy();
    closeStreams((streamSessionId) => streamSessionId === sessionStoreId);
    return reply.redirect('/admin/login', 303);
  });

  app.post('/admin/logout-everywhere', { preHandler: requireAdmin }, async (request, reply) => {
    sessionStore.destroyAll();
    await request.session.destroy();
    closeStreams(() => true);
    request.log.info('Admin signed out everywhere');
    return reply.redirect('/admin/login', 303);
  });

  app.get<{ Querystring: { before?: string; all?: string; notice?: string } }>(
    '/admin',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const beforeId = Number(request.query.before);
      const showUnpaid = request.query.all === '1';
      const page = donations.listPage({
        paidOnly: !showUnpaid,
        limit: donationsPerPage,
        ...(Number.isSafeInteger(beforeId) && beforeId > 0 && { beforeId }),
      });
      const payments = new Map(page.donations.map(({ id }) => [id, donations.listPayments(id)]));
      const overlayPath = `/overlay/${config.overlayToken}`;
      const notice = request.query.notice === undefined ? undefined : notices[request.query.notice];
      return sendHtml(
        reply,
        200,
        renderAdminDashboard({
          donations: page.donations,
          payments,
          goal: goals?.progress() ?? null,
          nextBeforeId: page.nextBeforeId,
          showUnpaid,
          overlayUrl: `${config.publicBaseUrl}${overlayPath}`,
          boardUrl: `${config.publicBaseUrl}${overlayPath}/board`,
          goalUrl: `${config.publicBaseUrl}${overlayPath}/goal`,
          chatUrl: `${config.publicBaseUrl}${overlayPath}/chat`,
          viewersUrl: `${config.publicBaseUrl}${overlayPath}/viewers`,
          sceneUrls: ['starting-soon?minutes=5', 'brb', 'ending-soon'].map(
            (scene) => `${config.publicBaseUrl}${overlayPath}/scene/${scene}`,
          ),
          testAlertUrl: `${overlayPath}/test`,
          twitch: platformStatus('twitch', twitch !== undefined),
          kick: platformStatus('kick', kick !== undefined),
          waitingEvents: pendingAlerts.waitingEvents(new Date(now())).map((alert) => ({
            id: alert.id,
            text: (alert.headline ?? []).map((part) => part.text).join(''),
          })),
          // Without waiting, an open overlay can still have a queue of its own.
          canSkipUnlistedEvents: config.replay.eventsMs === 0,
          ...(notice !== undefined && { notice }),
        }),
      );
    },
  );

  app.get('/admin/donations.csv', { preHandler: requireAdmin }, async (request, reply) => {
    request.log.info('Donation history exported');
    return reply
      .type('text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="donations-${new Date(now()).toISOString().slice(0, 10)}.csv"`)
      .header('cache-control', 'no-store')
      .send(Readable.from(donationCsv(donations)));
  });

  if (goals !== undefined) {
    /** The one donors pay in now, then any from before it was changed. */
    const goalCurrencies = () => {
      const goal = goals.progress();
      return [...new Set([config.donation.currency, ...goals.donationCurrencies(), ...(goal === null ? [] : [goal.currency])])];
    };

    app.get('/admin/goal', { preHandler: requireAdmin }, async (_request, reply) => {
      const goal = goals.progress();
      const values =
        goal === null
          ? { title: '', target: '', currency: config.donation.currency, startsOn: new Date(now()).toISOString().slice(0, 10) }
          : { ...goal, target: formatMinorUnits(goal.targetMinor, currencyFractionDigits(goal.currency)) };
      return sendHtml(reply, 200, renderGoalPage({ goal, currencies: goalCurrencies(), values }));
    });

    app.post('/admin/goal', { preHandler: requireAdmin }, async (request, reply) => {
      const currencies = goalCurrencies();
      const result = validateGoalForm(request.body, currencies);
      if (!result.ok) {
        const { values, errors } = result;
        return sendHtml(reply, 400, renderGoalPage({ goal: goals.progress(), currencies, values, errors }));
      }
      goals.save(result.goal);
      return reply.redirect('/admin?notice=goal-saved', 303);
    });

    app.post('/admin/goal/remove', { preHandler: requireAdmin }, async (_request, reply) => {
      goals.remove();
      return reply.redirect('/admin?notice=goal-removed', 303);
    });
  }

  if (twitch !== undefined) {
    const twitchDependencies = {
      api: twitch.api,
      connections,
      callbackUrl: twitch.callbackUrl,
      eventSubSecret: twitch.eventSubSecret,
    };

    app.get('/admin/twitch/connect', { preHandler: requireAdmin }, async (_request, reply) => {
      const state = randomBytes(24).toString('base64url');
      pendingTwitchStates.set(state, now() + oauthStateLifetimeMs);
      return reply.redirect(twitch.api.authorizeUrl(twitchRedirectUri, state), 303);
    });

    // No admin session check here: the session cookie is SameSite and is not
    // sent on the redirect back from twitch.tv. The single-use state, which only
    // an admin's Connect click can create, is what proves the request is ours.
    app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
      '/admin/twitch/callback',
      async (request, reply) => {
        if (!takeTwitchState(request.query.state)) return reply.redirect('/admin?notice=twitch-expired', 303);
        if (request.query.error !== undefined || request.query.code === undefined) {
          return reply.redirect('/admin?notice=twitch-denied', 303);
        }
        try {
          const result = await connectTwitch(twitchDependencies, request.query.code, twitchRedirectUri);
          request.log.info({ login: result.login, failedTypes: result.failedTypes }, 'Twitch connected');
          subscriptionHealth?.clear('twitch');
          const notice = result.failedTypes.length === 0 ? 'twitch-connected' : 'twitch-partial';
          return reply.redirect(`/admin?notice=${notice}`, 303);
        } catch (error) {
          request.log.error({ err: error }, 'Connecting Twitch failed');
          return reply.redirect('/admin?notice=twitch-failed', 303);
        }
      },
    );

    app.post('/admin/twitch/disconnect', { preHandler: requireAdmin }, async (request, reply) => {
      try {
        await disconnectTwitch(twitchDependencies);
        return reply.redirect('/admin?notice=twitch-disconnected', 303);
      } catch (error) {
        request.log.error({ err: error }, 'Disconnecting Twitch failed');
        return reply.redirect('/admin?notice=twitch-failed', 303);
      }
    });
  }

  if (kick !== undefined) {
    const kickDependencies = { api: kick.api, connections };

    app.get('/admin/kick/connect', { preHandler: requireAdmin }, async (_request, reply) => {
      const state = randomBytes(24).toString('base64url');
      const pkce = createPkcePair();
      pendingKickStates.set(state, { expiresAt: now() + oauthStateLifetimeMs, codeVerifier: pkce.verifier });
      return reply.redirect(kick.api.authorizeUrl(kickRedirectUri, state, pkce.challenge), 303);
    });

    // No admin session check, as for Twitch: the single-use state is the proof.
    app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
      '/admin/kick/callback',
      async (request, reply) => {
        const codeVerifier = takeKickVerifier(request.query.state);
        if (codeVerifier === undefined) return reply.redirect('/admin?notice=kick-expired', 303);
        if (request.query.error !== undefined || request.query.code === undefined) {
          return reply.redirect('/admin?notice=kick-denied', 303);
        }
        try {
          const result = await connectKick(kickDependencies, request.query.code, kickRedirectUri, codeVerifier);
          request.log.info({ login: result.login, failedEvents: result.failedEvents }, 'Kick connected');
          subscriptionHealth?.clear('kick');
          return reply.redirect(`/admin?notice=${result.failedEvents.length === 0 ? 'kick-connected' : 'kick-partial'}`, 303);
        } catch (error) {
          request.log.error({ err: error }, 'Connecting Kick failed');
          return reply.redirect('/admin?notice=kick-failed', 303);
        }
      },
    );

    app.post('/admin/kick/disconnect', { preHandler: requireAdmin }, async (request, reply) => {
      try {
        await disconnectKick(kickDependencies);
        return reply.redirect('/admin?notice=kick-disconnected', 303);
      } catch (error) {
        request.log.error({ err: error }, 'Disconnecting Kick failed');
        return reply.redirect('/admin?notice=kick-failed', 303);
      }
    });
  }

  registerLiveDashboardRoutes(app, { ...dependencies.dashboard, donations }, {
    requireAdmin,
    isSignedIn: (request) => {
      // Read afresh: the request holds the session as it was when the stream
      // opened, and visits since then may have extended it. The store leaves out
      // one that has run out, and calls back at once.
      let signedIn = false;
      sessionStore.get(request.session.sessionStoreId, (_error, session) => {
        signedIn = sessionPolicy.isValid(session?.admin);
      });
      return signedIn;
    },
    trackStream: (request, close) => {
      openStreams.set(close, request.session.sessionStoreId);
      return () => openStreams.delete(close);
    },
  });

  app.post<{ Params: { id: string } }>(
    '/admin/donations/:id/replay',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const donation = donations.findByPublicId(request.params.id);
      if (donation === undefined) return reply.redirect('/admin?notice=not-found', 303);
      if (donation.alertTriggeredAt === null || !donation.creditedMinor) return reply.redirect('/admin?notice=no-alert', 303);
      // Current filters apply, so a word banned since then is masked in the replay too.
      const presented = presentAlert(donationToAlertSource(donation));
      publishAlert({ ...presented, alert: { ...presented.alert, replay: true } });
      return reply.redirect('/admin?notice=replayed', 303);
    },
  );

  app.post<{ Params: { id: string } }>('/admin/donations/:id/skip', { preHandler: requireAdmin }, async (request, reply) => {
    const donation = donations.findByPublicId(request.params.id);
    if (donation === undefined) return reply.redirect('/admin?notice=not-found', 303);
    // Marked shown so it is not replayed, and dropped from any overlay showing it now.
    donations.markAlertShown(donation.publicId);
    alertHub.skip(donation.publicId);
    return reply.redirect('/admin?notice=skipped', 303);
  });

  app.post<{ Params: { id: string } }>('/admin/events/:id/skip', { preHandler: requireAdmin }, async (request, reply) => {
    pendingAlerts.markShown(request.params.id);
    alertHub.skip(request.params.id);
    return reply.redirect('/admin?notice=event-skipped', 303);
  });

  app.post('/admin/events/skip-all', { preHandler: requireAdmin }, async (_request, reply) => {
    pendingAlerts.dropEvents();
    alertHub.skipWaitingEvents();
    return reply.redirect('/admin?notice=events-skipped', 303);
  });
}
