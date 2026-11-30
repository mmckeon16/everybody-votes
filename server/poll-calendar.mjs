import { transaction } from './db.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function timestamp(value) {
  if (typeof value !== 'string' || !utcTimestamp.test(value)) throw new Error('Calendar timestamps must be explicit UTC ISO strings');
  const parsed = new Date(value);
  const canonical = value.replace(/(?:\.(\d{1,3}))?Z$/, (_match, fraction = '') => `.${fraction.padEnd(3, '0')}Z`);
  if (!Number.isFinite(+parsed) || parsed.toISOString() !== canonical) throw new Error('Invalid calendar timestamp');
  return parsed.toISOString();
}

export function validatePollCalendar(entries) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('A nonempty poll calendar is required');
  const ids = new Set();
  const normalized = entries.map(entry => {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !uuid.test(entry.id)) throw new Error('Each calendar poll needs a stable UUID');
    const id = entry.id.toLowerCase();
    if (ids.has(id)) throw new Error('Calendar poll IDs must be unique');
    ids.add(id);
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (!text || text.length > 300) throw new Error('Calendar questions need 1–300 characters');
    if (!Array.isArray(entry.options) || entry.options.length !== 2) throw new Error('Each calendar poll needs exactly two distinct choices');
    const options = entry.options.map(option => typeof option === 'string' ? option.trim() : '');
    if (options.some(option => !option || option.length > 100) || new Set(options.map(option => option.toLowerCase())).size !== 2) throw new Error('Each calendar poll needs two distinct choices of 1–100 characters');
    const startDate = timestamp(entry.startDate), endDate = timestamp(entry.endDate);
    if (Date.parse(endDate) <= Date.parse(startDate)) throw new Error('Each voting window must have increasing timestamps');
    return { id, text, options, startDate, endDate };
  });
  for (let index = 1; index < normalized.length; index++) {
    if (normalized[index - 1].endDate !== normalized[index].startDate) throw new Error('Calendar windows must be chronological and contiguous');
  }
  return normalized;
}

function sameChoices(actual, expected) {
  return actual.length === 2 && JSON.stringify(actual.map(option => option.text).sort()) === JSON.stringify([...expected].sort());
}

// Trusted operator operation only. It neither exposes a route nor sends hooks.
export async function schedulePollCalendar(pool, entries) {
  const calendar = validatePollCalendar(entries);
  return transaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(18271102)');
    const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now;
    const ids = calendar.map(entry => entry.id);
    const existing = new Map((await client.query(`SELECT id, text, start_date, end_date, is_draft, is_active
      FROM public.questions WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [ids])).rows.map(question => [question.id, question]));
    const choices = new Map(ids.map(id => [id, []]));
    for (const option of (await client.query(`SELECT id, question_id, text FROM public.options
      WHERE question_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [ids])).rows) choices.get(option.question_id).push(option);
    const pending = [];
    const counts = { created: 0, reusedDrafts: 0, alreadyPublished: 0, active: 0 };

    // Complete every precondition before changing any question or option.
    for (const entry of calendar) {
      const question = existing.get(entry.id);
      if (question) {
        if (question.text !== entry.text || !sameChoices(choices.get(entry.id), entry.options)) throw new Error('A calendar ID already belongs to different poll content');
        if (!question.is_draft) {
          if (question.start_date.toISOString() !== entry.startDate || question.end_date.toISOString() !== entry.endDate) throw new Error('A published calendar poll has a different voting window');
          counts.alreadyPublished++;
          continue;
        }
        if (question.is_active || question.start_date !== null || question.end_date !== null) throw new Error('Only an unscheduled inactive draft can be reused');
      }
      if (Date.parse(entry.endDate) <= +now) throw new Error('An unpublished calendar window has already expired');
      pending.push(entry);
    }
    const conflict = await client.query(`SELECT id FROM public.questions
      WHERE NOT is_draft AND NOT (id = ANY($1::uuid[])) AND end_date > $2::timestamptz
        AND start_date < $4::timestamptz AND end_date > $3::timestamptz
      LIMIT 1 FOR SHARE`, [ids, now.toISOString(), calendar[0].startDate, calendar.at(-1).endDate]);
    if (conflict.rowCount) throw new Error('The calendar overlaps an existing open or scheduled poll');

    for (const entry of pending) {
      if (existing.has(entry.id)) {
        await client.query(`UPDATE public.questions SET is_draft = false, start_date = $2, end_date = $3
          WHERE id = $1`, [entry.id, entry.startDate, entry.endDate]);
        counts.reusedDrafts++;
      } else {
        await client.query(`INSERT INTO public.questions(id, text, start_date, end_date, is_draft)
          VALUES ($1, $2, $3, $4, false)`, [entry.id, entry.text, entry.startDate, entry.endDate]);
        const inserted = await client.query(`INSERT INTO public.options(question_id, text)
          VALUES ($1, $2), ($1, $3) RETURNING id, question_id, text`, [entry.id, ...entry.options]);
        choices.set(entry.id, inserted.rows);
        counts.created++;
      }
    }
    // Exact retries are read-only, even when a previous voting window has ended.
    if (pending.length) await client.query('SELECT public.rotate_active_question()');
    const scheduled = new Map((await client.query(`SELECT id, text, start_date, end_date, is_active
      FROM public.questions WHERE id = ANY($1::uuid[])`, [ids])).rows.map(question => [question.id, question]));
    const polls = calendar.map(entry => {
      const question = scheduled.get(entry.id);
      return {
        id: question.id, text: question.text,
        options: entry.options.map(text => { const option = choices.get(entry.id).find(choice => choice.text === text); return { id: option.id, text: option.text }; }),
        start_date: question.start_date.toISOString(), end_date: question.end_date.toISOString(), is_active: question.is_active,
      };
    });
    counts.active = polls.filter(poll => poll.is_active).length;
    return { polls, counts };
  });
}
