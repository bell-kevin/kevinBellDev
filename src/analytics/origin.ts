// The statistics run at this Netlify project's own address: the Netlify
// Functions that record visits, and the dashboard at /stats/.
//
// The main website is https://bell-kevin.github.io/, whose repository has a
// plain JavaScript copy of the tracker (visits.js). It reports here.
//
// kevinbell.dev forwards to the main website (see public/_redirects). It stays
// in REMOTE_HOSTS for copies of the old page that are still open or saved.
export const STATS_ORIGIN = 'https://kevinbell-dev.netlify.app';

/** Hosts whose pages report to STATS_ORIGIN instead of to themselves, the main website first. */
export const REMOTE_HOSTS = ['bell-kevin.github.io', 'kevinbell.dev', 'www.kevinbell.dev'];

/** Where this page finds /api/ and /stats/: '' for its own site. */
export function statsOrigin() {
  return STATS_ORIGIN && REMOTE_HOSTS.includes(location.hostname) ? STATS_ORIGIN : '';
}
