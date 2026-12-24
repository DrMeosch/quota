import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, beforeEach, test } from 'node:test';
import { Poller, sourcesOf } from '../src/poll.ts';
import { rankProviders } from '../src/rank.ts';
import { Store } from '../src/store.ts';
import { SECRETS, startFake } from './fake.ts';
import { at, calculated, config, DAY } from './helpers.ts';

const MINUTE = 60_000;
const NOW = at('2027-01-16T12:00:00Z');

const fake = await startFake();
const folder = mkdtempSync(join(tmpdir(), 'quota-'));
after(async () => {
  await fake.close();
  rmSync(folder, { recursive: true });
});
let database = 0;
beforeEach(() => {
  Object.assign(fake.state, { mode: 'ok', costs: [{ provider: 'openai', day: '2027-01-02', amount: 40 }] });
  database++;
});

/** One start of the app on the database of the current test. */
function start(changes: object = {}, env: NodeJS.ProcessEnv = { KEY: SECRETS.openai }) {
  const settings = config([calculated({ base_url: fake.url, ...changes })]);
  const store = new Store(join(folder, `${database}.db`));
  const lines: string[] = [];
  const sources = sourcesOf(settings);
  const poller = new Poller(sources, store, env, (level, message) => lines.push(`${level} ${message}`));
  return {
    lines,
    store,
    poll: (now: number) => poller.poll(sources[0]!, now),
    entry: (now: number) => rankProviders(settings, poller.states, now)[0]!,
  };
}

test('a value survives a restart while the provider is down', async () => {
  const first = start();
  await first.poll(NOW);
  first.store.close();

  fake.state.mode = 'down';
  const second = start();
  assert.equal(second.entry(NOW + MINUTE).remaining?.value, 60);
  await second.poll(NOW + MINUTE);
  const soon = second.entry(NOW + MINUTE);
  assert.deepEqual([soon.remaining?.value, soon.stale, soon.fetched_at], [60, false, '2027-01-16T12:00:00Z']);
  assert.match(soon.error!, /^cannot connect/);
  const later = second.entry(NOW + 4 * 60 * MINUTE);
  assert.deepEqual([later.remaining?.value, later.stale, later.group], [60, true, 5]);
});

test('without any value a failing provider is unknown', async () => {
  fake.state.mode = 'down';
  const app = start();
  await app.poll(NOW);
  const { status, remaining, group, stale } = app.entry(NOW);
  assert.deepEqual([status, remaining, group, stale], ['unknown', null, 5, false]);
});

test('a new budget applies to the stored value, but another account does not see it', async () => {
  const first = start();
  await first.poll(NOW);
  first.store.close();
  assert.equal(start({ budget: 200 }).entry(NOW).remaining?.value, 160);
  assert.equal(start({ project_ids: ['one'] }).entry(NOW).status, 'unknown');
  assert.equal(start({ credential_env: 'OTHER_KEY' }).entry(NOW).status, 'unknown');
});

test('at the reset the budget is full again without a config change', async () => {
  const app = start();
  assert.equal(await app.poll(at('2027-01-31T23:50:00Z')), 10 * MINUTE + 5000);
  assert.equal(app.entry(at('2027-01-31T23:59:59Z')).remaining?.value, 60);
  const between = app.entry(at('2027-02-01T00:00:00Z'));
  assert.deepEqual([between.stale, between.remaining?.value], [true, 60]);
  await app.poll(at('2027-02-01T00:00:05Z'));
  const after = app.entry(at('2027-02-01T00:00:05Z'));
  assert.deepEqual([after.stale, after.remaining?.value, after.resets_at], [false, 100, '2027-03-01T00:00:00Z']);
});

test('waits longer after each failure, and at least as long as a rate limit asks', async () => {
  const app = start();
  assert.equal(await app.poll(NOW), 60 * MINUTE);
  fake.state.mode = 'down';
  const waits: number[] = [];
  for (let i = 0; i < 8; i++) waits.push((await app.poll(NOW))! / MINUTE);
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 32, 60, 60]);
  fake.state.mode = 'limited';
  assert.equal(await app.poll(NOW), 120 * MINUTE);
  fake.state.mode = 'ok';
  assert.equal(await app.poll(NOW), 60 * MINUTE);
  assert.equal(app.entry(NOW).error, null);
});

test('the same problem is logged once, and so is its end', async () => {
  const app = start();
  fake.state.mode = 'down';
  await app.poll(NOW);
  await app.poll(NOW);
  fake.state.mode = 'ok';
  await app.poll(NOW);
  await app.poll(NOW);
  assert.equal(app.lines.length, 2);
  assert.match(app.lines[0]!, /^error provider:api: cannot connect/);
  assert.equal(app.lines[1], 'info provider:api: reading works');
});

test('credentials come from NAME or NAME_FILE, and a missing one is explained', async () => {
  const file = join(folder, 'secret');
  writeFileSync(file, `${SECRETS.openai}\n`);
  const works = start({}, { KEY_FILE: file });
  await works.poll(NOW);
  assert.equal(works.entry(NOW).error, null);

  const error = async (env: NodeJS.ProcessEnv) => {
    const app = start({}, env);
    await app.poll(NOW);
    return app.entry(NOW).error;
  };
  assert.equal(await error({}), 'credential missing: set KEY or KEY_FILE');
  assert.equal(await error({ KEY: '' }), 'credential missing: set KEY or KEY_FILE');
  assert.equal(await error({ KEY_FILE: '/nowhere' }), 'cannot read the file named by KEY_FILE (ENOENT)');
  assert.equal(await error({ KEY: 'a', KEY_FILE: file }), 'both KEY and KEY_FILE are set');
  assert.match(
    (await error({ KEY: 'wrong' }))!,
    /^credential rejected \(HTTP 401 invalid_api_key\); needs an organization admin/,
  );
});

test('a one-off credit is not polled before its start and after its end', async () => {
  const credit = {
    repeat: 'none',
    reset_at: undefined,
    starts_at: '2027-01-10T00:00:00Z',
    expires_at: '2027-01-20T00:00:00Z',
  };
  const app = start(credit);
  fake.requests.length = 0;
  assert.equal(await app.poll(at('2027-01-09T00:00:00Z')), DAY);
  assert.equal(await app.poll(at('2027-01-20T00:00:00Z')), null);
  assert.equal(fake.requests.length, 0);
});

test('history is kept for 90 days in UTC, the latest value of each source for good', () => {
  const store = new Store(join(folder, `${database}.db`));
  const save = (source: string, day: number) =>
    store.save(source, 'q', {
      fetchedAt: NOW + day * DAY,
      spend: day,
      limit: null,
      start: null,
      end: null,
      dataUntil: null,
    });
  save('silent', 0);
  save('active', 0);
  save('active', 1);
  save('active', 90.5);
  store.close();
  const rows = new DatabaseSync(join(folder, `${database}.db`))
    .prepare('SELECT source, fetched_at FROM readings')
    .all();
  assert.deepEqual(
    rows.map((r) => `${r.source} ${r.fetched_at}`),
    ['silent 2027-01-16T12:00:00Z', 'active 2027-01-17T12:00:00Z', 'active 2027-04-17T00:00:00Z'],
  );
});

test('a database of a newer version is refused, not changed', () => {
  const path = join(folder, `${database}.db`);
  new DatabaseSync(path).exec('PRAGMA user_version = 99');
  assert.throws(() => new Store(path), /newer version/);
});
