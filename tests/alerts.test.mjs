import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTypeScript, visit } from './helpers.mjs';

const { humanEvidence } = loadTypeScript('src/stats/signals.ts');
const { alertEmail, visitsToReport } = loadTypeScript('netlify/lib/alerts.ts');

const MINUTE = 60 * 1000;

function person(overrides = {}) {
  return visit({
    automation: { webdriver: false }, language: 'en-US', screen: '1920x1080', viewport: '1280x900',
    engagedMs: 45_000, maxScroll: 80, ...overrides,
  });
}

test('an engaged, non-automated browser that scrolled or clicked is likely human', () => {
  assert.equal(humanEvidence(person()).likely, true);
  const clicked = humanEvidence(person({ maxScroll: 20, clicks: [{ href: 'mailto:x', label: 'Email', section: 'contact', at: 9000 }] }));
  assert.equal(clicked.likely, true);
  assert.match(clicked.reasons.join(' '), /Clicked a link/);
});

test('missing any piece of evidence keeps a visit from counting as human', () => {
  const cases = {
    crawler: { userAgent: 'Googlebot/2.1' },
    'possible bot': { userAgent: '' },
    'pixel only': { js: false },
    'webdriver true': { automation: { webdriver: true } },
    'webdriver unreported': { automation: undefined },
    bounce: { engagedMs: 4000 },
    'no interaction': { maxScroll: 30, clicks: [] },
    'no screen': { screen: '' },
  };
  for (const [name, overrides] of Object.entries(cases)) {
    const result = humanEvidence(person(overrides));
    assert.equal(result.likely, false, name);
    assert.ok(result.reasons.length > 0, name);
  }
});

test('only quiet likely-human visits after the start time are reported, oldest first', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  const visits = [
    person({ id: 'late', start: now - 20 * MINUTE, end: now - 15 * MINUTE }),
    person({ id: 'early', start: now - 60 * MINUTE, end: now - 50 * MINUTE }),
    person({ id: 'still-active', start: now - 5 * MINUTE, end: now - MINUTE }),
    person({ id: 'before-enabled', start: now - 3 * 60 * MINUTE, end: now - 2 * 60 * MINUTE }),
    person({ id: 'bot', start: now - 30 * MINUTE, end: now - 20 * MINUTE, userAgent: 'curl/8.5.0' }),
  ];
  const report = visitsToReport(visits, now, now - 2 * 60 * MINUTE, 10 * MINUTE);
  assert.deepEqual(report.map(({ visit }) => visit.id), ['early', 'late']);
});

test('the email carries the visit stats without inventing missing ones', () => {
  const sample = person({
    id: 'abc-123', ip: '198.51.100.7', start: Date.parse('2026-12-17T03:04:00Z'), end: Date.parse('2026-12-17T03:06:00Z'),
    location: { city: 'Ogden', region: 'Utah', country: 'United States', postalCode: '84401', latitude: 41.2, longitude: -111.9 },
    referrer: 'https://www.linkedin.com/', utm: { source: 'resume' },
    pages: [{ path: '/', title: 'Kevin Bell', at: 0 }],
    clicks: [{ href: 'https://github.com/bell-kevin', label: 'GitHub', section: 'contact', at: 65_000 }],
    request: { fetchSite: 'cross-site', acceptLanguage: 'en-US' },
  });
  const email = alertEmail(sample, humanEvidence(sample), { returning: 'first-observed', returnReason: 'First visit.' }, {
    timeZone: 'America/Denver', dashboardUrl: 'https://stats.example/stats/',
  });
  assert.match(email.subject, /Ogden, Utah, United States/);
  for (const expected of ['198.51.100.7', '84401', '41.2, -111.9', 'linkedin.com', 'source=resume', 'GitHub -> https://github.com/bell-kevin',
    '+1:05', 'Sec-Fetch-Site: cross-site', 'First observed', 'abc-123', 'https://stats.example/stats/', 'MST', '45s']) {
    assert.ok(email.text.includes(expected), expected);
  }
  assert.doesNotMatch(email.text, /undefined|Campaign tags: $/m);
  assert.doesNotMatch(email.subject + email.text, /\u2014/);
});

function scheduler({ env = { RESEND_API_KEY: 'test-key', VISIT_ALERT_TO: 'owner@example.com' }, visits = [], fail = false } = {}) {
  const now = Date.parse('2026-12-17T12:00:00Z');
  const records = new Map();
  const sent = [];
  const store = {
    get: async (key) => records.get(key) ?? null,
    setJSON: async (key, value, condition) => {
      if (condition?.onlyIfNew && records.has(key)) return { modified: false };
      records.set(key, value);
      return { modified: true };
    },
    delete: async (key) => { records.delete(key); },
  };
  const { default: run } = loadTypeScript('netlify/functions/human-alerts.ts', {
    globals: {
      Date: class extends Date { static now() { return now; } },
      Netlify: { env: { get: (name) => env[name] } },
      Intl,
      fetch: async (url, init) => {
        sent.push({ url, init, body: JSON.parse(init.body) });
        return fail ? new Response('nope', { status: 500 }) : new Response('{}', { status: 200 });
      },
    },
    mocks: {
      '@netlify/blobs': { getStore: () => store },
      '../../src/analytics/origin': { STATS_ORIGIN: 'https://stats.example' },
      '../lib/visits': { DAY_MS: 24 * 60 * MINUTE, loadVisits: async () => visits },
    },
  });
  return { run, records, sent, now };
}

test('emails stay off until both settings exist', async () => {
  const app = scheduler({ env: { RESEND_API_KEY: 'test-key' } });
  await app.run();
  assert.equal(app.records.size, 0);
  assert.equal(app.sent.length, 0);
});

test('the first run starts from now, then each likely human visit is emailed once', async () => {
  const visits = [];
  const app = scheduler({ visits });
  await app.run();
  assert.equal(app.records.get('since').since, app.now);
  assert.equal(app.sent.length, 0);

  app.records.set('since', { since: app.now - 60 * MINUTE });
  visits.push(person({ id: 'human', start: app.now - 30 * MINUTE, end: app.now - 20 * MINUTE }));
  visits.push(person({ id: 'bot', start: app.now - 30 * MINUTE, end: app.now - 20 * MINUTE, userAgent: 'curl/8.5.0' }));
  await app.run();
  await app.run();
  assert.equal(app.sent.length, 1);
  const [{ url, init, body }] = app.sent;
  assert.equal(url, 'https://api.resend.com/emails');
  assert.equal(init.headers.Authorization, 'Bearer test-key');
  assert.equal(init.headers['Idempotency-Key'], 'human-visit-human');
  assert.deepEqual(body.to, ['owner@example.com']);
  assert.match(body.text, /https:\/\/stats\.example\/stats\//);
  assert.ok(app.records.has('sent/human'));
});

test('a failed send is retried on the next run', async () => {
  const visits = [];
  const failing = scheduler({ fail: true, visits });
  visits.push(person({ id: 'human', start: failing.now - 30 * MINUTE, end: failing.now - 20 * MINUTE }));
  failing.records.set('since', { since: failing.now - 60 * MINUTE });
  const errors = console.error;
  console.error = () => {};
  try {
    await failing.run();
  } finally {
    console.error = errors;
  }
  assert.equal(failing.sent.length, 1);
  assert.equal(failing.records.has('sent/human'), false);
});
