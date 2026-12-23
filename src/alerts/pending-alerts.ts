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
  readonly eventLog?: Pick<EventLog, 'listPendingAlerts' | 'markAlertShown'>;
  readonly presentAlert: AlertPresenter;
  readonly presentEvent: EventPresenter;
  /** How old each may be and still show, so a long-closed OBS does not flood the stream. */
  readonly replay: Config['replay'];
}) {
  const { donations, eventLog, presentAlert, presentEvent, replay } = dependencies;

  return {
    /** Oldest first. Built afresh, so today's wording, filters and switches apply. */
    list(now: Date): OverlayAlert[] {
      const since = (ageMs: number) => new Date(now.getTime() - ageMs).toISOString();
      const pending: { at: string; alert: OverlayAlert }[] = [];
      if (replay.donationsMs > 0) {
        for (const donation of donations.listPendingAlerts(since(replay.donationsMs))) {
          pending.push({ at: donation.alertTriggeredAt ?? '', alert: presentAlert(donationToAlertSource(donation)).alert });
        }
      }
      if (replay.eventsMs > 0) {
        for (const event of eventLog?.listPendingAlerts(since(replay.eventsMs)) ?? []) {
          const alert = presentEvent(event, event.alertId);
          if (alert !== null) pending.push({ at: event.receivedAt, alert });
        }
      }
      // Both lists are in order already, and sorting keeps that order for ties.
      return pending.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map(({ alert }) => alert);
    },

    /** Records that an overlay finished showing an alert. Unknown ids, such as test alerts, are ignored. */
    markShown(alertId: string): void {
      donations.markAlertShown(alertId);
      eventLog?.markAlertShown(alertId);
    },
  };
}
