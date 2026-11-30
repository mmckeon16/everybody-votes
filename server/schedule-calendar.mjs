import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool } from './db.mjs';
import { schedulePollCalendar, validatePollCalendar } from './poll-calendar.mjs';

let stage = 'arguments';

async function main(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('Usage: node schedule-calendar.mjs MANIFEST.json\nThe JSON manifest must contain an entries array. Uses DATABASE_URL from the private environment.');
    return;
  }
  if (args.length !== 1 || !args[0] || args[0].startsWith('-')) throw new Error('Invalid arguments');
  stage = 'read-manifest';
  const source = await readFile(resolve(args[0]), 'utf8');
  stage = 'validate-manifest';
  const manifest = JSON.parse(source);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || !Object.hasOwn(manifest, 'entries')) throw new Error('Missing entries');
  const entries = validatePollCalendar(manifest.entries);

  // No database pool or connection exists until the entire manifest is valid.
  stage = 'database-configuration';
  const pool = createPool();
  try {
    stage = 'schedule-calendar';
    const result = await schedulePollCalendar(pool, entries);
    console.log(JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => {
    // File parse errors and database errors can include private contents/URLs.
    console.error(JSON.stringify({ error: 'Calendar operation failed', stage }));
    process.exitCode = 1;
  });
}
