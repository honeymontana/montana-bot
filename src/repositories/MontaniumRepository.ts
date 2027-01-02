import type { PoolClient } from 'pg';
import { pool, withTransaction } from '../database/connection';
import { courseTimings } from '../services/EvergreenPythonCopy';
import type { Segment, Touch } from '../services/MontaniumCopy';
import { adventTimings, endsAt, evergreenTouch, offerEnd } from '../services/MontaniumCopy';
import { freeLessonTimings } from '../services/MontaniumFreeLessonCopy';
import type { LessonFollowup, LessonReceipt, LessonSource } from '../services/MontaniumFreeLessonCopy';
import { cancelWorkQa } from './WorkQaRepository';

const MINUTE = 60_000;
export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const LESSON_PING_DELAY = 15 * MINUTE;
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
const pdfTouches: Touch[] = ['D1', 'D2', 'D3', 'D4'];
const freeTouches: Touch[] = ['FL0', 'FL1', 'FL2', 'FL3'];
const courseTouches: Touch[] = ['EG0', 'EGD1', 'EGD3', 'EGD5', 'EGL12'];
const otherSeries = [...pdfTouches, ...freeTouches];

function activePdfSchedule(): ReadonlyArray<[Touch, number]> {
  const t = adventTimings();
  return [
    ['D1', t.d1_hours * HOUR],
    ['D2', t.d2_hours * HOUR],
    ['D3', t.d3_hours * HOUR],
    ['D4', t.d4_hours * HOUR],
  ];
}

function activeJoinSchedule(): ReadonlyArray<[Touch, number]> {
  const t = adventTimings();
  return [
    ['J1', t.j1_hours * HOUR],
    ['J2', t.j2_hours * HOUR],
  ];
}

function activeLessonSchedule(): ReadonlyArray<[Touch, number]> {
  return [['L1', adventTimings().l1_hours * HOUR]];
}

function activeFreeLessonSchedule(): ReadonlyArray<[Touch, number]> {
  const t = freeLessonTimings();
  return [
    ['FL0', t.fl0_minutes * MINUTE],
    ['FL1', t.fl1_hours * HOUR],
    ['FL2', t.fl2_hours * HOUR],
    ['FL3', t.fl3_hours * HOUR],
  ];
}

function activeCourseSchedule(): ReadonlyArray<[Touch, number]> {
  const t = courseTimings();
  return [
    ['EGD1', t.egd1_hours * HOUR],
    ['EGD3', t.egd3_hours * HOUR],
    ['EGD5', t.egd5_hours * HOUR],
  ];
}

const anchorColumns = {
  pdf: 'pdf_at',
  join: 'join_at',
  lesson: 'lesson_at',
} as const;

function anchorSchedule(event: keyof typeof anchorColumns): ReadonlyArray<[Touch, number]> {
  if (event === 'pdf') return activePdfSchedule();
  if (event === 'join') return activeJoinSchedule();
  return activeLessonSchedule();
}

export interface Lead {
  uid: number;
  enrollment: string | null;
  segment: Segment;
  name: string | null;
  source?: LessonSource;
  course?: true;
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
    [lead.uid, lead.course ? null : lead.enrollment, lead.segment, lead.name]
  );
}

async function queue(
  db: PoolClient, uid: number, touch: Touch, at: Date, evergreen: boolean, lead?: Lead
) {
  if (at.getTime() >= endsAt(touch, evergreen)) return false;
  const result = await db.query(
    `INSERT INTO montanium_v10_delivery (telegram_id,touch,due_at,enrollment_id,source_funnel,status)
    SELECT telegram_id,$2,$3,$4,$5,$6 FROM montanium_v10_people WHERE telegram_id=$1
      AND stopped_at IS NULL AND opted_out_at IS NULL
    ON CONFLICT (telegram_id,touch) DO NOTHING`,
    [uid, touch, at, lead?.enrollment ?? null, lead?.source ?? null,
      evergreenTouch(touch) ? 'eg_pending' : 'pending']
  );
  return result.rowCount === 1;
}

async function hasSeries(db: PoolClient, uid: number, touches: readonly Touch[]) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM montanium_v10_delivery WHERE telegram_id=$1
     AND touch=ANY($2::text[]) AND status IN ('pending','sending','eg_pending','eg_sending') LIMIT 1`,
    [uid, touches]
  );
  return Boolean(rowCount);
}

export class MontaniumRepository {
  constructor(
    private readonly evergreen = false,
    private readonly course = false,
    private readonly workQa = false
  ) {}

  async anchor(lead: Lead, event: keyof typeof anchorColumns, at: Date) {
    const column = anchorColumns[event];
    const schedule = anchorSchedule(event);
    await withTransaction(async (db) => {
      await saveLead(db, lead);
      if (event === 'join') {
        await db.query(
          `UPDATE montanium_v10_people SET last_join_click_at=greatest(last_join_click_at,$2)
           WHERE telegram_id=$1`,
          [lead.uid, at]
        );
      }
      const { rows } = await db.query(
        `UPDATE montanium_v10_people SET ${column}=$2
        WHERE telegram_id=$1 AND ${column} IS NULL AND stopped_at IS NULL AND opted_out_at IS NULL
        RETURNING telegram_id`,
        [lead.uid, at]
      );
      if (!rows.length) return;
      if (event === 'pdf' && await hasSeries(db, lead.uid, [...freeTouches, ...courseTouches])) return;
      for (const [touch, delay] of schedule) {
        await queue(db, lead.uid, touch, new Date(at.getTime() + delay), this.evergreen, lead);
      }
    });
  }

  /** Called after a previous callback was accepted. Recognize standalone keyboards issued by this campaign. */
  async known(uid: number) {
    const { rows } = await pool.query(
      `SELECT enrollment_id,segment,name FROM montanium_v10_people
      WHERE telegram_id=$1 AND opted_out_at IS NULL AND stopped_at IS NULL AND
      (pdf_at IS NOT NULL OR free_lesson_sent_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM montanium_v10_delivery d
        WHERE d.telegram_id=$1 AND d.touch='BFL' AND d.status IN ('sending','sent','uncertain')))`,
      [uid]
    );
    const r = rows[0];
    return r
      ? ({ uid, enrollment: r.enrollment_id, segment: r.segment, name: r.name } as Lead)
      : null;
  }

  async activeSeries(uid: number) {
    return withTransaction(db => hasSeries(db, uid, [...otherSeries, ...courseTouches]));
  }

  async beginCourseDrip(lead: Lead, at: Date) {
    return withTransaction(async db => {
      await saveLead(db, lead);
      if (await hasSeries(db, lead.uid, [...otherSeries, ...courseTouches])) return false;
      return queue(db, lead.uid, 'EG0', at, this.evergreen, lead);
    });
  }

  async hasFreeLesson(uid: number) {
    const { rowCount } = await pool.query(
      'SELECT 1 FROM montanium_v10_people WHERE telegram_id=$1 AND free_lesson_sent_at IS NOT NULL', [uid]
    );
    return Boolean(rowCount);
  }

  async recordKnownSample(uid: number, at: Date) {
    await pool.query(
      `INSERT INTO montanium_v10_people (telegram_id,free_lesson_sent_at) VALUES ($1,$2)
       ON CONFLICT (telegram_id) DO UPDATE
       SET free_lesson_sent_at=coalesce(montanium_v10_people.free_lesson_sent_at,$2)`,
      [uid, at]
    );
  }

  async hasPdf(uid: number) {
    const { rowCount } = await pool.query(
      'SELECT 1 FROM montanium_v10_people WHERE telegram_id=$1 AND coalesce(pdf_sent_at,pdf_at) IS NOT NULL',
      [uid]
    );
    return Boolean(rowCount);
  }

  async recordPdf(lead: Lead, at: Date) {
    await withTransaction(async db => {
      await saveLead(db, { ...lead, enrollment: null });
      await db.query(
        'UPDATE montanium_v10_people SET pdf_sent_at=coalesce(pdf_sent_at,$2) WHERE telegram_id=$1',
        [lead.uid, at]
      );
    });
  }

  async claimLesson(lead: Lead, request: string, source: LessonSource, at: Date, onlyOnce = false) {
    return withTransaction(async db => {
      await saveLead(db, { ...lead, enrollment: null });
      if (onlyOnce) {
        const { rowCount } = await db.query(
          `SELECT 1 FROM montanium_v10_people WHERE telegram_id=$1 AND free_lesson_sent_at IS NOT NULL
           UNION ALL SELECT 1 FROM montanium_free_lesson_delivery
           WHERE telegram_id=$1 AND requested_at >= $2 LIMIT 1`,
          [lead.uid, new Date(at.getTime() - 10 * 60_000)]
        );
        if (rowCount) return false;
      }
      const { rowCount } = await db.query(
        `INSERT INTO montanium_free_lesson_delivery
          (request_key,telegram_id,enrollment_id,source_funnel,requested_at)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT (request_key) DO NOTHING`,
        [request, lead.uid, lead.enrollment, source, at]
      );
      return rowCount === 1;
    });
  }

  async lessonDelivered(
    lead: Lead, request: string, followup: LessonFollowup, at: Date, messageId: number
  ) {
    await withTransaction(async db => {
      await saveLead(db, { ...lead, enrollment: null });
      const { rowCount } = await db.query(
        `UPDATE montanium_free_lesson_delivery SET telegram_message_id=$3
          WHERE request_key=$1 AND telegram_id=$2 AND telegram_message_id IS NULL`,
        [request, lead.uid, messageId]
      );
      if (!rowCount) return;
      const first = await db.query(
        `UPDATE montanium_v10_people SET free_lesson_sent_at=$2
          WHERE telegram_id=$1 AND free_lesson_sent_at IS NULL`,
        [lead.uid, at]
      );
      if (!first.rowCount || followup === 'none') return;
      if (followup === 'ping') {
        const l15Delay = freeLessonTimings().l15_minutes * MINUTE;
        await queue(db, lead.uid, 'L15', new Date(at.getTime() + l15Delay), this.evergreen, lead);
      } else if (followup === 'eg_ping') {
        const egPingDelay = courseTimings().egl12_minutes * MINUTE;
        await queue(db, lead.uid, 'EGL12', new Date(at.getTime() + egPingDelay), this.evergreen, lead);
      } else if (!(await hasSeries(db, lead.uid, [...pdfTouches, ...courseTouches]))) {
        for (const [touch, delay] of activeFreeLessonSchedule()) {
          await queue(db, lead.uid, touch, new Date(at.getTime() + delay), this.evergreen, lead);
        }
      }
    });
  }

  async pendingLessonReports(): Promise<(LessonReceipt & { request: string })[]> {
    const { rows } = await pool.query(
      `SELECT request_key,telegram_id,telegram_message_id,enrollment_id,source_funnel
      FROM montanium_free_lesson_delivery WHERE reported_at IS NULL AND telegram_message_id IS NOT NULL
      ORDER BY requested_at LIMIT 20`
    );
    return rows.map(row => ({
      request: row.request_key, telegram_id: Number(row.telegram_id),
      telegram_message_id: Number(row.telegram_message_id), enrollment_id: row.enrollment_id,
      source_funnel: row.source_funnel,
    }));
  }

  async markLessonReported(request: string) {
    await pool.query(
      'UPDATE montanium_free_lesson_delivery SET reported_at=now() WHERE request_key=$1',
      [request]
    );
  }

  async queueLessonBroadcast(leads: Lead[], at: Date) {
    return withTransaction(async db => {
      let queued = 0;
      for (const lead of leads) {
        await saveLead(db, { ...lead, enrollment: null });
        const { rows } = await db.query(
          'SELECT free_lesson_sent_at FROM montanium_v10_people WHERE telegram_id=$1',
          [lead.uid]
        );
        if (rows[0].free_lesson_sent_at) continue;
        if (await queue(db, lead.uid, 'BFL', at, this.evergreen, lead)) queued += 1;
      }
      return queued;
    });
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
        if (await queue(db, lead.uid, lead.touch, lead.at, this.evergreen)) counts[lead.touch]++;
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
           WHERE telegram_id=$1 AND status IN ('pending','eg_pending')`,
          [uid]
        );
        if (this.workQa) await cancelWorkQa(db, uid, new Date(), 'opted_out');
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
        WHERE telegram_id=$1 AND status IN ('pending','eg_pending')`,
        [uid, reason]
      );
      if (this.workQa) await cancelWorkQa(db, uid, new Date(), reason);
    });
  }

  async expire(at: Date) {
    await pool.query(
      `UPDATE montanium_v10_delivery SET status='expired',changed_at=$1
      WHERE status='pending' AND ($1::timestamptz >= $2 AND
        (touch IN ('L1','D4','J2') OR NOT $5::boolean AND touch IN ('D1','D2','D3','J1'))
        OR touch='B1' AND $1 >= $3 OR touch='B2' AND $1 >= $4)`,
      [at, new Date(offerEnd()), new Date(endsAt('B1')), new Date(endsAt('B2')), this.evergreen]
    );
  }

  async recover(at: Date) {
    // Lack of a result after a process exit does not prove a Telegram send failed.
    await pool.query(
      `UPDATE montanium_v10_delivery SET status='uncertain',changed_at=$1
      WHERE status IN ('sending','eg_sending') AND changed_at < $2`,
      [at, new Date(at.getTime() - 10 * 60_000)]
    );
  }

  async due(at: Date): Promise<Due[]> {
    const { rows } = await pool.query(
      `SELECT p.telegram_id,coalesce(d.enrollment_id,p.enrollment_id) enrollment_id,p.segment,p.name,
        d.touch,d.source_funnel
      FROM montanium_v10_delivery d JOIN montanium_v10_people p USING (telegram_id)
      WHERE (d.status='pending' OR $3::boolean AND d.status='eg_pending')
      AND d.due_at<=$1 AND p.opted_out_at IS NULL AND p.stopped_at IS NULL
      AND ($2::boolean OR d.touch NOT IN ('FL0','FL1','FL2','FL3','L15','BFL'))
      ${this.workQa ? `AND NOT EXISTS (
        SELECT 1 FROM montanium_work_qa q WHERE q.telegram_id=p.telegram_id AND q.finished_at IS NULL
      )` : ''}
      ORDER BY CASE WHEN d.touch LIKE 'J%' THEN 0 WHEN d.touch LIKE 'B%' THEN 1 ELSE 2 END,d.due_at,d.telegram_id LIMIT 60`,
      [at, this.evergreen, this.course]
    );
    return rows.map((r) => ({
      uid: Number(r.telegram_id),
      enrollment: r.enrollment_id,
      segment: r.segment,
      name: r.name,
      touch: r.touch,
      ...(evergreenTouch(r.touch) ? { course: true as const } : {}),
      ...(r.source_funnel ? { source: r.source_funnel } : {}),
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
      if (!person || person.stopped_at || person.opted_out_at
          || now.getTime() >= endsAt(job.touch, this.evergreen))
        return false;
      if (this.workQa && (await db.query(
        'SELECT 1 FROM montanium_work_qa WHERE telegram_id=$1 AND finished_at IS NULL', [job.uid]
      )).rowCount) return false;
      const joined = person.last_join_click_at ?? person.join_at;
      const lessonSent = person.free_lesson_sent_at;
      const courseJob = evergreenTouch(job.touch);
      const pending = courseJob ? 'eg_pending' : 'pending';
      const shortFollowup = job.touch === 'FL0' || job.touch === 'L15' || job.touch === 'EGL12';
      if (courseJob && await hasSeries(db, job.uid, otherSeries)) {
        await db.query(
          "UPDATE montanium_v10_delivery SET status='cancelled',changed_at=$2 WHERE telegram_id=$1 AND status='eg_pending'",
          [job.uid, now]
        );
        return false;
      }
      if (((job.touch === 'BFL' || job.touch === 'EGD1') && lessonSent) ||
          (shortFollowup && joined && lessonSent && new Date(joined) >= new Date(lessonSent))) {
        await db.query(
          `UPDATE montanium_v10_delivery SET status='cancelled',changed_at=$3
           WHERE telegram_id=$1 AND touch=$2 AND status=$4`,
          [job.uid, job.touch, now, pending]
        );
        return false;
      }
      const inFlight = (
        await db.query(
          `SELECT 1 FROM montanium_v10_delivery WHERE telegram_id=$1 AND status IN ('sending','eg_sending')`,
          [job.uid]
        )
      ).rowCount;
      if (inFlight) return false;
      const afterTouch = person.last_touch_at ? new Date(person.last_touch_at).getTime() + DAY : 0;
      const afterJoin =
        (job.touch.startsWith('D') || job.touch.startsWith('FL') || job.touch === 'L15' || courseJob) && joined
          ? new Date(joined).getTime() + 2 * DAY
          : 0;
      const next = Math.max(afterTouch, afterJoin);
      if (next > now.getTime()) {
        await db.query(
          `UPDATE montanium_v10_delivery SET due_at=$3 WHERE telegram_id=$1 AND touch=$2 AND status=$4`,
          [job.uid, job.touch, new Date(next), pending]
        );
        return false;
      }
      const result = await db.query(
        `UPDATE montanium_v10_delivery SET status=$5,changed_at=$3
        WHERE telegram_id=$1 AND touch=$2 AND status=$4 AND due_at <= $3`,
        [job.uid, job.touch, now, pending, courseJob ? 'eg_sending' : 'sending']
      );
      if (result.rowCount !== 1) return false;
      // Invites to try the free material can be followed by the offer after delivery.
      if (job.touch !== 'D1' && job.touch !== 'BFL' && job.touch !== 'EGD1') {
        await db.query('UPDATE montanium_v10_people SET last_touch_at=$2 WHERE telegram_id=$1', [
          job.uid,
          now,
        ]);
      }
      return true;
    });
  }

  async cancelPromotions(uid: number) {
    await pool.query(
      `UPDATE montanium_v10_delivery SET status='cancelled',changed_at=now()
       WHERE telegram_id=$1 AND status IN ('pending','eg_pending')`, [uid]
    );
  }

  async defer(job: Due, at: Date) {
    await pool.query(
      `UPDATE montanium_v10_delivery SET due_at=$3 WHERE telegram_id=$1 AND touch=$2 AND status=$4`,
      [job.uid, job.touch, at, evergreenTouch(job.touch) ? 'eg_pending' : 'pending']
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
    const finish = (db: PoolClient) => db.query(
      `UPDATE montanium_v10_delivery SET status=$3,changed_at=$4,telegram_message_id=$5
      WHERE telegram_id=$1 AND touch=$2 AND status=$6`,
      [job.uid, job.touch, status, at, messageId ?? null, evergreenTouch(job.touch) ? 'eg_sending' : 'sending']
    );
    await withTransaction(async (db) => {
      if (job.touch !== 'EG0' || status !== 'sent') {
        await finish(db);
        return;
      }
      await db.query('SELECT telegram_id FROM montanium_v10_people WHERE telegram_id=$1 FOR UPDATE', [job.uid]);
      if (!(await finish(db)).rowCount) return;
      for (const [touch, delay] of activeCourseSchedule()) {
        await queue(db, job.uid, touch, new Date(at.getTime() + delay), this.evergreen, job);
      }
    });
  }
}
