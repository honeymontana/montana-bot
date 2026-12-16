import type { PoolClient } from 'pg';
import { pool, withTransaction } from '../database/connection';
import { copyStore } from '../services/DynamicCopyStore';

const DAY = 24 * 60 * 60_000;
const reservationTimeout = 10 * 60_000;

export interface WorkQaJob {
  uid: number;
  step: number;
  entered: boolean;
}

type CancellationReason = 'opted_out' | 'access' | 'unreachable';
type CloseReason = 'qa_finished' | 'ineligible' | CancellationReason;

export async function cancelWorkQa(db: PoolClient, uid: number, at: Date, reason: CancellationReason) {
  await db.query(
    `UPDATE montanium_work_qa SET finished_at=$2,finish_reason=$3
     WHERE telegram_id=$1 AND finished_at IS NULL`,
    [uid, at, reason]
  );
}

export class WorkQaRepository {
  async enqueue(uid: number, enrollment: string, due: Date): Promise<boolean> {
    return withTransaction(async db => {
      await db.query(
        `INSERT INTO montanium_v10_people (telegram_id,enrollment_id,segment) VALUES ($1,$2,'work')
         ON CONFLICT (telegram_id) DO NOTHING`,
        [uid, enrollment]
      );
      const person = await db.query(
        `SELECT 1 FROM montanium_v10_people
         WHERE telegram_id=$1 AND stopped_at IS NULL AND opted_out_at IS NULL FOR UPDATE`,
        [uid]
      );
      if (!person.rowCount) return false;
      const result = await db.query(
        `INSERT INTO montanium_work_qa (telegram_id,enrollment_id,due_at) VALUES ($1,$2,$3)
         ON CONFLICT (telegram_id) DO NOTHING`,
        [uid, enrollment, due]
      );
      return result.rowCount === 1;
    });
  }

  async held(uid: number): Promise<boolean> {
    const result = await pool.query(
      'SELECT 1 FROM montanium_work_qa WHERE telegram_id=$1 AND finished_at IS NULL',
      [uid]
    );
    return result.rowCount === 1;
  }

  async recover(now: Date) {
    // An interrupted Telegram request can already have reached the recipient.
    await pool.query(
      `UPDATE montanium_work_qa SET reserved_at=NULL,finished_at=coalesce(finished_at,$1),
         finish_reason=coalesce(finish_reason,'uncertain')
       WHERE reserved_at < $2`,
      [now, new Date(now.getTime() - reservationTimeout)]
    );
  }

  async due(now: Date): Promise<WorkQaJob[]> {
    const { rows } = await pool.query<{
      telegram_id: string;
      step: number;
      entered: boolean;
    }>(
      `SELECT telegram_id,step,qa_entered_at IS NOT NULL AS entered
       FROM montanium_work_qa
       WHERE due_at<=$1 AND finished_at IS NULL AND reserved_at IS NULL
       ORDER BY due_at,telegram_id LIMIT 60`,
      [now]
    );
    return rows.map(row => ({ uid: Number(row.telegram_id), step: row.step, entered: row.entered }));
  }

  async defer(job: WorkQaJob, due: Date, enteredAt: Date | null = null) {
    await pool.query(
      `UPDATE montanium_work_qa SET due_at=$3,qa_entered_at=coalesce(qa_entered_at,$4)
       WHERE telegram_id=$1 AND step=$2 AND finished_at IS NULL AND reserved_at IS NULL`,
      [job.uid, job.step, due, enteredAt]
    );
  }

  async close(job: WorkQaJob, now: Date, reason: CloseReason) {
    await pool.query(
      `UPDATE montanium_work_qa SET finished_at=$3,finish_reason=$4
       WHERE telegram_id=$1 AND step=$2 AND finished_at IS NULL AND reserved_at IS NULL`,
      [job.uid, job.step, now, reason]
    );
  }

  async reserve(job: WorkQaJob, now: Date): Promise<boolean> {
    return withTransaction(async db => {
      // The existing Montanium sender takes this same lock before every offer.
      const { rows: [person] } = await db.query<{
        opted_out_at: Date | null;
        stopped_at: Date | null;
        last_touch_at: Date | null;
      }>(
        `SELECT opted_out_at,stopped_at,last_touch_at FROM montanium_v10_people
         WHERE telegram_id=$1 FOR UPDATE`,
        [job.uid]
      );
      if (!person) return false;
      if (person.opted_out_at || person.stopped_at) {
        await cancelWorkQa(db, job.uid, now, person.opted_out_at ? 'opted_out' : 'access');
        return false;
      }
      const inFlight = await db.query(
        `SELECT 1 FROM montanium_v10_delivery
         WHERE telegram_id=$1 AND status IN ('sending','eg_sending') LIMIT 1`,
        [job.uid]
      );
      if (inFlight.rowCount) return false;
      const afterLastTouch = new Date((person.last_touch_at?.getTime() ?? 0) + DAY);
      if (afterLastTouch > now) {
        await db.query(
          `UPDATE montanium_work_qa SET due_at=greatest(due_at,$3)
           WHERE telegram_id=$1 AND step=$2 AND finished_at IS NULL AND reserved_at IS NULL`,
          [job.uid, job.step, afterLastTouch]
        );
        return false;
      }
      const reserved = await db.query(
        `UPDATE montanium_work_qa SET reserved_at=$3
         WHERE telegram_id=$1 AND step=$2 AND due_at<=$3 AND finished_at IS NULL
           AND reserved_at IS NULL AND qa_entered_at IS NULL`,
        [job.uid, job.step, now]
      );
      if (!reserved.rowCount) return false;
      await db.query('UPDATE montanium_v10_people SET last_touch_at=$2 WHERE telegram_id=$1', [
        job.uid,
        now,
      ]);
      return true;
    });
  }

  async confirmed(job: WorkQaJob, reservedAt: Date, sentAt: Date, messageId: number) {
    const followup = copyStore.workQa().timings.followup_days[job.step];
    const delay = followup === undefined ? null : followup * DAY;
    await pool.query(
      `UPDATE montanium_work_qa
       SET reserved_at=NULL,sent_message_ids=array_append(sent_message_ids,$5::bigint),
         first_sent_at=coalesce(first_sent_at,$4),
         step=CASE WHEN finished_at IS NULL AND $6::bigint IS NOT NULL THEN step+1 ELSE step END,
         due_at=CASE WHEN finished_at IS NULL AND $6 IS NOT NULL
           THEN coalesce(first_sent_at,$4) + $6 * interval '1 millisecond' ELSE due_at END,
         finished_at=CASE WHEN $6 IS NULL THEN coalesce(finished_at,$4) ELSE finished_at END,
         finish_reason=CASE WHEN $6 IS NULL THEN coalesce(finish_reason,'completed') ELSE finish_reason END
       WHERE telegram_id=$1 AND step=$2 AND reserved_at=$3`,
      [job.uid, job.step, reservedAt, sentAt, messageId, delay]
    );
  }

  async failed(job: WorkQaJob, reservedAt: Date, now: Date, reason: 'unreachable' | 'uncertain') {
    await pool.query(
      `UPDATE montanium_work_qa SET reserved_at=NULL,finished_at=coalesce(finished_at,$4),
         finish_reason=coalesce(finish_reason,$5)
       WHERE telegram_id=$1 AND step=$2 AND reserved_at=$3`,
      [job.uid, job.step, reservedAt, now, reason]
    );
  }
}
