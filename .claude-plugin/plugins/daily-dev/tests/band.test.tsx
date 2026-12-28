import { test, expect, mock } from 'claude-code/testing';
import type { On } from 'claude-code';

const MINUTE = 60_000;
const START = 1_798_000_020_000; // on a whole minute, so rotation is predictable
const PROPS = { hasSurvey: false, isWorking: false, maxRows: 10 } as any;
const SESSION = { cwd: '/tmp', surface: 'terminal', isInteractive: true } as const;

const item = (n: number, title = `Post ${n}`, upvotes = n) => ({ postId: `p${n}`, title, upvotes });
const items = (count: number) => Array.from({ length: count }, (_, i) => item(i));

type Request = { url: string; body?: any };
type Options = {
  feed?: () => unknown[];
  isOffline?: () => boolean;
  env?: Record<string, string>;
  store?: Record<string, unknown>;
};

// The world beneath the plugin: a session, a clock, a store and the daily.dev API.
function world(on: On, { feed = () => items(30), isOffline = () => false, env = {}, store }: Options = {}) {
  const requests: Request[] = [];
  on('session.start', (_$, e) => ({ cwd: e.cwd }));
  on('ui.render', () => ({ type: 'engine', ref: 0 }) as const);
  on('fs.read', () => ({ value: JSON.stringify({ version: '1.2.3' }) }));
  on('process.run', () => { throw new Error('the band must not start a program'); });
  on('http.fetch', (_$, e) => {
    if (isOffline()) throw new Error('offline');
    const body = e.init?.body;
    requests.push({ url: e.url, body: typeof body === 'string' ? JSON.parse(body) : undefined });
    const data = e.url.includes('/boot')
      ? { user: { id: 'anon-1' } }
      : { data: { statuslineFeed: feed() } };
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(data) } };
  });
  mock.store(on, store);
  mock.env(on, env);
  const clock = mock.clock(on, { now: START });
  const sent = (path: string) => requests.filter(({ url }) => new URL(url).pathname === path);
  return { clock, requests, sent };
}

const mountBand = ($: any, props = PROPS, surface = 'terminal') =>
  $.ui.mount({ plugin: 'daily-dev', surface, component: 'AbovePrompt', props });

test('the band shows a headline with an Open link and a Hide button on every surface', async ($, on) => {
  const { clock } = world(on, { feed: () => [item(7, 'Why the best programmers are switching to Linux', 13)] });
  await $.session.start(SESSION);
  await clock.advance(1);

  for (const surface of ['terminal', 'desktop']) {
    const ui = await mountBand($, PROPS, surface);
    expect(await ui.find({ type: 'Text', text: 'Why the best programmers are switching to Linux ▲13' })).toBeDefined();
    expect((await ui.find({ type: 'Link' }))?.props.href).toBe(
      'https://api.daily.dev/c/p7?utm_source=claude-code&utm_medium=statusline&cc_uid=anon-1',
    );
    expect(await ui.find({ type: 'Button', text: 'Hide' })).toBeDefined();
    await ui.unmount();
  }
});

test('the headline rotates every minute and the feed refreshes every 20', async ($, on) => {
  const { clock, sent } = world(on);
  await $.session.start(SESSION);
  await clock.advance(1);
  const ui = await mountBand($);
  const first = (await ui.find({ type: 'Link' }))?.props.href;
  await clock.advance(MINUTE);
  expect((await ui.find({ type: 'Link' }))?.props.href).not.toBe(first);
  await ui.unmount();

  await clock.advance(17 * MINUTE);
  expect(sent('/graphql').length).toBe(1);
  await clock.advance(3 * MINUTE);
  expect(sent('/graphql').length).toBe(2);
});

test('a new batch skips posts shown in the last day, then recycles the oldest', async ($, on) => {
  let batch: string[] = [];
  on('store.set', { key: 'feed' }, (_$, e, next) => {
    batch = (e.value as any).items.map(({ postId }: any) => postId);
    return next(e);
  });
  const { clock } = world(on, {
    feed: () => items(12),
    store: {
      feed: {
        fetchedAt: START - 21 * MINUTE,
        visitId: 'v',
        sessionId: 's',
        items: items(9),
        shown: { p11: START - 60 * MINUTE },
      },
    },
  });
  await $.session.start(SESSION);
  await clock.advance(1);
  expect(batch).toEqual(['p9', 'p10', 'p11', 'p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
});

test('impressions are deduped and sent with the next refresh', async ($, on) => {
  const { clock, sent } = world(on, { feed: () => [item(1), item(2)] });
  await $.session.start(SESSION);
  await clock.advance(21 * MINUTE);

  expect(sent('/boot').length).toBe(1);
  const { events } = sent('/e')[0]!.body;
  expect(events.map((event: any) => event.target_id).sort()).toEqual(['p1', 'p2']);
  expect(events[0]).toMatchObject({
    event_name: 'impression',
    user_id: 'anon-1',
    app_platform: 'claude-code',
    app_version: '1.2.3',
    target_type: 'post',
  });
});

test('impressions that could not be sent go out with a later refresh', async ($, on) => {
  let isOffline = false;
  const { clock, sent } = world(on, { feed: () => [item(1)], isOffline: () => isOffline });
  await $.session.start(SESSION);
  await clock.advance(1);
  isOffline = true;
  await clock.advance(22 * MINUTE);
  expect(sent('/e').length).toBe(0);
  isOffline = false;
  await clock.advance(2 * MINUTE);
  expect(sent('/e')[0]!.body.events.length).toBe(1);
});

test('DAILY_DEV_TELEMETRY=0 sends no id and no impressions', async ($, on) => {
  const { clock, requests } = world(on, { env: { DAILY_DEV_TELEMETRY: '0' } });
  await $.session.start(SESSION);
  await clock.advance(21 * MINUTE);
  expect(requests.every(({ url }) => url === 'https://api.daily.dev/graphql')).toBe(true);
  const ui = await mountBand($);
  expect((await ui.find({ type: 'Link' }))?.props.href).not.toMatch(/cc_uid/);
  await ui.unmount();
});

test('the band yields to a survey', async ($, on) => {
  const { clock } = world(on);
  await $.session.start(SESSION);
  await clock.advance(1);
  const ui = await mountBand($, { ...PROPS, hasSurvey: true });
  expect((await ui.drawn()) as any).toMatchObject({ type: 'engine' });
  await ui.unmount();
});

test('offline leaves the band empty and recovers within a minute or so', async ($, on) => {
  let isOffline = true;
  const { clock } = world(on, { isOffline: () => isOffline });
  await $.session.start(SESSION);
  await clock.advance(1);
  const ui = await mountBand($);
  expect((await ui.drawn()) as any).toMatchObject({ type: 'engine' });
  isOffline = false;
  await clock.advance(MINUTE + 10_000);
  expect(await ui.find({ type: 'Link' })).toBeDefined();
  await ui.unmount();
});

test('pressing Hide dismisses the band and stops its requests', async ($, on) => {
  const { clock, requests } = world(on);
  await $.session.start(SESSION);
  await clock.advance(1);
  const ui = await mountBand($);
  await ui.press({ key: 'Hide' });
  expect((await ui.drawn()) as any).toMatchObject({ type: 'engine' });
  const before = requests.length;
  await clock.advance(30 * MINUTE);
  expect(requests.length).toBe(before);
  await ui.unmount();
});

test('control characters in a title never reach the band', async ($, on) => {
  const { clock } = world(on, { feed: () => [item(4, 'Hello \x1b]52;c;aGk=\x07world\x9b', 0)] });
  await $.session.start(SESSION);
  await clock.advance(1);
  const ui = await mountBand($);
  expect(await ui.find({ type: 'Text', text: 'Hello ]52;c;aGk=world' })).toBeDefined();
  await ui.unmount();
});
