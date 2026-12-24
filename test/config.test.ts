import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigError, parseConfig } from '../src/config.ts';
import { calculated, config, manual } from './helpers.ts';

function problems(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof ConfigError) return error.message;
    throw error;
  }
  return 'no problem';
}

test('the example file is valid', () => {
  const { providers, gateway } = parseConfig(readFileSync(new URL('../quota.example.yaml', import.meta.url), 'utf8'));
  assert.ok(providers.length > 0);
  assert.ok(gateway);
});

test('settings are global and can be overridden per provider', () => {
  const { providers } = config([calculated({ low_below: 30 }), manual()], { recommendation: { low_below: 20 } });
  assert.deepEqual(
    providers.map((p) => p.rules.low_below),
    [30, 20],
  );
  assert.equal(providers[0]!.priority, 100);
});

test('types that come after v1 are accepted as manual only', () => {
  for (const type of ['openai_subscription', 'anthropic_subscription', 'gemini_api']) {
    assert.equal(config([manual({ type })]).providers[0]!.type, type);
    assert.match(
      problems(() => config([calculated({ type })])),
      /cannot be read yet, use "source: manual"/,
    );
  }
});

test('mistakes stop the start and name their place', () => {
  const gateway = (budget: object) => ({
    gateway: {
      type: 'litellm',
      url: 'http://gateway',
      credential_env: 'KEY',
      budgets: [{ kind: 'key', name: 'agents', covers: ['api'], ...budget }],
    },
  });
  const cases: [RegExp, () => unknown][] = [
    [/^providers: is required/, () => parseConfig('recommendation: {}')],
    [/^providers\[0\]\.colour: unknown key/, () => config([calculated({ colour: 'red' })])],
    [/^extra: unknown key/, () => config([calculated()], { extra: 1 })],
    [/^recommendation\.low: unknown key/, () => config([calculated()], { recommendation: { low: 1 } })],
    [/^providers: every id must be different/, () => config([calculated(), calculated()])],
    [
      /^model_families\.f: no provider offers model-x/,
      () => config([calculated()], { model_families: { f: ['model-x'] } }),
    ],
    [/reset_at: must be a day at 00:00:00Z/, () => config([calculated({ reset_at: '2027-01-01T00:00:00+01:00' })])],
    [/reset_at: must be a day at 00:00:00Z/, () => config([calculated({ reset_at: '2027-01-01T00:00:00' })])],
    [/reset_at: must be a day at 00:00:00Z/, () => config([calculated({ reset_at: '2027-01-01T12:00:00Z' })])],
    [/budget: must be a number above 0/, () => config([calculated({ budget: 0 })])],
    [/starts_at: is required[\s\S]*reset_at: unknown key/, () => config([calculated({ repeat: 'none' })])],
    [/exhausted_below: must not be above low_below/, () => config([calculated({ exhausted_below: 20 })])],
    [/as_of: is required/, () => config([manual({ as_of: undefined })])],
    [/remaining_percent: is required/, () => config([manual({ remaining_percent: undefined })])],
    [/remaining: is required/, () => config([manual({ remaining_percent: undefined, budget: 5, currency: 'USD' })])],
    [/repeat: is required/, () => config([manual({ reset_at: '2027-01-01T00:00:00Z' })])],
    [
      /covers: api uses EUR, but LiteLLM budgets are in USD/,
      () => config([calculated({ currency: 'EUR' })], gateway({})),
    ],
    [/covers: names a provider id that does not exist/, () => config([calculated()], gateway({ covers: ['nobody'] }))],
    [/models: no covered provider offers model-x/, () => config([calculated()], gateway({ models: ['model-x'] }))],
    [/^line 3: not valid YAML/, () => parseConfig('providers:\n  - id: "x\n')],
  ];
  for (const [expected, action] of cases) assert.match(problems(action), expected);
});

test('a provider key goes over plain http only to this machine', () => {
  const azure = (changes: object) =>
    calculated({ type: 'azure_subscription', scope: '/subscriptions/sub-1', ...changes });
  for (const key of ['base_url', 'login_url']) {
    for (const url of ['https://example.test', 'http://127.0.0.1:9000', 'http://[::1]:9000', 'http://localhost:9000']) {
      config([azure({ [key]: url })]);
    }
    for (const url of ['http://example.test', 'http://localhost.example.test', 'http://127.0.0.1.example.test']) {
      assert.match(
        problems(() => config([azure({ [key]: url })])),
        new RegExp(`${key}: must be an https URL`),
      );
    }
  }
  config([calculated()], {
    gateway: {
      type: 'litellm',
      url: 'http://litellm:4000',
      credential_env: 'KEY',
      budgets: [{ kind: 'key', name: 'agents', covers: ['api'] }],
    },
  });
});

test('data_delay depends on the type and can be set, also to nothing', () => {
  const delay = (changes: object) => {
    const [provider] = config([calculated(changes)]).providers;
    return provider?.source === 'calculated' && provider.dataDelay / 3_600_000;
  };
  const azure = { type: 'azure_subscription', scope: '/subscriptions/sub-1' };
  assert.deepEqual([delay({}), delay({ type: 'anthropic_api' }), delay(azure)], [0, 4, 24]);
  assert.deepEqual([delay({ ...azure, data_delay: '3d' }), delay({ ...azure, data_delay: '0h' })], [72, 0]);
  assert.match(
    problems(() => config([calculated({ data_delay: '4d' })])),
    /data_delay: must be a duration like 5m, 4h or 7d, at most 3d/,
  );
  assert.match(
    problems(() => config([calculated({ poll_interval: '0h' })])),
    /poll_interval: must be .* above 0/,
  );
});

test('a manual value may reset at any time of day', () => {
  config([manual({ reset_at: '2027-01-01T12:30:00Z', repeat: 'weekly' })]);
});

test('a credit is limited to the 365 days that Anthropic can report', () => {
  const credit = (expires_at: string) =>
    calculated({
      type: 'anthropic_api',
      repeat: 'none',
      reset_at: undefined,
      starts_at: '2027-01-01T00:00:00Z',
      expires_at,
    });
  config([credit('2028-01-01T00:00:00Z')]);
  assert.match(
    problems(() => config([credit('2028-01-02T00:00:00Z')])),
    /at most 365 days/,
  );
});

test('a secret in the wrong place is not repeated in the message', () => {
  const secret = 'sk-very-secret-value';
  const texts = [
    problems(() => config([calculated({ credential_env: secret })])),
    problems(() => config([calculated({ api_key: secret })])),
    problems(() => config([calculated({ budget: secret, currency: secret, scope: secret, reset_at: secret })])),
    problems(() => parseConfig(`providers:\n  - id: a\n    credential_env: "${secret}\n   x: [${secret}`)),
  ];
  for (const text of texts) {
    assert.notEqual(text, 'no problem');
    assert.ok(!text.includes(secret), text);
  }
});
