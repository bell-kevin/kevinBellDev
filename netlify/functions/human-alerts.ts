import type { Config } from '@netlify/functions';
import { getStore } from '@netlify/blobs';
import { STATS_ORIGIN } from '../../src/analytics/origin';
import { visitInsights } from '../../src/stats/signals';
import { alertEmail, DEFAULT_FROM, DEFAULT_QUIET_MS, DEFAULT_TIME_ZONE, sendEmail, visitsToReport, type AlertSettings } from '../lib/alerts';
import { DAY_MS, loadVisits } from '../lib/visits';

// Emails the owner about each visit that is likely a person (issue #79), once
// the visit has gone quiet so the email has its full time, scrolling, and
// clicks. Does nothing until RESEND_API_KEY and VISIT_ALERT_TO are set.
//
// The `visit-alerts` Blobs store remembers what was sent:
//   since          when alerts were first enabled; older visits are skipped
//   sent/<visit>   one entry per emailed visit, so each is sent once

export const config: Config = {
  schedule: '*/5 * * * *',
};

/** How far back to look; a visit can keep reporting for up to a day and a half. */
const LOOKBACK_MS = 2 * DAY_MS;
/** A cap per run, so a sudden burst can't flood the inbox. */
const MAX_PER_RUN = 10;

function settings(): AlertSettings | null {
  const apiKey = Netlify.env.get('RESEND_API_KEY');
  const to = Netlify.env.get('VISIT_ALERT_TO');
  if (!apiKey || !to) return null;
  // The dashboard runs where STATS_ORIGIN says, or on this site once that is ''.
  const site = STATS_ORIGIN || Netlify.env.get('URL') || '';
  return {
    apiKey,
    to,
    from: Netlify.env.get('VISIT_ALERT_FROM') || DEFAULT_FROM,
    timeZone: Netlify.env.get('VISIT_ALERT_TIME_ZONE') || DEFAULT_TIME_ZONE,
    dashboardUrl: `${site}/stats/`,
  };
}

function quietMs() {
  const minutes = Number(Netlify.env.get('VISIT_ALERT_QUIET_MINUTES'));
  return Number.isFinite(minutes) && minutes >= 0 ? minutes * 60 * 1000 : DEFAULT_QUIET_MS;
}

export default async () => {
  const alerts = settings();
  if (!alerts) {
    console.log('Human visit emails are off: set RESEND_API_KEY and VISIT_ALERT_TO to turn them on.');
    return;
  }

  const now = Date.now();
  const store = getStore({ name: 'visit-alerts', consistency: 'strong' });
  const state = await store.get('since', { type: 'json' }) as { since?: number } | null;
  if (typeof state?.since !== 'number') {
    // First run with email set up: start from now rather than mailing the past.
    await store.setJSON('since', { since: now }, { onlyIfNew: true });
    return;
  }

  const visits = await loadVisits(Math.max(state.since, now - LOOKBACK_MS), now + 1, now);
  const insights = visitInsights(visits);
  let sent = 0;
  for (const { visit, evidence } of visitsToReport(visits, now, state.since, quietMs())) {
    if (sent >= MAX_PER_RUN) break;
    const key = `sent/${visit.id}`;
    // Claim the visit first so overlapping runs can't both send it.
    const claim = await store.setJSON(key, { at: now }, { onlyIfNew: true });
    if (!claim.modified) continue;
    try {
      await sendEmail(alerts, alertEmail(visit, evidence, insights.get(visit.id), alerts), `human-visit-${visit.id}`);
      sent++;
    } catch (error) {
      // Let the next run try again.
      await store.delete(key);
      console.error(`Could not email about visit ${visit.id}:`, error);
      break;
    }
  }
};
