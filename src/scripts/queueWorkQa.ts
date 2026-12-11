import { readFileSync } from 'node:fs';
import { config } from '../config';
import { closeDatabase } from '../database/connection';
import { WorkQaRepository } from '../repositories/WorkQaRepository';
import { CrmBridge } from '../services/CrmBridge';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function main() {
  if (!config.montaniumV10.enabled || config.montaniumV10.deliveryPaused) {
    throw new Error('Montanium scheduled delivery is disabled');
  }
  const bridge = CrmBridge.fromSettings(config.crmBridge);
  if (!bridge) throw new Error('CRM bridge is disabled');
  const input: unknown = JSON.parse(readFileSync(0, 'utf8'));
  if (!Array.isArray(input) || input.length > 2000) throw new Error('Invalid recipient list');
  const seen = new Set<number>();
  const candidates = input.map(row => {
    if (!row || !Number.isSafeInteger(row.uid) || row.uid <= 0 || seen.has(row.uid)
        || typeof row.enrollment !== 'string' || !uuid.test(row.enrollment)) {
      throw new Error('Invalid recipient');
    }
    seen.add(row.uid);
    return { uid: row.uid as number, enrollment: row.enrollment as string };
  });
  const repo = new WorkQaRepository();
  const excluded = new Set(config.telegram.adminIds);
  const counts = { candidates: candidates.length, queued: 0, alreadyQueuedOrStopped: 0,
    ineligibleOrInQa: 0, admin: 0, statusUnavailable: 0 };
  for (const { uid, enrollment } of candidates) {
    if (excluded.has(uid)) {
      counts.admin++;
      continue;
    }
    const status = await bridge.workQaStatus(uid);
    if (!status) {
      counts.statusUnavailable++;
      continue;
    }
    if (!status.eligible || status.qa !== 'none') {
      counts.ineligibleOrInQa++;
      continue;
    }
    if (await repo.enqueue(uid, enrollment, new Date())) counts.queued++;
    else counts.alreadyQueuedOrStopped++;
  }
  console.log(JSON.stringify(counts));
  if (counts.statusUnavailable) process.exitCode = 1;
}

main()
  .catch(() => {
    console.error('The QA work series could not be queued');
    process.exitCode = 1;
  })
  .finally(closeDatabase);
