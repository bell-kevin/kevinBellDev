import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Github, Lock, LogOut, RefreshCw } from 'lucide-react';
import { REMOTE_HOSTS, STATS_ORIGIN } from '../analytics/origin';
import { OWNER_KEY, type StatsResponse, type Visit } from '../analytics/types';
import ThemeControl from '../ThemeControl';
import { RANGES, breakdowns, hoursOfDay, rangeBounds, summarize, timeline, type AtlasState, type Range } from './aggregate';
import { BarList, ColumnChart } from './charts';
import { formatCompact, formatDuration, visitorKey } from './format';
import type { Atlas } from './geo';
import { visitInsights } from './signals';
import { UsMap } from './usmap';
import { VisitDialog, VisitsList } from './visits';

type State =
  | { status: 'loading' }
  | { status: 'signed-out' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: StatsResponse; demo: boolean };

const SIGN_IN_ERRORS: Record<string, string> = {
  config: 'GitHub sign-in is not set up yet. Add GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET to the site’s environment variables in Netlify, then redeploy.',
  state: 'That sign-in attempt expired or was already used. Please try again.',
  denied: 'GitHub sign-in was cancelled.',
  github: 'GitHub didn’t confirm the sign-in. Please try again.',
  forbidden: 'That GitHub account can’t view these statistics.',
};

const TRAFFIC_FILTERS = [
  { id: 'all', label: 'All visits' },
  { id: 'automated', label: 'High-confidence automation' },
  { id: 'possible', label: 'Possible automation' },
  { id: 'unknown', label: 'No automation signal' },
  { id: 'headless', label: 'Headless signals' },
  { id: 'pixel', label: 'Pixel requests' },
  { id: 'returning', label: 'Return visits' },
] as const;
type TrafficFilter = typeof TRAFFIC_FILTERS[number]['id'];

const MAIN_SITE = `https://${REMOTE_HOSTS[0]}/`;

function initialRange() {
  const id = new URLSearchParams(location.search).get('range');
  return RANGES.find((range) => range.id === id) ?? RANGES[2];
}

async function fetchStats(range: Range): Promise<{ data: StatsResponse; demo: boolean } | 'signed-out'> {
  const { from, to } = rangeBounds(range);
  let response: Response | null = null;
  try {
    response = await fetch(`/api/stats?from=${from}&to=${to}`, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  } catch (error) {
    if (!import.meta.env.DEV) throw error;
  }
  if (response?.status === 401) return 'signed-out';
  if (response?.ok && response.headers.get('content-type')?.includes('application/json')) {
    return { data: (await response.json()) as StatsResponse, demo: false };
  }
  // `vite dev` has no functions; show sample data so the page can be worked on.
  if (import.meta.env.DEV) {
    const { demoStats } = await import('./demo');
    return { data: demoStats(from, to), demo: true };
  }
  throw new Error(
    response?.ok
      ? 'This copy of the site has no statistics service. The dashboard runs where the Netlify Functions do.'
      : `The statistics service answered ${response?.status ?? 'nothing'}.`,
  );
}

let atlasRequest: Promise<Atlas> | undefined;

/** Loads the state and county outlines once the dashboard shows, in their own chunk. */
function useAtlas() {
  const [atlas, setAtlas] = useState<AtlasState>('loading');
  useEffect(() => {
    let current = true;
    atlasRequest ??= import('./geo').then((geo) => geo.loadAtlas()).catch((error: unknown) => {
      atlasRequest = undefined;
      throw error;
    });
    atlasRequest.then(
      (loaded) => current && setAtlas(loaded),
      () => current && setAtlas('error'),
    );
    return () => {
      current = false;
    };
  }, []);
  return atlas;
}

function SignIn({ error }: { error: string | null }) {
  return (
    <main className="sign-in">
      <ThemeControl />
      <div className="card sign-in-card">
        <span className="sign-in-icon"><Lock size={22} aria-hidden="true" /></span>
        <h1>Site statistics</h1>
        <p>Visitor statistics for bell-kevin.github.io and kevinbell.dev are private. Sign in with the GitHub account that owns the site.</p>
        {error && <p className="notice" role="alert">{SIGN_IN_ERRORS[error] ?? 'Sign-in failed. Please try again.'}</p>}
        <a className="button button-primary" href="/api/auth/login"><Github size={18} aria-hidden="true" /> Sign in with GitHub</a>
        <a className="back-link" href={MAIN_SITE}><ArrowLeft size={15} aria-hidden="true" /> Back to {REMOTE_HOSTS[0]}</a>
      </div>
    </main>
  );
}

function StatTile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="stat">
      <dt>{label}</dt>
      <dd>
        <span className="stat-value">{value}</span>
        {note && <span className="stat-note">{note}</span>}
      </dd>
    </div>
  );
}

function Dashboard({ data, demo, range, refreshing, onRange, onRefresh }: {
  data: StatsResponse;
  demo: boolean;
  range: Range;
  refreshing: boolean;
  onRange: (range: Range) => void;
  onRefresh: () => void;
}) {
  const [selected, setSelected] = useState<Visit | null>(null);
  const [trafficFilter, setTrafficFilter] = useState<TrafficFilter>('all');
  const atlas = useAtlas();
  const { visits } = data;
  // Compare visits before applying filters, so filtering never changes whether
  // a browser had already visited earlier in the loaded period.
  const insights = useMemo(() => visitInsights(visits), [visits]);
  const filteredGroups = useMemo(() => Object.fromEntries(TRAFFIC_FILTERS.map(({ id }) => [id, visits.filter((visit) => {
    const insight = insights.get(visit.id)!;
    if (id === 'all') return true;
    if (id === 'pixel') return !visit.js;
    if (id === 'headless') return insight.traffic.headless;
    if (id === 'returning') return insight.returning === 'returning';
    return insight.traffic.kind === id;
  })])) as Record<TrafficFilter, Visit[]>, [visits, insights]);
  const filteredVisits = filteredGroups[trafficFilter];
  const summary = useMemo(() => summarize(filteredVisits, insights), [filteredVisits, insights]);
  const lists = useMemo(() => breakdowns(filteredVisits, atlas, insights), [filteredVisits, atlas, insights]);
  const buckets = useMemo(() => timeline(filteredVisits, range, data.from, data.to), [filteredVisits, range, data.from, data.to]);
  const hours = useMemo(() => hoursOfDay(filteredVisits), [filteredVisits]);
  const visitCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const visit of visits) counts.set(visitorKey(visit), (counts.get(visitorKey(visit)) ?? 0) + 1);
    return counts;
  }, [visits]);
  const related = selected?.visitor ? visits.filter((visit) => visit.visitor === selected.visitor) : [];
  const perUnit = { hour: 'hour', day: 'day', week: 'week' }[range.unit];

  return (
    <>
      <header className="stats-header">
        <div className="stats-container header-row">
          <a className="site-name" href={MAIN_SITE}>Kevin Bell</a>
          <span className="header-title">Site statistics</span>
          <ThemeControl />
          <span className="viewer">@{data.viewer.login}</span>
          <form method="post" action="/api/auth/logout">
            <button type="submit" className="button button-secondary compact sign-out"><LogOut size={16} aria-hidden="true" /> <span>Sign out</span></button>
          </form>
        </div>
      </header>

      <main className={refreshing ? 'stats-container dashboard refreshing' : 'stats-container dashboard'} aria-busy={refreshing}>
        {demo && (
          <p className="notice" role="note">
            Sample data. The Vite dev server doesn’t run Netlify Functions; use <code>netlify dev</code> for real visits.
          </p>
        )}

        <div className="filters">
          <fieldset className="segmented">
            <legend className="sr-only">Period</legend>
            {RANGES.map((option) => (
              <label key={option.id}>
                <input type="radio" name="range" checked={option.id === range.id} onChange={() => onRange(option)} />
                <span>{option.label}</span>
              </label>
            ))}
          </fieldset>
          <button type="button" className="button button-secondary compact" onClick={onRefresh} disabled={refreshing}>
            <RefreshCw size={16} aria-hidden="true" /> Refresh
          </button>
        </div>

        <h1 className="sr-only">Site statistics, {range.label.toLowerCase()}</h1>
        <section className="card traffic-card" aria-labelledby="traffic-heading">
          <div className="card-heading">
            <h2 id="traffic-heading">Traffic signals</h2>
            <span>Counts across this period</span>
          </div>
          <fieldset className="traffic-filters">
            <legend className="sr-only">Filter all statistics by traffic</legend>
            {TRAFFIC_FILTERS.map((option) => (
              <label key={option.id}>
                <input type="radio" name="traffic" checked={option.id === trafficFilter} onChange={() => setTrafficFilter(option.id)} />
                <span>{option.label} <strong>{formatCompact(filteredGroups[option.id].length)}</strong></span>
              </label>
            ))}
          </fieldset>
          <p className="measurement-note">Labels describe observed signals, not a measured bot probability. “No automation signal” may include people or automation. A pixel request can come from a browser without JavaScript or a crawler; it does not prove JavaScript was disabled.</p>
          <p className="filter-status" role="status">Showing {filteredVisits.length} of {visits.length} visits in all summaries, charts, and lists below.</p>
        </section>
        <dl className="stats-row">
          <StatTile label="Visits / requests" value={formatCompact(summary.visits)} note={`${summary.withoutJs} pixel requests`} />
          <StatTile label="Identified browsers" value={formatCompact(summary.visitors)} note={`${summary.unidentifiedVisits} visits without a browser ID`} />
          <StatTile label="Returning browsers" value={formatCompact(summary.returningVisitors)} note="same stored browser ID; not a person count" />
          <StatTile label="Average recorded time" value={summary.measuredVisits ? formatDuration(summary.averageEngagedMs) : '—'} note={`${summary.measuredVisits} JavaScript visits; visible tab time`} />
          <StatTile label="Recorded link clicks" value={summary.measuredVisits ? formatCompact(summary.clicks) : '—'} note="Not measured for pixel requests" />
          <StatTile label="Countries" value={formatCompact(summary.countries)} />
        </dl>

        <section className="card chart-card" aria-labelledby="timeline-heading">
          <div className="card-heading">
            <h2 id="timeline-heading">Visits per {perUnit}</h2>
            <span>{range.unit === 'hour' ? 'today, your time' : `last ${range.label}`}</span>
          </div>
          <ColumnChart label={`Visits per ${perUnit}`} buckets={buckets} />
        </section>

        {range.unit !== 'hour' && (
          <section className="card chart-card" aria-labelledby="hours-heading">
            <div className="card-heading">
              <h2 id="hours-heading">Time of day</h2>
              <span>when visits began, your time</span>
            </div>
            <ColumnChart label="Visits by hour of day" buckets={hours} />
          </section>
        )}

        <UsMap atlas={atlas} visits={filteredVisits} />

        <div className="breakdowns">
          {lists.map((breakdown) => <BarList key={breakdown.id} breakdown={breakdown} />)}
        </div>

        <VisitsList key={`${range.id}-${trafficFilter}`} visits={filteredVisits} visitCounts={visitCounts} insights={insights} onOpen={setSelected} />
        <VisitDialog visit={selected} related={related} insight={selected ? insights.get(selected.id) : undefined} onOpen={setSelected} onClose={() => setSelected(null)} />

        <p className="footnote">
          Your own visits aren’t counted while you’re signed in, or ever from this browser. Visitors who send Global Privacy Control or Do Not Track aren’t counted. Locations are approximate, from each visitor’s IP address. Return visits use a stored browser ID when available; shared IP addresses do not identify a person. Missing or blocked requests and incomplete JavaScript updates can leave gaps in these statistics.
          {STATS_ORIGIN && location.origin === STATS_ORIGIN && (
            <>
              {' '}To stop counting this browser on {REMOTE_HOSTS[0]} too,{' '}
              <a className="text-button" href={`${MAIN_SITE}?stats-owner=1`}>open {REMOTE_HOSTS[0]} from this link</a> once.
            </>
          )}
        </p>
      </main>
    </>
  );
}

export default function StatsApp() {
  const [range, setRange] = useState(initialRange);
  const [state, setState] = useState<State>({ status: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const [signInError] = useState(() => new URLSearchParams(location.search).get('error'));

  const load = useCallback(async (next: Range) => {
    setRefreshing(true);
    try {
      const result = await fetchStats(next);
      if (result === 'signed-out') {
        setState({ status: 'signed-out' });
      } else {
        setState({ status: 'ready', ...result });
        try {
          localStorage.setItem(OWNER_KEY, '1');
        } catch {
          // The session cookie still keeps the owner's visits out while signed in.
        }
      }
    } catch (error) {
      setState({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    load(range);
    const url = new URL(location.href);
    url.searchParams.delete('error');
    url.searchParams.set('range', range.id);
    history.replaceState(null, '', url);
  }, [range, load]);

  if (state.status === 'loading') return <main className="loading" aria-busy="true"><p>Loading statistics…</p></main>;
  if (state.status === 'signed-out') return <SignIn error={signInError} />;
  if (state.status === 'error') {
    return (
      <main className="sign-in">
        <ThemeControl />
        <div className="card sign-in-card">
          <h1>Statistics are unavailable</h1>
          <p role="alert">{state.message}</p>
          <button type="button" className="button button-primary" onClick={() => load(range)}>Try again</button>
        </div>
      </main>
    );
  }
  return (
    <Dashboard
      data={state.data}
      demo={state.demo}
      range={range}
      refreshing={refreshing}
      onRange={setRange}
      onRefresh={() => load(range)}
    />
  );
}
