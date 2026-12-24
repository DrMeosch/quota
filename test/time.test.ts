process.env.TZ = 'America/New_York';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { iso, parseUtc, periodAt, type Schedule } from '../src/time.ts';
import { at } from './helpers.ts';

const period = (schedule: Schedule, now: string) => {
  const { start, end } = periodAt(schedule, at(now));
  return [iso(start), iso(end)];
};
const monthly = (resetAt: string): Schedule => ({ repeat: 'monthly', resetAt: at(resetAt) });

test('the host is not on UTC in this file', () => {
  assert.notEqual(new Date(at('2027-01-01T00:00:00Z')).getTimezoneOffset(), 0);
});

test('only UTC times with Z are accepted', () => {
  assert.equal(parseUtc('2027-01-01T00:00:00Z'), Date.UTC(2027, 0, 1));
  for (const text of [
    '2027-01-01T00:00:00',
    '2027-01-01T00:00:00+00:00',
    '2027-01-01T00:00:00+01:00',
    '2027-01-01',
    '2027-02-30T00:00:00Z',
    '2027-01-01T24:00:00Z',
    '2027-13-01T00:00:00Z',
  ]) {
    assert.equal(parseUtc(text), null, text);
  }
});

test('monthly resets are derived from one reset, past or future', () => {
  for (const reset of ['2027-01-01T00:00:00Z', '2020-05-01T00:00:00Z', '2031-12-01T00:00:00Z']) {
    assert.deepEqual(period(monthly(reset), '2027-03-15T12:00:00Z'), ['2027-03-01T00:00:00Z', '2027-04-01T00:00:00Z']);
  }
});

test('a new period begins exactly at the reset, also across a clock change of the host', () => {
  const schedule = monthly('2027-01-14T00:00:00Z');
  assert.equal(period(schedule, '2027-03-13T23:59:59Z')[1], '2027-03-14T00:00:00Z');
  assert.equal(period(schedule, '2027-03-14T00:00:00Z')[0], '2027-03-14T00:00:00Z');
});

test('a reset on the 31st uses the last day of shorter months and returns to the 31st', () => {
  const schedule = monthly('2027-01-31T00:00:00Z');
  assert.deepEqual(period(schedule, '2027-02-10T00:00:00Z'), ['2027-01-31T00:00:00Z', '2027-02-28T00:00:00Z']);
  assert.deepEqual(period(schedule, '2027-02-28T00:00:00Z'), ['2027-02-28T00:00:00Z', '2027-03-31T00:00:00Z']);
  assert.deepEqual(period(schedule, '2027-04-30T00:00:00Z'), ['2027-04-30T00:00:00Z', '2027-05-31T00:00:00Z']);
  assert.equal(period(schedule, '2028-02-10T00:00:00Z')[1], '2028-02-29T00:00:00Z');
});

test('weekly resets', () => {
  const schedule: Schedule = { repeat: 'weekly', resetAt: at('2027-01-04T06:30:00Z') };
  assert.deepEqual(period(schedule, '2026-12-30T00:00:00Z'), ['2026-12-28T06:30:00Z', '2027-01-04T06:30:00Z']);
  assert.deepEqual(period(schedule, '2027-03-15T06:30:00Z'), ['2027-03-15T06:30:00Z', '2027-03-22T06:30:00Z']);
});
