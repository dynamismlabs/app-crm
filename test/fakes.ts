import { AppError } from '../src/lib/contract.js';
import { calendarEvent, gmailMetadata, gmailRaw, type FakeEvent, type FakeMail } from '../src/crm/fixtures/mail.js';

/**
 * Fictional connector and Ri capabilities with the shapes the host returns.
 * Mailboxes page their search results, report history changes, can expire a
 * history checkpoint and fail a call once to simulate an interrupted page.
 * A provider's "not found" carries its HTTP status (Gmail 404, Calendar 404
 * or 410). Ri's own records have none.
 */
export interface FakeAccount {
  email: string;
  mail: FakeMail[];
  history?: { added?: string[]; deleted?: string[]; trashed?: string[] }[];
  events?: FakeEvent[];
  eventChanges?: FakeEvent[][];
}
export interface FakeOptions {
  pageSize?: number;
  expireHistoryOnce?: boolean;
  failReadOnce?: string;
  revoked?: Set<string>;
  ai?: 'unsupported' | 'forbidden' | ((prompt: string) => string);
  tasks?: Map<string, { id: string; title: string; status: string; deleted?: boolean }>;
  failCreateTaskOnce?: boolean;
  /** The next Calendar sync with a token fails once: 410 as Google answers an expired token, 404 for a calendar that's missing. */
  failSyncOnce?: 404 | 410;
  /** Messages Ri can't read, failing as Ri 0.1.5 did on a long Gmail attachment id: its Zod issues as JSON. */
  unreadable?: Set<string>;
  /** Page tokens of searches before a date (older history) that fail once with a 400, as an old token does. */
  stalePageTokens?: Set<string>;
  /** Calendar events per page of a scan by time. All in one page when unset. */
  eventPageSize?: number;
}
/** Ri's message for a Gmail attachment id past its old 256-character bound, as CRM stored it (cut at 300 characters). */
export const UNREADABLE_JSON = '[ { "code": "too_big", "maximum": 256, "type": "string", "inclusive": true, "exact": false, "message": "String must contain at most 256 character(s)", "path": [ "payload", "parts", 1, "body", "attachmentId" ] }, { "code": "too_big", "maximum": 256, "type": "string", "inclusive": true, "exact": false, "message": "Str';
export function fakeHost(accounts: Record<string, FakeAccount>, options: FakeOptions = {}) {
  const calls: { name: string; input: Record<string, unknown>; account?: string }[] = [];
  const tasks = options.tasks ?? new Map();
  let expired = false, readFailed = false, createFailed = false, syncFailed = false;
  const historyCursor = new Map<string, number>();
  const capability = async (name: string, input: unknown, target?: unknown) => {
    const account = (target as { account?: string } | undefined)?.account;
    const args = (input ?? {}) as Record<string, unknown>;
    calls.push({ name, input: args, account });
    if (account && options.revoked?.has(account)) throw new AppError('revoked', 'Reconnect this account');
    const box = account ? accounts[account] : undefined;
    switch (name) {
      case 'gmail.get_profile': return { emailAddress: box!.email, historyId: '100' };
      case 'gmail.search_messages': {
        // Like Gmail, after: and before: take epoch seconds.
        const query = String(args.query ?? '');
        const after = Number(/after:(\d+)/.exec(query)?.[1] ?? -Infinity), before = Number(/before:(\d+)/.exec(query)?.[1] ?? Infinity);
        const matching = box!.mail.filter((mail) => { const at = Date.parse(mail.date) / 1000; return at > after && at < before; });
        if (args.pageToken && /before:/.test(query) && options.stalePageTokens?.has(String(args.pageToken))) { options.stalePageTokens.delete(String(args.pageToken)); throw new AppError('app_failed', 'provider error 400', 400); }
        const size = Math.min(options.pageSize ?? 20, Number(args.maxResults ?? Infinity));
        const start = args.pageToken ? Number(String(args.pageToken).slice(1)) : 0;
        const slice = matching.slice(start, start + size);
        return { messages: slice.map((mail) => ({ id: mail.id, threadId: mail.threadId ?? mail.id })), ...(start + size < matching.length ? { nextPageToken: `p${start + size}` } : {}) };
      }
      case 'gmail.list_history': {
        if (options.expireHistoryOnce && !expired) { expired = true; throw new AppError('not_found', 'History expired', 404); }
        // Like Gmail, the same start position always returns the same changes.
        const start = Number(args.startHistoryId ?? 100);
        const index = Math.max(0, Math.round((start - 100) / 20));
        const page = box!.history?.[index];
        void historyCursor;
        const record = page ? [{
          messagesAdded: (page.added ?? []).map((id) => ({ message: { id, threadId: box!.mail.find((mail) => mail.id === id)?.threadId ?? id, labelIds: ['INBOX'] } })),
          messagesDeleted: (page.deleted ?? []).map((id) => ({ message: { id } })),
          labelsAdded: (page.trashed ?? []).map((id) => ({ message: { id }, labelIds: ['TRASH'] })),
        }] : [];
        return { historyId: String(page ? start + 20 : start), history: record };
      }
      case 'gmail.get_message': {
        const mail = box!.mail.find((item) => item.id === args.messageId);
        if (!mail) throw new AppError('not_found', 'gone', 404);
        return gmailMetadata(mail);
      }
      case 'gmail.read_message': {
        if (options.failReadOnce === args.messageId && !readFailed) { readFailed = true; throw new AppError('timeout', 'The provider timed out'); }
        if (options.unreadable?.has(String(args.messageId))) throw new AppError('app_failed', UNREADABLE_JSON);
        const mail = box!.mail.find((item) => item.id === args.messageId);
        if (!mail) throw new AppError('not_found', 'gone', 404);
        return gmailRaw(mail);
      }
      case 'google_calendar.list_calendars': return { calendars: [{ id: box!.email, summary: box!.email, primary: true }] };
      case 'google_calendar.sync_events': {
        if (args.syncToken) {
          if (options.failSyncOnce && !syncFailed) { syncFailed = true; throw new AppError('not_found', options.failSyncOnce === 410 ? 'Sync token is no longer valid' : 'Not Found', options.failSyncOnce); }
          const step = Number(String(args.syncToken).replace('sync-', ''));
          const changes = box!.eventChanges?.[step] ?? [];
          return { events: changes.map(calendarEvent), nextSyncToken: `sync-${step + (changes.length ? 1 : 0)}`, calendarTimeZone: 'America/Denver' };
        }
        // A scan by time: events ending after timeMin and starting before timeMax, a page at a time.
        const from = args.timeMin ? Date.parse(String(args.timeMin)) : -Infinity, to = args.timeMax ? Date.parse(String(args.timeMax)) : Infinity;
        const inRange = (box!.events ?? []).filter((event) => Date.parse(event.end) > from && Date.parse(event.start) < to);
        const size = options.eventPageSize ?? Infinity;
        const start = args.pageToken ? Number(String(args.pageToken).slice(1)) : 0;
        const slice = inRange.slice(start, start + size);
        return { events: slice.map(calendarEvent), ...(start + size < inRange.length ? { nextPageToken: `e${start + size}` } : { nextSyncToken: 'sync-0' }), calendarTimeZone: 'America/Denver' };
      }
      case 'create_task': {
        if (options.failCreateTaskOnce && !createFailed) { createFailed = true; throw new AppError('busy', 'Ri is busy'); }
        const key = String(args.operationId);
        if (!tasks.has(key)) tasks.set(key, { id: `task-${tasks.size + 1}`, title: String(args.title), status: 'open' });
        const task = tasks.get(key)!;
        return { id: task.id, title: task.title, status: task.status };
      }
      case 'get_task': {
        const task = [...tasks.values()].find((item) => item.id === args.id);
        if (!task || task.deleted) throw new AppError('not_found', 'That Ri record is no longer available');
        return { id: task.id, title: task.title, status: task.status, completedAt: task.status === 'done' ? '2026-10-16T00:00:00Z' : null };
      }
      case 'ai_text': {
        if (!options.ai) throw new AppError('forbidden', 'Not allowed');
        // Ri's words when its model service can't run here.
        if (options.ai === 'unsupported') throw new AppError('unsupported', "Ri's model service for apps needs the Claude subscription harness");
        if (options.ai === 'forbidden') throw new AppError('forbidden', 'Bounded app AI unavailable');
        return { text: options.ai(String(args.prompt)) };
      }
    }
    throw new AppError('unsupported', `Unexpected capability ${name}`);
  };
  return { capability, calls, tasks, count: (name: string) => calls.filter((call) => call.name === name).length };
}

/** A small correspondence world for two accounts. Dates sit inside the 90-day window of 2026-10-15. */
export const OWNER = 'owner@personal.example', OWNER_WORK = 'owner@studio.example';
export function mail(id: string, partial: Partial<FakeMail> & Pick<FakeMail, 'from' | 'to' | 'body'>): FakeMail {
  return { id, subject: partial.subject ?? `Subject ${id}`, date: partial.date ?? '2026-10-10T15:00:00.000Z', ...partial } as FakeMail;
}
