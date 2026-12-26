import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertCompany, insertRecruiter, pool, resetDb } from '../src/test/db';
import { moderate, submit, type Actor } from '../reviews/reviews';
import { quarantine } from '../reviews/quarantine';
import {
  benchmarkReport, enforceOverlap, keyString, seriesShown,
  type BenchmarkReport, type Cell, type CellKey, type CellKind, type Elem,
} from './benchmark';
import { renderCsv, renderSummary } from './render';

let moderator: Actor;
let counter = 0;

async function candidate(): Promise<Actor> {
  counter += 1;
  const result = await pool.query(
    `INSERT INTO users (email_hmac, role, created_at, updated_at)
     VALUES ($1, 'candidate', now(), now()) RETURNING id`,
    [`rr12-${process.pid}-${counter}`]
  );
  return { userId: Number(result.rows[0].id), role: 'candidate' };
}

// A company in one cohort; cohorts classify exactly as the directory facets do:
// the recruiter's own region and the firm's size bucket.
async function cohortCompany(name: string, region: string, sizeBucket: string): Promise<number> {
  const id = await insertCompany(name);
  await pool.query('UPDATE companies SET region = $1, size_bucket = $2 WHERE id = $3', [region, sizeBucket, id]);
  return id;
}

type ReviewSpec = {
  rating?: number;
  dimensions?: Record<string, number>;
  occurredAt?: string;
  approve?: boolean;
};

// A recruiter with one review per fresh contributor, approved by default.
async function cohortRecruiter(companyId: number, region: string, slug: string, specs: ReviewSpec[])
  : Promise<{ id: number; users: Actor[] }> {
  const id = await insertRecruiter({ name: `Name ${slug}`, slug, companyId, region });
  const users: Actor[] = [];
  for (const spec of specs) {
    const user = await candidate();
    const rating = spec.rating ?? 4;
    const reviewId = await submit(user, id, {
      rating,
      dimensions: spec.dimensions ?? { responsiveness: rating },
      occurredAt: spec.occurredAt,
    });
    if (spec.approve !== false) await moderate(moderator, reviewId, 'approve');
    users.push(user);
  }
  return { id, users };
}

function cellOf(report: BenchmarkReport, kind: CellKind, region: string, size: string,
  dimension: string | null = null, period: string | null = null) {
  return report.cells.find(cell => cell.key.kind === kind && cell.key.region === region
    && cell.key.size === size && cell.key.dimension === dimension && cell.key.period === period);
}

function expectCell(report: BenchmarkReport, kind: CellKind, region: string, size: string,
  dimension: string | null = null, period: string | null = null) {
  const cell = cellOf(report, kind, region, size, dimension, period);
  expect(cell, `${kind} ${region}/${size} ${dimension ?? ''} ${period ?? ''}`).toBeDefined();
  return cell!;
}

const listedKeys = (report: BenchmarkReport) => report.cells.map(cell => keyString(cell.key));

// A synthetic lattice cell for the rule unit tests; gate 1 (five distinct
// contributors) is applied on construction. One element per contributor is
// faithful here: the gates measure distinct contributors, and real element ids
// are unique per review anyway, so keying by contributor keeps unrelated cells'
// element sets disjoint exactly as real reviews are.
function syntheticCell(region: string, size: string, contributorIds: number[], key: Partial<CellKey> = {}): Cell {
  const elems = new Map<number, Elem>();
  for (const contributor of contributorIds) elems.set(contributor, { contributor, value: 4 });
  return {
    key: { kind: 'overall', region, size, dimension: null, period: null, ...key },
    elems,
    members: new Set<number>(),
    published: new Set(contributorIds).size >= 5,
  };
}

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions, rr8_reply_tokens CASCADE');
  await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await resetDb();
  counter = 0;
  const users = await pool.query(
    `INSERT INTO users (email_hmac, role, created_at, updated_at)
     VALUES ('rr12-moderator', 'moderator', now(), now()) RETURNING id`);
  moderator = { userId: Number(users.rows[0].id), role: 'moderator' };
});
afterAll(() => pool.end());

describe('RR-12 benchmark sample', () => {
  it('classifies published recruiters by region × firm size and feeds unpublished ones to nothing', async () => {
    const entEU = await cohortCompany('Ent EU', 'EU', 'Enterprise');
    const medEU = await cohortCompany('Med EU', 'EU', 'Medium company');
    const medAPAC = await cohortCompany('Med APAC', 'APAC', 'Medium company');
    const smallEU = await cohortCompany('Small EU', 'EU', 'Small company');
    await cohortRecruiter(entEU, 'EU', 'RR-A', Array.from({ length: 5 }, () => ({ rating: 4 })));
    await cohortRecruiter(medEU, 'EU', 'RR-M', Array.from({ length: 5 }, () => ({ rating: 3 })));
    await cohortRecruiter(medAPAC, 'APAC', 'RR-B', Array.from({ length: 5 }, () => ({ rating: 2 })));
    // Four contributors each: unpublished recruiters feed nothing, not even a listed cell.
    await cohortRecruiter(medAPAC, 'APAC', 'RR-C', Array.from({ length: 4 }, () => ({ rating: 5 })));
    await cohortRecruiter(smallEU, 'EU', 'RR-E', Array.from({ length: 4 }, () => ({ rating: 5 })));
    // A pending review counts for nothing.
    const a = await pool.query('SELECT id FROM recruiters WHERE public_slug = $1', ['RR-A']);
    const pending = await candidate();
    await submit(pending, Number(a.rows[0].id), { rating: 5, dimensions: { responsiveness: 5 } });

    const { report } = await benchmarkReport(null, 'v1');

    expect(report.frozen).toBe(false);
    expect(report.basedOn).toBe('v1');
    // Two EU cohorts share the EU marginal: every cell key is listed exactly once.
    expect(new Set(listedKeys(report)).size).toBe(report.cells.length);
    let cell = expectCell(report, 'overall', 'EU', 'Enterprise');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBe(5);
    expect(cell.contributors).toBe(5);
    expect(cell.average).toBe(4);
    cell = expectCell(report, 'overall', 'APAC', 'Medium company');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBe(5); // the unpublished recruiter's four reviews are invisible
    expect(cell.average).toBe(2);
    expect(cell.contributors).toBe(5); // a single-recruiter cell: the firm's own public count
    cell = expectCell(report, 'overall', 'EU', '*');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBe(10);
    expect(cell.contributors).toBeNull(); // two recruiters feed the marginal: no union count
    expect(cell.average).toBe(3.5);
    expectCell(report, 'overall', 'APAC', '*');
    expectCell(report, 'overall', '*', 'Enterprise');
    cell = expectCell(report, 'overall', '*', 'Medium company');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBe(10);
    expect(cell.contributors).toBeNull();
    expect(cell.average).toBe(2.5);
    cell = expectCell(report, 'overall', '*', '*');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBe(15);
    expect(cell.contributors).toBeNull(); // the market is a cross-recruiter union too
    expect(cell.average).toBe(3);
    // A cohort with no published member is not listed at all, nor are its marginals.
    expect(cellOf(report, 'overall', 'EU', 'Small company')).toBeUndefined();
    expect(cellOf(report, 'overall', '*', 'Small company')).toBeUndefined();
    // Dimension cells publish their average only.
    cell = expectCell(report, 'dimension', 'EU', 'Enterprise', 'responsiveness');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBeNull();
    expect(cell.contributors).toBeNull();
    expect(cell.average).toBe(4);
    // Every category on the list always carries cells for every cohort, null where
    // suppressed, exactly as a profile always lists every category.
    cell = expectCell(report, 'dimension', 'EU', 'Enterprise', 'expectation_management');
    expect(cell.published).toBe(false);
    expect(cell.reviews).toBeNull();
    expect(cell.contributors).toBeNull();
    expect(cell.average).toBeNull();
    expect(report.stats).toEqual({ published: 16, suppressed: 32, omittedSeries: 0 });
  });

  it('draws quarter and dimension cells only on components that publish on their own', async () => {
    const largeEU = await cohortCompany('Large EU', 'EU', 'Large company');
    const smallAPAC = await cohortCompany('Small APAC', 'APAC', 'Small company');
    // Six dated reviews in one quarter: the quarter component publishes and feeds.
    await cohortRecruiter(largeEU, 'EU', 'RR-D', Array.from({ length: 6 }, () => ({ rating: 4, occurredAt: '2026-04-15' })));
    // Five dated plus one undated: the hidden remainder rule hides this recruiter's
    // whole quarterly series, so its quarter component publishes nothing.
    await cohortRecruiter(largeEU, 'EU', 'RR-E', [
      ...Array.from({ length: 5 }, () => ({ rating: 5, occurredAt: '2026-04-15' })),
      { rating: 5 },
    ]);
    // Published overall, but only four of five contributors score responsiveness.
    await cohortRecruiter(smallAPAC, 'APAC', 'RR-F', [
      ...Array.from({ length: 4 }, () => ({ rating: 3, dimensions: { responsiveness: 3 } })),
      { rating: 3, dimensions: { role_clarity: 3 } },
    ]);
    await cohortRecruiter(smallAPAC, 'APAC', 'RR-G', Array.from({ length: 5 },
      () => ({ rating: 1, dimensions: { responsiveness: 5 } })));

    const { report } = await benchmarkReport(null, 'v1');

    let cell = expectCell(report, 'quarter', 'EU', 'Large company', null, 'Q2 2026');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBe(6); // the hidden-series recruiter's five dated reviews feed nothing
    expect(cell.contributors).toBe(6);
    expect(cell.average).toBe(4);
    cell = expectCell(report, 'quarter', '*', '*', null, 'Q2 2026');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBe(6);
    // No marginal quarterly series exists by design, and the (APAC, Small company)
    // series is withheld entirely (no published quarter cell).
    expect(listedKeys(report).filter(key => key.startsWith('quarter|')).sort()).toEqual([
      'quarter|*|*||Q2 2026', 'quarter|EU|Large company||Q2 2026',
    ]);
    cell = expectCell(report, 'overall', 'EU', 'Large company');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBe(12);
    expect(cell.contributors).toBeNull(); // two recruiters feed the cohort cell
    expect(cell.average).toBe(4.5);
    cell = expectCell(report, 'overall', '*', '*');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBe(22);
    expect(cell.contributors).toBeNull();
    expect(cell.average).toBeCloseTo(74 / 22);
    // Only the five-scorer component feeds the responsiveness cell.
    cell = expectCell(report, 'dimension', 'APAC', 'Small company', 'responsiveness');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBeNull();
    expect(cell.contributors).toBeNull();
    expect(cell.average).toBe(5);
    cell = expectCell(report, 'dimension', '*', '*', 'responsiveness');
    expect(cell.published).toBe(true);
    expect(cell.average).toBeCloseTo(79 / 17);
    // The four-scorer component never feeds, and F's lone role_clarity metric
    // never publishes either: no role_clarity cell publishes anywhere.
    expect(report.cells.some(c => c.key.dimension === 'role_clarity' && c.published)).toBe(false);
    expect(report.stats).toEqual({ published: 16, suppressed: 28, omittedSeries: 1 });
  });

  it('suppresses the contained cohort when a published pair would subtract to a below-threshold remainder', () => {
    // The host's example: EU+Enterprise and EU published together would let a
    // buyer subtract EU+Enterprise from EU and recover the Small-company pool of
    // three exactly, so both contained cells are suppressed instead.
    const euEnt = syntheticCell('EU', 'Enterprise', [1, 2, 3, 4, 5]);
    const euSmall = syntheticCell('EU', 'Small company', [6, 7, 8]);
    const apacMed = syntheticCell('APAC', 'Medium company', [9, 10, 11, 12, 13, 14]);
    const euStar = syntheticCell('EU', '*', [1, 2, 3, 4, 5, 6, 7, 8]);
    const apacStar = syntheticCell('APAC', '*', [9, 10, 11, 12, 13, 14]);
    const entStar = syntheticCell('*', 'Enterprise', [1, 2, 3, 4, 5]);
    const smallStar = syntheticCell('*', 'Small company', [6, 7, 8]);
    const medStar = syntheticCell('*', 'Medium company', [9, 10, 11, 12, 13, 14]);
    const market = syntheticCell('*', '*', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    enforceOverlap([euEnt, euSmall, apacMed, euStar, apacStar, entStar, smallStar, medStar, market]);
    expect(euEnt.published).toBe(false);   // EU+Enterprise: suppressed, not recoverable from EU
    expect(entStar.published).toBe(false); // same pool through the size marginal
    expect(euSmall.published).toBe(false); // below the threshold from the start
    expect(smallStar.published).toBe(false);
    expect(euStar.published).toBe(true);
    expect(apacMed.published).toBe(true);
    expect(apacStar.published).toBe(true);
    expect(medStar.published).toBe(true);
    expect(market.published).toBe(true);

    // Identical sets subtract to an empty remainder and both stay published.
    const a = syntheticCell('EU', 'Enterprise', [1, 2, 3, 4, 5]);
    const b = syntheticCell('EU', '*', [1, 2, 3, 4, 5]);
    enforceOverlap([a, b]);
    expect(a.published).toBe(true);
    expect(b.published).toBe(true);

    // Suppressing one cell re-enables a pair: (*, Enterprise) goes first (its
    // remainder inside the market spans four contributors), after which
    // (EU, Enterprise) only needs the market remainder, which spans five.
    const ent = syntheticCell('*', 'Enterprise', [1, 2, 3, 4, 5, 6]);
    const euEnt2 = syntheticCell('EU', 'Enterprise', [1, 2, 3, 4, 5]);
    const market2 = syntheticCell('*', '*', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    enforceOverlap([ent, euEnt2, market2]);
    expect(ent.published).toBe(false);
    expect(euEnt2.published).toBe(true);
    expect(market2.published).toBe(true);
  });

  it('shows a quarterly series only when its overall cell publishes and its residual is empty or clears the bar', () => {
    const overall = syntheticCell('EU', 'Enterprise', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const q1 = syntheticCell('EU', 'Enterprise', [1, 2, 3, 4, 5], { kind: 'quarter', period: 'Q1 2026' });
    expect(seriesShown({ ...overall, published: false }, [q1])).toBe(false);
    expect(seriesShown(overall, [{ ...q1, published: false }])).toBe(false);
    expect(seriesShown(overall, [q1])).toBe(true); // residual spans contributors 6-10
    const smallOverall = syntheticCell('EU', 'Enterprise', [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(seriesShown(smallOverall, [q1])).toBe(false); // residual spans only four
  });

  it('reissues the last fresh version verbatim when any cell moves by fewer than five reviews', async () => {
    const company = await cohortCompany('Freeze EU', 'EU', 'Enterprise');
    const specs = Array.from({ length: 5 }, (_, i): ReviewSpec => ({
      rating: 4,
      dimensions: i < 4 ? { responsiveness: 4, role_clarity: 2 } : { responsiveness: 4 },
    }));
    const { id } = await cohortRecruiter(company, 'EU', 'RR-FRZ', specs);

    const v1 = await benchmarkReport(null, 'v1');
    let cell = expectCell(v1.report, 'overall', 'EU', 'Enterprise');
    expect(cell.reviews).toBe(5);
    expect(cell.average).toBe(4);
    cell = expectCell(v1.report, 'dimension', 'EU', 'Enterprise', 'role_clarity');
    expect(cell.published).toBe(false);
    expect(cell.average).toBeNull();

    // One more contributor would push role_clarity over the bar and the overall
    // cell to six, but every cell moved by fewer than five reviews, so the
    // whole report repeats v1 verbatim — a per-cell freeze would let a buyer mix
    // vintages and recover this delta exactly.
    const sixth = await candidate();
    const reviewId = await submit(sixth, id, { rating: 5, dimensions: { responsiveness: 5, role_clarity: 2 } });
    await moderate(moderator, reviewId, 'approve');
    const v2 = await benchmarkReport(v1.state, 'v2');
    expect(v2.report.frozen).toBe(true);
    expect(v2.report.basedOn).toBe('v1');
    expect(v2.report.cells).toEqual(v1.report.cells);
    expect(v2.state.fresh).toBe(false);
    expect(v2.state.lastFresh.version).toBe('v1');
    expect(renderSummary(v2.report, { version: 'v2' })).toContain('**Values unchanged from version v1**');

    // Six reviews since the last fresh issue: v3 is computed fresh, the
    // frozen window never accumulates small steps into a leak.
    for (let i = 0; i < 5; i++) {
      const user = await candidate();
      const id2 = await submit(user, id, { rating: 5, dimensions: { responsiveness: 5, role_clarity: 2 } });
      await moderate(moderator, id2, 'approve');
    }
    const v3 = await benchmarkReport(v2.state, 'v3');
    expect(v3.report.frozen).toBe(false);
    expect(v3.report.basedOn).toBe('v3');
    cell = expectCell(v3.report, 'overall', 'EU', 'Enterprise');
    expect(cell.reviews).toBe(11);
    expect(cell.contributors).toBe(11);
    expect(cell.average).toBeCloseTo(50 / 11);
    cell = expectCell(v3.report, 'dimension', 'EU', 'Enterprise', 'role_clarity');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBeNull();
    expect(cell.average).toBe(2);
    expect(renderSummary(v3.report, { version: 'v3' })).toContain('Values freshly computed for version v3');
  });

  it('freezes identically on a review-only change and a new reviewer, so the fresh bit cannot signal cross-recruiter linkage', async () => {
    const ent = await cohortCompany('Link EU', 'EU', 'Enterprise');
    const med = await cohortCompany('Link EU Med', 'EU', 'Medium company');
    // Two cohorts, each with two recruiters of five fresh reviewers: every
    // cell is fresh at 10 reviews / 10 true contributors.
    const a = await cohortRecruiter(ent, 'EU', 'RR-LA', Array.from({ length: 5 }, () => ({ rating: 4 })));
    const b = await cohortRecruiter(ent, 'EU', 'RR-LB', Array.from({ length: 5 }, () => ({ rating: 4 })));
    await cohortRecruiter(med, 'EU', 'RR-LC', Array.from({ length: 5 }, () => ({ rating: 3 })));
    const d = await cohortRecruiter(med, 'EU', 'RR-LD', Array.from({ length: 5 }, () => ({ rating: 3 })));

    const v1 = await benchmarkReport(null, 'v1');
    expect(v1.report.frozen).toBe(false);
    expect(expectCell(v1.report, 'overall', 'EU', 'Enterprise').reviews).toBe(10);
    expect(expectCell(v1.report, 'overall', 'EU', 'Medium company').reviews).toBe(10);

    // A reviewer of A now also reviews B: the cell's review count moves by one.
    // Under a rule that ignored small review movement (e.g. watched only
    // contributors) this would issue FRESH — and with a contributors column,
    // disclose that the newest reviewer also reviewed another recruiter in the
    // cell.
    const cross = await submit(a.users[0], b.id, { rating: 4, dimensions: { responsiveness: 4 } });
    await moderate(moderator, cross, 'approve');
    const v2 = await benchmarkReport(v1.state, 'v2');
    expect(v2.report.frozen).toBe(true);
    expect(v2.report.basedOn).toBe('v1');
    expect(v2.report.cells).toEqual(v1.report.cells);

    // A brand-new person reviewing D instead also moves one review by one.
    // Both cases freeze identically, so the fresh/frozen bit distinguishes
    // nothing: repeat reviewer and first-time reviewer look the same.
    const freshFace = await candidate();
    const freshReview = await submit(freshFace, d.id, { rating: 3, dimensions: { responsiveness: 3 } });
    await moderate(moderator, freshReview, 'approve');
    const v3 = await benchmarkReport(v2.state, 'v3');
    expect(v3.report.frozen).toBe(true);
    expect(v3.report.cells).toEqual(v1.report.cells);

    // Liveness: the report stays frozen until every touched cell's review
    // movement against v1, the last fresh state, reaches 0 or at least 5 —
    // five more reviewers on B and on D make every touched cell move by six.
    for (let i = 0; i < 5; i++) {
      for (const target of [b, d]) {
        const user = await candidate();
        const id = await submit(user, target.id, { rating: 4, dimensions: { responsiveness: 4 } });
        await moderate(moderator, id, 'approve');
      }
    }
    const v4 = await benchmarkReport(v3.state, 'v4');
    expect(v4.report.frozen).toBe(false);
    expect(v4.report.basedOn).toBe('v4');
    expect(expectCell(v4.report, 'overall', 'EU', 'Enterprise').reviews).toBe(16);
    expect(expectCell(v4.report, 'overall', 'EU', 'Medium company').reviews).toBe(16);
  });

  it('issues fresh identically for five new reviewers, a mixed batch, and an all-repeat batch', async () => {
    // Three cohorts, each two recruiters with five fresh reviewers: every cell
    // starts at 10 reviews across two members, so each scenario below lands
    // +5 reviews on a different multi-member cell.
    const ent = await cohortCompany('Batch EU Ent', 'EU', 'Enterprise');
    const med = await cohortCompany('Batch EU Med', 'EU', 'Medium company');
    const lrg = await cohortCompany('Batch EU Lrg', 'EU', 'Large company');
    const five = Array.from({ length: 5 }, () => ({ rating: 4 }));
    // A1 only needs to exist so its cohort cell spans two recruiters.
    await cohortRecruiter(ent, 'EU', 'RR-B1A', five);
    const b1 = await cohortRecruiter(ent, 'EU', 'RR-B1B', five);
    const a2 = await cohortRecruiter(med, 'EU', 'RR-B2A', five);
    const b2 = await cohortRecruiter(med, 'EU', 'RR-B2B', five);
    const a3 = await cohortRecruiter(lrg, 'EU', 'RR-B3A', five);
    const b3 = await cohortRecruiter(lrg, 'EU', 'RR-B3B', five);

    const v1 = await benchmarkReport(null, 'v1');
    expect(v1.report.frozen).toBe(false);

    // Scenario 1: five brand-new people review B1 — reviews +5, contributors +5.
    for (let i = 0; i < 5; i++) {
      const user = await candidate();
      const id = await submit(user, b1.id, { rating: 4, dimensions: { responsiveness: 4 } });
      await moderate(moderator, id, 'approve');
    }
    const v2 = await benchmarkReport(v1.state, 'v2');
    expect(v2.report.frozen).toBe(false);
    expect(v2.report.basedOn).toBe('v2');

    // Scenario 2: four people who already reviewed A2 plus one new person
    // review B2 — reviews +5, contributors +1. A rule that also watched
    // contributor churn froze exactly this batch while the other two issued
    // fresh, letting the fresh/frozen bit count how many of B's five newest
    // reviewers also reviewed another recruiter in the cell. Review-only
    // churn must not be able to tell the three scenarios apart.
    for (const user of a2.users.slice(0, 4)) {
      const id = await submit(user, b2.id, { rating: 4, dimensions: { responsiveness: 4 } });
      await moderate(moderator, id, 'approve');
    }
    const latecomer = await candidate();
    const lateReview = await submit(latecomer, b2.id, { rating: 4, dimensions: { responsiveness: 4 } });
    await moderate(moderator, lateReview, 'approve');
    const v3 = await benchmarkReport(v2.state, 'v3');
    expect(v3.report.frozen).toBe(false);
    expect(v3.report.basedOn).toBe('v3');

    // Scenario 3: all five people who already reviewed A3 review B3 —
    // reviews +5, contributors +0.
    for (const user of a3.users) {
      const id = await submit(user, b3.id, { rating: 4, dimensions: { responsiveness: 4 } });
      await moderate(moderator, id, 'approve');
    }
    const v4 = await benchmarkReport(v3.state, 'v4');
    expect(v4.report.frozen).toBe(false);
    expect(v4.report.basedOn).toBe('v4');

    // All three batches issued fresh, and the three cells read identically:
    // 15 reviews at average 4 with no contributors column, so no buyer
    // holding the versions can count repeats among the newest reviews.
    for (const size of ['Enterprise', 'Medium company', 'Large company']) {
      const cell = expectCell(v4.report, 'overall', 'EU', size);
      expect(cell.published).toBe(true);
      expect(cell.reviews).toBe(15);
      expect(cell.contributors).toBeNull();
      expect(cell.average).toBe(4);
    }
  });

  it('matches cohorts case-insensitively, so lower-case regions feed the cells they belong to', async () => {
    const ent = await cohortCompany('Case EU', 'EU', 'Enterprise');
    const entLower = await cohortCompany('Case eu', 'eu', 'Enterprise');
    // One recruiter stored with a lower-case region, one with the canonical
    // spelling — the same cohort, five dated reviewers each.
    await cohortRecruiter(entLower, 'eu', 'RR-LW', Array.from({ length: 5 }, () => ({ rating: 4, occurredAt: '2026-04-15' })));
    await cohortRecruiter(ent, 'EU', 'RR-UP', Array.from({ length: 5 }, () => ({ rating: 2, occurredAt: '2026-04-15' })));

    const { report } = await benchmarkReport(null, 'v1');

    // Exactly one EU × Enterprise cohort cell and one EU marginal, whichever
    // spelling the cohort displays, and both carry all ten reviews — raw
    // spellings would leave the lower-case recruiter out of the EU cells and
    // the marginals would not add up.
    const cohortCells = report.cells.filter(cell => cell.key.kind === 'overall'
      && cell.key.region.toLowerCase() === 'eu' && cell.key.size === 'Enterprise');
    expect(cohortCells).toHaveLength(1);
    expect(cohortCells[0].published).toBe(true);
    expect(cohortCells[0].reviews).toBe(10);
    expect(cohortCells[0].average).toBe(3);
    const euMarginals = report.cells.filter(cell => cell.key.kind === 'overall'
      && cell.key.region.toLowerCase() === 'eu' && cell.key.size === '*');
    expect(euMarginals).toHaveLength(1);
    expect(euMarginals[0].published).toBe(true);
    expect(euMarginals[0].reviews).toBe(10);
    // The quarterly lookup classifies the same way: the cohort's Q2 2026 cell
    // carries all ten dated reviews, not only the canonical recruiter's five.
    const quarterCells = report.cells.filter(cell => cell.key.kind === 'quarter'
      && cell.key.region.toLowerCase() === 'eu' && cell.key.size === 'Enterprise');
    expect(quarterCells).toHaveLength(1);
    expect(quarterCells[0].published).toBe(true);
    expect(quarterCells[0].reviews).toBe(10);
    expect(quarterCells[0].average).toBe(3);
  });

  it('drops an actively quarantined contributor from every cell', async () => {
    const company = await cohortCompany('Quar EU', 'EU', 'Enterprise');
    const q1 = await cohortRecruiter(company, 'EU', 'RR-Q1', Array.from({ length: 6 }, () => ({ rating: 4 })));
    const q2 = await cohortRecruiter(company, 'EU', 'RR-Q2', Array.from({ length: 5 }, () => ({ rating: 1 })));

    const before = await benchmarkReport(null, 'v1');
    let cell = expectCell(before.report, 'overall', 'EU', 'Enterprise');
    expect(cell.reviews).toBe(11);
    expect(cell.contributors).toBeNull(); // two recruiters feed the cohort cell
    expect(cell.average).toBeCloseTo(29 / 11);

    await quarantine(moderator, q1.users[0].userId, 'rr12 test');
    await quarantine(moderator, q2.users[0].userId, 'rr12 test');

    const after = await benchmarkReport(null, 'v2');
    cell = expectCell(after.report, 'overall', 'EU', 'Enterprise');
    expect(cell.published).toBe(true);
    expect(cell.reviews).toBe(5); // Q1 keeps five contributors; Q2 fell below the bar and vanished entirely
    expect(cell.contributors).toBe(5); // back to a single recruiter: the firm's own public count
    expect(cell.average).toBe(4);
    cell = expectCell(after.report, 'overall', '*', '*');
    expect(cell.reviews).toBe(5);
    cell = expectCell(after.report, 'dimension', 'EU', 'Enterprise', 'responsiveness');
    expect(cell.published).toBe(true);
    expect(cell.average).toBe(4);
  });

  it('renders aggregate-only CSV and summary with no identifiers', async () => {
    const company = await cohortCompany('Render EU', 'EU', 'Enterprise');
    const medCompany = await cohortCompany('Render EU Med', 'EU', 'Medium company');
    const specs = Array.from({ length: 5 }, (_, i): ReviewSpec => ({
      rating: 4,
      occurredAt: '2026-04-15',
      dimensions: i < 4 ? { responsiveness: 4, role_clarity: 3 } : { responsiveness: 4 },
    }));
    await cohortRecruiter(company, 'EU', 'RR-RENDER', specs);
    // A second, undated cohort makes the EU marginal and the market
    // multi-recruiter cells.
    await cohortRecruiter(medCompany, 'EU', 'RR-RENDER2', Array.from({ length: 5 }, () => ({ rating: 2 })));
    const { report } = await benchmarkReport(null, '2026-12-20');

    const csv = renderCsv(report);
    expect(csv.split('\n')[0]).toBe('section,region,size,dimension,period,reviews,contributors,average,status');
    // Single-recruiter cells publish review count, contributors and average.
    expect(csv).toContain('overall,EU,Enterprise,,,5,5,4.00,published');
    expect(csv).toContain('overall,EU,Medium company,,,5,5,2.00,published');
    // Multi-recruiter cells publish reviews and average, never a union
    // distinct-contributor count.
    expect(csv).toContain('overall,EU,*,,,10,,3.00,published');
    expect(csv).toContain('overall,*,*,,,10,,3.00,published');
    expect(csv).toContain('dimension,EU,Enterprise,responsiveness,,,,4.00,published');
    expect(csv).toContain('dimension,EU,Enterprise,role_clarity,,,,,suppressed');
    expect(csv).toContain('quarter,EU,Enterprise,,Q2 2026,5,5,4.00,published');
    expect(csv).toContain('quarter,*,*,,Q2 2026,5,5,4.00,published');
    expect(csv).not.toContain('RR-RENDER');
    expect(csv).not.toContain('Render EU');

    const summary = renderSummary(report, { version: '2026-12-20', source: 'synthetic preview snapshot', sourceSha256: 'abc123' });
    expect(summary).toContain('Values freshly computed for version 2026-12-20');
    expect(summary).toContain('**10 reviews · avg 3.00**');
    expect(summary).toContain('| EU | 10 reviews · avg 3.00 |');
    expect(summary).toContain('| EU | Enterprise | 5 reviews · 5 contributors · avg 4.00 |');
    expect(summary).toContain('| responsiveness | avg 3.00 |');
    expect(summary).toContain('Source snapshot SHA-256: `abc123`');
    expect(summary).toContain('24 of 38 listed cells are withheld');
    expect(summary).toContain('Multi-recruiter cells publish review counts and averages, never distinct-contributor counts.');
    expect(summary).toContain('**Licensing: owner approval required.**');
    expect(summary).not.toContain('RR-RENDER');
    expect(summary).not.toContain('Render EU');
  });
});
