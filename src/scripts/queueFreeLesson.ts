import { readFileSync } from 'node:fs';
import { config } from '../config';
import { closeDatabase } from '../database/connection';
import { Lead, MontaniumRepository } from '../repositories/MontaniumRepository';
import { legacySegment } from '../services/MontaniumCopy';

async function main() {
  const { enabled, freeLessonChatId, freeLessonMessageId } = config.montaniumV10;
  if (!enabled || !freeLessonChatId || !freeLessonMessageId) {
    throw new Error('Montanium free lesson is disabled');
  }
  const input: unknown = JSON.parse(readFileSync(0, 'utf8'));
  if (!Array.isArray(input) || input.length > 2000) throw new Error('Invalid recipient list');
  const seen = new Set<number>();
  const recipients = input.map((row): Lead => {
    if (!row || !Number.isSafeInteger(row.uid) || row.uid <= 0 || seen.has(row.uid)) {
      throw new Error('Invalid recipient');
    }
    if (row.enrollment != null &&
        (typeof row.enrollment !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.enrollment))) {
      throw new Error('Invalid enrollment');
    }
    seen.add(row.uid);
    return {
      uid: row.uid, enrollment: row.enrollment ?? null, source: 'existing_broadcast',
      segment: legacySegment(row.segment),
      name: typeof row.name === 'string' ? row.name.trim().slice(0, 128) || null : null,
    };
  });
  const requested = process.argv[2] ? Date.parse(process.argv[2]) : Date.now();
  if (!Number.isFinite(requested)) throw new Error('Invalid send time');
  recipients.sort((left, right) => left.uid - right.uid);
  const queued = await new MontaniumRepository(true).queueLessonBroadcast(recipients, new Date(requested));
  console.log(JSON.stringify({ queued }));
}

main()
  .catch(() => {
    console.error('Free lesson broadcast could not be queued');
    process.exitCode = 1;
  })
  .finally(closeDatabase);
