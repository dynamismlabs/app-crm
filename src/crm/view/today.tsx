import { useEffect, useState } from 'react';
import { Button, ButtonRow, EmptyState, SegmentedControl, SplitView, StatusLabel, useAppLayout, useQuery, useRiApp } from './kit/index.js';
import type { Commitment, Coverage, Fact, TaskLink } from '../schemas.js';
import { dateLabel, dayLabel, meetingLabel, todayLocal, zone } from './format.js';
import { localDate } from '../../lib/time.js';
import { CommitmentRow, FactRow, PersonWorkspace } from './person.js';
import { birthdaySoon, birthdayText } from './personal.js';
import { CoverageFooter, Failure, Loading, NameLink, TaskStatus, useCrm } from './shared.js';

type FollowItem = { kind: 'commitment'; commitment: Commitment } | { kind: 'task'; task: TaskLink; subject: { kind: string; id: string; name: string } | null };
interface Today {
  meetings: { id: string; at: string; title: string; people: { id: string; name: string }[]; declined: boolean }[];
  iOwe: FollowItem[]; waitingOn: FollowItem[];
  keepInTouch: { id: string; name: string; lastExchangeAt: string | null; intervalDays: number }[];
  birthdays: { id: string; name: string; month: number; day: number; inDays: number; turns: number | null }[];
  review: { suggestions: FollowItem[]; suggestionCount: number; facts: Fact[]; factCount: number; identities: { id: string; summary: string }[]; identityCount: number };
  focusPersonId: string | null; empty: boolean; coverage: Coverage; revision: string;
}
const personOf = (item: FollowItem) => item.kind === 'commitment' ? item.commitment.person : item.subject?.kind === 'person' ? { id: item.subject.id, name: item.subject.name } : null;

export function TodayView() {
  const ui = useCrm();
  const layout = useAppLayout();
  const today = useQuery<Today>('get_today', {});
  const selected = ui.route.record?.kind === 'person' ? ui.route.record.id : null;
  // At wide widths the most relevant person opens beside the list. Narrow frames keep the list first.
  const focus = selected ?? (layout === 'wide' ? today.data?.focusPersonId ?? null : null);
  if (today.error && !today.data) return <Failure error={today.error} reload={today.reload} />;
  if (!today.data) return <Loading label="Loading today" />;
  const data = today.data;
  if (ui.data.owner && ui.data.setup.people === 0 && !selected) return <Welcome coverage={data.coverage} />;
  if (data.empty && !data.review.suggestionCount && !data.review.factCount && !selected) return (
    <div className="pe-stack">
      <EmptyState title="Nothing needs your attention" action={<Button variant="primary" onClick={() => ui.go({ section: 'people', record: null, query: {} })}>Open your people</Button>}>
        No meetings this week, chosen follow-ups or things you are waiting on. CRM never invents urgent work.
      </EmptyState>
      <CoverageFooter coverage={data.coverage} />
    </div>
  );
  const item = (key: string, id: string | null | undefined, top: string, name: string, bottom: string, extra?: React.ReactNode) => id ? (
    <li key={key}>
      <button type="button" className="pe-today-item" aria-current={focus === id ? 'true' : undefined} onClick={() => ui.openPerson(id)}>
        <strong>{name}</strong>
        <span className="pe-today-item__when">{top}</span>
        <span className="pe-today-item__what">{bottom}</span>
        {extra && <span className="pe-today-item__extra">{extra}</span>}
      </button>
    </li>
  ) : null;
  // The week ahead starts now, so with today's meetings over it opens on a later day. Say so.
  const noneLeftToday = data.meetings.length > 0 && localDate(data.meetings[0]!.at, zone) !== todayLocal();
  const list = (
    <nav className="pe-today-list" aria-label="Today">
      <p className="pe-today-intro">Your week with people: who you're meeting, what you owe and who to get back to. Choose someone for their briefing, timeline and notes.</p>
      <section className="pe-today-group">
        <h2>Meetings this week{data.meetings.length > 0 && <span>{data.meetings.length}</span>}</h2>
        {noneLeftToday && <p className="pe-today-empty">No more meetings today.</p>}
        {data.meetings.length ? <ul>{data.meetings.flatMap((meeting) => meeting.people.slice(0, 1).map((person) => item(meeting.id, person.id, meetingLabel(meeting.at), meeting.people.length > 1 ? `${person.name} and ${meeting.people.length - 1} more` : person.name, meeting.title, meeting.declined ? <span className="pe-small">You declined</span> : undefined)))}</ul>
          : <p className="pe-today-empty">No meetings in the next seven days.</p>}
      </section>
      {data.birthdays.length > 0 && (
        <section className="pe-today-group">
          <h2>Birthdays<span>{data.birthdays.length}</span></h2>
          <ul>{data.birthdays.map((entry) => item(`b-${entry.id}`, entry.id, birthdaySoon(entry.inDays), entry.name, `${birthdayText({ month: entry.month, day: entry.day, year: null })}${entry.turns ? ` · turns ${entry.turns}` : ''}`))}</ul>
        </section>
      )}
      <section className="pe-today-group">
        <h2>Next action{data.iOwe.length > 0 && <span>{data.iOwe.length}</span>}</h2>
        {data.iOwe.length ? <ul>{data.iOwe.map((entry) => {
          const who = personOf(entry);
          const label = entry.kind === 'commitment' ? entry.commitment.action : entry.task.title;
          const due = entry.kind === 'commitment' ? entry.commitment.dueDate : entry.task.dueAt?.slice(0, 10) ?? null;
          return who ? item(entry.kind === 'commitment' ? entry.commitment.id : entry.task.id, who.id, due ? dateLabel(due) : '', who.name, label, entry.kind === 'task' && entry.task.status !== 'linked' ? <TaskStatus link={entry.task} /> : undefined)
            : <li key={entry.kind === 'task' ? entry.task.id : entry.commitment.id}><div className="pe-today-item" style={{ cursor: 'default' }}><strong>{label}</strong><span className="pe-today-item__when">{due ? dateLabel(due) : ''}</span></div></li>;
        })}</ul> : <p className="pe-today-empty">No follow-ups chosen.</p>}
      </section>
      {data.waitingOn.length > 0 && (
        <section className="pe-today-group">
          <h2>Waiting on<span>{data.waitingOn.length}</span></h2>
          <ul>{data.waitingOn.map((entry) => { const who = personOf(entry); return item(entry.kind === 'commitment' ? entry.commitment.id : entry.task.id, who?.id, entry.kind === 'commitment' && entry.commitment.occurredAt ? `Since ${dayLabel(entry.commitment.occurredAt)}` : '', who?.name ?? 'Someone', entry.kind === 'commitment' ? entry.commitment.action : entry.task.title); })}</ul>
        </section>
      )}
      {data.keepInTouch.length > 0 && (
        <section className="pe-today-group">
          <h2>Keep in touch<span>{data.keepInTouch.length}</span></h2>
          <ul>{data.keepInTouch.map((person) => item(`k-${person.id}`, person.id, person.lastExchangeAt ? dayLabel(person.lastExchangeAt) : 'Never', person.name, `Every ${person.intervalDays} days`))}</ul>
        </section>
      )}
      {(data.review.suggestionCount > 0 || data.review.factCount > 0 || data.review.identityCount > 0) && (
        <section className="pe-today-group">
          <h2>To review</h2>
          <p className="pe-small pe-muted">{[data.review.suggestionCount ? `${data.review.suggestionCount} suggested commitment${data.review.suggestionCount === 1 ? '' : 's'}` : null, data.review.factCount ? `${data.review.factCount} sourced detail${data.review.factCount === 1 ? '' : 's'}` : null, data.review.identityCount ? `${data.review.identityCount} identity review${data.review.identityCount === 1 ? '' : 's'}` : null].filter(Boolean).join(', ')}.</p>
          <ButtonRow>
            {data.review.suggestionCount > 0 && <Button size="sm" onClick={() => ui.go({ section: 'follow-ups', record: null, query: { filter: 'suggestions' } })}>Review suggestions</Button>}
            {data.review.identityCount > 0 && ui.data.owner && <Button size="sm" variant="quiet" onClick={() => ui.go({ section: 'sources', record: null, query: { panel: 'review' } })}>Review identities</Button>}
          </ButtonRow>
        </section>
      )}
    </nav>
  );
  return (
    <SplitView
      className="pe-today"
      list={list}
      detailOpen={!!focus}
      onBack={() => ui.back({ record: null })}
      backLabel="Back to today"
      detailLabel="Selected person"
      minSplitWidth={900}
      detail={focus ? <PersonWorkspace id={focus} /> : null}
      emptyDetail={<EmptyState compact headingLevel={3} title="Choose someone">Select a meeting or follow-up to see the briefing, timeline and notes.</EmptyState>}
    />
  );
}

/**
 * The first open: three equal ways in, none of them a setup decision. Once
 * CRM is connected to Ri its first sync starts at once, and this screen looks
 * again every few seconds, so it gives way on its own as people arrive.
 */
function Welcome({ coverage }: { coverage: Coverage }) {
  const ui = useCrm();
  const app = useRiApp();
  const { grantedAccounts, hubChecked } = ui.data.setup;
  const linked = app.hubState === 'connected';
  useFirstSync(linked, app.refresh);
  const reading = grantedAccounts > 0;
  return (
    <div className="pe-stack pe-stack--loose">
      <p className="pe-lead">Start with any one of these. Nothing needs to be organized first.</p>
      <ul className="pe-welcome" aria-label="Ways to start">
        <li>
          <h2 className="ri-h3">Connect email and calendar</h2>
          <p>Choose the exact accounts and calendars in Ri. CRM reads the last 90 days of mail and a year of calendar by default (you can change either), keeps what it reads on this computer and never sends anything.</p>
          {reading
            ? <p className="pe-small pe-muted" role="status">{grantedAccounts === 1 ? 'One account is' : `${grantedAccounts} accounts are`} being read. People appear here as each page arrives.</p>
            : linked && !hubChecked
              ? <p className="pe-small pe-muted" role="status">Connected to Ri. CRM is checking which accounts it may read.</p>
              : linked
                ? <>
                    <p className="pe-small pe-muted" role="status">Connected to Ri, but Ri doesn&rsquo;t lend CRM an email or calendar account yet.</p>
                    <Button onClick={() => void app.manageAccess()}>Manage access</Button>
                  </>
                : <>
                    {app.approving && <p className="pe-small pe-muted" role="status">Approve CRM in Ri&rsquo;s window. This page updates when you do.</p>}
                    <Button variant="primary" onClick={() => void app.manageAccess()}>Connect email and calendar</Button>
                  </>}
        </li>
        <li>
          <h2 className="ri-h3">Import contacts</h2>
          <p>A CSV, vCard or LinkedIn connections export. You see a preview before anything is added.</p>
          <Button onClick={() => ui.go({ section: 'sources', record: null, query: { panel: 'import' } })}>Import contacts</Button>
        </li>
        <li>
          <h2 className="ri-h3">Add a person</h2>
          <p>A name is enough. Add an address, company or note whenever it helps.</p>
          <Button onClick={() => ui.go({ section: 'today', record: null, query: { create: 'person' } })}>Add a person</Button>
        </li>
      </ul>
      <CoverageFooter coverage={coverage} />
    </div>
  );
}

/** Ten minutes of looking again: every 5 seconds for the first minute, then every 15. */
const FIRST_SYNC_WATCH = { minutes: 10, early: 5_000, later: 15_000 };
/** While CRM is connected and has no people yet, look again for what the first sync brought. */
function useFirstSync(watching: boolean, refresh: () => Promise<void>) {
  useEffect(() => {
    if (!watching) return;
    const started = Date.now();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      const elapsed = Date.now() - started;
      if (stopped || elapsed > FIRST_SYNC_WATCH.minutes * 60_000) return;
      timer = setTimeout(() => { void refresh().finally(next); }, elapsed < 60_000 ? FIRST_SYNC_WATCH.early : FIRST_SYNC_WATCH.later);
    };
    next();
    return () => { stopped = true; clearTimeout(timer); };
  }, [watching, refresh]);
}

export function FollowUpsView() {
  const ui = useCrm();
  const filter = (ui.route.query.filter as 'i_owe' | 'waiting_on' | 'suggestions' | 'completed') ?? 'i_owe';
  const [pages, setPages] = useState<string[]>([]);
  const list = useQuery<{ items: FollowItem[]; nextCursor: string | null; coverage: Coverage }>('list_commitments', { filter, limit: 50 });
  const more = useQuery<{ items: FollowItem[]; nextCursor: string | null; coverage: Coverage }>('list_commitments', { filter, limit: 100, cursor: pages.at(-1) ?? '' }, { enabled: pages.length > 0 });
  const [extra, setExtra] = useState<FollowItem[]>([]);
  const tasks = (list.data?.items ?? []).flatMap((item) => item.kind === 'task' && item.task.taskId ? [item.task.id] : item.kind === 'commitment' && item.commitment.taskLink?.taskId ? [item.commitment.taskLink.id] : []);
  const checked = useQuery<{ items: TaskLink[] }>('check_follow_ups', { ids: tasks.slice(0, 50) }, { enabled: tasks.length > 0 && ui.data.canWrite });
  void checked;
  useEffect(() => { setPages([]); setExtra([]); }, [filter]);
  useEffect(() => { if (more.data && pages.length) setExtra((current) => [...current, ...more.data!.items]); }, [more.data]);
  const items = [...(list.data?.items ?? []), ...extra];
  const next = pages.length ? more.data?.nextCursor ?? null : list.data?.nextCursor ?? null;
  const emptyText = { i_owe: 'No accepted commitments or chosen Ri follow-ups.', waiting_on: 'Nothing you are waiting on is recorded.', suggestions: 'No suggestions to review.', completed: 'Nothing completed or dismissed yet.' }[filter];
  return (
    <div className="pe-stack pe-stack--loose">
      <SegmentedControl label="Follow-up type" value={filter} onChange={(value) => ui.setQuery({ filter: value === 'i_owe' ? null : value })} options={[{ id: 'i_owe', label: 'I owe' }, { id: 'waiting_on', label: 'Waiting on' }, { id: 'suggestions', label: 'Suggestions' }, { id: 'completed', label: 'Resolved' }]} />
      {filter === 'suggestions' && <p className="pe-small pe-muted">Found in your conversations, each with its source. None becomes a commitment or task until you choose.</p>}
      {list.error && !list.data ? <Failure error={list.error} reload={list.reload} /> : !list.data ? <Loading label="Loading follow-ups" /> : items.length === 0 ? (
        <EmptyState compact title={emptyText}>
          {list.data.coverage.partial ? <>Coverage is partial: {list.data.coverage.summary} Missing evidence is not proof that nothing is owed.</> : filter === 'waiting_on' ? 'No confirming message found in the indexed history either way.' : null}
        </EmptyState>
      ) : (
        <ul className="pe-follow-list" aria-label="Follow-ups">
          {items.map((entry) => (
            <li key={entry.kind === 'commitment' ? entry.commitment.id : entry.task.id} className="pe-follow">
              {entry.kind === 'commitment' ? (
                <>
                  <div className="pe-follow__head">
                    <span className="pe-chips">{entry.commitment.person && <NameLink kind="person" id={entry.commitment.person.id} name={entry.commitment.person.name} />}{entry.commitment.organization && <NameLink kind="company" id={entry.commitment.organization.id} name={entry.commitment.organization.name} />}</span>
                    {entry.commitment.state === 'withdrawn' || entry.commitment.state === 'completed' || entry.commitment.state === 'dismissed' ? <StatusLabel tone={entry.commitment.state === 'completed' ? 'success' : 'neutral'}>{entry.commitment.state === 'completed' ? 'Completed' : entry.commitment.state === 'dismissed' ? 'Dismissed' : 'Withdrawn'}</StatusLabel> : null}
                  </div>
                  <CommitmentRow commitment={entry.commitment} reload={list.reload} />
                  {entry.commitment.resolution && <p className="pe-small pe-muted">{entry.commitment.resolution}</p>}
                </>
              ) : (
                <>
                  <div className="pe-follow__head"><span className="pe-small pe-muted">Chosen follow-up</span><TaskStatus link={entry.task} /></div>
                  <p className="pe-follow__title">{entry.task.title}</p>
                  <p className="pe-small pe-muted">{entry.subject ? <button type="button" className="pe-link" onClick={() => entry.subject!.kind === 'person' ? ui.openPerson(entry.subject!.id) : entry.subject!.kind === 'organization' ? ui.openCompany(entry.subject!.id) : ui.openOpportunity(entry.subject!.id)}>{entry.subject.name}</button> : 'Record no longer available'}{entry.task.dueAt ? ` · Due ${dateLabel(entry.task.dueAt.slice(0, 10))}` : ''}</p>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {next && <Button onClick={() => setPages((current) => [...current, next])} busy={more.loading}>Show more</Button>}
      <CoverageFooter coverage={list.data?.coverage} />
    </div>
  );
}
export { FactRow };
