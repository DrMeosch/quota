import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import type { Entry } from '../src/rank.ts';
import { createApp } from '../src/server.ts';
import { at, calculated, config, manual, state } from './helpers.ts';

const NOW = at('2027-01-16T12:00:00Z');
const JANUARY = { start: at('2027-01-01T00:00:00Z'), end: at('2027-02-01T00:00:00Z') };
const settings = config(
  [calculated({ id: 'api', models: ['model-a', 'model-b'] }), manual({ id: 'other', models: ['model-c'] })],
  { model_families: { first: ['model-a', 'model-b'], last: ['model-c'] } },
);
const states = new Map([
  ['provider:api', state({ fetchedAt: NOW, spend: 22, ...JANUARY, dataUntil: at('2027-01-16T00:00:00Z') })],
]);
const TOKEN = 'made-up-token';

async function serve(token: string | null) {
  const server = createApp({ config: settings, states, token, now: () => NOW, log: () => {} });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (path: string, init: RequestInit = {}) => fetch(base + path, init);
}
const open = await serve(null);
const closed = await serve(TOKEN);
const json = async (path: string, status = 200): Promise<any> => {
  const response = await open(path, { headers: { accept: 'text/html, application/json;q=0.9' } });
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type')!, /^application\/json/);
  return response.json();
};

test('GET / as JSON: ranked entries with every documented field', async () => {
  const { generated_at, providers } = await json('/');
  assert.equal(generated_at, '2027-01-16T12:00:00Z');
  assert.deepEqual(
    providers.map((e: Entry) => [e.rank, e.id]),
    [
      [1, 'api'],
      [2, 'other'],
    ],
  );
  assert.deepEqual(providers[0], {
    rank: 1,
    group: 2,
    id: 'api',
    type: 'openai_api',
    models: ['model-a', 'model-b'],
    status: 'ok',
    limited_by: null,
    remaining: { value: 78, unit: 'USD' },
    remaining_percent: 78,
    resets_at: '2027-02-01T00:00:00Z',
    surplus: 28,
    lasts_until_reset: true,
    source: 'calculated',
    estimated: true,
    reason: '78% left, resets in 16 days, on pace',
    fetched_at: '2027-01-16T12:00:00Z',
    data_until: '2027-01-16T00:00:00Z',
    stale: false,
    error: null,
  });
});

test('GET / as text: one aligned line per provider', async () => {
  const response = await open('/');
  assert.match(response.headers.get('content-type')!, /^text\/plain/);
  assert.equal(
    await response.text(),
    '1.  api    ok  78.00 USD  78% left, resets in 16 days, on pace\n' +
      '2.  other  ok  60%        60% left, no reset date\n',
  );
});

test('filters by exact model and by family', async () => {
  const entries = async (query: string) =>
    (await json(`/?${query}`)).providers.map((e: Entry) => [e.rank, e.id, e.matching_models]);
  assert.deepEqual(await entries('model=model-c'), [[1, 'other', ['model-c']]]);
  assert.deepEqual(await entries('family=first'), [[1, 'api', ['model-a', 'model-b']]]);
  assert.match(await (await open('/?family=first')).text(), /on pace \(model-a, model-b\)\n$/);
});

test('unknown names give 404 with the known ones', async () => {
  const known = { model: ['model-a', 'model-b', 'model-c'], family: ['first', 'last'] };
  assert.deepEqual(await json('/?model=model', 404), { error: 'unknown model', known: known.model });
  assert.deepEqual(await json('/?family=model-a', 404), { error: 'unknown family', known: known.family });
  assert.deepEqual(await json('/providers/nobody', 404), { error: 'unknown provider', known: ['api', 'other'] });
  assert.equal(await (await open('/?model=model')).text(), 'unknown model; known: model-a, model-b, model-c\n');
  await json('/nowhere', 404);
  await json('/providers/%E0%A4%A', 404);
});

test('unclear questions give 400', async () => {
  await json('/?model=model-a&family=first', 400);
  await json('/?model=model-a&model=model-b', 400);
  assert.deepEqual((await json('/?models=model-a', 400)).known, ['model', 'family']);
  await json('/providers/api?model=model-a', 400);
});

test('GET /providers/{id} gives one entry without a rank', async () => {
  const entry = await json('/providers/api');
  assert.deepEqual([entry.id, entry.group, 'rank' in entry], ['api', 2, false]);
});

test('every method other than GET gives 405', async () => {
  for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) {
    for (const path of ['/', '/healthz']) {
      const response = await open(path, { method });
      assert.deepEqual([response.status, response.headers.get('allow')], [405, 'GET'], `${method} ${path}`);
    }
  }
});

test('the bearer token protects everything except /healthz', async () => {
  const status = async (path: string, authorization?: string) =>
    (await closed(path, { headers: authorization ? { authorization } : {} })).status;
  for (const path of ['/', '/providers/api', '/providers/nobody', '/nowhere']) {
    assert.equal(await status(path), 401);
    assert.equal(await status(path, 'Bearer wrong'), 401);
    assert.equal(await status(path, TOKEN), 401);
  }
  assert.equal(await status('/', `Bearer ${TOKEN}`), 200);
  assert.equal(await (await closed('/healthz', { headers: { accept: 'application/json' } })).text(), 'ok\n');
});
