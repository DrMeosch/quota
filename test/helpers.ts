import { type Config, parseConfig } from '../src/config.ts';
import type { State } from '../src/poll.ts';
import type { Reading } from '../src/store.ts';

export const DAY = 86_400_000;
export const at = (text: string): number => Date.parse(text);

export const calculated = (changes: object = {}) => ({
  id: 'api',
  type: 'openai_api',
  models: ['model-a'],
  credential_env: 'KEY',
  budget: 100,
  currency: 'USD',
  reset_at: '2027-01-01T00:00:00Z',
  repeat: 'monthly',
  ...changes,
});

export const manual = (changes: object = {}) => ({
  id: 'manual',
  type: 'openai_api',
  source: 'manual',
  models: ['model-a'],
  remaining_percent: 60,
  as_of: '2027-01-10T00:00:00Z',
  ...changes,
});

/** JSON is YAML, so a test can write its configuration as an object. */
export const config = (providers: object[], more: object = {}): Config =>
  parseConfig(JSON.stringify({ providers, ...more }));

export const state = (reading: Partial<Reading> | null, error: string | null = null): State => ({
  reading: reading && { fetchedAt: 0, spend: 0, limit: null, start: null, end: null, dataUntil: null, ...reading },
  error,
});
