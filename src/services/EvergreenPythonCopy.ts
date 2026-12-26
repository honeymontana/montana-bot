import { MONTANIUM_COPY_DEFAULTS } from './montaniumCopyDefaults';
import { copyStore } from './DynamicCopyStore';
import { currentOfferCopy } from './MontaniumFreeLessonCopy';
import type { EvergreenSource } from './MontaniumFreeLessonCopy';

export type CourseLesson = 1 | 2 | 3;
export const courseCallback =
  /^(eg_begin|eg_verify|eg_watch[123]|eg_watch_sample|eg_segment\.(?:school|uni|work)|eg_experience\.(?:zero|tried|projects))$/;

export function evergreenSource(parameter: string | undefined): EvergreenSource | null {
  return parameter && /^eg_python(?:_[A-Za-z0-9_-]{1,48})?$/.test(parameter)
    ? parameter as EvergreenSource : null;
}

export function evergreenStart(text: string | undefined): EvergreenSource | null {
  return evergreenSource(/^\/start\s+(\S+)\s*$/.exec(text?.trim() ?? '')?.[1]);
}

const defaults = MONTANIUM_COPY_DEFAULTS['eg-python'];
export const COURSE_WELCOME = defaults.welcome;
export const COURSE_QUESTIONS = defaults.questions;
export const COURSE_LESSONS = defaults.lessons;
export const COURSE_LESSON_3_CAPTION = defaults.lesson_3_caption;

export function courseWelcome(): string {
  return copyStore.egPython().welcome;
}

export function courseQuestions() {
  return copyStore.egPython().questions;
}

export function courseLessonCopy(lesson: CourseLesson) {
  return copyStore.egPython().lessons[String(lesson) as '1' | '2' | '3'];
}

export function courseLesson3Caption(now: number): string {
  return currentOfferCopy(copyStore.egPython().lesson_3_caption, now);
}

export const COURSE_FINAL_SUMMARY = defaults.final_summary;

export function courseFinalSummary(): string {
  return copyStore.egPython().final_summary;
}

export const SAMPLE_INVITE = defaults.sample_invite;

export function sampleInvite(): string {
  return copyStore.egPython().sample_invite;
}

export const SAMPLE_CAPTION = defaults.sample_caption;

export function sampleCaption(): string {
  return copyStore.egPython().sample_caption;
}

export function courseButtons() {
  return copyStore.egPython().buttons;
}

export function courseTimings() {
  return copyStore.egPython().timings;
}

export function courseCopy(text: string): string {
  return text.replace(/[✅📋▶🚀👇]\uFE0F?/gu, '').replace(/(?:,)?[ \t]+без воды/giu, '').trim();
}

export function evergreenSamplePing(now: number): string {
  return currentOfferCopy(copyStore.egPython().sample_ping, now);
}
