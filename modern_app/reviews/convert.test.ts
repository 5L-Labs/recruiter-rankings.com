import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertRecruiter, pool, resetDb } from '../src/test/db';
import { anonymousListing } from './reviews';

let recruiter: number;
const SOURCE_SHA = '9d0a4efc315ef867f17d66197d9e6579afc85f2c443e0c587f055f7afd09231f';
beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions, rr8_reply_tokens, rr8_conversion CASCADE');
  await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await resetDb();
  if ((await pool.query("SELECT to_regclass('rr8_conversion') AS marker")).rows[0].marker)
    await pool.query('TRUNCATE rr8_conversion');
  recruiter = await insertRecruiter({ name: 'Synthetic Name', slug: 'RR-0005' });
});
afterAll(() => pool.end());

const convertSql = () => readFile(new URL('./convert.sql', import.meta.url), 'utf8');

async function insertUser(hmac: string) {
  const user = await pool.query(`INSERT INTO users (email_hmac, created_at, updated_at) VALUES ($1, now(), now()) RETURNING id`, [hmac]);
  return Number(user.rows[0].id);
}
async function insertInteraction(recruiterId: number, targetId: number, occurredAt: string | null, createdAt: string) {
  const interaction = await pool.query(`INSERT INTO interactions (recruiter_id, target_id, occurred_at, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $4) RETURNING id`, [recruiterId, targetId, occurredAt, createdAt]);
  return Number(interaction.rows[0].id);
}
async function insertExperience(interactionId: number, attrs: { rating: number; status: string; outcome?: string; wouldRecommend?: boolean; metrics?: Record<string, number> }) {
  const experience = await pool.query(`INSERT INTO experiences (interaction_id, rating, status, outcome, would_recommend, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, now(), now()) RETURNING id`,
    [interactionId, attrs.rating, attrs.status, attrs.outcome ?? null, attrs.wouldRecommend ?? null]);
  const id = Number(experience.rows[0].id);
  for (const [dimension, score] of Object.entries(attrs.metrics ?? {}))
    await pool.query('INSERT INTO review_metrics (experience_id, dimension, score, created_at, updated_at) VALUES ($1, $2, $3, now(), now())', [id, dimension, score]);
  return id;
}

describe('RR-20 legacy conversion into RR-8 storage', () => {
  it('keeps the latest review per duplicate pair and carries structured context', async () => {
    const first = await insertUser('conv-first');
    const second = await insertUser('conv-second');
    const third = await insertUser('conv-third');
    // Duplicate pair with distinct created_at: the later experience wins.
    const firstEarly = await insertInteraction(recruiter, first, '2026-11-18 10:00:00', '2026-11-25 10:00:00');
    const keptEarly = await insertExperience(firstEarly, { rating: 3, status: 'approved', metrics: { responsiveness: 3 } });
    const firstLate = await insertInteraction(recruiter, first, '2026-11-20 09:00:00', '2026-11-27 09:00:00');
    await insertExperience(firstLate, { rating: 5, status: 'approved', outcome: 'hired', wouldRecommend: true, metrics: { responsiveness: 5, role_clarity: 4 } });
    // Single pending review with context.
    const secondInteraction = await insertInteraction(recruiter, second, '2026-11-25 15:00:00', '2026-11-26 08:00:00');
    await insertExperience(secondInteraction, { rating: 2, status: 'pending', outcome: 'ghosted', wouldRecommend: false });
    // Duplicate pair sharing created_at: the higher id wins.
    const thirdA = await insertInteraction(recruiter, third, null, '2026-11-26 12:00:00');
    await insertExperience(thirdA, { rating: 1, status: 'approved', metrics: { responsiveness: 1 } });
    const thirdB = await insertInteraction(recruiter, third, null, '2026-11-26 12:00:00');
    await insertExperience(thirdB, { rating: 4, status: 'approved', metrics: { responsiveness: 4 } });

    await pool.query((await convertSql()).replaceAll('__SOURCE_SHA256__', SOURCE_SHA));

    const reviews = (await pool.query(`SELECT u.email_hmac, r.rating, r.status, r.occurred_at::text, r.outcome, r.would_recommend, s.current_review_id = r.id AS current
      FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id JOIN users u ON u.id = s.contributor_id ORDER BY u.email_hmac`)).rows;
    expect(reviews).toEqual([
      { email_hmac: 'conv-first', rating: 5, status: 'approved', occurred_at: '2026-11-20', outcome: 'hired', would_recommend: true, current: true },
      { email_hmac: 'conv-second', rating: 2, status: 'pending', occurred_at: '2026-11-25', outcome: 'ghosted', would_recommend: false, current: true },
      { email_hmac: 'conv-third', rating: 4, status: 'approved', occurred_at: null, outcome: null, would_recommend: null, current: true },
    ]);
    const metrics = (await pool.query(`SELECT u.email_hmac, m.dimension, m.score
      FROM rr8_metrics m JOIN rr8_reviews r ON r.id = m.review_id JOIN rr8_slots s ON s.id = r.slot_id JOIN users u ON u.id = s.contributor_id
      ORDER BY u.email_hmac, m.dimension`)).rows;
    expect(metrics).toEqual([
      { email_hmac: 'conv-first', dimension: 'responsiveness', score: 5 },
      { email_hmac: 'conv-first', dimension: 'role_clarity', score: 4 },
      { email_hmac: 'conv-third', dimension: 'responsiveness', score: 4 },
    ]);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_slots')).rows[0].count).toBe(3);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_submissions')).rows[0].count).toBe(5);
    const marker = (await pool.query('SELECT * FROM rr8_conversion')).rows[0];
    expect(marker).toMatchObject({
      id: 1, source_sha256: SOURCE_SHA, legacy_reviews: 5, kept_reviews: 3, deduped_reviews: 2,
      approved_reviews: 2, pending_reviews: 1, metrics_kept: 3,
    });
    expect(marker.converted_at).toBeInstanceOf(Date);
    expect(keptEarly).toBeGreaterThan(0);
    expect(await anonymousListing('RR-0005')).toEqual({ slug: 'RR-0005', displayName: 'Synthetic Name' });
  });

  it('refuses to convert the same legacy snapshot twice', async () => {
    const user = await insertUser('conv-once');
    const interaction = await insertInteraction(recruiter, user, null, '2026-11-26 09:00:00');
    await insertExperience(interaction, { rating: 4, status: 'approved', metrics: { responsiveness: 4 } });
    await pool.query((await convertSql()).replaceAll('__SOURCE_SHA256__', SOURCE_SHA));
    const before = (await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count;
    await expect(pool.query((await convertSql()).replaceAll('__SOURCE_SHA256__', SOURCE_SHA))).rejects.toThrow(/already converted into the RR-8 store; refusing to convert again/);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(before);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_conversion')).rows[0].count).toBe(1);
  });

  it('refuses to run with the source hash placeholder left in place', async () => {
    const user = await insertUser('conv-guard');
    const interaction = await insertInteraction(recruiter, user, null, '2026-11-26 09:00:00');
    await insertExperience(interaction, { rating: 4, status: 'approved', metrics: { responsiveness: 4 } });
    await expect(pool.query(await convertSql())).rejects.toThrow(/check constraint "rr8_conversion_source_sha256_check"/);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_conversion')).rows[0].count).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_slots')).rows[0].count).toBe(0);
  });
});
