process.env.TZ = 'Asia/Tokyo';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { State } from '../src/poll.ts';
import { type Entry, rankProviders } from '../src/rank.ts';
import { at, calculated, config, DAY, manual, state } from './helpers.ts';

const NOW = at('2027-01-16T12:00:00Z');
/** January 2027 is half over at NOW, so an even pace leaves 50%. */
const JANUARY = { start: at('2027-01-01T00:00:00Z'), end: at('2027-02-01T00:00:00Z') };

const spent = (spend: number, changes: object = {}) => state({ fetchedAt: NOW, spend, ...JANUARY, ...changes });

function rank(providers: object[], states: Record<string, State> = {}, more: object = {}, model?: string): Entry[] {
  const filter = model === undefined ? null : { models: [model], model };
  return rankProviders(config(providers, more), new Map(Object.entries(states)), NOW, filter);
}
const only = (...args: Parameters<typeof rank>): Entry => rank(...args)[0]!;
const ids = (entries: Entry[]) => entries.map((e) => e.id);

const gateway = (...budgets: object[]) => ({
  gateway: {
    type: 'litellm',
    url: 'http://gateway',
    credential_env: 'KEY',
    budgets: budgets.map((b) => ({ kind: 'key', name: 'agents', covers: ['api'], ...b })),
  },
});
const budget = (limit: number, spend: number, changes: object = {}) =>
  state({ fetchedAt: NOW, limit, spend, ...JANUARY, ...changes });

test('78% left with 2 of 30 days to go ranks above priority 1 with a surplus of 49', () => {
  const credit = (id: string, daysLeft: number, spend: number, priority: number) =>
    [
      calculated({
        id,
        priority,
        repeat: 'none',
        reset_at: undefined,
        starts_at: new Date(at('2027-01-17T00:00:00Z') - (30 - daysLeft) * DAY).toISOString().replace('.000', ''),
        expires_at: new Date(at('2027-01-17T00:00:00Z') + daysLeft * DAY).toISOString().replace('.000', ''),
      }),
      spend,
    ] as const;
  const [unused, a] = credit('unused', 2, 22, 100);
  const [preferred, b] = credit('preferred', 15, 1, 1);
  const now = at('2027-01-17T00:00:00Z');
  const reading = (spend: number, days: number) =>
    state({ fetchedAt: now, spend, start: now - (30 - days) * DAY, end: now + days * DAY });
  const entries = rankProviders(
    config([preferred, unused]),
    new Map([
      ['provider:unused', reading(a, 2)],
      ['provider:preferred', reading(b, 15)],
    ]),
    now,
  );
  assert.deepEqual(
    entries.map((e) => [e.id, e.rank, e.group, e.surplus]),
    [
      ['unused', 1, 1, 71.33],
      ['preferred', 2, 2, 49],
    ],
  );
  assert.equal(entries[0]!.reason, '78% left, expires in 2 days, would go unused');
});

test('the groups follow each other in the fixed order', () => {
  const left = { unused: 100, pace: 45, behind: 30, low: 10, stale: 80, unknown: null, exhausted: 2 };
  const providers = Object.keys(left).map((id) => calculated({ id }));
  const states = Object.fromEntries(
    Object.entries(left).map(([id, percent]) => [
      `provider:${id}`,
      percent === null ? state(null) : spent(100 - percent, id === 'stale' ? { fetchedAt: NOW - DAY } : {}),
    ]),
  );
  const entries = rank(providers.reverse(), states);
  assert.deepEqual(ids(entries), ['unused', 'pace', 'behind', 'low', 'stale', 'unknown', 'exhausted']);
  assert.deepEqual(
    entries.map((e) => e.group),
    [1, 2, 3, 4, 5, 5, 6],
  );
  assert.deepEqual(
    entries.map((e) => e.lasts_until_reset),
    [true, true, false, false, true, null, false],
  );
});

test('priority comes first, except in group 1', () => {
  const providers = [calculated({ id: 'a', priority: 2 }), calculated({ id: 'b', priority: 1 })];
  assert.deepEqual(ids(rank(providers, { 'provider:a': spent(20), 'provider:b': spent(40) })), ['b', 'a']);
  const eager = { recommendation: { use_first_above: 5 } };
  assert.deepEqual(ids(rank(providers, { 'provider:a': spent(20), 'provider:b': spent(40) }, eager)), ['a', 'b']);
});

test('equal priority and surplus are ordered by id', () => {
  const providers = [calculated({ id: 'b' }), calculated({ id: 'a' }), calculated({ id: 'c' })];
  const states = { 'provider:a': spent(40), 'provider:b': spent(40), 'provider:c': spent(40) };
  assert.deepEqual(ids(rank(providers, states)), ['a', 'b', 'c']);
});

test('exactly 5% is low and exactly 15% is ok', () => {
  const status = (spend: number, limit = 100) =>
    only([calculated({ budget: limit })], { 'provider:api': spent(spend) }).status;
  assert.equal(status(95), 'low');
  assert.equal(status(95.01), 'exhausted');
  assert.equal(status(85), 'ok');
  assert.equal(status(85.01), 'low');
  // 0.7 - 0.595 is not exactly 0.105 in binary
  assert.equal(status(0.595, 0.7), 'ok');
});

test('a value below a threshold is not rounded up to it', () => {
  const entry = only([calculated()], { 'provider:api': spent(85.001) });
  assert.deepEqual([entry.status, entry.remaining_percent], ['low', 14.99]);
});

test('remaining is never below 0 or above the budget', () => {
  assert.deepEqual(only([calculated()], { 'provider:api': spent(130) }).remaining, { value: 0, unit: 'USD' });
  assert.deepEqual(only([calculated()], { 'provider:api': spent(-5) }).remaining, { value: 100, unit: 'USD' });
});

test('manual values: no reset date means no surplus and last within the priority', () => {
  const providers = [
    manual({ id: 'undated', as_of: '2027-01-16T00:00:00Z' }),
    calculated({ id: 'behind-in-surplus' }),
    calculated({ id: 'later-priority', priority: 200 }),
  ];
  const states = { 'provider:behind-in-surplus': spent(59), 'provider:later-priority': spent(10) };
  const entries = rank(providers, states);
  assert.deepEqual(ids(entries), ['behind-in-surplus', 'undated', 'later-priority']);
  const { group, surplus, lasts_until_reset, source, estimated, reason } = entries[1]!;
  assert.deepEqual([group, surplus, lasts_until_reset, source, estimated], [2, null, null, 'manual', false]);
  assert.equal(reason, '60% left, no reset date');
});

test('manual values go stale after stale_after or after a reset', () => {
  assert.equal(only([manual({ as_of: '2027-01-09T12:00:00Z' })]).stale, false);
  assert.equal(only([manual({ as_of: '2027-01-09T11:59:59Z' })]).stale, true);
  const reset = { reset_at: '2027-01-15T00:00:00Z', repeat: 'monthly' };
  assert.deepEqual([only([manual(reset)]).stale, only([manual(reset)]).group], [true, 5]);
  assert.equal(only([manual({ ...reset, as_of: '2027-01-15T00:00:00Z' })]).stale, false);
});

test('a manual value does not look better the older it gets', () => {
  const weekly = manual({ remaining_percent: 78, as_of: '2027-01-12T00:00:00Z' });
  Object.assign(weekly, { reset_at: '2027-01-18T00:00:00Z', repeat: 'weekly' });
  const settings = config([weekly]);
  for (const now of ['2027-01-12T00:00:00Z', '2027-01-15T00:00:00Z', '2027-01-17T23:00:00Z']) {
    const entry = rankProviders(settings, new Map(), at(now))[0]!;
    assert.deepEqual([entry.surplus, entry.group, entry.stale], [-7.72, 2, false], now);
  }
});

test('an even pace has no surplus, however late the provider reports its cost', () => {
  const evenly = (days: number, data_delay: string) => {
    const azure = calculated({ type: 'azure_subscription', scope: '/subscriptions/sub-1', budget: 31, data_delay });
    return Math.abs(only([azure], { 'provider:api': spent(days) }).surplus!);
  };
  // 15.5 days of January are over at NOW.
  assert.equal(evenly(15.5, '0h'), 0);
  assert.equal(evenly(14.5, '1d'), 0);
  assert.equal(evenly(12.5, '3d'), 0);
});

test('a budget is not behind right after its reset because of the data delay', () => {
  const azure = config([calculated({ type: 'azure_subscription', scope: '/subscriptions/sub-1' })]);
  const now = JANUARY.start + 3_600_000;
  const entry = rankProviders(azure, new Map([['provider:api', spent(0, { fetchedAt: now })]]), now)[0]!;
  assert.deepEqual([entry.surplus, entry.group], [0, 2]);
});

test('a calculated value is stale after 3 poll intervals or when its reset has passed', () => {
  const api = [calculated({ poll_interval: '1h' })];
  assert.equal(only(api, { 'provider:api': spent(10, { fetchedAt: NOW - 3 * 3_600_000 }) }).stale, false);
  const old = only(api, { 'provider:api': spent(97, { fetchedAt: NOW - 3 * 3_600_000 - 1 }) });
  assert.deepEqual([old.stale, old.status, old.group], [true, 'exhausted', 5]);
  const before = only(api, { 'provider:api': spent(10, { start: at('2026-12-01T00:00:00Z') }) });
  assert.deepEqual([before.stale, before.surplus, before.resets_at], [true, null, '2027-02-01T00:00:00Z']);
});

test('a one-off credit before its start, in use, and from its expiry on', () => {
  const credit = [
    calculated({
      repeat: 'none',
      reset_at: undefined,
      starts_at: '2027-01-10T00:00:00Z',
      expires_at: '2027-01-20T00:00:00Z',
    }),
  ];
  const states = new Map([
    [
      'provider:api',
      state({
        spend: 10,
        start: at('2027-01-10T00:00:00Z'),
        end: at('2027-01-20T00:00:00Z'),
        fetchedAt: at('2027-01-19T23:59:00Z'),
      }),
    ],
  ]);
  const when = (now: string) => rankProviders(config(credit), states, at(now))[0]!;
  assert.equal(when('2027-01-09T23:59:59Z').reason, 'credit starts at 2027-01-10T00:00:00Z');
  assert.deepEqual([when('2027-01-19T23:59:59Z').status, when('2027-01-19T23:59:59Z').group], ['ok', 1]);
  const after = when('2027-01-20T00:00:00Z');
  assert.deepEqual(
    [after.status, after.group, after.remaining, after.stale, after.lasts_until_reset, after.reason],
    ['exhausted', 6, { value: 0, unit: 'USD' }, false, false, 'credit expired at 2027-01-20T00:00:00Z'],
  );
});

test('a credit outside its time is exhausted even with thresholds of 0', () => {
  const rules = { low_below: 0, exhausted_below: 0 };
  const dates = { repeat: 'none', reset_at: undefined };
  const expired = { ...dates, starts_at: '2027-01-01T00:00:00Z', expires_at: '2027-01-10T00:00:00Z' };
  const coming = { ...dates, starts_at: '2027-01-20T00:00:00Z', expires_at: '2027-01-30T00:00:00Z' };
  const providers = [
    calculated({ ...rules, ...expired }),
    calculated({ ...rules, ...coming, id: 'coming' }),
    manual({ ...rules, ...expired }),
  ];
  for (const entry of rank(providers)) {
    assert.deepEqual([entry.status, entry.group, entry.limited_by], ['exhausted', 6, 'provider'], entry.id);
  }
});

test('gateway: a smaller budget limits the entry, with its own percentage and reset', () => {
  const end = at('2027-01-18T12:00:00Z');
  const entry = only(
    [calculated()],
    { 'provider:api': spent(10), 'gateway:key:agents': budget(100, 80, { start: end - 10 * DAY, end }) },
    gateway({}),
  );
  assert.deepEqual(
    [entry.limited_by, entry.remaining?.value, entry.remaining_percent, entry.resets_at, entry.surplus],
    ['gateway', 20, 20, '2027-01-18T12:00:00Z', 0],
  );
  assert.equal(entry.reason, 'gateway budget agents: 20% left, resets in 2 days, on pace');
});

test('gateway: a budget does not look better the older its reading gets', () => {
  const slow = { url: 'http://gateway', type: 'litellm', credential_env: 'KEY', poll_interval: '2d' };
  const budgets = [{ kind: 'key', name: 'agents', covers: ['api'] }];
  const settings = config([calculated({ poll_interval: '2d' })], { gateway: { ...slow, budgets } });
  const states = new Map([
    ['provider:api', spent(0)],
    ['gateway:key:agents', budget(50, 25)],
  ]);
  for (const days of [0, 3, 6]) {
    const entry = rankProviders(settings, states, NOW + days * DAY)[0]!;
    assert.deepEqual([entry.limited_by, entry.surplus, entry.group, entry.stale], ['gateway', 0, 2, false], `${days}`);
  }
});

test('gateway: a larger budget changes nothing', () => {
  const entry = only(
    [calculated()],
    { 'provider:api': spent(50), 'gateway:key:agents': budget(1000, 100) },
    gateway({}),
  );
  assert.deepEqual([entry.limited_by, entry.remaining?.value, entry.status], [null, 50, 'ok']);
});

test('gateway: smaller in amount but healthier in %, the worse status applies', () => {
  const states = { 'provider:api': spent(900), 'gateway:key:agents': budget(100, 10) };
  const entry = only([calculated({ budget: 1000 })], states, gateway({}));
  assert.deepEqual(
    [entry.limited_by, entry.remaining?.value, entry.remaining_percent, entry.status],
    ['gateway', 90, 90, 'low'],
  );
  assert.equal(entry.reason, 'gateway budget agents: 90% left, resets in 16 days, the provider itself has 10% left');
});

test('gateway: larger in amount but worse in %, the worse status applies and is explained', () => {
  const states = { 'provider:api': spent(80), 'gateway:key:agents': budget(1000, 970) };
  const entry = only([calculated()], states, gateway({}));
  assert.deepEqual([entry.remaining?.value, entry.status, entry.group], [20, 'exhausted', 6]);
  assert.equal(entry.reason, '20% left, resets in 16 days, gateway budget agents has 3% left');
});

test('gateway: an exhausted budget blocks, even if the provider is unknown', () => {
  const blocked = { 'gateway:key:agents': budget(50, 50) };
  const known = only([calculated()], { ...blocked, 'provider:api': spent(0) }, gateway({}));
  assert.deepEqual([known.status, known.limited_by, known.group], ['exhausted', 'gateway', 6]);
  const unknown = only([calculated()], { ...blocked, 'provider:api': state(null, 'cannot connect') }, gateway({}));
  assert.deepEqual([unknown.status, unknown.limited_by, unknown.group], ['exhausted', 'gateway', 6]);
  assert.equal(unknown.error, 'cannot connect');
});

test('gateway: a healthy budget does not make an unknown provider known', () => {
  const entry = only([calculated()], { 'gateway:key:agents': budget(50, 0) }, gateway({}));
  assert.deepEqual([entry.status, entry.limited_by, entry.remaining, entry.group], ['unknown', null, null, 5]);
});

test('gateway: if it cannot be read, the provider value is used and marked', () => {
  const failed = state(null, 'cannot connect');
  const old = budget(50, 50, { fetchedAt: NOW - DAY });
  const reset = budget(50, 50, { fetchedAt: NOW - 60_000, end: NOW - 1 });
  for (const unreadable of [failed, old, reset]) {
    const entry = only([calculated()], { 'provider:api': spent(40), 'gateway:key:agents': unreadable }, gateway({}));
    assert.deepEqual([entry.remaining?.value, entry.status, entry.stale, entry.group], [60, 'ok', true, 5]);
    assert.match(entry.error!, /^gateway budget agents: /);
  }
});

test('gateway: a failed poll is shown while the last reading still counts', () => {
  const cached = { ...budget(100, 80), error: 'credential rejected' };
  const entry = only([calculated()], { 'provider:api': spent(10), 'gateway:key:agents': cached }, gateway({}));
  assert.deepEqual([entry.remaining?.value, entry.stale, entry.group], [20, false, 3]);
  assert.equal(entry.error, 'gateway budget agents: credential rejected');
});

test('gateway: the smallest of several budgets counts, a model budget only for its model', () => {
  const providers = [calculated({ models: ['model-a', 'model-b'] })];
  const more = gateway({}, { name: 'team' }, { name: 'single', models: ['model-b'] });
  const states = {
    'provider:api': spent(0),
    'gateway:key:agents': budget(100, 30),
    'gateway:key:team': budget(100, 60),
    'gateway:key:single': budget(10, 9),
  };
  assert.equal(only(providers, states, more).remaining?.value, 40);
  assert.equal(only(providers, states, more, 'model-a').remaining?.value, 40);
  assert.equal(only(providers, states, more, 'model-b').remaining?.value, 1);
});

test('gateway: a budget without a reset time has no surplus', () => {
  const states = { 'provider:api': spent(0), 'gateway:key:agents': budget(50, 10, { start: null, end: null }) };
  const entry = only([calculated()], states, gateway({}));
  assert.deepEqual([entry.group, entry.surplus, entry.resets_at, entry.lasts_until_reset], [2, null, null, null]);
});

test('gateway: a manual percentage has no amount, so the percentages are compared', () => {
  const more = gateway({ covers: ['manual'] });
  assert.equal(only([manual()], { 'gateway:key:agents': budget(100, 70) }, more).limited_by, 'gateway');
  assert.equal(only([manual()], { 'gateway:key:agents': budget(100, 10) }, more).limited_by, null);
});
