import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePollCalendar } from '../poll-calendar.mjs';

const entry = {
  id: '11111111-1111-4111-8111-111111111111', text: 'Beach or mountains?', options: ['Beach', 'Mountains'],
  startDate: '2026-11-30T08:00:00.000Z', endDate: '2026-12-02T17:00:00.000Z',
};
const next = { ...entry, id: '22222222-2222-4222-8222-222222222222', text: 'Tea or coffee?', options: ['Tea', 'Coffee'], startDate: entry.endDate, endDate: '2026-12-04T17:00:00.000Z' };

test('calendar validation canonicalizes explicit UTC timestamps without mutating the manifest', () => {
  const input = [{ ...entry, text: '  Beach or mountains? ', options: [' Beach ', 'Mountains'], startDate: '2026-11-30T08:00:00Z' }, next];
  const before = structuredClone(input);
  assert.deepEqual(validatePollCalendar(input), [entry, next]);
  assert.deepEqual(input, before);
});

test('calendar validation rejects malformed, duplicate, ambiguous, or disjoint windows', () => {
  const invalid = [
    [], null, [{ ...entry, id: 'not-a-uuid' }], [entry, { ...next, id: entry.id }],
    [{ ...entry, text: ' ' }], [{ ...entry, text: 'x'.repeat(301) }],
    [{ ...entry, options: ['Beach'] }], [{ ...entry, options: ['Beach', ' beach '] }],
    [{ ...entry, options: ['Beach', ''] }], [{ ...entry, options: ['Beach', 'x'.repeat(101)] }],
    [{ ...entry, startDate: '2026-11-30T08:00:00' }],
    [{ ...entry, startDate: '2026-11-30T03:00:00-05:00' }],
    [{ ...entry, startDate: '2026-02-30T08:00:00.000Z' }],
    [{ ...entry, endDate: entry.startDate }],
    [entry, { ...next, startDate: '2026-12-02T16:59:59.000Z' }],
    [entry, { ...next, startDate: '2026-12-02T17:00:01.000Z' }], [next, entry],
  ];
  for (const input of invalid) assert.throws(() => validatePollCalendar(input));
});

test('case differences cannot disguise the same UUID', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  assert.throws(() => validatePollCalendar([{ ...entry, id }, { ...next, id: id.toUpperCase() }]), /unique/);
});
