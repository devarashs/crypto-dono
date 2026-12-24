/*
 * Donation goal Browser Source: a title, a bar and the amount raised so far.
 * Plain browser JavaScript with no build step.
 *
 * Polls a small JSON feed. The server adds the total up afresh each time, so a
 * refund moves the bar back. With no goal set, the page is empty.
 */
import { pollJson } from './live-list.js';

const settings = document.body.dataset;
// Relative to the page URL (/overlay/<token>/goal), so the token is never hard-coded.
const dataUrl = new URL(settings.dataUrl, window.location.href);

const element = (name) => document.getElementById(`goal${name}`);

pollJson(dataUrl, Number(settings.refreshMs) || 3_000, ({ goal }) => {
  element('').hidden = goal === null;
  if (goal === null) return;
  const filled = Math.min(goal.percent, 100);
  element('-title').textContent = goal.title;
  element('-percent').textContent = `${goal.percent}%`;
  element('-raised').textContent = goal.raised;
  element('-target').textContent = goal.target;
  element('-fill').style.transform = `scaleX(${filled / 100})`;
  element('-track').setAttribute('aria-valuenow', String(filled));
  element('').classList.toggle('goal--reached', goal.percent >= 100);
});
