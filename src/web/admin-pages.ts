/**
 * Admin pages: login, and the donation history with alert controls.
 * Server-rendered forms with no client JavaScript, like the public pages.
 */
import type { Donation } from '../donations/donation-repository.ts';
import { goalPercent, goalTitleMaxLength, type GoalFormErrors, type GoalFormValues, type GoalProgress } from '../donations/goal.ts';
import type { Payment } from '../donations/payment-ledger.ts';
import { reachesAlertThreshold } from '../donations/payment-status.ts';
import { formatMoneyForDisplay } from '../money.ts';
import { html, type SafeHtml } from './html.ts';
import { errorAttributes, layout, panel, renderField } from './pages.ts';

export function renderLoginPage(model: { error?: string } = {}): SafeHtml {
  return layout(
    'Admin sign in',
    panel(html`
      <h1 class="panel__heading">Admin</h1>
      <p class="muted">Sign in with the ADMIN_PASSWORD from your .env file.</p>
      <form class="form" method="post" action="/admin/login" novalidate>
        ${renderField({
          id: 'password',
          label: 'Password',
          error: model.error,
          control: html`<input class="input" id="password" name="password" type="password" autocomplete="current-password" required
            ${model.error !== undefined && html`aria-invalid="true" aria-describedby="password-error"`}>`,
        })}
        <button class="button" type="submit">Sign in</button>
      </form>
    `),
  );
}

export type GoalPageModel = {
  /** The goal now on the overlay, or `null`. */
  readonly goal: GoalProgress | null;
  readonly currencies: readonly string[];
  readonly values: GoalFormValues;
  readonly errors?: GoalFormErrors;
};

export function renderGoalPage(model: GoalPageModel): SafeHtml {
  const { goal, values } = model;
  const errors = model.errors ?? {};
  return layout(
    'Donation goal',
    panel(html`
      <h1 class="panel__heading">Donation goal</h1>
      <p class="muted">${goal === null ? 'No goal is set.' : describeGoal(goal)}</p>
      <form class="form" method="post" action="/admin/goal" novalidate>
        ${renderField({
          id: 'title',
          label: 'Title',
          error: errors.title,
          hint: `Shown on stream. Up to ${goalTitleMaxLength} characters.`,
          control: html`<input class="input" id="title" name="title" value="${values.title}"${errorAttributes('title', errors.title)}>`,
        })}
        ${renderField({
          id: 'target',
          label: 'Amount to reach',
          error: errors.target,
          control: html`<input class="input" id="target" name="target" inputmode="decimal" autocomplete="off" value="${values.target}"${errorAttributes('target', errors.target)}>`,
        })}
        ${renderField({
          id: 'currency',
          label: 'Currency',
          error: errors.currency,
          hint: 'Only donations in this currency count.',
          control: html`<select class="input" id="currency" name="currency"${errorAttributes('currency', errors.currency)}>
            ${model.currencies.map(
              (currency) => html`<option value="${currency}"${currency === values.currency && html` selected`}>${currency.toUpperCase()}</option>`,
            )}
          </select>`,
        })}
        ${renderField({
          id: 'startsOn',
          label: 'Start date',
          error: errors.startsOn,
          hint: 'Donations paid on or after this day count. Days begin at midnight UTC.',
          control: html`<input class="input" id="startsOn" name="startsOn" type="date" value="${values.startsOn}"${errorAttributes('startsOn', errors.startsOn)}>`,
        })}
        <button class="button" type="submit">Save goal</button>
      </form>
      ${goal !== null &&
      html`<form method="post" action="/admin/goal/remove">
        <p class="panel__footer"><button class="button button--ghost button--small" type="submit">Remove goal</button></p>
      </form>`}
      <p class="panel__footer"><a class="link" href="/admin">Back to donations</a></p>
    `),
  );
}

function describeGoal(goal: GoalProgress): string {
  const money = (minorUnits: number) => formatMoneyForDisplay(minorUnits, goal.currency);
  return `${goal.title}: ${money(goal.raisedMinor)} of ${money(goal.targetMinor)} (${goalPercent(goal)}%) since ${goal.startsOn}.`;
}

export type AdminDashboardModel = {
  readonly donations: readonly Donation[];
  /** By donation id. */
  readonly payments: ReadonlyMap<number, readonly Payment[]>;
  /** Cursor for the next page, or `null` on the last page. */
  readonly nextBeforeId: number | null;
  readonly showUnpaid: boolean;
  /** The donation goal, or `null` when none is set. */
  readonly goal: GoalProgress | null;
  readonly overlayUrl: string;
  /** OBS Browser Source for the on-stream table of biggest donations. */
  readonly boardUrl: string;
  /** OBS Browser Source for the donation goal. */
  readonly goalUrl: string;
  /** OBS Browser Sources for on-stream chat and the viewer count. */
  readonly chatUrl: string;
  readonly viewersUrl: string;
  /** OBS Browser Sources for the Starting Soon, Be Right Back and Ending Soon scenes. */
  readonly sceneUrls: readonly string[];
  readonly testAlertUrl: string;
  readonly twitch: PlatformStatus;
  readonly kick: PlatformStatus;
  /** Follows, subs, ... that no overlay has shown yet, oldest first. */
  readonly waitingEvents: readonly WaitingEvent[];
  /** Offers "Skip all" even with none listed. */
  readonly canSkipUnlistedEvents: boolean;
  readonly notice?: string;
};

export type WaitingEvent = { readonly id: string; readonly text: string };

/** A raid can leave hundreds; the rest are counted. */
const listedWaitingEvents = 10;

function renderWaitingEvents(events: readonly WaitingEvent[], canSkipUnlisted: boolean): SafeHtml {
  const unlisted = events.length - listedWaitingEvents;
  return html`<section class="admin-platform" aria-label="Waiting events">
        <h2 class="panel__title">Waiting events</h2>
        ${events.length === 0
          ? html`<p class="muted">No events are waiting.</p>`
          : html`<p class="muted">Not shown on stream yet. New donations go before these.</p>`}
        ${events.slice(0, listedWaitingEvents).map(
          (event) => html`<form method="post" action="/admin/events/${encodeURIComponent(event.id)}/skip">
          ${event.text} <button class="button button--ghost button--small" type="submit">Skip</button>
        </form>`,
        )}
        ${unlisted > 0 && html`<p class="muted">and ${unlisted} more</p>`}
        ${(events.length > 0 || canSkipUnlisted) &&
        html`<form method="post" action="/admin/events/skip-all">
          <button class="button button--ghost button--small" type="submit">Skip all waiting events</button>
        </form>`}
      </section>`;
}

export type PlatformStatus =
  | { readonly state: 'not-configured' }
  | { readonly state: 'disconnected' }
  /** `problem`: what the last daily check found missing; alerts still flow for the rest. */
  | { readonly state: 'connected'; readonly login: string; readonly problem?: string }
  | { readonly state: 'revoked'; readonly login: string; readonly reason: string };

type PlatformSection = {
  /** Shown to the streamer, e.g. "Twitch". */
  readonly name: string;
  /** The admin path segment, e.g. "twitch" for /admin/twitch/connect. */
  readonly path: string;
  /** The .env prefix of its credentials, e.g. "TWITCH". */
  readonly variablePrefix: string;
  /** What it alerts, for the not-configured hint. */
  readonly events: string;
};

const platformSections = {
  twitch: { name: 'Twitch', path: 'twitch', variablePrefix: 'TWITCH', events: 'follows, subs, bits and raids' },
  kick: { name: 'Kick', path: 'kick', variablePrefix: 'KICK', events: 'follows, subs and Kicks' },
} as const satisfies Record<string, PlatformSection>;

/** A platform's section of the dashboard: its status, and the one action that makes sense. */
function renderPlatformStatus(platform: PlatformSection, status: PlatformStatus): SafeHtml {
  switch (status.state) {
    case 'not-configured':
      return html`<p class="muted">Set ${platform.variablePrefix}_CLIENT_ID and ${platform.variablePrefix}_CLIENT_SECRET in .env to show ${platform.events}.</p>`;
    case 'disconnected':
      return html`<p class="muted">Not connected.</p>
        <p><a class="button button--small" href="/admin/${platform.path}/connect">Connect ${platform.name}</a></p>`;
    case 'connected':
      return html`<p>Connected as <strong>${status.login}</strong>.</p>
        ${status.problem !== undefined &&
        html`<p class="field__error">The daily check found some ${platform.name} alerts are no longer set up
            (${status.problem}). Reconnect to fix it.</p>
          <p><a class="button button--small" href="/admin/${platform.path}/connect">Reconnect ${platform.name}</a></p>`}
        <form method="post" action="/admin/${platform.path}/disconnect">
          <button class="button button--ghost button--small" type="submit">Disconnect</button>
        </form>`;
    case 'revoked':
      return html`<p class="field__error">${platform.name} stopped sending events for ${status.login} (${status.reason}).</p>
        <p><a class="button button--small" href="/admin/${platform.path}/connect">Reconnect ${platform.name}</a></p>`;
  }
}

export function renderAdminDashboard(model: AdminDashboardModel): SafeHtml {
  const filterQuery = model.showUnpaid ? '&all=1' : '';
  return layout(
    'Donations',
    panel(html`
      <div class="admin-header">
        <h1 class="panel__heading">Donations</h1>
        <a class="button button--small" href="/admin/live">Open live dashboard</a>
        <form method="post" action="/admin/logout">
          <button class="button button--ghost button--small" type="submit">Sign out</button>
        </form>
        <form method="post" action="/admin/logout-everywhere">
          <button class="button button--ghost button--small" type="submit">Sign out everywhere</button>
        </form>
      </div>
      ${model.notice !== undefined && html`<p class="notice" role="status">${model.notice}</p>`}
      <dl class="admin-links">
        <dt>OBS alerts</dt>
        <dd><code>${model.overlayUrl}</code></dd>
        <dt>OBS top-donations table</dt>
        <dd><code>${model.boardUrl}</code></dd>
        <dt>OBS donation goal</dt>
        <dd><code>${model.goalUrl}</code></dd>
        <dt>OBS chat</dt>
        <dd><code>${model.chatUrl}</code></dd>
        <dt>OBS viewer count</dt>
        <dd><code>${model.viewersUrl}</code></dd>
        <dt>OBS scenes</dt>
        <dd>${model.sceneUrls.map((url) => html`<code>${url}</code><br>`)}</dd>
        <dt>Test alert</dt>
        <dd><a class="link" href="${model.testAlertUrl}">Open the test-alert page</a></dd>
      </dl>
      <p class="footnote">These links contain your overlay token. Keep them off stream.</p>
      <section class="admin-platform" aria-label="Donation goal">
        <h2 class="panel__title">Donation goal</h2>
        <p class="muted">${model.goal === null ? 'No goal is set.' : describeGoal(model.goal)}</p>
        <p><a class="button button--small" href="/admin/goal">${model.goal === null ? 'Set a goal' : 'Change goal'}</a></p>
      </section>
      <section class="admin-platform" aria-label="Twitch">
        <h2 class="panel__title">Twitch alerts</h2>
        ${renderPlatformStatus(platformSections.twitch, model.twitch)}
      </section>
      <section class="admin-platform" aria-label="Kick">
        <h2 class="panel__title">Kick alerts</h2>
        ${renderPlatformStatus(platformSections.kick, model.kick)}
      </section>
      ${renderWaitingEvents(model.waitingEvents, model.canSkipUnlistedEvents)}
      <nav class="tabs" aria-label="Filter donations">
        ${model.showUnpaid
          ? html`<a class="tabs__tab" href="/admin">Paid only</a><span class="tabs__tab tabs__tab--current" aria-current="page">All, including unpaid</span>`
          : html`<span class="tabs__tab tabs__tab--current" aria-current="page">Paid only</span><a class="tabs__tab" href="/admin?all=1">All, including unpaid</a>`}
      </nav>
      <p><a class="link" href="/admin/donations.csv">Download every donation as a CSV file</a></p>
      ${model.donations.length === 0
        ? html`<p class="empty-state">${model.showUnpaid ? 'No donations yet.' : 'No paid donations yet. Unpaid checkouts are under "All".'}</p>`
        : html`<ul class="donation-list">${model.donations.map((donation) => renderDonationItem(donation, model.payments.get(donation.id) ?? []))}</ul>`}
      ${model.nextBeforeId !== null &&
      html`<p class="pagination"><a class="link" href="/admin?before=${model.nextBeforeId}${filterQuery}">Older donations</a></p>`}
    `),
    { wide: true },
  );
}

function renderDonationItem(donation: Donation, payments: readonly Payment[]): SafeHtml {
  const alertState =
    donation.alertTriggeredAt === null
      ? 'No alert'
      : donation.recovery === 'credited'
        ? 'Found by a status check, too late to alert'
        : `${donation.recovery === 'alerted' ? 'Found by a status check · ' : ''}${donation.alertShownAt === null ? 'Alert pending' : 'Alert shown'}`;
  return html`<li class="donation-item">
    <div class="donation-item__header">
      <strong class="donation-item__name">${donation.donorName}</strong>
      <span class="amount">${formatMoneyForDisplay(donation.creditedMinor || donation.amountMinor, donation.currency)}</span>
    </div>
    ${donation.message !== '' && html`<p class="donation-item__message">${donation.message}</p>`}
    <p class="donation-item__meta">
      <time datetime="${donation.createdAt}">${formatTimestamp(donation.createdAt)}</time>
      · ${describeStatus(donation)}${describeShortfall(donation)}${donation.payCurrency !== null && html` · ${donation.payCurrency.toUpperCase()}`}
      · ${alertState}${!donation.showOnLeaderboard && html` · Hidden from leaderboard`}${donation.sound !== null &&
      html` · Sound: ${donation.sound.name}`}
    </p>
    ${(payments.length > 1 || payments.some(isRepeatDeposit)) && payments.map(renderPayment)}
    ${payments.some(isRepeatDeposit) &&
    html`<p class="donation-item__meta">A repeat deposit is money sent again to an earlier payment's address, and it is yours.
      This service cannot credit it, so it stays off the boards. To thank the donor on stream, send an alert from the
      test-alert page.</p>`}
    ${donation.alertTriggeredAt !== null &&
    donation.creditedMinor !== null &&
    donation.creditedMinor > 0 &&
    html`<div class="donation-item__actions">
      <form method="post" action="/admin/donations/${donation.publicId}/replay">
        <button class="button button--ghost button--small" type="submit">Replay alert</button>
      </form>
      ${donation.alertShownAt === null &&
      html`<form method="post" action="/admin/donations/${donation.publicId}/skip">
        <button class="button button--ghost button--small" type="submit">Skip alert</button>
      </form>`}
    </div>`}
  </li>`;
}

function isRepeatDeposit(payment: Payment): boolean {
  return payment.parentPaymentId !== null;
}

/** Shown when there are several, so the streamer can match them with NOWPayments' history. */
function renderPayment(payment: Payment): SafeHtml {
  const coin = payment.payCurrency?.toUpperCase() ?? '';
  return html`<p class="donation-item__meta">
      ${isRepeatDeposit(payment) ? 'Repeat deposit, not credited: payment' : 'Payment'}
      ${payment.paymentId} · ${statusLabels[payment.status]}${payment.actuallyPaid !== null &&
      html` · ${payment.actuallyPaid} ${coin} received`}
    </p>`;
}

const statusLabels: Readonly<Record<Donation['status'], string>> = {
  created: 'Checkout not started',
  waiting: 'Waiting for payment',
  confirming: 'Confirming',
  confirmed: 'Confirmed',
  sending: 'Paid, settling',
  partially_paid: 'Partially paid',
  finished: 'Paid',
  failed: 'Failed',
  refunded: 'Refunded',
  expired: 'Expired',
};

function describeStatus(donation: Donation): string {
  return statusLabels[donation.status];
}

/** Says so when the amount shown is not what was asked for, or was never confirmed. */
function describeShortfall(donation: Donation): string {
  if (!donation.creditedMinor) return reachesAlertThreshold(donation.status, 'confirmed') ? ' · Received amount not reported' : '';
  if (donation.creditedMinor === donation.amountMinor) return '';
  return ` · Asked for ${formatMoneyForDisplay(donation.amountMinor, donation.currency)}`;
}

/** UTC, because the server cannot know the viewer's time zone without client script. */
function formatTimestamp(isoTimestamp: string): string {
  return `${isoTimestamp.slice(0, 16).replace('T', ' ')} UTC`;
}
