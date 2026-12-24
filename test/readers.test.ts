import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import type { CalculatedProvider, Gateway } from '../src/config.ts';
import { readBudget } from '../src/litellm.ts';
import { READERS } from '../src/providers.ts';
import { iso, periodAt } from '../src/time.ts';
import { AZURE_LOGIN, type Cost, KEY_HASH, SECRETS, startFake, USD_RATE } from './fake.ts';
import { at, calculated, config } from './helpers.ts';

const fake = await startFake();
after(fake.close);
beforeEach(() => {
  Object.assign(fake.state, { costs: [], currency: 'USD', mode: 'ok', providerBudgets: {}, keyInfo: {} });
  fake.requests.length = 0;
});

const NOW = '2027-01-16T12:00:00Z';
const KINDS = {
  openai: { type: 'openai_api', secret: SECRETS.openai, changes: {} },
  anthropic: { type: 'anthropic_api', secret: SECRETS.anthropic, changes: {} },
  azure: {
    type: 'azure_subscription',
    secret: AZURE_LOGIN,
    changes: { scope: '/subscriptions/sub-1', login_url: fake.url },
  },
} as const;
type Kind = keyof typeof KINDS;

function read(kind: Kind, now = NOW, changes: object = {}) {
  const { type, secret, changes: own } = KINDS[kind];
  const provider = config([calculated({ type, base_url: fake.url, ...own, ...changes })])
    .providers[0] as CalculatedProvider;
  return READERS[provider.type].read(provider, secret, periodAt(provider.schedule, at(now)), at(now));
}
const cost = (provider: Kind, day: string, amount: number, part?: string): Cost => ({ provider, day, amount, part });
const credit = (starts_at: string, expires_at: string) => ({
  repeat: 'none',
  reset_at: undefined,
  starts_at,
  expires_at,
});

for (const kind of ['openai', 'anthropic', 'azure'] as const) {
  test(`${kind}: adds up the spend since the last reset, over all pages`, async () => {
    fake.state.costs = [
      cost(kind, '2026-12-31', 1000),
      cost(kind, '2027-01-01', 1.25),
      cost(kind, '2027-01-07', 2.5),
      cost(kind, '2027-01-14', 4),
    ];
    const { spend, dataUntil } = await read(kind);
    assert.equal(spend, 7.75);
    assert.equal(iso(dataUntil), kind === 'anthropic' ? '2027-01-14T08:00:00Z' : '2027-01-15T00:00:00Z');
  });

  test(`${kind}: no cost yet`, async () => {
    const { spend, dataUntil } = await read(kind);
    assert.deepEqual([spend, iso(dataUntil)], [0, '2027-01-01T00:00:00Z']);
  });

  test(`${kind}: right after a reset the budget is full`, async () => {
    fake.state.costs = [cost(kind, '2026-12-31', 1000)];
    assert.equal((await read(kind, '2027-01-01T00:00:05Z')).spend, 0);
  });

  test(`${kind}: another currency is refused`, async () => {
    fake.state.costs = [cost(kind, '2027-01-02', 1)];
    await assert.rejects(read(kind, NOW, { currency: 'EUR' }), {
      message: 'the provider reports USD, but the budget is in EUR',
    });
  });

  test(`${kind}: a redirect is not followed`, async () => {
    fake.state.mode = 'redirect';
    await assert.rejects(read(kind), /cannot connect/);
    assert.ok(!fake.requests.some((r) => r.includes('elsewhere')));
  });
}

test('openai: a credit of a year needs several pages', async () => {
  fake.state.costs = [
    cost('openai', '2027-01-01', 1),
    cost('openai', '2027-07-01', 2),
    cost('openai', '2027-12-30', 4),
  ];
  const { spend } = await read(
    'openai',
    '2027-12-31T10:00:00Z',
    credit('2027-01-01T00:00:00Z', '2028-01-01T00:00:00Z'),
  );
  assert.equal(spend, 7);
  assert.equal(fake.requests.length, 3);
});

test('anthropic: a credit of a year is read in windows of 31 days without gaps or overlap', async () => {
  const days = ['2027-01-01', '2027-01-31', '2027-02-01', '2027-07-01', '2027-12-31'];
  fake.state.costs = days.map((day, i) => cost('anthropic', day, 2 ** i));
  const { spend } = await read(
    'anthropic',
    '2027-12-31T10:00:00Z',
    credit('2027-01-01T00:00:00Z', '2028-01-01T00:00:00Z'),
  );
  assert.equal(spend, 31);
});

test('azure: a credit of two months is read in windows of 31 days', async () => {
  fake.state.costs = [cost('azure', '2027-01-31', 1), cost('azure', '2027-02-01', 2), cost('azure', '2027-02-02', 4)];
  const { spend } = await read('azure', '2027-02-10T10:00:00Z', credit('2027-01-01T00:00:00Z', '2027-03-01T00:00:00Z'));
  assert.equal(spend, 7);
});

test('azure: a subscription billed in EUR can have a budget in EUR or USD', async () => {
  Object.assign(fake.state, {
    currency: 'EUR',
    costs: [cost('azure', '2027-01-02', 8), cost('azure', '2027-01-03', 4)],
  });
  assert.equal((await read('azure', NOW, { currency: 'EUR' })).spend, 12);
  assert.equal((await read('azure', NOW, { currency: 'USD' })).spend, 12 * USD_RATE);
  await assert.rejects(read('azure', NOW, { currency: 'GBP' }), {
    message: 'the provider reports EUR, but the budget is in GBP',
  });
});

test('only the chosen projects or workspaces count', async () => {
  fake.state.costs = (['openai', 'anthropic'] as const).flatMap((kind) => [
    cost(kind, '2027-01-02', 1, 'one'),
    cost(kind, '2027-01-02', 2, 'two'),
    cost(kind, '2027-01-02', 4, 'three'),
  ]);
  assert.equal((await read('openai', NOW, { project_ids: ['one', 'three'] })).spend, 5);
  assert.equal((await read('anthropic', NOW, { workspace_ids: ['one', 'three'] })).spend, 5);
});

test('azure: a wrong login is explained without showing it', async () => {
  const provider = config([calculated({ ...KINDS.azure.changes, type: 'azure_subscription', base_url: fake.url })])
    .providers[0] as CalculatedProvider;
  const period = periodAt(provider.schedule, at(NOW));
  const wrong = JSON.stringify({ appId: 'app', password: 'other', tenant: 'tenant' });
  await assert.rejects(READERS.azure_subscription.read(provider, wrong, period, at(NOW)), {
    message: 'credential rejected (HTTP 401 invalid_client); needs a valid service principal',
  });
  await assert.rejects(READERS.azure_subscription.read(provider, 'not json', period, at(NOW)), {
    message: 'KEY must be JSON with appId, password and tenant',
  });
});

const budgetOf = (kind: 'provider' | 'key', name: string) =>
  readBudget({ url: fake.url } as Gateway, { kind, name, covers: [], models: null }, SECRETS.gateway, at(NOW));
const times = (r: { start: number | null; end: number | null }) => [r.start, r.end].map((t) => t && iso(t));

test('litellm: a provider budget, its reset converted to UTC', async () => {
  fake.state.providerBudgets = {
    azure: { budget_limit: 100, time_period: '30d', spend: 25.5, budget_reset_at: '2027-01-20T05:00:00.123456+05:00' },
    idle: { budget_limit: 10, time_period: '1d', spend: 0, budget_reset_at: null },
  };
  const reading = await budgetOf('provider', 'azure');
  assert.deepEqual([reading.limit, reading.spend], [100, 25.5]);
  assert.deepEqual(times(reading), ['2026-12-21T00:00:00Z', '2027-01-20T00:00:00Z']);
  assert.deepEqual(times(await budgetOf('provider', 'idle')), [null, null]);
  await assert.rejects(budgetOf('provider', 'other'), /no provider budget with this name/);
});

test('litellm: the reset of a provider budget is right without Redis too', async () => {
  const reset = async (budget_reset_at: string) => {
    fake.state.providerBudgets = { azure: { budget_limit: 10, time_period: '1d', spend: 1, budget_reset_at } };
    return times(await budgetOf('provider', 'azure'));
  };
  // What LiteLLM then reports: the current time plus the Unix time of the reset.
  const wrong = iso(at(NOW) + at('2027-01-17T03:00:00Z'));
  assert.match(wrong, /^2084-/);
  assert.deepEqual(await reset(wrong), ['2027-01-16T03:00:00Z', '2027-01-17T03:00:00Z']);
  assert.deepEqual(await reset('2050-01-01T00:00:00Z'), [null, null]);
  // A clock that is a little ahead is no reason for doubt.
  assert.deepEqual(await reset('2027-01-17T12:00:30Z'), ['2027-01-16T12:00:30Z', '2027-01-17T12:00:30Z']);
});

test('litellm: a key budget by alias or hash; its 30d is a calendar month', async () => {
  fake.state.keyInfo = { max_budget: 50, spend: 20, budget_duration: '30d', budget_reset_at: '2027-02-01T00:00:00' };
  for (const name of ['agents', KEY_HASH]) {
    const reading = await budgetOf('key', name);
    assert.deepEqual([reading.limit, reading.spend], [50, 20]);
    assert.deepEqual(times(reading), ['2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z']);
  }
  await assert.rejects(budgetOf('key', 'nobody'), /shows 0 keys with this alias/);
});

test('litellm: the tightest of several budgets on one key counts', async () => {
  fake.state.keyInfo = {
    max_budget: null,
    spend: 20,
    litellm_budget_table: { max_budget: 50, budget_duration: '7d', budget_reset_at: '2027-01-18T00:00:00Z' },
    budget_limits: [{ budget_duration: '1h', max_budget: 5, reset_at: '2027-01-16T13:00:00Z' }],
    budget_limits_usage: { '1h': { current_spend: 4 } },
  };
  const reading = await budgetOf('key', 'agents');
  assert.deepEqual([reading.limit, reading.spend], [5, 4]);
  assert.deepEqual(times(reading), ['2027-01-16T12:00:00Z', '2027-01-16T13:00:00Z']);
});

test('litellm: a key without a budget, or no longer valid, is reported', async () => {
  fake.state.keyInfo = { max_budget: null, spend: 1 };
  await assert.rejects(budgetOf('key', 'agents'), /has no budget/);
  fake.state.keyInfo = { max_budget: 10, spend: 1, status: 'expired' };
  await assert.rejects(budgetOf('key', 'agents'), /reports this key as expired/);
});
