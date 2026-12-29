import { query } from '../database/connection';
import { log } from '../utils/logger';
import type { CrmBridge } from './CrmBridge';

export interface AudienceSnapshot {
  chat_id: number;
  members: number[];
  grants: number[];
  products: number[];
  observed_at: number;
}

/** One read-only snapshot for previews. CRM verifies live membership again before delivery. */
export async function audienceSnapshot(chatId: string, products: number[]): Promise<AudienceSnapshot> {
  const observed = Math.floor(Date.now() / 1000);
  const { rows } = await query(
    `SELECT g.chat_id,
       ARRAY(SELECT u.user_id FROM user_groups u WHERE u.group_id=g.id
             AND u.status IN ('member','admin','creator')) members,
       ARRAY(SELECT telegram_id FROM forever_grants) grants
     FROM groups g WHERE g.is_main_group AND g.chat_id=$1`,
    [chatId]
  );
  if (rows.length !== 1) throw new Error('Main group unavailable');
  return {
    chat_id: Number(rows[0].chat_id),
    members: rows[0].members.map(Number),
    grants: rows[0].grants.map(Number),
    products,
    observed_at: observed,
  };
}

export function startAudienceSync(
  bridge: Pick<CrmBridge, 'reportAudience'>,
  chatId: string,
  products: () => number[]
): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  async function sync() {
    try {
      const snapshot = await audienceSnapshot(chatId, products());
      if (!stopped && !(await bridge.reportAudience(snapshot))) log.warn('CRM audience sync declined');
    } catch {
      log.warn('CRM audience sync unavailable');
    } finally {
      if (!stopped) timer = setTimeout(sync, 60_000);
    }
  }
  void sync();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
