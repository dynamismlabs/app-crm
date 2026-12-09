import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Ctx } from '../src/crm/domain/context.js';
import { call, hub, job, owner, setup, teardown, chat } from './helpers.js';
import { fakeHost, mail, OWNER, OWNER_WORK, UNREADABLE_JSON, type FakeAccount } from './fakes.js';
import { plainError } from '../src/lib/data.js';
import { calendarCheckpointSchema, gmailSyncStep, mailCheckpointSchema, newMailCheckpoint, UNREADABLE_LIMIT, type MailCheckpoint } from '../src/lib/sources.js';
import { AppError } from '../src/lib/contract.js';

let ctx: Ctx | null = null;
beforeEach(async () => { ctx = await setup({ now: new Date().toISOString(), realTime: true }); });
afterEach(() => { teardown(ctx); ctx = null; });

const recent = (daysAgo: number, hour = 15) => new Date(Date.now() - daysAgo * 864e5 + hour * 0).toISOString();

function world(): Record<string, FakeAccount> {
  return {
    personal: {
      email: OWNER,
      mail: [
        mail('p1', { from: OWNER, to: ['Maya Chen <maya@northstar.example>'], subject: 'Portfolio', body: 'I would be happy to introduce you to the research lead.', sent: true, date: recent(5), messageId: '<p1@personal.example>' }),
        mail('p2', { from: 'Maya Chen <maya@northstar.example>', to: [OWNER], subject: 'Re: Portfolio', body: 'Thank you!\n\nBest,\nMaya Chen\nDesign lead, Northstar\nmaya.chen@northstar.example', date: recent(4), inReplyTo: '<p1@personal.example>' }),
        mail('p3', { from: 'Design Weekly <news@designweekly.example>', to: [OWNER], subject: 'This week in design', body: 'Read more', date: recent(3), headers: { 'List-Unsubscribe': '<https://designweekly.example/u>', 'List-Id': 'weekly.designweekly.example' } }),
        mail('p4', { from: 'Stranger <stranger@unknown.example>', to: [OWNER], subject: 'Hello', body: 'We have never met.', date: recent(2) }),
        mail('p5', { from: 'Bookings <no-reply@hotel.example>', to: [OWNER], subject: 'Your stay', body: 'Confirmation', date: recent(2) }),
      ],
      events: [
        { id: 'e-small', summary: 'Portfolio discussion', start: new Date(Date.now() + 864e5).toISOString(), end: new Date(Date.now() + 864e5 + 36e5).toISOString(), attendees: [{ email: OWNER, self: true, organizer: true }, { email: 'maya@northstar.example', displayName: 'Maya Chen' }, { email: 'kai@northstar.example', displayName: 'Kai Moreno' }] },
        { id: 'e-webinar', summary: 'Design systems webinar', start: new Date(Date.now() - 2 * 864e5).toISOString(), end: new Date(Date.now() - 2 * 864e5 + 36e5).toISOString(), attendees: [{ email: OWNER, self: true }, ...Array.from({ length: 100 }, (_, index) => ({ email: `attendee${index}@webinar.example` }))] },
        { id: 'e-room', summary: 'Planning', start: new Date(Date.now() - 864e5).toISOString(), end: new Date(Date.now() - 864e5 + 36e5).toISOString(), attendees: [{ email: OWNER, self: true }, { email: 'room-4@resource.calendar.google.com', resource: true }, { email: 'lee@fieldwork.example', displayName: 'Lee Park' }] },
      ],
    },
    work: {
      email: OWNER_WORK,
      mail: [
        mail('w1', { from: OWNER_WORK, to: ['Jordan Bell <jordan@fieldwork.example>'], cc: ['Priya Shah <priya@fieldwork.example>'], subject: 'Scope', body: 'I will send the revised proposal by Friday.', sent: true, date: recent(6), threadId: 'tw', messageId: '<w1@studio.example>' }),
        mail('w2', { from: 'Jordan Bell <jordan@fieldwork.example>', to: [OWNER_WORK], subject: 'Re: Scope', body: 'Sounds good.', date: recent(5), threadId: 'tw', inReplyTo: '<w1@studio.example>' }),
        mail('w3', { from: 'Support <support@fieldwork.example>', to: [OWNER_WORK], subject: 'Ticket', body: 'Your ticket was updated', date: recent(4) }),
      ],
    },
  };
}

async function drain(caller: Parameters<typeof call>[2], max = 40) {
  const summaries: { kind: string; source: string }[] = [];
  for (let index = 0; index < max; index++) {
    const result = await call('run_background_step', {}, caller);
    if (!result.ran) break;
    summaries.push(result.ran);
  }
  return summaries;
}
const names = async (caller = owner()) => (await call('list_people', { limit: 100 }, caller)).items.map((item: { name: string }) => item.name).sort();

describe('bounded Gmail and Calendar sync', () => {
  it('creates people only from sent mail, confirmed direct replies and small meetings with the owner, and leaves out bulk, no-reply, list and large-event senders', async () => {
    const host = fakeHost(world());
    const scheduled = job([{ account: 'personal' }, { account: 'personal', binding: 'calendar' }, { account: 'work' }], host.capability);
    await drain(scheduled);
    expect(await names()).toEqual(['Jordan Bell', 'Kai Moreno', 'Lee Park', 'Maya Chen', 'Priya Shah']);
    const sources = await call('list_sources', {}, owner(['personal', 'work']));
    expect(sources.exclusions.bulk).toBeGreaterThanOrEqual(2);
    expect(sources.largeEvents).toBe(1);
    expect(sources.incomingOnly).toBe(1);
    // A shared inbox is never one person.
    expect((await call('search_people', { text: 'support', limit: 10 }, owner())).items).toEqual([]);
    // Every connector call carried the job's own account.
    expect(host.calls.filter((item) => item.name.startsWith('gmail.') || item.name.startsWith('google_calendar.')).every((item) => ['personal', 'work'].includes(item.account!))).toBe(true);
  });

  it('two accounts sync independently, and one account\'s backfill cannot starve the other', async () => {
    const big = world();
    big.personal.mail.push(...Array.from({ length: 60 }, (_, index) => mail(`bulk-sent-${index}`, { from: OWNER, to: [`friend${index}@friends.example`], body: `Note ${index}`, sent: true, date: recent(10 + index / 10) })));
    const host = fakeHost(big, { pageSize: 10 });
    const scheduled = job([{ account: 'personal' }, { account: 'work' }], host.capability);
    const ran = await drain(scheduled, 6);
    const sources = ran.map((item) => item.source);
    expect(sources.slice(0, 4)).toContain('account:work');
    expect(new Set(sources.slice(0, 2)).size).toBe(2);
  });

  it('reads each message once across duplicate delivery and resumes an interrupted page without duplicates', async () => {
    const accounts = world();
    accounts.personal.history = [{ added: ['p1', 'p2'] }];
    const host = fakeHost(accounts, { failReadOnce: 'p2' });
    const scheduled = job([{ account: 'personal' }], host.capability);
    await drain(scheduled);
    // The failed step rolled back. Continue retries it from the last committed checkpoint.
    expect(ctx!.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM interactions WHERE external_id = 'p2'")!.count).toBe(0);
    for (let index = 0; index < 6; index++) await call('continue_import', { source: 'account:personal' }, owner(['personal'], host.capability));
    const interactions = ctx!.db.all<{ external_id: string }>("SELECT external_id FROM interactions WHERE source_key = 'account:personal'");
    expect(interactions.filter((row) => row.external_id === 'p2').length).toBe(1);
    expect(ctx!.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM interactions WHERE external_id = 'p1'")!.count).toBe(1);
    expect(await names()).toContain('Maya Chen');
    const failedOnce = host.calls.filter((item) => item.name === 'gmail.read_message' && item.input.messageId === 'p2').length;
    expect(failedOnce).toBeGreaterThanOrEqual(2);
  });

  // Ri names a provider's 404 or 410 not_found since dynamismlabs/ri#7. A hub from before it sends
  // provider_error with the status in the message, which CRM still reads.
  const HUBS = [['by its code', false], ['by its message, from a hub before ri#7', true]] as const;

  it.each(HUBS)('restarts a bounded rescan of the history window when the history cursor expires, %s', async (_, beforeRi7) => {
    hub.beforeRi7 = beforeRi7;
    const accounts = world();
    accounts.personal.history = [{ added: [] }];
    const host = fakeHost(accounts, { expireHistoryOnce: true });
    const scheduled = job([{ account: 'personal' }], host.capability);
    await drain(scheduled);
    for (let index = 0; index < 4; index++) await call('continue_import', { source: 'account:personal' }, owner(['personal'], host.capability));
    const account = ctx!.accounts.get('personal', 'mail')!;
    expect((account.checkpoint as { rescans: number }).rescans).toBe(1);
    expect(ctx!.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM interactions WHERE source_key = 'account:personal' AND external_id = 'p1'")!.count).toBe(1);
    // The window is searched after its start and older history before it: never the whole mailbox in one search.
    expect(host.calls.filter((item) => item.name === 'gmail.search_messages').every((item) => /after:\d+|before:\d+/.test(String(item.input.query)))).toBe(true);
  });

  it.each(HUBS)('restarts a calendar\'s window when its sync token expires (410), and keeps the token when the calendar is missing (404), %s', async (_, beforeRi7) => {
    hub.beforeRi7 = beforeRi7;
    const accounts = world();
    // Only the calendar is lent, so each continue_import runs the calendar step.
    const calendarOnly = (capability: ReturnType<typeof fakeHost>['capability']) => ({ ...owner([], capability), accounts: [{ account: 'personal', binding: 'calendar' as const }] });
    const checkpoint = () => (ctx!.accounts.get('personal', 'calendar')!.checkpoint as Record<string, { phase: string; syncToken: string | null; resets: number }>).primary;
    const step = async (failSyncOnce?: 404 | 410) => {
      const host = fakeHost(accounts, { failSyncOnce });
      await call('continue_import', { source: 'account:personal' }, calendarOnly(host.capability));
      return host;
    };
    await drain(job([{ account: 'personal', binding: 'calendar' }], fakeHost(accounts).capability));
    expect(checkpoint()).toMatchObject({ phase: 'incremental', syncToken: 'sync-0', resets: 0 });

    // A missing calendar: a fresh scan couldn't find it either, so the token waits for it.
    const missing = await step(404);
    expect(missing.calls.filter((item) => item.name === 'google_calendar.sync_events').map((item) => item.input.syncToken)).toEqual(['sync-0']);
    expect(checkpoint()).toMatchObject({ phase: 'incremental', syncToken: 'sync-0', resets: 0 });
    expect(ctx!.accounts.get('personal', 'calendar')!.status).toBe('error');

    // An expired token: the window starts again from a full scan.
    await step(410);
    expect(checkpoint()).toMatchObject({ phase: 'full', syncToken: null, resets: 1 });
    await step();
    expect(checkpoint()).toMatchObject({ phase: 'incremental', syncToken: 'sync-0', resets: 1 });
    expect(ctx!.accounts.get('personal', 'calendar')!.status).toBe('ready');
  });

  it('marks a message deleted upstream as unavailable without inventing anything else', async () => {
    const accounts = world();
    const host = fakeHost(accounts);
    const scheduled = job([{ account: 'personal' }], host.capability);
    await drain(scheduled);
    accounts.personal.history = [{ deleted: ['p2'] }];
    for (let index = 0; index < 3; index++) await call('continue_import', { source: 'account:personal' }, owner(['personal'], host.capability));
    const row = ctx!.db.get<{ status: string; subject: string | null; evidence_id: string }>("SELECT status, subject, evidence_id FROM interactions WHERE external_id = 'p2'")!;
    expect(row.status).toBe('unavailable');
    expect(row.subject).toBeNull();
    const evidence = ctx!.db.get<{ status: string; blob_digest: string | null; excerpt: string | null }>('SELECT status, blob_digest, excerpt FROM evidence WHERE id = ?', row.evidence_id)!;
    expect(evidence).toEqual({ status: 'unavailable', blob_digest: null, excerpt: null });
    const maya = (await call('list_people', { limit: 10, filters: { text: 'Maya' } }, owner())).items[0];
    const timeline = await call('list_interactions', { subjectKind: 'person', subjectId: maya.id, limit: 10, include: ['email'] }, owner());
    const removed = timeline.items.find((item: { label: string }) => item.label === 'Email no longer available');
    expect(removed.title).toBe('Removed from the mailbox');
    expect(removed.evidenceId).toBeNull();
    expect(timeline.items.length).toBe(2);
  });

  it('keeps a user correction when the same address is ingested again', async () => {
    const accounts = world();
    const host = fakeHost(accounts);
    const scheduled = job([{ account: 'personal' }, { account: 'work' }], host.capability);
    await drain(scheduled);
    const jordan = (await call('list_people', { limit: 10, filters: { text: 'Jordan' } }, owner())).items[0];
    await call('save_person', { id: jordan.id, expectedRevision: jordan.revision, name: 'Jordan B. Bell' }, owner());
    const priya = (await call('list_people', { limit: 10, filters: { text: 'Priya' } }, owner())).items[0];
    const detail = await call('get_person', { id: priya.id }, owner());
    await call('save_person', { id: priya.id, expectedRevision: detail.person.revision, detachKeyIds: [detail.identities[0].keyId] }, owner());
    accounts.work.mail.push(
      mail('w4', { from: OWNER_WORK, to: ['Jordan Bell <jordan@fieldwork.example>', 'Priya Shah <priya@fieldwork.example>'], body: 'Following up', sent: true, date: recent(1) }),
    );
    accounts.work.history = [{ added: ['w4'] }];
    for (let index = 0; index < 4; index++) await call('continue_import', { source: 'account:work' }, owner(['work'], host.capability));
    expect(await names()).toContain('Jordan B. Bell');
    // The detached address is not reattached and no duplicate person is created for it.
    const priyaNow = await call('list_people', { limit: 10, filters: { text: 'priya' } }, owner());
    expect(priyaNow.items.map((item: { name: string }) => item.name)).toEqual(['Priya Shah']);
    const key = ctx!.db.get<{ owner_kind: string; decision: string }>("SELECT owner_kind, decision FROM identity_keys WHERE normalized = 'priya@fieldwork.example'")!;
    expect(key).toEqual({ owner_kind: 'none', decision: 'user' });
  });

  it('records calendar events as scheduled or past without implying attendance, and keeps canceled events as canceled', async () => {
    const accounts = world();
    const host = fakeHost(accounts);
    const scheduled = job([{ account: 'personal', binding: 'calendar' }], host.capability);
    await drain(scheduled);
    // Canceled after the first import.
    accounts.personal.eventChanges = [[{ ...accounts.personal.events![0], cancelled: true }]];
    const lee = (await call('list_people', { limit: 10, filters: { text: 'Lee' } }, owner())).items[0];
    const timeline = await call('list_interactions', { subjectKind: 'person', subjectId: lee.id, limit: 10 }, owner());
    expect(timeline.items[0].label).toBe('Past calendar event');
    expect(timeline.items[0].detail).toBe('Calendar entry. Attendance not inferred');
    const maya = (await call('list_people', { limit: 10, filters: { text: 'Maya' } }, owner())).items[0];
    expect(maya.nextMeeting.title).toBe('Portfolio discussion');
    expect((await call('list_interactions', { subjectKind: 'person', subjectId: maya.id, limit: 10 }, owner())).items[0].label).toBe('Meeting scheduled');
    // Co-attendance never creates an affiliation or relationship between attendees.
    expect(ctx!.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM affiliations')!.count).toBe(0);
    await call('continue_import', { source: 'account:personal' }, owner(['personal'], host.capability));
    await call('continue_import', { source: 'account:personal' }, owner(['personal'], host.capability));
    const after = await call('list_interactions', { subjectKind: 'person', subjectId: maya.id, limit: 10 }, owner());
    expect(after.items[0].label).toBe('Canceled calendar event');
    expect((await call('get_person', { id: maya.id }, owner())).header.nextMeeting).toBeNull();
  });

  it('a revoked account needs reconnecting while the other account keeps syncing', async () => {
    const host = fakeHost(world(), { revoked: new Set(['work']) });
    const scheduled = job([{ account: 'personal' }, { account: 'work' }], host.capability);
    await drain(scheduled);
    const sources = await call('list_sources', {}, owner(['personal', 'work']));
    const work = sources.accounts.find((item: { account: string; kind: string }) => item.account === 'work' && item.kind === 'mail');
    expect(work.status).toBe('reconnect');
    expect(work.lastError).toMatch(/Reconnect/);
    expect(await names()).toContain('Maya Chen');
  });

  it('a job sees only its own accounts and the schedule action is not callable by a chat', async () => {
    const host = fakeHost(world());
    await drain(job([{ account: 'personal' }], host.capability));
    expect(host.calls.every((item) => !item.account || item.account === 'personal')).toBe(true);
    expect(await names()).not.toContain('Jordan Bell');
    await expect(call('run_background_step', {}, chat('c-1', null))).rejects.toThrow(/unavailable/);
  });
});

describe('a message Ri cannot read', () => {
  const personalMail = async () => (await call('list_sources', {}, owner(['personal']))).accounts.find((item: { account: string; kind: string }) => item.account === 'personal' && item.kind === 'mail');
  const checkpoint = () => JSON.parse(ctx!.db.get<{ checkpoint: string }>("SELECT checkpoint FROM app_source_accounts WHERE account = 'personal' AND kind = 'mail'")!.checkpoint) as MailCheckpoint;
  const saveCheckpoint = (value: MailCheckpoint) => ctx!.db.run("UPDATE app_source_accounts SET checkpoint = ? WHERE account = 'personal' AND kind = 'mail'", JSON.stringify(value));
  // The schedule's next mail step, now. Only mail is granted to the job, so it is always the mail step.
  const mailStepNow = async (capability: Parameters<typeof job>[1]) => {
    ctx!.db.run("UPDATE app_jobs SET next_eligible_at = ? WHERE kind = 'mail'", new Date(Date.now() - 1000).toISOString());
    const result = await call('run_background_step', {}, job([{ account: 'personal' }], capability));
    expect(result.ran?.kind).toBe('mail');
    return result;
  };

  it('is set aside, and the rest of the account keeps updating', async () => {
    // Ri 0.1.5 refused messages with a long attachment id. Every account stopped at its first one.
    const host = fakeHost(world(), { unreadable: new Set(['p2', 'p4']), pageSize: 2 });
    await drain(job([{ account: 'personal' }], host.capability));
    const account = await personalMail();
    expect(account.status).toBe('ready');
    expect(account.lastError).toBeNull();
    expect(account.setAside).toEqual({ count: 2, reason: "Ri couldn't read what the account sent back (payload.parts.1.body.attachmentId: String must contain at most 256 character(s))" });
    expect(await names()).toContain('Maya Chen');
    expect(ctx!.db.get("SELECT 1 FROM interactions WHERE external_id = 'p2'")).toBeUndefined();
  });

  it('is read once Ri can read it, an hour later', async () => {
    const unreadable = new Set(['p2']);
    const host = fakeHost(world(), { unreadable });
    await drain(job([{ account: 'personal' }], host.capability));
    expect((await personalMail()).setAside.count).toBe(1);
    // Not yet due: tried again after an hour.
    await mailStepNow(host.capability);
    expect(host.calls.filter((item) => item.name === 'gmail.read_message' && item.input.messageId === 'p2')).toHaveLength(1);
    unreadable.clear();
    const value = checkpoint();
    saveCheckpoint({ ...value, unreadable: value.unreadable.map((entry) => ({ ...entry, at: new Date(Date.now() - 61 * 60_000).toISOString() })) });
    await mailStepNow(host.capability);
    expect((await personalMail()).setAside).toEqual({ count: 0, reason: null });
    expect(ctx!.db.get("SELECT 1 FROM interactions WHERE external_id = 'p2'")).toBeTruthy();
  });

  it('an account that stopped after failing again and again is tried again on its own', async () => {
    const host = fakeHost(world());
    const scheduled = job([{ account: 'personal' }], host.capability);
    await drain(scheduled);
    // Eight failed tries in a row stop a job. Before, only an account Ri refused was ever tried again.
    const earlier = new Date(Date.now() - 31 * 60_000).toISOString();
    ctx!.db.run("UPDATE app_jobs SET state = 'failed', attempts = 8, updated_at = ?, last_error = ? WHERE kind = 'mail'", earlier, UNREADABLE_JSON);
    ctx!.db.run("UPDATE app_source_accounts SET status = 'error', last_error = ? WHERE kind = 'mail'", UNREADABLE_JSON);
    // What was stored before reads as a sentence, not as JSON cut short.
    expect((await personalMail()).lastError).toBe("Ri couldn't read what the account sent back (payload.parts.1.body.attachmentId: String must contain at most 256 character(s))");
    await call('run_background_step', {}, scheduled);
    const account = await personalMail();
    expect(account.status).toBe('ready');
    expect(account.lastError).toBeNull();
  });

  it('past the limit, every message failing stops the step and says why', async () => {
    const full: MailCheckpoint = {
      ...newMailCheckpoint(90), lane: 'history', history: { historyId: '100', pageToken: null, checkedAt: null },
      unreadable: Array.from({ length: UNREADABLE_LIMIT }, (_, index) => ({ id: `old-${index}`, threadId: `old-${index}`, at: new Date().toISOString(), reason: 'unreadable', tries: 1 })),
    };
    const capability = async (name: string) => {
      if (name === 'gmail.search_messages') return { messages: [{ id: 'new', threadId: 'new' }] };
      throw new AppError('app_failed', UNREADABLE_JSON);
    };
    await expect(gmailSyncStep({
      invocation: { capability, signal: new AbortController().signal } as never, account: 'personal', binding: 'mail', checkpoint: full, windowDays: 90, query: 'in:sent', deadline: Date.now() + 10_000,
      seen: () => false, ingest: () => {}, skip: () => {}, removed: () => {},
    })).rejects.toThrow(/too_big/);
  });

  it('a step that is not allowed, or Ri being busy, still fails the step rather than setting the message aside', async () => {
    for (const code of ['forbidden', 'busy'] as const) {
      const capability = async (name: string) => {
        if (name === 'gmail.search_messages') return { messages: [{ id: 'm1', threadId: 'm1' }] };
        throw new AppError(code, 'No');
      };
      await expect(gmailSyncStep({
        invocation: { capability, signal: new AbortController().signal } as never, account: 'personal', binding: 'mail', checkpoint: { ...newMailCheckpoint(90), lane: 'history', history: { historyId: '100', pageToken: null, checkedAt: null } }, windowDays: 90, query: 'in:sent', deadline: Date.now() + 10_000,
        seen: () => false, ingest: () => {}, skip: () => {}, removed: () => {},
      })).rejects.toMatchObject({ code });
    }
  });

  it('a stored error that is not JSON is left as it was', () => {
    expect(plainError('Reconnect this account in Ri to resume updates')).toBe('Reconnect this account in Ri to resume updates');
  });
});

describe('what Google hands out is kept whatever its length', () => {
  // Google promises no length for page and sync tokens, history ids or calendar ids. A cap in the
  // checkpoint would stop the account the first time a longer one came back.
  const long = (prefix: string) => prefix + 'x'.repeat(10_000);
  it('a mail checkpoint keeps long page tokens and history ids', () => {
    const value: MailCheckpoint = { ...newMailCheckpoint(90), backfill: { pageToken: long('p'), pages: 1, complete: false, completedAt: null, oldestAt: null }, history: { historyId: long('1'), pageToken: long('h'), checkedAt: null }, unreadable: [{ id: long('m'), threadId: long('t'), at: new Date().toISOString(), reason: 'unreadable', tries: 1 }] };
    expect(mailCheckpointSchema.parse(value)).toEqual(value);
  });
  it('a calendar checkpoint keeps long ids and tokens', () => {
    const value = { version: 1, calendarId: long('c') + '@group.calendar.google.com', pastDays: 365, futureDays: 120, window: { from: '2025-12-09T00:00:00Z', to: '2027-04-08T00:00:00Z' }, phase: 'incremental', pageToken: long('p'), syncToken: long('s'), completedAt: null, lastSuccessAt: null, resets: 0, timeZone: 'America/Argentina/ComodRivadavia', older: { before: '2025-12-09T00:00:00Z', pageToken: long('o'), complete: false, completedAt: null, events: 3, oldestAt: null }, lane: 'older' };
    expect(calendarCheckpointSchema.parse(value)).toEqual(value);
  });
});

describe('older history', () => {
  const yearsAgo = (years: number, days = 0) => recent(365 * years + days);
  /** The world, plus years of mail before the 90-day window. */
  function olderWorld(): Record<string, FakeAccount> {
    const accounts = world();
    accounts.personal.mail.push(
      mail('o1', { from: OWNER, to: ['Ada Byrne <ada@harbor.example>'], subject: 'Harbor project', body: 'OLD BODY that is never stored', sent: true, date: yearsAgo(3), messageId: '<o1@personal.example>' }),
      mail('o2', { from: 'Ada Byrne <ada@harbor.example>', to: [OWNER], subject: 'Re: Harbor project', body: 'OLD REPLY that is never stored', date: yearsAgo(3, -1), inReplyTo: '<o1@personal.example>' }),
      mail('o3', { from: 'Old Stranger <pitch@cold.example>', to: [OWNER], subject: 'A quick question', body: 'We have never met', date: yearsAgo(2) }),
      mail('o4', { from: 'Maya Chen <maya@northstar.example>', to: [OWNER], subject: 'Coffee?', body: 'Coffee next week?', date: yearsAgo(2, 10) }),
      mail('o5', { from: 'Deals <deals@shop.example>', to: [OWNER], subject: 'Sale', body: 'Sale', date: yearsAgo(1), labels: ['INBOX', 'CATEGORY_PROMOTIONS'] }),
    );
    return accounts;
  }
  const interaction = (id: string) => ctx!.db.get<{ id: string; digest: string; evidence_id: string }>("SELECT id, digest, evidence_id FROM interactions WHERE external_id = ?", id);
  const stored = (id: string) => ctx!.db.get<{ blob_digest: string | null; excerpt: string | null }>('SELECT blob_digest, excerpt FROM evidence WHERE id = ?', interaction(id)!.evidence_id)!;
  const mailCheckpoint = (account = 'personal') => mailCheckpointSchema.parse(ctx!.accounts.get(account, 'mail')!.checkpoint);

  it('walks mail before the window from headers alone: old sent mail and replies add people, strangers and bulk stay out, and no text is stored or extracted', async () => {
    const accounts = olderWorld();
    // A Date header carries whole seconds.
    const oldest = new Date(Math.floor(Date.parse(accounts.personal.mail.find((item) => item.id === 'o1')!.date) / 1000) * 1000).toISOString();
    const host = fakeHost(accounts, { ai: () => '{"commitments":[],"resolutions":[],"facts":[],"stages":[]}' });
    await call('set_extraction', { enabled: true }, owner());
    await drain(job([{ account: 'personal' }], host.capability), 80);
    expect(await names()).toContain('Ada Byrne');
    expect(['o1', 'o2', 'o4'].map((id) => !!interaction(id))).toEqual([true, true, true]);
    // A stranger who wrote years ago is neither kept nor raised for review, and bulk mail is left out.
    expect(interaction('o3')).toBeUndefined();
    expect(interaction('o5')).toBeUndefined();
    expect(await names()).not.toContain('Old Stranger');
    expect((await call('list_sources', {}, owner(['personal']))).incomingOnly).toBe(1);
    // Read from headers alone: no body was fetched, none stored, nothing queued for extraction.
    expect(host.calls.some((item) => item.name === 'gmail.read_message' && String(item.input.messageId).startsWith('o'))).toBe(false);
    expect(stored('o1')).toEqual({ blob_digest: null, excerpt: null });
    expect(ctx!.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM work_items WHERE kind = 'extract' AND payload LIKE ?", `%${interaction('o2')!.id}%`)!.count).toBe(0);
    // It searched before the window's start, and finished.
    const checkpoint = mailCheckpoint();
    expect(host.calls.some((item) => item.name === 'gmail.search_messages' && String(item.input.query).includes(`before:${Math.floor(Date.parse(checkpoint.windowStart) / 1000)}`))).toBe(true);
    expect(checkpoint.older).toMatchObject({ complete: true, oldestAt: oldest });
    const sources = await call('list_sources', {}, owner(['personal']));
    expect(sources.accounts.find((item: { kind: string }) => item.kind === 'mail').older).toEqual({ on: true, started: true, complete: true, from: oldest });
  });

  it('can be turned off for an account, and on again to pick up where it was', async () => {
    const host = fakeHost(olderWorld());
    const scheduled = job([{ account: 'personal' }], host.capability);
    await call('configure_source', { sourceAccount: 'personal', kind: 'mail', olderHistory: false }, owner(['personal']));
    await drain(scheduled, 80);
    expect(host.calls.some((item) => item.name === 'gmail.search_messages' && /before:/.test(String(item.input.query)))).toBe(false);
    expect(interaction('o1')).toBeUndefined();
    expect((await call('list_sources', {}, owner(['personal']))).accounts.find((item: { kind: string }) => item.kind === 'mail').older).toMatchObject({ on: false, started: false });
    expect((await call('configure_source', { sourceAccount: 'personal', kind: 'mail', olderHistory: true }, owner(['personal']))).olderHistory).toBe(true);
    await drain(scheduled, 80);
    expect(await names()).toContain('Ada Byrne');
    expect(mailCheckpoint().older.complete).toBe(true);
  });

  it('an account imported before older history existed starts reading it, and a wider window fills in the text of mail read by headers', async () => {
    const accounts = olderWorld();
    // Two hundred days ago: older than 90 days, inside 365.
    accounts.personal.mail.push(mail('o6', { from: OWNER, to: ['Ada Byrne <ada@harbor.example>'], subject: 'Catching up', body: 'It has been a while. FULL TEXT', sent: true, date: recent(200) }));
    const host = fakeHost(accounts);
    const scheduled = job([{ account: 'personal' }], host.capability);
    await call('configure_source', { sourceAccount: 'personal', kind: 'mail', olderHistory: false }, owner(['personal']));
    await drain(scheduled, 80);
    // As v0.2.6 saved it: no `older` in the checkpoint.
    const { older: _older, ...saved } = mailCheckpoint();
    ctx!.accounts.commit('personal', 'mail', saved, 'ready');
    await call('configure_source', { sourceAccount: 'personal', kind: 'mail', olderHistory: true }, owner(['personal']));
    await drain(scheduled, 80);
    expect(stored('o6')).toEqual({ blob_digest: null, excerpt: null });
    expect(interaction('o6')!.digest.startsWith('headers:')).toBe(true);
    await call('configure_source', { sourceAccount: 'personal', kind: 'mail', historyDays: 365 }, owner(['personal']));
    await drain(scheduled, 80);
    expect(host.calls.some((item) => item.name === 'gmail.read_message' && item.input.messageId === 'o6')).toBe(true);
    expect(stored('o6').excerpt).toContain('FULL TEXT');
    expect(interaction('o6')!.digest.startsWith('headers:')).toBe(false);
    expect(ctx!.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM interactions WHERE external_id = 'o6'")!.count).toBe(1);
    // Mail older than the new window stays as it was read.
    expect(stored('o1')).toEqual({ blob_digest: null, excerpt: null });
  });

  it('a page token Gmail no longer takes walks again from the start of the walk, with nothing read twice', async () => {
    const accounts = olderWorld();
    accounts.personal.mail.push(...Array.from({ length: 6 }, (_, index) => mail(`old-sent-${index}`, { from: OWNER, to: [`Friend ${index} <friend${index}@old.example>`], body: 'Old note', sent: true, date: yearsAgo(4, index) })));
    const host = fakeHost(accounts, { pageSize: 2, stalePageTokens: new Set(['p4']) });
    await drain(job([{ account: 'personal' }], host.capability), 120);
    const checkpoint = mailCheckpoint();
    expect(checkpoint.older).toMatchObject({ complete: true, restarts: 1 });
    expect(await names()).toEqual(expect.arrayContaining(['Ada Byrne', 'Friend 0', 'Friend 5']));
    const metadataReads = host.calls.filter((item) => item.name === 'gmail.get_message' && String(item.input.messageId).startsWith('old-sent-'));
    expect(metadataReads.length).toBe(6);
  });

  it('scans every meeting before the calendar window with no start date, and old small meetings add people', async () => {
    const accounts = world();
    const hour = 36e5;
    accounts.personal.events!.push(
      { id: 'old-coffee', summary: 'Intro coffee', start: yearsAgo(4), end: new Date(Date.parse(yearsAgo(4)) + hour).toISOString(), attendees: [{ email: OWNER, self: true, organizer: true }, { email: 'rin@oldfriends.example', displayName: 'Rin Sato' }] },
      { id: 'old-summit', summary: 'Summit', start: yearsAgo(2), end: new Date(Date.parse(yearsAgo(2)) + hour).toISOString(), attendees: [{ email: OWNER, self: true }, ...Array.from({ length: 30 }, (_, index) => ({ email: `guest${index}@summit.example` }))] },
    );
    const oldest = accounts.personal.events!.find((event) => event.id === 'old-coffee')!.start;
    const host = fakeHost(accounts, { eventPageSize: 1 });
    await drain(job([{ account: 'personal', binding: 'calendar' }], host.capability), 80);
    expect(await names()).toContain('Rin Sato');
    const checkpoint = calendarCheckpointSchema.parse((ctx!.accounts.get('personal', 'calendar')!.checkpoint as Record<string, unknown>).primary);
    expect(host.calls.some((item) => item.name === 'google_calendar.sync_events' && item.input.timeMax === checkpoint.window.from && item.input.timeMin === undefined)).toBe(true);
    expect(checkpoint.older).toMatchObject({ complete: true, oldestAt: oldest, before: checkpoint.window.from });
    // Still one record per event, and the large one kept out as before.
    expect(ctx!.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM interactions WHERE external_id LIKE '%old-coffee%'")!.count).toBe(1);
    expect(await names()).not.toContain('guest1@summit.example');
    const sources = await call('list_sources', {}, owner(['personal']));
    expect(sources.accounts.find((item: { kind: string }) => item.kind === 'calendar').older).toEqual({ on: true, started: true, complete: true, from: oldest });
  });

  it('a calendar checkpoint saved before older history parses with it not started', () => {
    const { older: _older, lane: _lane, ...saved } = calendarCheckpointSchema.parse({ version: 1, calendarId: 'primary', pastDays: 365, futureDays: 120, window: { from: '2025-12-09T00:00:00Z', to: '2027-04-08T00:00:00Z' }, phase: 'incremental', pageToken: null, syncToken: 's', completedAt: null, lastSuccessAt: null, resets: 0, timeZone: null });
    expect(calendarCheckpointSchema.parse(saved)).toMatchObject({ older: { before: null, complete: false, pageToken: null }, lane: 'window' });
    const { older: _mail, ...mailSaved } = newMailCheckpoint(90);
    expect(mailCheckpointSchema.parse(mailSaved).older).toEqual({ before: null, pageToken: null, pages: 0, complete: false, completedAt: null, oldestAt: null, restarts: 0 });
  });
});
