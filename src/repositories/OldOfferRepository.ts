import { QueryResult, QueryResultRow } from 'pg';
import { query } from '../database/connection';
import { TributeRecord } from '../services/OldOffer';

/** The shared query helper returns any; this keeps the rows typed. */
async function run<Row extends QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<QueryResult<Row>> {
  return (await query(text, params)) as QueryResult<Row>;
}

/** What /old and the yearly upgrade keep in the database (migration 011). */
export interface OldOfferStore {
  wasMember(userId: number): Promise<boolean>;
  rememberMember(userId: number, source: string): Promise<void>;
  hasGrant(userId: number): Promise<boolean>;
  /** Returns true when the person got the upgrade just now. */
  saveGrant(record: TributeRecord, source: string): Promise<boolean>;
  /** expire_at the last renewal reminder was about, if any */
  remindedFor(userId: number): Promise<Date | null>;
  markReminded(userId: number, expireAt: Date, result: string): Promise<void>;
  logShown(
    userId: number,
    offerCase: string,
    price: number | null,
    detail: string | null
  ): Promise<void>;
  summary(): Promise<OldOfferSummary>;
}

export interface OldOfferSummary {
  people: number;
  presses: number;
  /** Each person counted once, by the last answer they got */
  lastCase: Array<{ offerCase: string; people: number }>;
  /** When each person first saw a personal price */
  firstOffers: Array<{ userId: number; at: Date }>;
  grants: number;
  reminders: number;
}

export class OldOfferRepository implements OldOfferStore {
  /** In Montanium before: a main-group row (the bot never deletes them) or a recorded sighting. */
  async wasMember(userId: number): Promise<boolean> {
    const result = await run<{ was_member: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM user_groups ug
         JOIN groups g ON g.id = ug.group_id
         WHERE g.is_main_group AND ug.user_id = $1
       ) OR EXISTS (
         SELECT 1 FROM montanium_alumni WHERE telegram_id = $1
       ) AS was_member`,
      [userId]
    );
    return result.rows[0]?.was_member === true;
  }

  async rememberMember(userId: number, source: string): Promise<void> {
    await run(
      `INSERT INTO montanium_alumni (telegram_id, source) VALUES ($1, $2)
       ON CONFLICT (telegram_id) DO NOTHING`,
      [userId, source]
    );
  }

  async hasGrant(userId: number): Promise<boolean> {
    const result = await run('SELECT 1 FROM forever_grants WHERE telegram_id = $1', [userId]);
    return (result.rowCount ?? 0) > 0;
  }

  async saveGrant(record: TributeRecord, source: string): Promise<boolean> {
    const result = await run<{ inserted: boolean }>(
      `INSERT INTO forever_grants (telegram_id, period, subscription_id, expire_at, status, link, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (telegram_id) DO UPDATE SET
         period = EXCLUDED.period,
         subscription_id = EXCLUDED.subscription_id,
         expire_at = EXCLUDED.expire_at,
         status = EXCLUDED.status,
         link = EXCLUDED.link,
         updated_at = now()
       WHERE (forever_grants.period, forever_grants.subscription_id, forever_grants.expire_at,
              forever_grants.status, forever_grants.link)
             IS DISTINCT FROM
             (EXCLUDED.period, EXCLUDED.subscription_id, EXCLUDED.expire_at,
              EXCLUDED.status, EXCLUDED.link)
       RETURNING (xmax = 0) AS inserted`,
      [
        record.telegramUserId,
        record.period,
        record.subscriptionId,
        new Date(record.expireAt),
        record.status,
        record.link,
        source,
      ]
    );
    return result.rows[0]?.inserted === true;
  }

  async remindedFor(userId: number): Promise<Date | null> {
    const result = await run<{ reminded_for: Date | null }>(
      'SELECT reminded_for FROM forever_grants WHERE telegram_id = $1',
      [userId]
    );
    return result.rows[0]?.reminded_for ?? null;
  }

  async markReminded(userId: number, expireAt: Date, outcome: string): Promise<void> {
    await run(
      `UPDATE forever_grants
       SET reminded_for = $2, reminded_at = now(), reminder_result = $3, updated_at = now()
       WHERE telegram_id = $1`,
      [userId, expireAt, outcome]
    );
  }

  async logShown(
    userId: number,
    offerCase: string,
    price: number | null,
    detail: string | null
  ): Promise<void> {
    await run(
      'INSERT INTO old_offer_log (telegram_id, offer_case, price, detail) VALUES ($1, $2, $3, $4)',
      [userId, offerCase, price, detail]
    );
  }

  async summary(): Promise<OldOfferSummary> {
    const totals = await run<{ people: string; presses: string }>(
      'SELECT COUNT(DISTINCT telegram_id) AS people, COUNT(*) AS presses FROM old_offer_log'
    );
    const lastCase = await run<{ offer_case: string; people: string }>(
      `SELECT offer_case, COUNT(*) AS people FROM (
         SELECT DISTINCT ON (telegram_id) telegram_id, offer_case
         FROM old_offer_log
         ORDER BY telegram_id, created_at DESC, id DESC
       ) last
       GROUP BY offer_case`
    );
    const firstOffers = await run<{ telegram_id: string; at: Date }>(
      `SELECT telegram_id, MIN(created_at) AS at FROM old_offer_log
       WHERE offer_case IN ('old', 'monthly_long', 'monthly_recent')
       GROUP BY telegram_id`
    );
    const grants = await run<{ grants: string; reminders: string }>(
      `SELECT COUNT(*) AS grants,
              COUNT(*) FILTER (WHERE reminder_result = 'sent') AS reminders
       FROM forever_grants`
    );
    return {
      people: Number(totals.rows[0]?.people ?? 0),
      presses: Number(totals.rows[0]?.presses ?? 0),
      lastCase: lastCase.rows.map((row) => ({
        offerCase: row.offer_case,
        people: Number(row.people),
      })),
      firstOffers: firstOffers.rows.map((row) => ({
        userId: Number(row.telegram_id),
        at: row.at,
      })),
      grants: Number(grants.rows[0]?.grants ?? 0),
      reminders: Number(grants.rows[0]?.reminders ?? 0),
    };
  }
}
