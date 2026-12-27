import { readFile } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool, resetDb, insertCompany, insertRecruiter } from '../src/test/db';
import { dropTestTables } from '../src/test/db-guard';
import {
  INTAKE_KINDS, INTAKE_LIMIT, INTAKE_GLOBAL_LIMIT, MESSAGE_MAX, CONTACT_MAX, RETENTION_DAYS,
  INTAKE_LIMIT_MODE_ENV, intakeLimitMode, InvalidIntakeLimitModeError,
  submitIntake, decideIntake, purgeIntake, applyRetentionCutoff, ownerIntakeQueue, intakeEvents, intakeCounts, matchListingReference,
} from './intake';
import { directoryEntries, publicRecruiterProfile, publicFirmProfile, publicJson, sitemapEntries } from './listings';
import type { SessionUser } from './session';

// RR-9 regression suite for the private intake store. The contract under test: anyone
// can file a request and gets the same generic outcome; the exact private content goes
// only to the owner queue; malformed or abusive input is refused without storing; a
// purge or the retention cutoff removes private text while keeping minimal non-content
// audit facts; and nothing private ever reaches a public surface or a log line.

beforeAll(async () => {
  await dropTestTables(pool, { demo: true, rr9: true });
  await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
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

// A demo-session user: no Clerk identity, so no account cost behind it.
const session = (userId: number, role: string): SessionUser => ({ userId, role, displayName: `user ${userId}` });
const clerkSession = (userId: number, clerkUserId: string): SessionUser => ({ ...session(userId, 'candidate'), clerkUserId });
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
  peer: '198.51.100.100',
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
      ['directory', (await directoryEntries()).entries],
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
    expect((await rows('SELECT count(*)::int AS count FROM rr9_intake_events WHERE bucket LIKE \'anon:%\''))[0].count).toBe(INTAKE_LIMIT);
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
    expect((await rows('SELECT count(*)::int AS count FROM rr9_intake_events WHERE bucket LIKE \'anon:%\''))[0].count).toBe(INTAKE_LIMIT);
  });

  // RR-23: one abusive anonymous sender must not exhaust the intake for every other
  // visitor. Anonymous buckets are keyed per sender (a hash of the peer address), and a
  // service-wide anonymous ceiling bounds everything together.

  it('limits anonymous intake per sender, so one sender cannot block another', async () => {
    const abuser = '203.0.113.10';
    for (let i = 0; i < INTAKE_LIMIT; i += 1) {
      await submitIntake(base({ peer: abuser, message: `abusive note ${i}` }));
    }
    await expect(submitIntake(base({ peer: abuser, message: 'one too many' }))).rejects.toThrow('Too many requests right now; try again later');
    // A different sender is untouched, even while the abuser is capped.
    await submitIntake(base({ peer: '198.51.100.20', message: 'from another visitor' }));
    expect(await intakeRows()).toHaveLength(INTAKE_LIMIT + 1);
    // Two distinct anonymous buckets were written, and neither holds the raw address.
    const buckets = (await rows('SELECT DISTINCT bucket FROM rr9_intake_events')).map(row => String(row.bucket));
    expect(buckets).toHaveLength(2);
    for (const bucket of buckets) {
      expect(bucket).toMatch(/^anon:[0-9a-f]{32}$/);
      expect(bucket).not.toContain(abuser);
      expect(bucket).not.toContain('198.51.100.20');
    }
  });

  it('never blocks an independent sender under concurrent attack on another sender', async () => {
    const abuser = '203.0.113.30';
    const visitor = '198.51.100.40';
    // Thirty abusive submissions and three from an unrelated visitor, all racing at once.
    const results = await Promise.allSettled([
      ...Array.from({ length: 30 }, (_, i) => submitIntake(base({ peer: abuser, message: `abusive note ${i}` }))),
      ...Array.from({ length: 3 }, (_, i) => submitIntake(base({ peer: visitor, message: `visitor note ${i}` }))),
    ]);
    // The attack volume is saturating: the abuser's own bucket caps at INTAKE_LIMIT...
    expect(results.slice(0, 30).filter(result => result.status === 'fulfilled')).toHaveLength(INTAKE_LIMIT);
    // ...and the independent visitor is never blocked by any of it.
    expect(results.slice(30).every(result => result.status === 'fulfilled')).toBe(true);
    expect(await intakeRows()).toHaveLength(INTAKE_LIMIT + 3);
  }, 20000);

  it('negative control: the same attack volume does exhaust one shared bucket, the pre-RR-23 behavior', async () => {
    // Before RR-23 every anonymous sender shared a single bucket, so exactly the volume
    // used in the independence test above blocked every other visitor (replayed live
    // against the old revision in the PR description). Pinning that failure here keeps
    // the independence test honest: if per-sender bucketing ever regresses to one
    // shared bucket, the independence test starts failing while this one keeps passing.
    const peer = '203.0.113.50';
    for (let i = 0; i < INTAKE_LIMIT; i += 1) {
      await submitIntake(base({ peer, message: `abusive note ${i}` }));
    }
    await expect(submitIntake(base({ peer, message: 'from the other visitor' }))).rejects.toThrow('Too many requests right now; try again later');
    expect(await intakeRows()).toHaveLength(INTAKE_LIMIT);
  });

  it('bounds total anonymous intake with a global ceiling across all senders', async () => {
    const senders = Math.ceil(INTAKE_GLOBAL_LIMIT / INTAKE_LIMIT);
    // Fill the global ceiling with INTAKE_LIMIT submissions from each of many senders.
    await Promise.all(
      Array.from({ length: senders }, async (_, sender) => {
        for (let i = 0; i < INTAKE_LIMIT; i += 1) {
          await submitIntake(base({ peer: `203.0.113.${sender}`, message: `note ${sender}-${i}` }));
        }
      })
    );
    // A fresh sender with an empty personal bucket is still refused: the ceiling is service-wide.
    await expect(submitIntake(base({ peer: '198.51.100.60', message: 'fresh but over the ceiling' })))
      .rejects.toThrow('Too many requests right now; try again later');
    expect(await intakeRows()).toHaveLength(INTAKE_GLOBAL_LIMIT);
    // RR-33: a demo account (no Clerk identity) counts as anonymous for the ceiling...
    const demo = session(await insertUser('candidate'), 'candidate');
    await expect(submitIntake(base({ user: demo, message: 'demo account over the ceiling' })))
      .rejects.toThrow('Too many requests right now; try again later');
    // ...while a Clerk-verified user keeps a personal bucket and is still served.
    const verified = clerkSession(await insertUser('candidate'), 'user_verified_1');
    await submitIntake(base({ user: verified, message: 'signed while anonymous is at the ceiling' }));
    expect(await intakeRows()).toHaveLength(INTAKE_GLOBAL_LIMIT + 1);
  }, 20000);

  it('caps many demo accounts together at the global ceiling (RR-33)', async () => {
    // Minted demo accounts each have their own per-user bucket, but together they
    // and anonymous senders can never pass INTAKE_GLOBAL_LIMIT in the window.
    const accounts = Math.ceil(INTAKE_GLOBAL_LIMIT / INTAKE_LIMIT) + 2;
    const demos = await Promise.all(Array.from({ length: accounts }, async () => session(await insertUser('candidate'), 'candidate')));
    await submitIntake(base({ peer: '203.0.113.200', message: 'one anonymous note shares the ceiling' }));
    const outcomes = await Promise.allSettled(demos.flatMap(demo =>
      Array.from({ length: INTAKE_LIMIT }, (_, i) => submitIntake(base({ user: demo, message: `demo ${demo.userId}-${i}` })))));
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(INTAKE_GLOBAL_LIMIT - 1);
    expect(await intakeRows()).toHaveLength(INTAKE_GLOBAL_LIMIT);
    // Each demo account still has its own per-user cap below the ceiling.
    expect((await rows(`SELECT max(n)::int AS n FROM (SELECT count(*) AS n FROM rr9_intake_events WHERE bucket LIKE 'demo:%' GROUP BY bucket) t`))[0].n)
      .toBeLessThanOrEqual(INTAKE_LIMIT);
    await expect(submitIntake(base({ peer: '198.51.100.61', message: 'fresh anonymous sender' })))
      .rejects.toThrow('Too many requests right now; try again later');
  }, 30000);

  it('shares one fallback bucket when no peer address can be resolved', async () => {
    for (let i = 0; i < INTAKE_LIMIT; i += 1) {
      await submitIntake(base({ peer: undefined, message: `no peer ${i}` }));
    }
    await expect(submitIntake(base({ peer: undefined, message: 'still no peer' }))).rejects.toThrow('Too many requests right now; try again later');
    await expect(submitIntake(base({ peer: '', message: 'empty peer' }))).rejects.toThrow('Too many requests right now; try again later');
    const buckets = (await rows('SELECT DISTINCT bucket FROM rr9_intake_events')).map(row => String(row.bucket));
    expect(buckets).toEqual(['anon:unknown']);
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

  it('purges just past the cutoff and keeps what is just inside it', async () => {
    await submitIntake(base({ message: 'just outside the window' }));
    await submitIntake(base({ message: 'just inside the window' }));
    // One second on each side of the RETENTION_DAYS boundary.
    await pool.query(`UPDATE rr9_private_requests SET submitted_at = clock_timestamp() - make_interval(days => $1) - interval '1 second' WHERE message = 'just outside the window'`, [RETENTION_DAYS]);
    await pool.query(`UPDATE rr9_private_requests SET submitted_at = clock_timestamp() - make_interval(days => $1) + interval '1 second' WHERE message = 'just inside the window'`, [RETENTION_DAYS]);

    expect(await applyRetentionCutoff()).toBe(1);
    const stored = await intakeRows();
    expect(stored[0]).toMatchObject({ message: null, contact: null, purge_reason: 'retention_cutoff' });
    expect(stored[1]).toMatchObject({ message: 'just inside the window', purged_at: null });

    // Idempotent: a second pass has nothing left to purge.
    expect(await applyRetentionCutoff()).toBe(0);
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

// RR-23: the anonymous limit mode is an explicit setting the owner flips at go-live.
// 'pre-launch' (the default) keeps both the per-sender cap and the global anonymous
// ceiling; 'launch' drops only the ceiling. Anything else must fail loudly, here as
// inner defense behind the startup check, and never cost a visitor a stored request.
describe('RR-23 anonymous limit mode (RR20_INTAKE_LIMIT_MODE)', () => {
  afterEach(() => { delete process.env[INTAKE_LIMIT_MODE_ENV]; });

  // Fills the service-wide anonymous ceiling without INTAKE_GLOBAL_LIMIT real
  // submissions: limiter rows are exactly what the global check counts, so seeding
  // them directly is the honest fast path to a full window.
  const fillGlobalCeiling = () =>
    pool.query(
      'INSERT INTO rr9_intake_events (bucket) SELECT \'anon:seed\' || n FROM generate_series(1, $1) n',
      [INTAKE_GLOBAL_LIMIT]
    );

  it("in 'launch' mode the per-sender cap stands but the global ceiling is gone", async () => {
    process.env[INTAKE_LIMIT_MODE_ENV] = 'launch';
    await fillGlobalCeiling();
    // Ten submissions from one sender are fine, and the eleventh is refused by the
    // per-sender cap exactly as before.
    for (let i = 0; i < INTAKE_LIMIT; i += 1) {
      await submitIntake(base({ peer: '203.0.113.70', message: `sender note ${i}` }));
    }
    await expect(submitIntake(base({ peer: '203.0.113.70', message: 'one too many' })))
      .rejects.toThrow('Too many requests right now; try again later');
    // The service-wide ceiling is at its limit, but a fresh sender is still served:
    // in launch mode per-sender buckets are the only anonymous cap.
    await submitIntake(base({ peer: '198.51.100.80', message: 'fresh sender over the old ceiling' }));
    // Launch mode is unchanged for accounts too: a demo account and a Clerk user are
    // each served on their own per-user bucket.
    await submitIntake(base({ user: session(await insertUser('candidate'), 'candidate'), message: 'demo account in launch mode' }));
    await submitIntake(base({ user: clerkSession(await insertUser('candidate'), 'user_launch_1'), message: 'clerk user in launch mode' }));
    expect(await intakeRows()).toHaveLength(INTAKE_LIMIT + 3);
  });

  it("defaults to 'pre-launch': unset or empty keeps the global ceiling", async () => {
    await fillGlobalCeiling();
    await expect(submitIntake(base({ peer: '198.51.100.90', message: 'unset: the ceiling holds' })))
      .rejects.toThrow('Too many requests right now; try again later');
    process.env[INTAKE_LIMIT_MODE_ENV] = '';
    await expect(submitIntake(base({ peer: '198.51.100.91', message: 'empty: the ceiling holds' })))
      .rejects.toThrow('Too many requests right now; try again later');
    expect(await intakeRows()).toHaveLength(0);
  });

  it('refuses an unknown value loudly instead of guessing a mode', async () => {
    process.env[INTAKE_LIMIT_MODE_ENV] = 'golive';
    expect(() => intakeLimitMode()).toThrow(InvalidIntakeLimitModeError);
    expect(() => intakeLimitMode()).toThrow('RR20_INTAKE_LIMIT_MODE must be');
    await expect(submitIntake(base({ message: 'never stored' }))).rejects.toThrow('RR20_INTAKE_LIMIT_MODE must be');
    expect(await intakeRows()).toHaveLength(0);
    expect((await rows('SELECT count(*)::int AS count FROM rr9_intake_events'))[0].count).toBe(0);
  });
});

// RR-29: the feedback form preselects a listing from ?reference=. Only a packed
// "kind:key" that matches a real listed row preselects; anything stale, malformed
// or forged falls back to the whole-site default, so the URL can never invent a
// target or preselect an unlisted one.
describe('matchListingReference (RR-29)', () => {
  const rows = [
    { kind: 'recruiter', key: 'dana-reed', name: 'Dana Reed' },
    { kind: 'firm', key: '12', name: 'Northwind Partners' },
  ];

  it('matches a packed recruiter or firm reference, tolerating surrounding space', () => {
    expect(matchListingReference(rows, 'recruiter:dana-reed')).toBe(rows[0]);
    expect(matchListingReference(rows, ' firm:12 ')).toBe(rows[1]);
  });

  it('refuses malformed references instead of guessing', () => {
    // No kind, no key, no separator, or a kind this store never lists.
    expect(matchListingReference(rows, ':dana-reed')).toBeNull();
    expect(matchListingReference(rows, 'recruiter:')).toBeNull();
    expect(matchListingReference(rows, 'recruiterdana-reed')).toBeNull();
    expect(matchListingReference(rows, 'site:home')).toBeNull();
    expect(matchListingReference(rows, '')).toBeNull();
  });

  it('refuses non-string input and references to listings that do not exist', () => {
    expect(matchListingReference(rows, undefined)).toBeNull();
    expect(matchListingReference(rows, 42)).toBeNull();
    expect(matchListingReference(rows, 'recruiter:not-listed')).toBeNull();
    expect(matchListingReference(rows, 'firm:999')).toBeNull();
  });
});
