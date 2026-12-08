/**
 * Repro: after CRM connects to Ri's hub, its Today page fails with
 * `MCP tool "get_today" from "crm_at_ri" failed: Invalid` and says an account
 * needs reconnecting (since v0.2.4: that Ri isn't letting CRM read it).
 *
 * The hub here answers as Ri's hub does (ri: src/lib/integrations/hub/serve.ts
 * and packages/integrations/src/core/projection-shared.ts): it lists only the
 * tools the person ticked, adds an `account` argument to a tool lent on several
 * accounts, answers a call without one with `choose_account` naming each account
 * as `accountDisplay` does (its address, plus ` (<OAuth client label>)` when
 * Google has labelled OAuth clients), and resolves a name the way
 * `tokensFor` does. Its answers go through the kit's own client (`hubResult`),
 * by way of the kit's fixture source.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createApp, fixtureSource, runJobNow, type ConnectorSource, type ToolFixture } from '@app-builder/core';
import { createTestConnection } from '@app-builder/core/node';
import { application } from '../src/app.js';
import type { Ctx } from '../src/crm/domain/context.js';
import { HUB_TOOLS, hubAccounts } from '../src/crm/runtime.js';
import { AppError } from '../src/lib/contract.js';
import { setup, state, teardown } from './helpers.js';
import { fakeHost, mail, OWNER, OWNER_WORK } from './fakes.js';

let ctx: Ctx | null = null;
beforeEach(async () => { ctx = await setup({ now: new Date().toISOString(), realTime: true }); });
afterEach(() => { teardown(ctx); ctx = null; });
const recent = (days: number) => new Date(Date.now() - days * 864e5).toISOString();

/** One of the person's connections in Ri. `box` is its mailbox in the fake world. */
interface RiConnection { id: string; email: string; authConfigLabel?: string; box: string }
/** Ri's `accountDisplay`: the address, disambiguated with the OAuth client's label when it has one. */
const display = (c: RiConnection) => (c.authConfigLabel ? `${c.email} (${c.authConfigLabel})` : c.email);
/** Ri's `tokensFor`: what an `account` argument may name. */
const tokens = (c: RiConnection) => [c.email, ...(c.authConfigLabel ? [`${c.email} (${c.authConfigLabel})`] : [])];

function world() {
  return fakeHost({
    personal: {
      email: OWNER,
      mail: [mail('p1', { from: OWNER, to: ['Maya Chen <maya@northstar.example>'], subject: 'Portfolio', body: 'Deck on Friday.', sent: true, date: recent(5) })],
      events: [{ id: 'e1', summary: 'Portfolio discussion', start: new Date(Date.now() + 864e5).toISOString(), end: new Date(Date.now() + 864e5 + 36e5).toISOString(), attendees: [{ email: OWNER, self: true, organizer: true }, { email: 'maya@northstar.example', displayName: 'Maya Chen' }] }],
    },
    work: { email: OWNER_WORK, mail: [mail('w1', { from: OWNER_WORK, to: ['Jordan Bell <jordan@fieldwork.example>'], subject: 'Scope', body: 'Proposal attached.', sent: true, date: recent(6) })] },
  });
}

/**
 * Ri's hub for CRM: `grant` is what the person ticked in Ri's dialog, per connection.
 * The capability names are CRM's (HUB_TOOLS); the fake world answers them.
 */
function riHub(capability: ReturnType<typeof fakeHost>['capability'], connections: RiConnection[], grant: Record<string, string[]>): ConnectorSource {
  const back = Object.fromEntries(Object.entries(HUB_TOOLS).map(([name, tool]) => [tool, name]));
  const lentTools = [...new Set(Object.values(grant).flat())];
  const tools: Record<string, ToolFixture> = {};
  for (const tool of lentTools) {
    tools[tool] = {
      async answer(args) {
        const lent = connections.filter((c) => grant[c.id]?.includes(tool));
        const { account, ...input } = args as Record<string, unknown> & { account?: string };
        let chosen: RiConnection | undefined;
        if (lent.length > 1) {
          const named = typeof account === 'string' ? lent.filter((c) => tokens(c).includes(account)) : [];
          chosen = named.length === 1 ? named[0] : undefined;
          if (!chosen) return { result: { status: 'choose_account', provider: 'google', accounts: lent.map(display), message: 'Multiple accounts are connected. Ask the user which one, then retry with the `account` field set to that exact value.' } };
        } else chosen = lent[0];
        try { return { result: await capability(back[tool]!, input, { account: chosen!.box }) }; }
        catch (error) {
          const code = (error as AppError).code;
          if (code === 'not_found') return { error: { code: 'not_found', message: (error as Error).message, ...((error as AppError).httpStatus ? { httpStatus: (error as AppError).httpStatus } : {}) } };
          return { error: { code: 'provider_error', message: (error as Error).message } };
        }
      },
    };
  }
  // Ri's own services the person ticked, and the list every app has.
  for (const service of ['ri__ai_text', 'ri__extract_text', 'ri__create_task', 'ri__get_task']) tools[service] ??= { error: { code: 'unsupported', message: 'Not in this test' } };
  tools.ri__list_accounts = { result: { accounts: [] } };
  return fixtureSource({ tools });
}

async function mcp(token: string, method: string, params: Record<string, unknown>) {
  const app = createApp({ ...application, viewHTML: '<!doctype html><html><body></body></html>' }, () => state.platform!);
  const response = await app.request('http://127.0.0.1:4364/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (await response.json() as { result: any }).result;
}
/** What Ri's MCP client makes of a tool error (ri: packages/integrations/src/mcp/ingest.ts:275-277). */
function riSays(result: { isError?: boolean; content?: { type: string; text?: string }[] }) {
  if (!result.isError) return 'ok';
  const detail = (result.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
  return `MCP tool "get_today" from "crm_at_ri" failed${detail ? `: ${detail}` : '.'}`;
}

/** The person lets CRM connect, ticks tools in Ri's dialog, then the view opens Today in Ri. */
async function connectThenOpenToday(connections: RiConnection[], grant: Record<string, string[]>) {
  const hub = world();
  state.platform!.connectors = riHub(hub.capability, connections, grant);
  const started = await runJobNow(application, state.platform!, 'update_crm');
  await started.done;
  // Ri's connection to CRM, given every source (the view acts as the owner only then).
  const ri = await createTestConnection(state.platform!, { name: 'Ri' });
  const opened = await mcp(ri.accessToken, 'tools/call', { name: 'open_view', arguments: { path: '/today', query: {} } });
  const today = await mcp(ri.accessToken, 'tools/call', { name: 'get_today', arguments: {} });
  return {
    hub: hubAccounts(ctx!.db),
    rows: ctx!.db.all<{ account: string; kind: string; status: string; last_error: string | null }>('SELECT account, kind, status, last_error FROM app_source_accounts ORDER BY account, kind'),
    attention: opened.structuredContent?.result?.data?.attention,
    today: riSays(today),
  };
}

const EVERYTHING = Object.values(HUB_TOOLS).filter((tool) => !tool.startsWith('ri__'));

describe('Today after connecting to Ri', () => {
  it('one Google account, every tool CRM uses ticked: works', async () => {
    const seen = await connectThenOpenToday([{ id: 'g1', email: OWNER, box: 'personal' }], { g1: EVERYTHING });
    expect(seen.today).toBe('ok');
    expect(seen.attention.reconnect).toBe(0);
  });

  it('two Google accounts named by address: works', async () => {
    const seen = await connectThenOpenToday(
      [{ id: 'g1', email: OWNER, box: 'personal' }, { id: 'g2', email: OWNER_WORK, box: 'work' }],
      { g1: EVERYTHING, g2: EVERYTHING });
    expect(seen.hub.mail).toEqual({ accounts: [OWNER, OWNER_WORK], multi: true });
    expect(seen.today).toBe('ok');
  });

  it('two Google accounts that Ri names with their OAuth client: Today works, and each name is a source', async () => {
    const seen = await connectThenOpenToday(
      [{ id: 'g1', email: OWNER, authConfigLabel: 'Personal', box: 'personal' }, { id: 'g2', email: OWNER_WORK, authConfigLabel: 'Studio', box: 'work' }],
      { g1: EVERYTHING, g2: EVERYTHING });
    // CRM keeps Ri's choose_account names as its account keys, spaces and all, and passes them back.
    expect(seen.hub.mail?.accounts).toEqual([`${OWNER} (Personal)`, `${OWNER_WORK} (Studio)`]);
    expect(seen.today).toBe('ok');
    expect(seen.rows.map((row) => row.status)).not.toContain('reconnect');
    // A filter and an assistant connection can name such a source.
    const ri = await createTestConnection(state.platform!, { name: 'Ri · Work', sources: [`account:${OWNER_WORK} (Studio)`] });
    const people = await mcp(ri.accessToken, 'tools/call', { name: 'list_people', arguments: { limit: 10, filters: { sources: [`account:${OWNER_WORK} (Studio)`] } } });
    expect(people.isError).toBeFalsy();
    expect(people.structuredContent.result.items.map((item: { name: string }) => item.name)).toEqual(['Jordan Bell']);
  });

  it('get_today\'s result fits its own output schema with such names', async () => {
    await connectThenOpenToday(
      [{ id: 'g1', email: OWNER, authConfigLabel: 'Personal', box: 'personal' }, { id: 'g2', email: OWNER_WORK, authConfigLabel: 'Studio', box: 'work' }],
      { g1: EVERYTHING, g2: EVERYTHING });
    // Before the fix: coverage.accounts.0-3.source each failed with zod's bare regex message "Invalid".
    const { definition } = await import('../src/crm/actions.js');
    const { getToday } = await import('../src/crm/domain/today.js');
    const result = getToday(ctx!, { kind: 'owner', actorId: 'owner' }, null);
    const parsed = definition.actions.find((item) => item.name === 'get_today')!.output.safeParse(result);
    expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
  });

  it('Gmail lent on two accounts, Calendar on one without sync_events: Today works, one account still needs access', async () => {
    const seen = await connectThenOpenToday(
      [{ id: 'g1', email: OWNER, authConfigLabel: 'Personal', box: 'personal' }, { id: 'g2', email: OWNER_WORK, authConfigLabel: 'Studio', box: 'work' }],
      { g1: [...EVERYTHING.filter((tool) => tool.startsWith('gmail__')), 'google_calendar__list_calendars'], g2: EVERYTHING.filter((tool) => tool.startsWith('gmail__')) });
    expect(seen.attention.reconnect).toBe(1);
    expect(seen.today).toBe('ok');
  });

  it('a tool CRM needs left unticked: Ri isn\'t letting CRM read the account, and Sources says which tool', async () => {
    // Everything but Calendar's sync_events.
    const seen = await connectThenOpenToday([{ id: 'g1', email: OWNER, box: 'personal' }], { g1: EVERYTHING.filter((tool) => tool !== 'google_calendar__sync_events') });
    expect(seen.attention.reconnect).toBe(1);
    expect(seen.rows.find((row) => row.status === 'reconnect')).toMatchObject({ kind: 'calendar', last_error: expect.stringMatching(/hasn't been allowed.*google_calendar__sync_events/) });
    expect(seen.today).toBe('ok');
  });

  it('once the missing tool is ticked in Ri, the next update reads the account again, with no reconnect', async () => {
    const connection = [{ id: 'g1', email: OWNER, box: 'personal' }];
    const refused = await connectThenOpenToday(connection, { g1: EVERYTHING.filter((tool) => tool !== 'google_calendar__sync_events') });
    expect(refused.attention.reconnect).toBe(1);
    // Before: the refused job stayed failed for good, whatever Ri lent afterwards.
    const ticked = await connectThenOpenToday(connection, { g1: EVERYTHING });
    expect(ticked.rows.map((row) => `${row.kind}:${row.status}`)).toEqual(['calendar:ready', 'mail:ready']);
    expect(ticked.attention.reconnect).toBe(0);
  });

  it('an account Ri still refuses is tried again each half hour, not on every update', async () => {
    const connection = [{ id: 'g1', email: OWNER, box: 'personal' }];
    const grant = { g1: EVERYTHING.filter((tool) => tool !== 'google_calendar__sync_events') };
    const calendarJob = () => ctx!.db.get<{ state: string; updated_at: string; last_error: string | null }>("SELECT state, updated_at, last_error FROM app_jobs WHERE kind = 'calendar'")!;
    await connectThenOpenToday(connection, grant);
    const refused = calendarJob();
    expect(refused.state).toBe('failed');
    // Nothing changed in Ri: the next update leaves it alone.
    await connectThenOpenToday(connection, grant);
    expect(calendarJob()).toEqual(refused);
    // Half an hour on, it asks again, and Ri refuses again.
    const earlier = new Date(Date.now() - 31 * 60_000).toISOString();
    ctx!.db.run("UPDATE app_jobs SET updated_at = ? WHERE kind = 'calendar'", earlier);
    await connectThenOpenToday(connection, grant);
    const again = calendarJob();
    expect(again.state).toBe('failed');
    expect(again.updated_at > earlier).toBe(true);
    expect(again.last_error).toMatch(/google_calendar__sync_events/);
  });
});

describe('the first sync after connecting to Ri', () => {
  /** What the welcome screen reads: open_view's setup, as Ri's connection to CRM sees it. */
  async function setupSeen() {
    const ri = await createTestConnection(state.platform!, { name: 'Ri' });
    return (await mcp(ri.accessToken, 'tools/call', { name: 'open_view', arguments: { path: '/today', query: {} } })).structuredContent.result.data.setup as { people: number; grantedAccounts: number; hubChecked: boolean };
  }

  it('runs the moment CRM connects (core 0.2.16 afterConnect), and Today learns which accounts Ri lends', async () => {
    // The kit runs each afterConnect job when the hub connection finishes (tests/host-hub.test.ts in the kit).
    expect(application.jobs?.filter((job) => job.afterConnect).map((job) => job.name)).toEqual(['update_crm']);
    state.platform!.connectors = riHub(world().capability, [{ id: 'g1', email: OWNER, box: 'personal' }], { g1: EVERYTHING });
    // Before the first sync, CRM hasn't heard from Ri: Today says it's checking.
    expect(await setupSeen()).toMatchObject({ people: 0, grantedAccounts: 0, hubChecked: false });
    await (await runJobNow(application, state.platform!, 'update_crm')).done;
    // One Google account lends mail and calendar: one account, not two.
    const after = await setupSeen();
    expect(after).toMatchObject({ grantedAccounts: 1, hubChecked: true });
    expect(after.people).toBeGreaterThan(0);
  });

  it('Ri lends no email or calendar account: checked, and none to read', async () => {
    state.platform!.connectors = riHub(world().capability, [{ id: 'g1', email: OWNER, box: 'personal' }], { g1: [] });
    await (await runJobNow(application, state.platform!, 'update_crm')).done;
    expect(await setupSeen()).toMatchObject({ people: 0, grantedAccounts: 0, hubChecked: true });
  });
});

describe('what CRM asks Ri to tick when it connects', () => {
  it('asks for its capabilities and every tool it calls, since Ri\'s hub advertises no scope of its own', async () => {
    const http = await import('node:http');
    // Ri's OAuth metadata as src/lib/oauth/issuer.ts serves it: its own MCP endpoint's scope ("content") for
    // outside assistants, and none for the hub, so an app asks for what it needs and Ri's dialog pre-ticks that.
    const server = http.createServer((req, res) => {
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const json = (body: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.url === '/.well-known/oauth-protected-resource/api/integrations/mcp') return json({ resource: `${origin}/api/integrations/mcp`, authorization_servers: [origin], bearer_methods_supported: ['header'], resource_name: 'Ri: your accounts for your apps' });
      if (req.url?.startsWith('/.well-known/oauth-protected-resource')) return json({ resource: `${origin}/api/mcp`, authorization_servers: [origin], scopes_supported: ['content'], bearer_methods_supported: ['header'], resource_name: 'Ri' });
      if (req.url?.startsWith('/.well-known/oauth-authorization-server')) return json({ issuer: origin, authorization_endpoint: `${origin}/oauth/authorize`, token_endpoint: `${origin}/api/oauth/token`, registration_endpoint: `${origin}/api/oauth/register`, scopes_supported: ['content'], response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'] });
      if (req.url === '/api/oauth/register') {
        let raw = ''; req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => { res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ...JSON.parse(raw), client_id: 'crm-client' })); });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/integrations/mcp`;
      (state.platform as unknown as { hubURL: string }).hubURL = url;
      const ri = await createTestConnection(state.platform!, { name: 'Ri' });
      // The view's own Connect (core 0.2.14's connect_hub).
      const connected = await mcp(ri.accessToken, 'tools/call', { name: 'connect_hub', arguments: { url } });
      const authorizationUrl = new URL(connected.structuredContent.result.authorizationUrl);
      // What Ri's dialog pre-ticks comes from this (ri: src/lib/integrations/hub/grant.ts requestedNames).
      const asked = new Set(authorizationUrl.searchParams.get('scope')!.split(' '));
      expect(asked.has('content')).toBe(false);
      for (const word of ['mail.read', 'calendar.read', ...Object.values(HUB_TOOLS).filter((tool) => !['gmail__search_messages', 'gmail__get_message'].includes(tool))]) expect(asked.has(word), word).toBe(true);
    } finally { server.close(); }
  });
});
