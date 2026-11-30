import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPool } from '../db.mjs';
import { migrate } from '../migrate.mjs';
import { createPollDraft } from '../polls.mjs';
import { schedulePollCalendar } from '../poll-calendar.mjs';

if (!process.env.TEST_DATABASE_URL || !process.env.TEST_AUTH_URL) throw new Error('Use the disposable local integration runner');
const database = new URL(process.env.TEST_DATABASE_URL);
if (!['127.0.0.1', 'localhost'].includes(database.hostname) || database.pathname !== '/polls_test') throw new Error('Calendar integration tests require the disposable localhost database');

test('calendar publishing is atomic, preserves existing choices/votes, and retries without hooks', async () => {
  const pool = createPool(process.env.TEST_DATABASE_URL);
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const constraint = 'calendar_qa_' + randomUUID().replaceAll('-', '');
  let constraintAdded = false;
  try {
    await migrate(pool);
    assert.equal((await pool.query('SELECT id FROM public.questions WHERE is_active')).rowCount, 0, 'A preceding suite must leave no active poll');
    const now = +(await pool.query('SELECT clock_timestamp() AS now')).rows[0].now;
    const hour = 3600000;
    const entries = ids.map((id, index) => ({
      id, text: `Calendar fixture ${index + 1}: early or late?`, options: ['Early', 'Late'],
      startDate: new Date(now + index * hour).toISOString(), endDate: new Date(now + (index + 1) * hour).toISOString(),
    }));
    const next = (await pool.query('SELECT start_date FROM public.questions WHERE NOT is_draft AND start_date > now() ORDER BY start_date LIMIT 1')).rows[0];
    if (next) assert.ok(Date.parse(entries.at(-1).endDate) < +next.start_date, 'Fixture calendar must fit before the existing future poll');
    async function untouchedData() {
      const result = {};
      for (const [table, key] of [['questions', 'id'], ['options', 'question_id'], ['answers', 'question_id'], ['predictions', 'question_id']]) {
        result[table] = (await pool.query(`SELECT md5(coalesce(string_agg(row_to_json(t)::text, E'\n' ORDER BY id), '')) AS digest
          FROM public.${table} t WHERE NOT (${key} = ANY($1::uuid[]))`, [ids])).rows[0].digest;
      }
      return result;
    }
    const originalData = await untouchedData();
    const hookCount = Number((await pool.query('SELECT count(*) FROM public.hook_events')).rows[0].count);
    const deliveryCount = Number((await pool.query('SELECT count(*) FROM public.hook_deliveries')).rows[0].count);
    await createPollDraft(pool, entries[0]);
    const draftOptions = (await pool.query('SELECT id, text FROM public.options WHERE question_id = $1 ORDER BY id', [ids[0]])).rows;

    // Fail the third INSERT after the earlier draft update/new poll INSERT.
    // The uniquely named, NOT VALID test constraint never scans or rewrites old data.
    const rejectedText = entries[2].text.replaceAll("'", "''");
    await pool.query(`ALTER TABLE public.questions ADD CONSTRAINT ${constraint} CHECK (text <> '${rejectedText}') NOT VALID`);
    constraintAdded = true;
    await assert.rejects(schedulePollCalendar(pool, entries), { code: '23514' });
    await pool.query(`ALTER TABLE public.questions DROP CONSTRAINT ${constraint}`);
    constraintAdded = false;
    assert.deepEqual((await pool.query('SELECT is_draft, is_active, start_date, end_date FROM public.questions WHERE id = $1', [ids[0]])).rows[0], { is_draft: true, is_active: false, start_date: null, end_date: null });
    assert.equal((await pool.query('SELECT id FROM public.questions WHERE id = ANY($1::uuid[])', [ids])).rowCount, 1);
    assert.equal(Number((await pool.query('SELECT count(*) FROM public.hook_events')).rows[0].count), hookCount);
    assert.deepEqual((await pool.query('SELECT id, text FROM public.options WHERE question_id = $1 ORDER BY id', [ids[0]])).rows, draftOptions);

    const result = await schedulePollCalendar(pool, entries);
    assert.deepEqual(result.counts, { created: 2, reusedDrafts: 1, alreadyPublished: 0, active: 1 });
    assert.equal(result.polls[0].is_active, true);
    assert.ok(result.polls.slice(1).every(poll => !poll.is_active));
    assert.deepEqual(result.polls[0].options.map(option => option.id).sort(), draftOptions.map(option => option.id).sort());
    assert.deepEqual(result.polls.map(poll => [poll.start_date, poll.end_date]), entries.map(entry => [entry.startDate, entry.endDate]));
    assert.equal(Number((await pool.query('SELECT count(*) FROM public.hook_events')).rows[0].count), hookCount + 2);
    const activations = (await pool.query(`SELECT payload->'record'->>'id' AS question_id FROM public.hook_events
      WHERE event_type = 'question.activated' AND payload->'record'->>'id' = ANY($1::text[])`, [ids])).rows;
    assert.deepEqual(activations, [{ question_id: ids[0] }], 'Only the immediately eligible poll queues activation');
    assert.equal(Number((await pool.query('SELECT count(*) FROM public.hook_deliveries')).rows[0].count), deliveryCount, 'The operator never sends or drains hooks');

    // Put a real vote and prediction on this test's first poll before retrying.
    const signup = await fetch(process.env.TEST_AUTH_URL + '/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `render-calendar-${randomUUID()}@example.com`, password: 'local-test-password-123' }),
    });
    assert.equal(signup.status, 200);
    const userId = (await signup.json()).user.id;
    const vote = (await pool.query('INSERT INTO public.answers(user_id, question_id, option_id) VALUES ($1, $2, $3) RETURNING id', [userId, ids[0], result.polls[0].options[0].id])).rows[0].id;
    const prediction = (await pool.query('INSERT INTO public.predictions(user_id, question_id, option_id) VALUES ($1, $2, $3) RETURNING id', [userId, ids[0], result.polls[0].options[1].id])).rows[0].id;
    const retries = await Promise.all([schedulePollCalendar(pool, entries), schedulePollCalendar(pool, entries)]);
    for (const retry of retries) {
      assert.deepEqual(retry.polls, result.polls);
      assert.deepEqual(retry.counts, { created: 0, reusedDrafts: 0, alreadyPublished: 3, active: 1 });
    }
    assert.equal((await pool.query('SELECT id FROM public.options WHERE question_id = ANY($1::uuid[])', [ids])).rowCount, 6);
    assert.equal((await pool.query('SELECT id FROM public.answers WHERE id = $1', [vote])).rowCount, 1);
    assert.equal((await pool.query('SELECT id FROM public.predictions WHERE id = $1', [prediction])).rowCount, 1);

    const changed = entries.map(entry => ({ ...entry })); changed[1].text = 'Different content';
    await assert.rejects(schedulePollCalendar(pool, changed), /different poll content/);
    const shifted = entries.map(entry => ({ ...entry, startDate: new Date(Date.parse(entry.startDate) + 60000).toISOString(), endDate: new Date(Date.parse(entry.endDate) + 60000).toISOString() }));
    await assert.rejects(schedulePollCalendar(pool, shifted), /different voting window/);
    const conflictingIds = [randomUUID(), randomUUID(), randomUUID()];
    await assert.rejects(schedulePollCalendar(pool, entries.map((entry, index) => ({ ...entry, id: conflictingIds[index] }))), /overlaps an existing/);
    assert.equal((await pool.query('SELECT id FROM public.questions WHERE id = ANY($1::uuid[])', [conflictingIds])).rowCount, 0);
    await assert.rejects(schedulePollCalendar(pool, [{ ...entries[0], id: randomUUID(), startDate: new Date(now - 2 * hour).toISOString(), endDate: new Date(now - hour).toISOString() }]), /already expired/);

    // An identical historical retry is allowed, but must not run rotation or emit hooks.
    const historical = (await pool.query(`SELECT q.id, q.text, q.start_date, q.end_date,
      array_agg(o.text ORDER BY o.text) AS options FROM public.questions q JOIN public.options o ON o.question_id = q.id
      WHERE NOT q.is_draft AND q.end_date < $1::timestamptz
      GROUP BY q.id HAVING count(*) = 2 ORDER BY q.end_date DESC LIMIT 1`, [entries[0].startDate])).rows[0];
    if (historical) {
      const retry = await schedulePollCalendar(pool, [{ id: historical.id, text: historical.text, options: historical.options, startDate: historical.start_date.toISOString(), endDate: historical.end_date.toISOString() }]);
      assert.deepEqual(retry.counts, { created: 0, reusedDrafts: 0, alreadyPublished: 1, active: 0 });
    }
    assert.equal(Number((await pool.query('SELECT count(*) FROM public.hook_events')).rows[0].count), hookCount + 2);
    assert.equal(Number((await pool.query('SELECT count(*) FROM public.hook_deliveries')).rows[0].count), deliveryCount);
    assert.deepEqual(await untouchedData(), originalData, 'Pre-existing questions, choices, votes, and predictions must be untouched');
  } finally {
    if (constraintAdded) await pool.query(`ALTER TABLE public.questions DROP CONSTRAINT ${constraint}`);
    await pool.end();
  }
});
