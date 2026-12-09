import { AppError } from '../../lib/contract.js';
import type { AppInvocation } from '../../lib/contract.js';
import { z } from 'zod/v3';
import { iso, type Ctx } from './context.js';
import { extractionSetting, type ExtractionSetting } from './coverage.js';
import { touch } from './scope.js';
import { addDays, instantFromLocal, systemZone, todayIn, zonedParts } from '../../lib/time.js';

export const PROMPT_LIMIT = 16000;
export const EXTRACTION_VERSION = 'extract-v1';
export const BRIEFING_VERSION = 'briefing-v1';

/** True only when the owner chose extraction and it is running. Every AI call checks this first. */
export function aiAllowed(ctx: Ctx): boolean {
  const setting = extractionSetting(ctx);
  return setting.enabled && setting.status === 'on';
}

/**
 * When AI work runs. Ri runs it on the person's Claude subscription, so by default it waits for
 * the night: from midnight to 6 am it uses a usage window they're asleep for, instead of competing
 * with their own use during the day. What can't wait runs right away: anything they ask for, and
 * briefings for meetings before the night is over. They can run the queue now, or choose anytime.
 */
export const OVERNIGHT = { from: 0, to: 6 } as const;
export const AI_TIMING_KEY = 'ai.timing';
export const AI_RUN_NOW_KEY = 'ai.runNow';
export const aiTimingSchema = z.enum(['overnight', 'anytime']);
export type AiTiming = z.infer<typeof aiTimingSchema>;
export function aiTiming(ctx: Ctx): AiTiming {
  return ctx.settings.get(AI_TIMING_KEY, aiTimingSchema, 'overnight');
}
export interface AiWindow {
  /** AI work of every kind may run now. */
  open: boolean;
  reason: 'anytime' | 'run_now' | 'overnight' | 'waiting';
  /** When closed, work due before this can't wait: the end of the next night. */
  cutoff: string;
  /** When the next night starts, or now during one. */
  nightStarts: string;
}
/** The window in the computer's own time zone, which is where Ri and its owner are. */
export function aiWindow(ctx: Ctx, zone = systemZone()): AiWindow {
  const now = ctx.now();
  const today = todayIn(zone, now);
  const at = (date: string, hour: number) => instantFromLocal(`${date}T${String(hour).padStart(2, '0')}:00`, zone).instant;
  const hour = zonedParts(now, zone).hour;
  const night = hour >= OVERNIGHT.from && hour < OVERNIGHT.to;
  const endsToday = at(today, OVERNIGHT.to);
  const cutoff = now.toISOString() < endsToday ? endsToday : at(addDays(today, 1), OVERNIGHT.to);
  const nightStarts = night ? now.toISOString() : at(hour < OVERNIGHT.from ? today : addDays(today, 1), OVERNIGHT.from);
  const timing = aiTiming(ctx);
  // Run now lasts until the queue is empty, or until the next night takes over: work that can't
  // run (extraction paused, say) doesn't turn it into anytime.
  const pressed = ctx.settings.get(AI_RUN_NOW_KEY, z.string().nullable(), null);
  const runNow = pressed !== null && now.toISOString() < nextNightAfter(new Date(pressed), zone);
  const reason = timing === 'anytime' ? 'anytime' : runNow ? 'run_now' : night ? 'overnight' : 'waiting';
  return { open: reason !== 'waiting', reason, cutoff, nightStarts };
}
function nextNightAfter(time: Date, zone: string) {
  const day = todayIn(zone, time);
  const date = zonedParts(time, zone).hour < OVERNIGHT.from ? day : addDays(day, 1);
  return instantFromLocal(`${date}T${String(OVERNIGHT.from).padStart(2, '0')}:00`, zone).instant;
}
/** Run what's queued now, then go back to waiting for the night. Ends once nothing is waiting, or when the night starts. */
export function runAiNow(ctx: Ctx) {
  ctx.settings.set(AI_RUN_NOW_KEY, iso(ctx));
  touch(ctx);
}
export function setAiTiming(ctx: Ctx, timing: AiTiming) {
  ctx.settings.set(AI_TIMING_KEY, timing);
  touch(ctx);
}
/** AI work waiting in the queue: extraction, briefings and profiles. */
export function aiWorkWaiting(ctx: Ctx) {
  return Number(ctx.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM work_items WHERE kind IN ('extract', 'briefing') AND state = 'pending'")?.count ?? 0);
}

export class AiUnavailable extends Error {
  constructor(message: string) { super(message); this.name = 'AiUnavailable'; }
}

/**
 * The only path to Ri's bounded AI capability. With extraction off or paused
 * it throws before any capability call. An unsupported harness or denied
 * access marks extraction unavailable and leaves every manual feature alone.
 */
export async function callAi(ctx: Ctx, invocation: Pick<AppInvocation, 'capability'>, prompt: string): Promise<string> {
  if (!aiAllowed(ctx)) throw new AiUnavailable('Relationship extraction is off');
  if (prompt.length > PROMPT_LIMIT) throw new AppError('invalid_input', 'The extraction prompt exceeds its bound');
  try {
    const result = z.object({ text: z.string().max(20000) }).passthrough().parse(await invocation.capability('ai_text', { prompt }));
    return result.text;
  } catch (error) {
    const code = (error as AppError)?.code;
    if (code === 'unsupported' || code === 'forbidden') {
      markUnavailable(ctx, code === 'forbidden' ? 'Ri has not allowed CRM to use bounded AI. Allow it in Sources to extract relationship context' : 'Extraction unavailable. The qualified AI harness is not available on this computer');
      throw new AiUnavailable('Extraction unavailable');
    }
    throw error;
  }
}

export function markUnavailable(ctx: Ctx, reason: string) {
  const setting = extractionSetting(ctx);
  const next: ExtractionSetting = { ...setting, status: 'unavailable', reason: reason.slice(0, 300), updatedAt: iso(ctx) };
  ctx.db.tx(() => { ctx.settings.set('extraction', next); touch(ctx); });
}

/** Parse a model reply as strict JSON. Prose around a single JSON object is tolerated, anything else is rejected. */
export function parseModelJson<T>(text: string, schema: z.ZodType<T>): T | null {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Normalize whitespace so an exact quote survives line wrapping. */
export const squash = (value: string) => value.replace(/\s+/g, ' ').trim();
/** The quote must appear in the source text. Returns the exact source substring or null. */
export function exactPassage(source: string, quote: string): string | null {
  const needle = squash(quote);
  if (needle.length < 8) return null;
  const haystack = squash(source);
  const at = haystack.indexOf(needle);
  return at < 0 ? null : haystack.slice(at, at + needle.length);
}
/** A source label inside a prompt: untrusted data, escaped so it cannot close its own block. */
export const fence = (text: string) => text.replace(/<\/?source[^>]*>/gi, '[tag removed]').replace(/<\/?record[^>]*>/gi, '[tag removed]');
