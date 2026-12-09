import { readFileSync } from 'node:fs';
import { config } from '../config';
import { closeDatabase } from '../database/connection';
import { Historical, MontaniumRepository } from '../repositories/MontaniumRepository';
import { BROADCAST_WINDOWS, legacySegment } from '../services/MontaniumCopy';

async function main() {
  if (!config.montaniumV10.enabled) throw new Error('Montanium v10 is disabled');
  const rows: unknown = JSON.parse(readFileSync(0, 'utf8'));
  if (!Array.isArray(rows) || rows.length > 2000) throw new Error('Invalid broadcast list');
  const seen = new Set<number>();
  const now = Date.now();
  const leads: Historical[] = rows.map((row) => {
    if (!row || (row.touch !== 'B1' && row.touch !== 'B2')) throw new Error('Unknown broadcast');
    const touch: Historical['touch'] = row.touch;
    const [start, end] = BROADCAST_WINDOWS[touch];
    const at = Date.parse(row.at);
    if (
      !Number.isSafeInteger(row.uid) ||
      row.uid <= 0 ||
      seen.has(row.uid) ||
      typeof row.enrollment !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.enrollment) ||
      !(now < at && start <= at && at < end)
    )
      throw new Error('Invalid broadcast recipient or schedule');
    seen.add(row.uid);
    return {
      uid: row.uid,
      enrollment: row.enrollment,
      segment: legacySegment(row.segment),
      name: typeof row.name === 'string' ? row.name.trim().slice(0, 128) || null : null,
      touch,
      at: new Date(at),
    };
  });
  leads.sort((left, right) => left.uid - right.uid);
  console.log(JSON.stringify(await new MontaniumRepository().historical(leads)));
}

main()
  .catch(() => {
    console.error('Montanium broadcast could not be queued');
    process.exitCode = 1;
  })
  .finally(closeDatabase);
