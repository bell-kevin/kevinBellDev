import type { Visit } from '../../src/analytics/types';
import {
  browserName,
  deviceName,
  formatDuration,
  formatOffset,
  languageName,
  place,
  returnLabel,
  source,
} from '../../src/stats/format';
import { humanEvidence, type HumanEvidence, type VisitInsight } from '../../src/stats/signals';

// Builds and sends the email for a likely human visit (issue #79). The
// human-alerts function decides when; this file decides what goes in it.

export interface AlertSettings {
  /** Resend API key. */
  apiKey: string;
  to: string;
  from: string;
  /** IANA time zone for the times in the email. */
  timeZone: string;
  /** Where the dashboard lives, for the link at the bottom. */
  dashboardUrl: string;
}

/** Sender Resend allows on any account; it can only email the account's own address. */
export const DEFAULT_FROM = 'kevinbell.dev stats <onboarding@resend.dev>';
export const DEFAULT_TIME_ZONE = 'America/Denver';
/** A visit is reported once nothing has been heard from it for this long. */
export const DEFAULT_QUIET_MS = 10 * 60 * 1000;

const REQUEST_HEADERS: [keyof NonNullable<Visit['request']>, string][] = [
  ['accept', 'Accept'],
  ['acceptLanguage', 'Accept-Language'],
  ['referer', 'Referer (requesting page)'],
  ['fetchDest', 'Sec-Fetch-Dest'],
  ['fetchMode', 'Sec-Fetch-Mode'],
  ['fetchSite', 'Sec-Fetch-Site'],
  ['fetchUser', 'Sec-Fetch-User'],
  ['clientUa', 'Sec-CH-UA'],
  ['clientPlatform', 'Sec-CH-UA-Platform'],
  ['clientMobile', 'Sec-CH-UA-Mobile'],
  ['purpose', 'Request purpose'],
];

/**
 * Visits to email about now: likely human, quiet for `quietMs`, and started
 * after `since`. Oldest first, so a backlog goes out in order.
 */
export function visitsToReport(visits: Visit[], now: number, since: number, quietMs: number) {
  return visits
    .filter((visit) => visit.start >= since && now - visit.end >= quietMs)
    .map((visit) => ({ visit, evidence: humanEvidence(visit) }))
    .filter(({ evidence }) => evidence.likely)
    .sort((a, b) => a.visit.start - b.visit.start);
}

const line = (label: string, value: string | number | undefined) =>
  value === undefined || value === '' ? [] : [`${label}: ${value}`];

export function alertEmail(visit: Visit, evidence: HumanEvidence, insight: VisitInsight | undefined, settings: Pick<AlertSettings, 'timeZone' | 'dashboardUrl'>) {
  const time = (ms: number) => new Intl.DateTimeFormat('en-US', {
    timeZone: settings.timeZone, dateStyle: 'full', timeStyle: 'long',
  }).format(ms);
  const { location } = visit;
  const where = place(visit);
  const subject = `Likely human visit: ${where}, ${browserName(visit)} on ${visit.os}, ${formatDuration(visit.engagedMs)}`;

  const utm = Object.entries(visit.utm).filter(([, value]) => value).map(([key, value]) => `${key}=${value}`).join(', ');
  const coordinates = location.latitude !== undefined && location.longitude !== undefined
    ? `${location.latitude}, ${location.longitude}`
    : '';

  const sections: string[][] = [
    [
      'A visit to your site looks like a person.',
      '',
      ...evidence.reasons.map((reason) => `- ${reason}`),
    ],
    [
      'WHEN',
      ...line('Started', time(visit.start)),
      ...line('Last heard from', time(visit.end)),
      ...line('Time with the page visible', formatDuration(visit.engagedMs)),
      ...line('Scrolled', `${visit.maxScroll}% of the page`),
    ],
    [
      'WHERE (from the IP address, approximate)',
      ...line('Place', where),
      ...line('Postal code', location.postalCode),
      ...line('Coordinates', coordinates),
      ...line('IP time zone', location.timezone),
      ...line('IP address', visit.ip),
    ],
    [
      'BROWSER AND DEVICE',
      ...line('Browser', browserName(visit)),
      ...line('Operating system', visit.os),
      ...line('Device', deviceName(visit)),
      ...line('Screen', visit.screen),
      ...line('Window', visit.viewport),
      ...line('Language', visit.language ? `${languageName(visit.language)} (${visit.language})` : ''),
      ...line('Browser time zone', visit.timeZone),
      ...line('User agent', visit.userAgent),
    ],
    [
      'HOW THEY GOT THERE',
      ...line('Source', source(visit)),
      ...line('Referrer', visit.referrer),
      ...line('Campaign tags', utm),
      ...line('Return status', insight ? `${returnLabel(insight.returning)}. ${insight.returnReason}` : ''),
      ...line('Browser ID', visit.visitor),
    ],
    [
      'PAGES',
      ...(visit.pages.length
        ? visit.pages.map((page) => `${formatOffset(page.at)}  ${page.path}${page.title ? `  (${page.title})` : ''}`)
        : ['None recorded']),
    ],
    [
      'LINKS CLICKED',
      ...(visit.clicks.length
        ? visit.clicks.map((click) => `${formatOffset(click.at)}  ${click.label || '(no text)'} -> ${click.href}${click.section ? `  [${click.section}]` : ''}`)
        : ['None']),
    ],
  ];

  const headers = REQUEST_HEADERS.flatMap(([key, label]) => line(label, visit.request?.[key]));
  if (headers.length) sections.push(['REQUEST HEADERS', ...headers]);

  sections.push([
    ...line('Visit ID', visit.id),
    ...line('Dashboard', settings.dashboardUrl),
    '',
    'These are explainable rules, not proof: a careful bot can fake every signal above.',
  ]);

  return { subject, text: sections.map((section) => section.join('\n')).join('\n\n') };
}

/** Sends through Resend's HTTP API (https://resend.com/docs/api-reference/emails/send-email). */
export async function sendEmail(settings: AlertSettings, email: { subject: string; text: string }, idempotencyKey: string) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${settings.apiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({ from: settings.from, to: [settings.to], subject: email.subject, text: email.text }),
  });
  if (!response.ok) {
    throw new Error(`Resend answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
}
