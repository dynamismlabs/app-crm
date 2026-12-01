import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openNodePlatform } from '@app-builder/core/node';
import { application } from '../src/app.js';
import { CRM_MIGRATIONS } from '../src/crm/domain/migrations.js';

// CRM was People until 2026-12-01 (app.config.ts formerIds). Its job was update_people, and the kit
// keeps a job's checkpoint and runs by name, so app-0005 moves them to update_crm: an installed
// People's sync goes on from where it was instead of starting over.

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const open = (dataDir: string, migrations = CRM_MIGRATIONS) =>
  openNodePlatform({ ...application, migrations }, { dataDir, baseURL: 'http://127.0.0.1:4364', secret: 'test-secret-'.padEnd(64, 'x') });

describe('the rename from People', () => {
  it('moves the old job\'s checkpoint and runs to update_crm', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-rename-'));
    dirs.push(dataDir);
    // People, before the rename: its migrations up to app-0004, and its job's state.
    const people = await open(dataDir, CRM_MIGRATIONS.filter((migration) => migration.id !== 'app-0005'));
    const run = (sql: string, params: unknown[] = []) => people.platform.driver.query({ sql, params, method: 'run' });
    await run("INSERT INTO job_state (job, checkpoint, first_seen_at, updated_at) VALUES ('update_people', ?, '2026-11-20T00:00:00Z', '2026-12-01T00:00:00Z')", [JSON.stringify({ mail: 'cursor-42' })]);
    await run("INSERT INTO job_runs (id, job, scheduled_for, status, attempt, started_at, finished_at) VALUES ('run-1', 'update_people', '2026-12-01T00:00:00Z', 'succeeded', 1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:05Z')");
    people.close();

    // CRM starts on the same data.
    const crm = await open(dataDir);
    const rows = (sql: string) => crm.platform.driver.query({ sql, params: [], method: 'all' }).then((result) => result.rows);
    expect(await rows('SELECT job, checkpoint FROM job_state')).toEqual([['update_crm', JSON.stringify({ mail: 'cursor-42' })]]);
    expect(await rows('SELECT id, job FROM job_runs')).toEqual([['run-1', 'update_crm']]);
    crm.close();
  });
});
