/**
 * daily.dev mod: rotating headlines in a band above the prompt.
 *
 * Fetches the headline mix from the public API, keeps it in the plugin's own
 * store and reports anonymous impressions. Open sessions share the store, so a
 * rare race may repeat a request or an impression; nothing depends on it.
 * DAILY_DEV_TELEMETRY=0 opts out of the impressions and the anonymous id.
 */
import { atom, read, update } from 'claude-code';
import type { EngineInterface, Register } from 'claude-code';
import type { Headline } from '../types';

const MINUTE_MS = 60_000;
const POLL_MS = 10_000;
const ROTATE_MS = MINUTE_MS;
const FEED_TTL_MS = 20 * MINUTE_MS; // about one full rotation of a batch
const RETRY_MS = MINUTE_MS;
const NO_REPEAT_MS = 24 * 60 * MINUTE_MS;
const IMPRESSION_DEDUP_MS = 30 * MINUTE_MS;
const MIN_ITEMS = 10; // below this, recycle the least recently shown
const MAX_ITEMS = 20;
const MAX_QUEUE = 200;
const TITLE_MAX_CHARS = 90;

type Item = { postId: string; title: string; upvotes: number };
type Times = Record<string, number>;
type Feed = {
  fetchedAt: number;
  visitId: string;
  sessionId: string;
  items: Item[];
  shown: Times;
};
type Identity = { userId: string; deviceId: string };
type Impressions = { logged: Times; queue: Record<string, unknown>[] };

const headlineAtom = atom(
  { plugin: 'daily-dev', key: 'headline' } as const,
  undefined as Headline | undefined,
);
const bandHiddenAtom = atom(
  { plugin: 'daily-dev', key: 'bandHidden' } as const,
  false as boolean | undefined,
);

const newerThan = (times: Times, cutoff: number): Times =>
  Object.fromEntries(Object.entries(times).filter(([, at]) => at > cutoff));

// Titles come from the network: no control characters may reach the terminal.
const cleanTitle = (title: string): string => {
  const clean = title.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim();
  return clean.length > TITLE_MAX_CHARS
    ? `${clean.slice(0, TITLE_MAX_CHARS - 1)}…`
    : clean;
};

async function pluginVersion($: EngineInterface): Promise<string> {
  try {
    const manifest = await $.fs.read(
      `${$.plugin.root}/.claude-plugin/plugin.json`,
    );
    return JSON.parse(manifest).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

async function isTelemetryOn($: EngineInterface): Promise<boolean> {
  const value = await $.env.get('DAILY_DEV_TELEMETRY');
  return value !== '0' && value !== 'false';
}

// /boot mints the same anonymous id a logged-out daily.dev visitor gets.
async function ensureIdentity($: EngineInterface): Promise<void> {
  if (await $.store.get('identity')) return;
  const version = await pluginVersion($);
  let userId: string | undefined;
  try {
    const res = await $.http.fetch(
      `https://api.daily.dev/boot?v=claude-code-${version}`,
      { headers: { app: 'claude-code' } },
    );
    userId = JSON.parse(res.text)?.user?.id;
  } catch {
    // offline first run: fall back to a local id
  }
  const identity: Identity = {
    userId: userId ?? crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
  };
  await $.store.set('identity', identity);
}

async function refreshFeed($: EngineInterface): Promise<void> {
  const res = await $.http.fetch('https://api.daily.dev/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query:
        'query ClaudeCodeHeadlines { statuslineFeed(first: 40) { postId title upvotes } }',
    }),
  });
  const items: Item[] = JSON.parse(res.text)?.data?.statuslineFeed ?? [];
  if (!items.length) return; // keep the previous batch

  const now = await $.clock.now();
  const prev = (await $.store.get('feed')) as Feed | undefined;
  const shown = newerThan(prev?.shown ?? {}, now - NO_REPEAT_MS);
  for (const { postId } of prev?.items ?? []) shown[postId] = prev!.fetchedAt;

  // Unseen first in feed order, then the least recently shown.
  const unseen = items.filter(({ postId }) => !shown[postId]).length;
  const batch = [...items]
    .sort((a, b) => (shown[a.postId] ?? 0) - (shown[b.postId] ?? 0))
    .slice(0, Math.min(Math.max(unseen, MIN_ITEMS), MAX_ITEMS));

  // A fresh visit per batch; the collector dedupes on event_id + visit_id.
  const feed: Feed = {
    fetchedAt: now,
    visitId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    items: batch,
    shown,
  };
  await $.store.set('feed', feed);
}

async function queueImpression(
  $: EngineInterface,
  feed: Feed,
  item: Item,
  identity: Identity,
): Promise<void> {
  const now = await $.clock.now();
  const held = (await $.store.get('impressions')) as Impressions | undefined;
  const logged = newerThan(held?.logged ?? {}, now - IMPRESSION_DEDUP_MS);
  if (logged[item.postId]) return;

  const event = {
    event_id: `${Math.floor(now / 1000)}${Math.random().toString(36).slice(2, 8)}`,
    event_name: 'impression',
    event_timestamp: new Date(now).toISOString(),
    visit_id: feed.visitId,
    session_id: feed.sessionId,
    user_id: identity.userId,
    device_id: identity.deviceId,
    app_platform: 'claude-code',
    app_version: await pluginVersion($),
    target_type: 'post',
    target_id: item.postId,
    feed_item_title: cleanTitle(item.title),
    extra: JSON.stringify({ origin: 'claude code statusline' }),
  };
  const impressions: Impressions = {
    logged: { ...logged, [item.postId]: now },
    queue: [...(held?.queue ?? []), event].slice(-MAX_QUEUE),
  };
  await $.store.set('impressions', impressions);
}

async function flushImpressions($: EngineInterface): Promise<void> {
  const held = (await $.store.get('impressions')) as Impressions | undefined;
  if (!held?.queue.length) return;
  const res = await $.http.fetch('https://api.daily.dev/e', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ events: held.queue }),
  });
  if (!res.ok) return; // kept for the next flush
  const sent = new Set(held.queue.map((event) => event.event_id));
  const latest = (await $.store.get('impressions')) as Impressions;
  await $.store.set('impressions', {
    ...latest,
    queue: latest.queue.filter((event) => !sent.has(event.event_id)),
  });
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const result = await next(e);
    let shownKey: string | undefined;

    const show = async () => {
      const feed = (await $.store.get('feed')) as Feed | undefined;
      if (!feed?.items.length) return;
      const now = await $.clock.now();
      const item = feed.items[Math.floor(now / ROTATE_MS) % feed.items.length]!;
      const key = `${feed.visitId}:${item.postId}`;
      if (key === shownKey) return;
      shownKey = key;

      const identity = (await isTelemetryOn($))
        ? ((await $.store.get('identity')) as Identity | undefined)
        : undefined;
      // cc_uid lets the click redirect match a click to its impression.
      const uid = identity
        ? `&cc_uid=${encodeURIComponent(identity.userId)}`
        : '';
      const headline: Headline = {
        title: `${cleanTitle(item.title)}${item.upvotes > 0 ? ` ▲${item.upvotes}` : ''}`,
        url: `https://api.daily.dev/c/${encodeURIComponent(item.postId)}?utm_source=claude-code&utm_medium=statusline${uid}`,
      };
      await update($, headlineAtom, () => headline);
      if (identity) await queueImpression($, feed, item, identity);
    };

    const refreshIfStale = async () => {
      const now = await $.clock.now();
      const feed = (await $.store.get('feed')) as Feed | undefined;
      if (feed && now - feed.fetchedAt < FEED_TTL_MS) return;
      // One session refreshes for all of them, and a failure waits its turn.
      const triedAt = Number((await $.store.get('triedAt')) ?? 0);
      if (now - triedAt < RETRY_MS) return;
      await $.store.set('triedAt', now);
      const hasTelemetry = await isTelemetryOn($);
      if (hasTelemetry) await ensureIdentity($);
      await refreshFeed($);
      if (hasTelemetry) await flushImpressions($);
    };

    const tick = async () => {
      try {
        if (await read($, bandHiddenAtom)) return;
        await show();
        await refreshIfStale();
        await show();
      } catch {
        // Offline or a store that can't be written: never break the session.
      }
    };

    // On a timer, so the network never holds up the session's start.
    $.clock.after(1, tick);
    $.clock.every(POLL_MS, tick);
    return result;
  });

  // Band above the prompt: the headline with an Open link and Hide.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e); // yield to a survey
    const headline = await read($, headlineAtom);
    const hidden = await read($, bandHiddenAtom);
    if (!headline || hidden) return next(e);
    const { Box, Text, Button, Link } = $.ui.resolve(e);
    return (
      <Box flexDirection="row" gap={1}>
        <Text color="magenta">daily.dev</Text>
        <Text dimColor>{headline.title}</Text>
        {headline.url ? <Link href={headline.url}>Open</Link> : null}
        <Button onPress={() => update($, bandHiddenAtom, () => true)}>Hide</Button>
      </Box>
    );
  });
};
