/**
 * When AI work runs. Ri runs it on the person's Claude subscription, so by default it waits for
 * the night (midnight to 6 am on this computer). What can't wait runs right away: anything the
 * person asks for, and briefings for meetings before the night is over. "Run now" and "Anytime"
 * are the person's choices. Day and night are this computer's own, so the tests pass in any zone.
 */
import { describe, it, expect, afterEach } from 'vitest';
import type { Ctx } from '../src/crm/domain/context.js';
import { instantFromLocal, systemZone } from '../src/lib/time.js';
import { call, clock, job, owner, setup, teardown } from './helpers.js';
import { fakeHost, mail, OWNER, type FakeAccount } from './fakes.js';

const local = (wall: string) => instantFromLocal(wall, systemZone()).instant;
const DAY = local('2026-10-15T15:00');
const NIGHT = local('2026-10-16T02:00');

let ctx: Ctx | null = null;
afterEach(() => { teardown(ctx); ctx = null; });

function world(): Record<string, FakeAccount> {
  const maya = { email: 'maya@northstar.example', displayName: 'Maya Chen' };
  return { personal: {
    email: OWNER,
    mail: [
      mail('p1', { from: OWNER, to: ['Maya Chen <maya@northstar.example>'], subject: 'Intro', threadId: 't1', messageId: '<p1@x>', date: '2026-10-10T15:00:00.000Z', sent: true, body: 'I will introduce you to the research lead next week.' }),
      mail('p2', { from: 'Maya Chen <maya@northstar.example>', to: [OWNER], subject: 'Re: Intro', threadId: 't1', inReplyTo: '<p1@x>', date: '2026-10-11T15:00:00.000Z', body: 'Thanks! I will send the portfolio by Friday.' }),
    ],
    events: [
      // This evening: before the night is over, so its briefing can't wait.
      { id: 'tonight', summary: 'Portfolio review', start: local('2026-10-15T18:00'), end: local('2026-10-15T19:00'), attendees: [{ email: OWNER, self: true, organizer: true }, maya] },
      // Next week: the night is soon enough.
      { id: 'next-week', summary: 'Planning', start: local('2026-10-21T10:00'), end: local('2026-10-21T11:00'), attendees: [{ email: OWNER, self: true, organizer: true }, maya] },
    ],
  } };
}
/** Each kind of AI work answers in its own format, with one item citing the first record: an empty answer is retried. */
function host() {
  const asked = { extract: 0, briefing: 0, profile: 0 };
  const h = fakeHost(world(), {
    ai: (prompt) => {
      if (prompt.startsWith('You extract relationship context')) { asked.extract++; return '{"commitments":[],"resolutions":[],"facts":[],"stages":[]}'; }
      if (prompt.startsWith('Write a short meeting preparation briefing')) { asked.briefing++; return '{"items":[{"text":"You meet Maya.","kind":"meeting","sources":["R1"]}],"unknowns":[]}'; }
      asked.profile++;
      return '{"summary":[{"text":"Maya leads design at Northstar.","sources":["R1"]}],"now":[],"relationship":[],"threads":[]}';
    },
  });
  return { ...h, asked };
}
const count = (where: string) => ctx!.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM work_items WHERE ${where}`)!.count;
const waiting = () => ({
  extract: count("kind = 'extract' AND state = 'pending'"),
  briefings: count("kind = 'briefing' AND dedupe_key NOT LIKE 'profile:%' AND state = 'pending'"),
  profiles: count("kind = 'briefing' AND dedupe_key LIKE 'profile:%' AND state = 'pending'"),
});
async function drain(caller: Parameters<typeof call>[2], max = 60) {
  for (let index = 0; index < max; index++) if (!(await call('run_background_step', {}, caller)).ran) break;
}
async function started(now: string) {
  ctx = await setup({ now, aiTiming: 'overnight' });
  const h = host();
  await call('set_extraction', { enabled: true }, owner(['personal'], h.capability));
  return { h, scheduled: job([{ account: 'personal' }, { account: 'personal', binding: 'calendar' }], h.capability), me: owner(['personal'], h.capability) };
}
const extraction = async (me: Parameters<typeof call>[2]) => (await call('list_sources', {}, me)).extraction;

describe('AI work waits for the night', () => {
  it('by default: during the day, sync runs, tonight\'s briefing runs and the rest waits for the night', async () => {
    const { h, scheduled, me } = await started(DAY);
    await drain(scheduled);
    expect((await call('list_people', { limit: 10 }, me)).items.map((item: { name: string }) => item.name)).toContain('Maya Chen');
    // Tonight's briefing ran (again when mail brought more about Maya). Next week's waits, with extraction and profiles.
    expect(h.asked).toMatchObject({ extract: 0, profile: 0 });
    expect(h.asked.briefing).toBeGreaterThanOrEqual(1);
    expect(ctx!.db.all<{ external_id: string }>("SELECT i.external_id FROM work_items w JOIN interactions i ON i.id = json_extract(w.payload, '$.meetingId') WHERE w.kind = 'briefing' AND w.state = 'pending' AND w.dedupe_key NOT LIKE 'profile:%'").map((row) => row.external_id)).toEqual([expect.stringContaining('next-week')]);
    expect(waiting().extract).toBeGreaterThan(0);
    expect(waiting().profiles).toBeGreaterThan(0);
    expect(await extraction(me)).toMatchObject({ timing: 'overnight', window: { open: false, reason: 'waiting', nightStarts: local('2026-10-16T00:00') } });
    // The night runs the rest.
    clock.now = new Date(NIGHT);
    expect((await extraction(me)).window).toMatchObject({ open: true, reason: 'overnight' });
    await drain(scheduled);
    expect(waiting()).toEqual({ extract: 0, briefings: 0, profiles: 0 });
    expect(h.asked.extract).toBeGreaterThan(0);
    expect(h.asked.profile).toBeGreaterThan(0);
  });

  it('a briefing or profile the person asks for runs during the day', async () => {
    const { h, scheduled, me } = await started(DAY);
    await drain(scheduled);
    const maya = (await call('list_people', { limit: 10 }, me)).items[0];
    const before = { ...h.asked };
    // Asked about next week's meeting: it runs now, not at its meeting's time.
    await call('request_briefing', { subjectKind: 'person', subjectId: maya.id }, me);
    await call('request_profile', { personId: maya.id }, me);
    for (let index = 0; index < 4; index++) await call('continue_import', { source: 'briefings' }, me);
    expect(h.asked.briefing).toBe(before.briefing + 1);
    expect(h.asked.profile).toBe(before.profile + 1);
    expect(h.asked.extract).toBe(0);
  });

  it('Run now runs what was waiting, then goes back to waiting for the night', async () => {
    const { h, scheduled, me } = await started(DAY);
    await drain(scheduled);
    const { waiting: queued } = await call('run_ai_now', {}, me);
    expect(queued).toBeGreaterThan(0);
    expect((await extraction(me)).window.reason).toBe('run_now');
    await drain(scheduled);
    expect(waiting()).toEqual({ extract: 0, briefings: 0, profiles: 0 });
    expect(h.asked.extract).toBeGreaterThan(0);
    // Nothing left: the next step puts it back on overnight.
    await call('run_background_step', {}, scheduled);
    expect((await extraction(me)).window).toMatchObject({ open: false, reason: 'waiting' });
  });

  it('Run now ends when the night starts, even if what was waiting cannot run', async () => {
    const { scheduled, me } = await started(DAY);
    await drain(scheduled);
    await call('run_ai_now', {}, me);
    // Nothing runs the queue (as when its work can't run), so it is never emptied.
    expect(waiting().extract).toBeGreaterThan(0);
    expect((await extraction(me)).window.reason).toBe('run_now');
    clock.now = new Date(local('2026-10-16T00:30'));
    expect((await extraction(me)).window.reason).toBe('overnight');
    clock.now = new Date(local('2026-10-16T09:00'));
    expect((await extraction(me)).window).toMatchObject({ open: false, reason: 'waiting' });
  });

  it('Anytime runs AI work as it comes in', async () => {
    const { h, scheduled, me } = await started(DAY);
    expect((await call('set_ai_timing', { timing: 'anytime' }, me)).timing).toBe('anytime');
    await drain(scheduled);
    expect(waiting()).toEqual({ extract: 0, briefings: 0, profiles: 0 });
    expect(h.asked.extract).toBeGreaterThan(0);
    expect(await extraction(me)).toMatchObject({ timing: 'anytime', window: { open: true, reason: 'anytime' } });
  });

  it('before midnight, the night ahead is tonight; after 6 am, it is the next one', async () => {
    ctx = await setup({ now: local('2026-10-15T23:30'), aiTiming: 'overnight' });
    expect((await extraction(owner())).window).toMatchObject({ open: false, nightStarts: local('2026-10-16T00:00') });
    clock.now = new Date(local('2026-10-16T05:59'));
    expect((await extraction(owner())).window).toMatchObject({ open: true, reason: 'overnight' });
    clock.now = new Date(local('2026-10-16T06:00'));
    expect((await extraction(owner())).window).toMatchObject({ open: false, nightStarts: local('2026-10-17T00:00') });
  });
});
