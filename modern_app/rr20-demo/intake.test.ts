import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool, resetDb, insertCompany, insertRecruiter } from '../src/test/db';
import {
  INTAKE_KINDS, INTAKE_LIMIT, MESSAGE_MAX, CONTACT_MAX, RETENTION_DAYS,
  submitIntake, decideIntake, purgeIntake, applyRetentionCutoff, ownerIntakeQueue, intakeEvents, intakeCounts,
} from './intake';
import { directoryEntries, publicRecruiterProfile, publicFirmProfile, publicJson, sitemapEntries } from './listings';
import type { SessionUser } from './session';

// RR-9 regression suite for the private intake store. The contract under test: anyone
// can file a request and gets the same generic outcome; the exact private content goes
// only to the owner queue; malformed or abusive input is refused without storing; a
// purge or the retention cutoff removes private text while keeping minimal non-content
// audit facts; and nothing private ever reaches a public surface or a log line.

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr9_intake_events, rr9_request_events, rr9_private_requests CASCADE');
  await pool.query('DROP TABLE IF EXISTS rr20_demo_owner_moderator, rr20_demo_profiles, rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches CASCADE');
  await pool.query(await readFile(new URL('../rr8/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./rr9-schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDb();
  // resetDb truncates by CASCADE from the legacy tables, which covers every rr9 table
  // that references users — except the limiter table, which holds no FK and would
  // otherwise leak counts between tests.
  await pool.query('DELETE FROM rr9_intake_events');
});
afterAll(() => pool.end());

const session = (userId: number, role: string): SessionUser => ({ userId, role, displayName: `user ${userId}` });
const rows = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
const intakeRows = () => rows('SELECT * FROM rr9_private_requests ORDER BY id');
const eventRows = () => rows('SELECT * FROM rr9_request_events ORDER BY id');
let userCounter = 0;
const insertUser = async (role: string): Promise<number> => {
  userCounter += 1;
  const { rows } = await pool.query(
    `INSERT INTO users (email_hmac, role, created_at, updated_at) VALUES ($1, $2, now(), now()) RETURNING id::int AS id`,
    [`rr9-hmac-${userCounter}`, role]
  );
  return Number(rows[0].id);
};

const base = (overrides: Partial<Parameters<typeof submitIntake>[0]> = {}) => ({
  user: null, kind: 'feedback', reference: '', message: 'The site could use a dark mode', contact: '',
  ...overrides,
});

describe('RR-9 private intake store', () => {
  let recruiterId: number;
  let slug: string;
  let companyId: number;

  beforeEach(async () => {
    companyId = await insertCompany('Demo Firm');
    slug = 'bb33cc44';
    recruiterId = await insertRecruiter({ name: 'Jane Smith', slug, companyId });
  });

  it('stores each request kind privately with exact content and a minimal received event', async () => {
    const scriptMessage = `<script>window.alert("RR9-MSG-6f2a")</script>`;
    await submitIntake(base({ message: scriptMessage, contact: 'blue-owl@example.net' }));
    const reviewer = session(await insertUser('candidate'), 'candidate');
    await submitIntake(base({ user: reviewer, kind: 'correction', reference: `recruiter:${slug}`, message: 'The headline rate is EUR 90k, not 80k.\nSecond line.' }));
    await submitIntake(base({ kind: 'takedown', reference: `firm:${companyId}`, message: 'This so-called firm is fictional' }));

    const stored = await intakeRows();
    expect(stored).toHaveLength(3);
    // Stored as inert text, byte for byte: the payload is never interpreted or trimmed
    // beyond control characters, and private contact stays private.
    expect(stored[0]).toMatchObject({ kind: 'feedback', status: 'pending', message: scriptMessage, contact: 'blue-owl@example.net', submitted_by: null, target_recruiter_id: null, target_company_id: null });
    expect(stored[1]).toMatchObject({ kind: 'correction', target_recruiter_id: String(recruiterId), message: 'The headline rate is EUR 90k, not 80k.\nSecond line.', contact: null, submitted_by: String(reviewer.userId) });
    expect(stored[2]).toMatchObject({ kind: 'takedown', target_company_id: String(companyId), submitted_by: null });

    // The event table records actions and actors only; it has nowhere to hold content.
    const events = await eventRows();
    expect(events.map(event => event.action)).toEqual(['received', 'received', 'received']);
    expect(events[1].acted_by).toBe(String(reviewer.userId));
    expect(JSON.stringify(events)).not.toContain('RR9-MSG');
    expect(JSON.stringify(events)).not.toContain('blue-owl');
  });

  it('keeps private text off every public surface and out of the logs', async () => {
    const messageSentinel = `RR9-MSG-91d4-blue-owl-correction`;
    const contactSentinel = 'RR9-CONTACT-91d4@example.net';
    await submitIntake(base({ kind: 'correction', reference: `recruiter:${slug}`, message: messageSentinel, contact: contactSentinel }));
    await submitIntake(base({ kind: 'takedown', reference: `firm:${companyId}`, message: `takedown of ${messageSentinel}` }));

    // Positive control first: the owner queue does hold the exact private text.
    const queue = JSON.stringify(await ownerIntakeQueue());
    expect(queue).toContain(messageSentinel);
    expect(queue).toContain(contactSentinel);

    // Every public surface is built from these data functions; none of them may carry
    // the sentinels.
    const surfaces: [string, unknown][] = [
      ['directory', await directoryEntries()],
      ['recruiter profile', await publicRecruiterProfile(slug)],
      ['firm profile', await publicFirmProfile(companyId)],
      ['recruiter json', await publicJson('recruiter', slug)],
      ['firm json', await publicJson('firm', companyId)],
      ['sitemap', await sitemapEntries()],
    ];
    for (const [name, value] of surfaces) {
      expect(JSON.stringify(value), name).not.toContain(messageSentinel);
      expect(JSON.stringify(value), name).not.toContain(contactSentinel);
      expect(JSON.stringify(value), name).not.toContain('RR9-MSG-91d4');
    }

    // Nothing logs private text either: submissions and queue reads stay silent.
    const logged: string[] = [];
    const spy = (method: 'log' | 'info' | 'warn' | 'error') =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(...args.map(arg => String(arg))); });
    spy('log'); spy('info'); spy('warn'); spy('error');
    await submitIntake(base({ message: `${messageSentinel} second`, contact: contactSentinel }));
    await ownerIntakeQueue();
    expect(logged.join(' ')).not.toContain('RR9-MSG');
    expect(logged.join(' ')).not.toContain('RR9-CONTACT');
  });

  it('refuses malformed and oversized input, storing nothing', async () => {
    const cases: Array<[string, Parameters<typeof submitIntake>[0]]> = [
      ['empty message', base({ message: '   ' })],
      ['oversized message', base({ message: 'x'.repeat(MESSAGE_MAX + 1) })],
      ['oversized contact', base({ message: 'ok', contact: 'c'.repeat(CONTACT_MAX + 1) })],
      ['unknown kind', base({ kind: 'compliment' })],
      ['non-string message', base({ message: new File(['nope'], 'msg.txt') })],
      ['correction without target', base({ kind: 'correction', reference: '' })],
      ['takedown without target', base({ kind: 'takedown', reference: '' })],
      ['garbage reference', base({ reference: 'whatever' })],
      ['unknown recruiter', base({ kind: 'correction', reference: 'recruiter:zz999999' })],
      ['unknown firm', base({ kind: 'takedown', reference: 'firm:999999' })],
    ];
    for (const [name, input] of cases) {
      await expect(submitIntake(input), name).rejects.toThrow();
      expect(await intakeRows(), `${name}: stored nothing`).toHaveLength(0);
      expect(await eventRows(), `${name}: no events`).toHaveLength(0);
    }
    expect((await rows('SELECT count(*)::int AS count FROM rr9_intake_events'))[0].count).toBe(0);
  });

  it('enforces the rolling intake limit per bucket', async () => {
    const reviewer = session(await insertUser('candidate'), 'candidate');
    for (let i = 0; i < INTAKE_LIMIT; i += 1) {
      await submitIntake(base({ message: `anonymous note ${i}` }));
      await submitIntake(base({ user: reviewer, message: `signed note ${i}` }));
    }
    await expect(submitIntake(base({ message: 'one too many' }))).rejects.toThrow('Too many requests right now; try again later');
    await expect(submitIntake(base({ user: reviewer, message: 'one too many' }))).rejects.toThrow('Too many requests right now; try again later');
    // Refusals store nothing and consume no slot.
    expect(await intakeRows()).toHaveLength(INTAKE_LIMIT * 2);
    expect((await rows('SELECT count(*)::int AS count FROM rr9_intake_events WHERE bucket = $1', ['anonymous']))[0].count).toBe(INTAKE_LIMIT);
  });

  it('holds the limit under concurrent submissions on the same bucket', async () => {
    const attempts = 30;
    const results = await Promise.allSettled(
      Array.from({ length: attempts }, (_, i) => submitIntake(base({ message: `concurrent note ${i}` })))
    );
    const accepted = results.filter(result => result.status === 'fulfilled');
    const refused = results.filter(result => result.status === 'rejected');
    expect(accepted).toHaveLength(INTAKE_LIMIT);
    expect(refused).toHaveLength(attempts - INTAKE_LIMIT);
    for (const result of refused) {
      expect(String((result as PromiseRejectedResult).reason)).toContain('Too many requests right now');
    }
    expect(await intakeRows()).toHaveLength(INTAKE_LIMIT);
    expect((await rows('SELECT count(*)::int AS count FROM rr9_intake_events WHERE bucket = $1', ['anonymous']))[0].count).toBe(INTAKE_LIMIT);
  });

  it('purges stale private text on submission, without any owner queue read', async () => {
    await submitIntake(base({ message: 'stale without an owner read', contact: 'gone@example.net' }));
    await pool.query(`UPDATE rr9_private_requests SET submitted_at = clock_timestamp() - make_interval(days => $1)`, [RETENTION_DAYS + 15]);
    // No ownerIntakeQueue call here: the public form promises deletion after the window,
    // so a fresh submission must apply the cutoff on its own.
    await submitIntake(base({ message: 'fresh trigger' }));
    const stored = await intakeRows();
    expect(stored[0]).toMatchObject({ message: null, contact: null, purge_reason: 'retention_cutoff', purged_by: null });
    expect(stored[1]).toMatchObject({ message: 'fresh trigger', purged_at: null });
    const events = await intakeEvents();
    expect(events.some(event => event.action === 'purged' && event.actorName === 'System')).toBe(true);
  });

  it('refuses a malformed firm reference without storing anything or surfacing a database error', async () => {
    for (const reference of ['firm:abc', 'firm:1.5', 'firm:0', 'firm:999999999999999999999999']) {
      await expect(submitIntake(base({ kind: 'takedown', reference, message: 'bad firm id' })))
        .rejects.toThrow('Invalid listing reference');
    }
    expect(await intakeRows()).toHaveLength(0);
    expect(await rows('SELECT count(*)::int AS count FROM rr9_intake_events')).toEqual([{ count: 0 }]);
  });

  it('lets only the owner role decide and purge, with audit events and tombstones', async () => {
    const ownerId = await insertUser('moderator');
    const reviewerId = await insertUser('candidate');
    const owner = session(ownerId, 'moderator');
    const reviewer = session(reviewerId, 'candidate');
    await submitIntake(base({ message: 'first request' }));
    await submitIntake(base({ message: 'second request', contact: 'reach-me@example.net' }));

    // Non-owner roles are refused at the store layer even if the action layer missed.
    await expect(decideIntake(reviewer, 1, 'resolve')).rejects.toThrow('Forbidden');
    await expect(purgeIntake(reviewer, 1)).rejects.toThrow('Forbidden');

    await decideIntake(owner, 1, 'resolve');
    expect((await intakeRows())[0]).toMatchObject({ status: 'resolved', resolved_by: String(ownerId) });
    await expect(decideIntake(owner, 1, 'reject')).rejects.toThrow('Not found or already decided');

    await decideIntake(owner, 2, 'reject');
    await purgeIntake(owner, 2);
    const purged = (await intakeRows())[1];
    expect(purged).toMatchObject({ status: 'rejected', message: null, contact: null, purged_by: String(ownerId), purge_reason: 'owner_delete' });
    expect(purged.purged_at).toBeTruthy();
    await expect(purgeIntake(owner, 2)).rejects.toThrow('Not found or already purged');
    await expect(purgeIntake(owner, 999)).rejects.toThrow('Not found or already purged');

    expect((await eventRows()).map(event => event.action)).toEqual(['received', 'received', 'resolved', 'rejected', 'purged']);
    expect((await eventRows())[2]).toMatchObject({ request_id: '1', acted_by: String(ownerId) });

    // The queue shows exact content for live requests and tombstone facts only for
    // purged ones.
    const queue = await ownerIntakeQueue();
    expect(queue[0]).toMatchObject({ status: 'rejected', targetName: 'The whole site', submitterName: 'Anonymous', message: null, contact: null, purgeReason: 'owner_delete' });
    expect(queue[1]).toMatchObject({ status: 'resolved', message: 'first request', submitterName: 'Anonymous' });
    expect(await intakeCounts()).toEqual({ pending: 0, decided: 1, purged: 1, total: 2 });

    const events = await intakeEvents();
    expect(events.map(event => event.action)).toEqual(['purged', 'rejected', 'resolved', 'received', 'received']);
    expect(events[2]).toMatchObject({ requestId: 1, action: 'resolved', actorName: 'user 1' });
    expect(events[4]).toMatchObject({ action: 'received', actorName: 'Anonymous' });
  });

  it('names signed-in submitters and targets in the owner queue', async () => {
    const reviewerId = await insertUser('candidate');
    await rows(`INSERT INTO rr20_demo_profiles (user_id, display_name) VALUES ($1, 'Jordan Reviewer')`, [reviewerId]);
    await submitIntake(base({ user: session(reviewerId, 'candidate'), kind: 'correction', reference: `recruiter:${slug}`, message: 'Wrong region shown' }));
    const queue = await ownerIntakeQueue();
    expect(queue[0]).toMatchObject({ kind: 'correction', targetKind: 'recruiter', targetName: 'Jane Smith', targetKey: slug, submitterName: 'Jordan Reviewer' });
  });

  it('purges stale private content at the provisional retention cutoff, keeping audit facts', async () => {
    await submitIntake(base({ message: 'stale note', contact: 'old@example.net' }));
    await submitIntake(base({ message: 'fresh note' }));
    await pool.query(`UPDATE rr9_private_requests SET submitted_at = clock_timestamp() - make_interval(days => $1) WHERE message = 'stale note'`, [RETENTION_DAYS + 1]);
    // Backdating the request also proves the cutoff keys on submitted_at, not created_at.
    await pool.query(`UPDATE rr9_intake_events SET created_at = clock_timestamp() - make_interval(days => $1)`, [RETENTION_DAYS + 1]);

    expect(await applyRetentionCutoff()).toBe(1);
    const stored = await intakeRows();
    expect(stored[0]).toMatchObject({ message: null, contact: null, purge_reason: 'retention_cutoff', purged_by: null });
    expect(stored[1]).toMatchObject({ message: 'fresh note', purged_at: null });

    // The queue read applies the same cutoff on its own.
    await submitIntake(base({ message: 'another stale note' }));
    await pool.query(`UPDATE rr9_private_requests SET submitted_at = clock_timestamp() - make_interval(days => $1) WHERE message = 'another stale note'`, [RETENTION_DAYS + 1]);
    const queue = await ownerIntakeQueue();
    const tombstone = queue.find(request => request.message === null);
    expect(tombstone).toMatchObject({ message: null, contact: null, purgeReason: 'retention_cutoff' });
    expect(await intakeCounts()).toMatchObject({ purged: 2 });

    // The retention purge is in the audit trail, recorded as a system action.
    const events = await intakeEvents();
    expect(events.filter(event => event.action === 'purged').map(event => event.actorName)).toEqual(['System', 'System']);
  });

  it('accepts all three kinds with a target, and feedback about the whole site', async () => {
    for (const kind of INTAKE_KINDS) {
      await submitIntake(base({ kind, reference: `recruiter:${slug}`, message: `a ${kind}` }));
      await submitIntake(base({ kind: 'feedback', reference: '', message: `site feedback ${kind}` }));
    }
    const stored = await intakeRows();
    expect(stored.filter(row => row.target_recruiter_id === String(recruiterId))).toHaveLength(3);
    expect(stored.filter(row => row.target_recruiter_id === null)).toHaveLength(3);
  });
});
