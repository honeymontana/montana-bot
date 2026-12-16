import { pool, withTransaction } from '../database/connection';
import { courseTimings } from '../services/EvergreenPythonCopy';
import type { CourseLesson } from '../services/EvergreenPythonCopy';
import type { EvergreenSource, LessonReceipt } from '../services/MontaniumFreeLessonCopy';
import type { Lead } from './MontaniumRepository';

const minute = 60_000;
const hour = 60 * minute;
type CourseAction = 'announce' | 'reminder' | 'reminder_24h' | 'waiting' | 'finish';

export type CourseLead = Lead & { enrollment: string; source: EvergreenSource; course: true };

export interface CourseRun {
  opened: CourseLesson;
  version: number;
  action: CourseAction | null;
}

export interface CourseDue extends CourseLead, CourseRun {
  action: CourseAction;
}

type VideoClaim =
  | { kind: 'unavailable' }
  | { kind: 'already' }
  | { kind: 'send'; version: number | null };

function nextAfter(lesson: CourseLesson): CourseAction {
  return lesson === 3 ? 'finish' : 'announce';
}

function afterVideo(at: Date, _lesson: CourseLesson): Date {
  return new Date(at.getTime() + courseTimings().after_video_minutes * minute);
}

export class EvergreenPythonRepository {
  async current(lead: CourseLead): Promise<CourseRun | undefined> {
    const { rows } = await pool.query<CourseRun>(
      `SELECT opened,version,next_action AS action FROM montanium_eg_python_runs
       WHERE enrollment_id=$1 AND telegram_id=$2`,
      [lead.enrollment, lead.uid]
    );
    return rows[0];
  }

  async open(lead: CourseLead, at: Date, member = false) {
    const firstReminder = courseTimings().lesson1_reminder_minutes * minute;
    const { rowCount } = await pool.query(
      `INSERT INTO montanium_eg_python_runs
        (enrollment_id,telegram_id,segment,name,source_funnel,opened,next_action,due_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (enrollment_id) DO UPDATE
       SET opened=3,next_action=NULL,due_at=NULL,version=montanium_eg_python_runs.version+1
       WHERE $9::boolean AND montanium_eg_python_runs.telegram_id=$2`,
      [lead.enrollment, lead.uid, lead.segment, lead.name, lead.source, member ? 3 : 1,
        member ? null : 'reminder', member ? null : new Date(at.getTime() + firstReminder), member]
    );
    return rowCount === 1;
  }

  async pause(uid: number) {
    await pool.query(
      `UPDATE montanium_eg_python_runs SET next_action=NULL,due_at=NULL,version=version+1
       WHERE telegram_id=$1 AND next_action IS NOT NULL`, [uid]
    );
  }

  async due(at: Date): Promise<CourseDue[]> {
    const { rows } = await pool.query(
      `SELECT r.* FROM montanium_eg_python_runs r
       LEFT JOIN montanium_v10_people p USING (telegram_id)
       WHERE r.due_at<=$1 AND p.opted_out_at IS NULL
       ORDER BY r.due_at,r.enrollment_id LIMIT 40`, [at]
    );
    return rows.map(row => ({
      uid: Number(row.telegram_id), enrollment: row.enrollment_id, segment: row.segment,
      name: row.name, source: row.source_funnel, course: true, opened: row.opened,
      action: row.next_action, version: row.version,
    }));
  }

  async defer(job: CourseDue, at: Date) {
    await pool.query(
      'UPDATE montanium_eg_python_runs SET due_at=$3 WHERE enrollment_id=$1 AND version=$2',
      [job.enrollment, job.version, at]
    );
  }

  /** Claim and advance the timer only if a video click has not replaced it. */
  async advance(job: CourseDue, at: Date) {
    const timings = courseTimings();
    const announcing = job.action === 'announce';
    const done = job.action === 'finish';
    const opened = announcing ? job.opened + 1 : job.opened;
    let next: CourseAction | null;
    let dueAt: Date | null;
    if (done) {
      next = null;
      dueAt = null;
    } else if (announcing) {
      next = 'reminder';
      const reminderMins = opened === 3 ? timings.lesson3_reminder_minutes : timings.lesson2_reminder_minutes;
      dueAt = new Date(at.getTime() + reminderMins * minute);
    } else if (job.action === 'reminder' && job.opened < 3) {
      next = 'reminder_24h';
      dueAt = new Date(at.getTime() + timings.next_day_reminder_hours * hour);
    } else if (job.action === 'reminder_24h') {
      next = 'waiting';
      dueAt = null;
    } else {
      next = nextAfter(job.opened);
      const unwatchedMins =
        job.opened === 3 ? timings.unwatched_advance_3_minutes : timings.unwatched_advance_12_minutes;
      dueAt = new Date(at.getTime() + unwatchedMins * minute);
    }
    const { rowCount } = await pool.query(
      `UPDATE montanium_eg_python_runs
       SET opened=$4,next_action=$5,due_at=$6,version=version+1
       WHERE enrollment_id=$1 AND version=$2 AND due_at<=$3
       AND NOT EXISTS (SELECT 1 FROM montanium_v10_people p
                       WHERE p.telegram_id=$7 AND p.opted_out_at IS NOT NULL)`,
      [job.enrollment, job.version, at, opened, next, dueAt, job.uid]
    );
    return rowCount === 1;
  }

  async claimVideo(lead: CourseLead, lesson: CourseLesson, at: Date): Promise<VideoClaim> {
    return withTransaction(async db => {
      const { rows } = await db.query<CourseRun>(
        `SELECT opened,version,next_action AS action FROM montanium_eg_python_runs
         WHERE enrollment_id=$1 AND telegram_id=$2 FOR UPDATE`, [lead.enrollment, lead.uid]
      );
      const run = rows[0];
      if (!run) return { kind: 'unavailable' };
      if (run.opened < lesson) {
        if (lesson !== run.opened + 1) return { kind: 'unavailable' };
        const prev = await db.query(
          `SELECT 1 FROM montanium_eg_python_lessons
           WHERE enrollment_id=$1 AND lesson=$2 AND telegram_message_id IS NOT NULL`,
          [lead.enrollment, lesson - 1]
        );
        if (!prev.rowCount) return { kind: 'unavailable' };
      }
      const claim = await db.query(
        `INSERT INTO montanium_eg_python_lessons (enrollment_id,lesson,requested_at)
         VALUES ($1,$2,$3) ON CONFLICT (enrollment_id,lesson) DO UPDATE
         SET requested_at=$3,retryable=FALSE
         WHERE montanium_eg_python_lessons.retryable AND montanium_eg_python_lessons.telegram_message_id IS NULL`,
        [lead.enrollment, lesson, at]
      );
      if (!claim.rowCount) return { kind: 'already' };
      if (lesson < run.opened || !run.action) return { kind: 'send', version: null };
      await db.query(
        `UPDATE montanium_eg_python_runs SET opened=$2,next_action=$3,due_at=$4,version=version+1
         WHERE enrollment_id=$1`,
        [lead.enrollment, lesson, nextAfter(lesson), afterVideo(at, lesson)]
      );
      return { kind: 'send', version: run.version + 1 };
    });
  }

  async delivered(
    lead: CourseLead, lesson: CourseLesson, version: number | null, messageId: number, at: Date, video: boolean
  ) {
    await withTransaction(async db => {
      if (version !== null) {
        await db.query(
          'UPDATE montanium_eg_python_runs SET due_at=$3 WHERE enrollment_id=$1 AND version=$2',
          [lead.enrollment, version, afterVideo(at, lesson)]
        );
      }
      await db.query(
        `UPDATE montanium_eg_python_lessons
         SET telegram_message_id=$3,reported_at=CASE WHEN $4::boolean THEN NULL ELSE $5::timestamptz END
         WHERE enrollment_id=$1 AND lesson=$2 AND telegram_message_id IS NULL`,
        [lead.enrollment, lesson, messageId, video, at]
      );
    });
  }

  async allowRetry(lead: CourseLead, lesson: CourseLesson) {
    await pool.query(
      `UPDATE montanium_eg_python_lessons SET retryable=TRUE
       WHERE enrollment_id=$1 AND lesson=$2 AND telegram_message_id IS NULL`,
      [lead.enrollment, lesson]
    );
  }

  async pendingReports(): Promise<LessonReceipt[]> {
    const { rows } = await pool.query(
      `SELECT l.enrollment_id,l.lesson,l.telegram_message_id,r.telegram_id,r.source_funnel
       FROM montanium_eg_python_lessons l JOIN montanium_eg_python_runs r USING (enrollment_id)
       WHERE l.telegram_message_id IS NOT NULL AND l.reported_at IS NULL
       ORDER BY l.requested_at LIMIT 20`
    );
    return rows.map(row => ({
      enrollment_id: row.enrollment_id, lesson_number: row.lesson, source_funnel: row.source_funnel,
      telegram_id: Number(row.telegram_id), telegram_message_id: Number(row.telegram_message_id),
    }));
  }

  async markReported(receipt: LessonReceipt) {
    await pool.query(
      'UPDATE montanium_eg_python_lessons SET reported_at=now() WHERE enrollment_id=$1 AND lesson=$2',
      [receipt.enrollment_id, receipt.lesson_number]
    );
  }
}
