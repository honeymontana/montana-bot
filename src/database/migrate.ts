import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';

async function main() {
  if (process.env.NODE_ENV !== 'test')
    throw new Error('Test database initialization requires NODE_ENV=test');
  dotenv.config({ path: '.env.test' });
  if (!process.env.DB_NAME?.endsWith('_test'))
    throw new Error('Expected a disposable database ending in _test');

  const { closeDatabase, withTransaction } = await import('./connection');
  try {
    const root = path.resolve(__dirname, '../..');
    const migrations = (await readdir(path.join(root, 'migrations')))
      .filter((name) => /^\d+_.+\.sql$/.test(name))
      .sort()
      .map((name) => 'migrations/' + name);
    await withTransaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext('montana-bot-test-schema'))");
      await db.query(
        'CREATE TABLE IF NOT EXISTS test_schema_migrations (filename TEXT PRIMARY KEY)'
      );
      const { rows } = await db.query<{ filename: string }>(
        'SELECT filename FROM test_schema_migrations'
      );
      const applied = new Set(rows.map((row) => row.filename));
      for (const file of ['init-db.sql', ...migrations]) {
        if (applied.has(file)) continue;
        await db.query(await readFile(path.join(root, file), 'utf8'));
        await db.query('INSERT INTO test_schema_migrations (filename) VALUES ($1)', [file]);
      }
    });
  } finally {
    await closeDatabase();
  }
}

main().catch((error) => {
  console.error('Test database initialization failed:', error.message);
  process.exitCode = 1;
});
