/**
 * The alerts no overlay has shown yet, whatever their kind: donations, sounds and
 * platform events. They are kept with the donation or event they belong to, in the
 * database, so they outlast a closed OBS as well as a restart of this service.
 */
import type { Config } from '../config.ts';
import type { DonationRepository } from '../donations/donation-repository.ts';
import type { EventLog } from '../events/event-log.ts';
import type { EventPresenter } from '../events/event-presenter.ts';
import type { OverlayAlert } from './alert-hub.ts';
import { donationToAlertSource, type AlertPresenter } from './alert-presenter.ts';

export type PendingAlerts = ReturnType<typeof createPendingAlerts>;

export function createPendingAlerts(dependencies: {
  readonly donations: Pick<DonationRepository, 'listPendingAlerts' | 'markAlertShown'>;
  readonly eventLog?: Pick<EventLog, 'listPendingAlerts' | 'markAlertShown' | 'markAllAlertsShown'>;
  readonly presentAlert: AlertPresenter;
  readonly presentEvent: EventPresenter;
  /** How old each may be and still show, so a long-closed OBS does not flood the stream. */
  readonly replay: Config['replay'];
}) {
  const { donations, eventLog, presentAlert, presentEvent, replay } = dependencies;

  // Alerts are built afresh, so today's wording, filters and switches apply.
  function waitingDonations(now: Date): OverlayAlert[] {
    if (replay.donationsMs === 0) return [];
    const since = new Date(now.getTime() - replay.donationsMs).toISOString();
    return donations.listPendingAlerts(since).map((donation) => presentAlert(donationToAlertSource(donation)).alert);
  }

  /** Platform events still to be shown, oldest first. */
  function waitingEvents(now: Date): OverlayAlert[] {
    if (replay.eventsMs === 0 || eventLog === undefined) return [];
    const since = new Date(now.getTime() - replay.eventsMs).toISOString();
    return eventLog.listPendingAlerts(since).flatMap((event) => presentEvent(event, event.alertId) ?? []);
  }

  return {
    waitingEvents,

    /**
     * Donations first, then events, each oldest first: someone paid to be seen, and
     * a raid can bring hundreds of events. The overlay keeps to the same order for
     * alerts that arrive later.
     */
    list: (now: Date): OverlayAlert[] => [...waitingDonations(now), ...waitingEvents(now)],

    /** Records that an overlay finished showing an alert. Unknown ids, such as test alerts, are ignored. */
    markShown(alertId: string): void {
      donations.markAlertShown(alertId);
      eventLog?.markAlertShown(alertId);
    },

    /** Gives up on every waiting event. Donations keep waiting. */
    dropEvents(): void {
      eventLog?.markAllAlertsShown();
    },
  };
}
