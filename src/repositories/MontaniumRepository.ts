import type { PoolClient } from 'pg';
import { pool, withTransaction } from '../database/connection';
import type { Segment, Touch } from '../services/MontaniumCopy';
import { endsAt, OFFER_END } from '../services/MontaniumCopy';

export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const pdfSchedule: ReadonlyArray<[Touch, number]> = [
  ['D1', DAY],
  ['D2', 3 * DAY],
  ['D3', 5 * DAY],
  ['D4', 7 * DAY],
];
export const joinSchedule: ReadonlyArray<[Touch, number]> = [
  ['J1', 3 * HOUR],
  ['J2', DAY],
];
const anchors = {
  pdf: { column: 'pdf_at', schedule: pdfSchedule },
  join: { column: 'join_at', schedule: joinSchedule },
  lesson: { column: 'lesson_at', schedule: [['L1', 2 * HOUR]] as const },
};

export interface Lead {
  uid: number;
  enrollment: string | null;
  segment: Segment;
  name: string | null;
}
export interface Due extends Lead {
  touch: Touch;
}
export interface Historical extends Lead {
  touch: 'B1' | 'B2';
  at: Date;
}

async function saveLead(db: PoolClient, lead: Lead) {
  await db.query(
    `INSERT INTO montanium_v10_people (telegram_id,enrollment_id,segment,name)
    VALUES ($1,$2,$3,$4) ON CONFLICT (telegram_id) DO UPDATE SET
      enrollment_id = coalesce(EXCLUDED.enrollment_id,montanium_v10_people.enrollment_id),
      segment = coalesce(EXCLUDED.segment,montanium_v10_people.segment),
      name = coalesce(EXCLUDED.name,montanium_v10_people.name)`,
    [lead.uid, lead.enrollment, lead.segment, lead.name]
  );
}

async function queue(db: PoolClient, uid: number, touch: Touch, at: Date) {
  if (at.getTime() >= endsAt(touch)) return false;
  const result = await db.query(
    `INSERT INTO montanium_v10_delivery (telegram_id,touch,due_at)
    SELECT telegram_id,$2,$3 FROM montanium_v10_people WHERE telegram_id=$1
      AND stopped_at IS NULL AND opted_out_at IS NULL
    ON CONFLICT (telegram_id,touch) DO NOTHING`,
    [uid, touch, at]
  );
  return result.rowCount === 1;
}

export class MontaniumRepository {
  async anchor(lead: Lead, event: keyof typeof anchors, at: Date) {
    const { column, schedule } = anchors[event];
    await withTransaction(async (db) => {
      await saveLead(db, lead);
      const { rows } = await db.query(
        `UPDATE montanium_v10_people SET ${column}=$2
        WHERE telegram_id=$1 AND ${column} IS NULL AND stopped_at IS NULL AND opted_out_at IS NULL
        RETURNING telegram_id`,
        [lead.uid, at]
      );
      if (!rows.length) return;
      for (const [touch, delay] of schedule) {
        await queue(db, lead.uid, touch, new Date(at.getTime() + delay));
      }
    });
  }

  /** Called after a previous callback was accepted. Recognize standalone keyboards issued by this campaign. */
  async known(uid: number) {
    const { rows } = await pool.query(
      `SELECT enrollment_id,segment,name FROM montanium_v10_people
      WHERE telegram_id=$1 AND pdf_at IS NOT NULL AND opted_out_at IS NULL AND stopped_at IS NULL`,
      [uid]
    );
    const r = rows[0];
    return r
      ? ({ uid, enrollment: r.enrollment_id, segment: r.segment, name: r.name } as Lead)
      : null;
  }

  async historical(leads: Historical[]) {
    return withTransaction(async (db) => {
      const counts = { B1: 0, B2: 0 };
      for (const lead of leads) {
        await db.query(
          `INSERT INTO montanium_v10_people (telegram_id,enrollment_id,segment,name)
          VALUES ($1,$2,$3,$4) ON CONFLICT (telegram_id) DO NOTHING`,
          [lead.uid, lead.enrollment, lead.segment, lead.name]
        );
        await db.query(
          'SELECT telegram_id FROM montanium_v10_people WHERE telegram_id=$1 FOR UPDATE',
          [lead.uid]
        );
        const existing = await db.query(
          "SELECT 1 FROM montanium_v10_delivery WHERE telegram_id=$1 AND touch IN ('B1','B2')",
          [lead.uid]
        );
        if (existing.rowCount) continue;
        if (await queue(db, lead.uid, lead.touch, lead.at)) counts[lead.touch]++;
      }
      return counts;
    });
  }

  async opt(uid: number, stopped: boolean) {
    await withTransaction(async (db) => {
      if (stopped) {
        await db.query(
          `INSERT INTO montanium_v10_people (telegram_id,opted_out_at) VALUES ($1,now())
          ON CONFLICT (telegram_id) DO UPDATE SET opted_out_at=now()`,
          [uid]
        );
        await db.query(
          `UPDATE montanium_v10_delivery SET status='cancelled',changed_at=now()
           WHERE telegram_id=$1 AND status='pending'`,
          [uid]
        );
      } else {
        await db.query('UPDATE montanium_v10_people SET opted_out_at=NULL WHERE telegram_id=$1', [
          uid,
        ]);
      }
    });
  }

  async stop(uid: number, reason: 'access' | 'unreachable') {
    await withTransaction(async (db) => {
      await db.query(
        `INSERT INTO montanium_v10_people (telegram_id, stopped_at) VALUES ($1,now())
        ON CONFLICT (telegram_id) DO UPDATE SET stopped_at=coalesce(montanium_v10_people.stopped_at,now())`,
        [uid]
      );
      await db.query(
        `UPDATE montanium_v10_delivery SET status=$2,changed_at=now()
        WHERE telegram_id=$1 AND status='pending'`,
        [uid, reason]
      );
    });
  }

  async expire(at: Date) {
    await pool.query(
      `UPDATE montanium_v10_delivery SET status='expired',changed_at=$1
      WHERE status='pending' AND ($1::timestamptz >= $2
        OR touch='B1' AND $1 >= $3 OR touch='B2' AND $1 >= $4)`,
      [at, new Date(OFFER_END), new Date(endsAt('B1')), new Date(endsAt('B2'))]
    );
  }

  async recover(at: Date) {
    // Lack of a result after a process exit does not prove a Telegram send failed.
    await pool.query(
      `UPDATE montanium_v10_delivery SET status='uncertain',changed_at=$1
      WHERE status='sending' AND changed_at < $2`,
      [at, new Date(at.getTime() - 10 * 60_000)]
    );
  }

  async due(at: Date): Promise<Due[]> {
    const { rows } = await pool.query(
      `SELECT p.telegram_id,p.enrollment_id,p.segment,p.name,d.touch
      FROM montanium_v10_delivery d JOIN montanium_v10_people p USING (telegram_id)
      WHERE d.status='pending' AND d.due_at<=$1 AND p.opted_out_at IS NULL AND p.stopped_at IS NULL
      ORDER BY CASE WHEN d.touch LIKE 'J%' THEN 0 WHEN d.touch LIKE 'B%' THEN 1 ELSE 2 END,d.due_at,d.telegram_id LIMIT 60`,
      [at]
    );
    return rows.map((r) => ({
      uid: Number(r.telegram_id),
      enrollment: r.enrollment_id,
      segment: r.segment,
      name: r.name,
      touch: r.touch,
    }));
  }

  /** Serialize paid/opt-out state and the 24h guard across automation and both broadcasts. */
  async reserve(job: Due, now: Date) {
    return withTransaction(async (db) => {
      const person = (
        await db.query('SELECT * FROM montanium_v10_people WHERE telegram_id=$1 FOR UPDATE', [
          job.uid,
        ])
      ).rows[0];
      if (!person || person.stopped_at || person.opted_out_at || now.getTime() >= endsAt(job.touch))
        return false;
      const inFlight = (
        await db.query(
          `SELECT 1 FROM montanium_v10_delivery WHERE telegram_id=$1 AND status='sending'`,
          [job.uid]
        )
      ).rowCount;
      if (inFlight) return false;
      const afterTouch = person.last_touch_at ? new Date(person.last_touch_at).getTime() + DAY : 0;
      const afterJoin =
        job.touch.startsWith('D') && person.join_at
          ? new Date(person.join_at).getTime() + 2 * DAY
          : 0;
      const next = Math.max(afterTouch, afterJoin);
      if (next > now.getTime()) {
        await db.query(
          `UPDATE montanium_v10_delivery SET due_at=$3 WHERE telegram_id=$1 AND touch=$2 AND status='pending'`,
          [job.uid, job.touch, new Date(next)]
        );
        return false;
      }
      const result = await db.query(
        `UPDATE montanium_v10_delivery SET status='sending',changed_at=$3
        WHERE telegram_id=$1 AND touch=$2 AND status='pending' AND due_at <= $3`,
        [job.uid, job.touch, now]
      );
      if (result.rowCount !== 1) return false;
      // D1 delivers the exercise and the free lesson. Only a sales message consumes the daily limit.
      if (job.touch !== 'D1') {
        await db.query('UPDATE montanium_v10_people SET last_touch_at=$2 WHERE telegram_id=$1', [
          job.uid,
          now,
        ]);
      }
      return true;
    });
  }

  async defer(job: Due, at: Date) {
    await pool.query(
      `UPDATE montanium_v10_delivery SET due_at=$3 WHERE telegram_id=$1 AND touch=$2 AND status='pending'`,
      [job.uid, job.touch, at]
    );
  }

  async canContinue(uid: number) {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM montanium_v10_people
      WHERE telegram_id=$1 AND opted_out_at IS NULL AND stopped_at IS NULL`,
      [uid]
    );
    return rowCount === 1;
  }

  async finish(
    job: Due,
    status: 'sent' | 'partial' | 'uncertain' | 'unreachable' | 'expired',
    at: Date,
    messageId?: number
  ) {
    await pool.query(
      `UPDATE montanium_v10_delivery SET status=$3,changed_at=$4,telegram_message_id=$5
      WHERE telegram_id=$1 AND touch=$2 AND status='sending'`,
      [job.uid, job.touch, status, at, messageId ?? null]
    );
  }
}
