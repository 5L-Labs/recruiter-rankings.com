import pool from '../src/lib/db';
import { DIMENSIONS } from '../reviews/reviews';

// RR-12 disclosure-safe B2B benchmark sample: aggregate-only recruiter scores by
// cohort (region x firm size, plus region, size and market marginals) with overall,
// per-dimension and quarterly cells. Everything here reuses the store's existing
// publication rules; none are invented:
//
//   - Five-distinct-contributor threshold: every cell, on every surface, publishes
//     only with at least five distinct approved contributors (RR-7/RR-8 standard).
//   - Published-component drawing (RR-10 firm rollup): a cohort cell may draw only
//     on components that publish on their own — recruiters whose own profile clears
//     the bar, their quarter cells only when the recruiter's whole trend series is
//     shown (reviews/trends.ts), their dimension cells only when five distinct
//     contributors scored that dimension (reviews/reviews.ts component_cells). An
//     unpublished component feeds nothing, so subtracting published siblings from
//     a cohort cell can never recover a hidden component's exact pool.
//   - Hidden-remainder (residual) rule from quarterly trends, extended per series:
//     a cohort's quarterly series publishes only when its overall cell publishes,
//     at least one quarter cell clears the bar, and the pooled residual — its
//     reviews no published quarter cell covers — is empty or spans five distinct
//     contributors, the threshold an aggregate must clear on its own.
//   - Cohort-overlap subtraction rule (the host's requirement for RR-12): no two
//     published cells may have a review-set difference that is nonempty and below
//     the five-distinct bar — otherwise subtracting one cohort from another (for
//     example EU+Enterprise from EU) would recover that below-threshold remainder
//     exactly. When a pair violates it, the contained cell is suppressed and the
//     check re-runs until no published pair violates it.
//   - Version stability (differencing across report versions): a new version is
//     issued fresh only when every cell's true review count changed by 0 or at
//     least 5 since the last issued fresh version; any smaller change anywhere
//     re-issues the previous values unchanged. Review counts are the only unit
//     measured. A cell's review count is a sum of its members' public
//     per-recruiter counts, so freezing on it discloses only what profiles
//     already show. On a single-recruiter cell, reviews equal distinct
//     contributors exactly (one slot per contributor per recruiter, one current
//     review per slot), so review churn covers contributor churn there. On a
//     multi-recruiter cell, contributor churn is itself the cross-recruiter
//     linkage signal — how many of a recruiter's newest reviewers also reviewed
//     another recruiter in the cell — so the contributor term must not be
//     measured at all: a rule that watched it, alone or alongside reviews,
//     lets the fresh/frozen bit count repeats among a batch of new reviews,
//     where five brand-new reviewers and five repeat reviewers must issue
//     identically. Per-cell freezing is not sound on its own: a fresh cell
//     containing a frozen cell (EU vs EU+Enterprise, or the market total) lets
//     a differencer mix vintages and recover the frozen cell's small delta
//     exactly, so the freeze applies to the whole report. A buyer holding two
//     versions therefore learns nothing about any sub-threshold change between
//     them. The cost is liveness: a single new review freezes the report until
//     every touched cell's review movement against the last fresh state reaches
//     0 or 5+.
//   - Published quantities (which columns a cell may carry): a single-recruiter
//     cell — a cohort, marginal or market whose pool is exactly one published
//     recruiter — publishes review count, distinct contributors and average,
//     each that firm's own public number. A multi-recruiter cell publishes
//     review count and average only: both are sums, or weighted means, of its
//     members' public profile numbers, while a union-distinct contributor count
//     is not a sum of anything public, and one moving across versions would
//     disclose cross-recruiter reviewer overlap.
//
// The report is aggregate-only: no review text, no roster, no contact data, no
// target names or identifiers — region and size bucket are the only population
// attributes, and they are the same facets the public directory filters on.

export type CellKind = 'overall' | 'dimension' | 'quarter';
export type CellKey = {
  kind: CellKind;
  region: string;          // cohort region, '*' for a size or market marginal
  size: string;           // firm size bucket, '*' for a region or market marginal
  dimension: string | null; // kind === 'dimension'
  period: string | null;    // kind === 'quarter', 'Q<1-4> <year>'
};

// Published values only; suppressed cells carry nulls, which disclose nothing
// beyond "not enough reviews yet" — the same contract as PublishedAggregate.
export type ReportCell = {
  key: CellKey;
  published: boolean;
  reviews: number | null;
  contributors: number | null;
  average: number | null;
};

export type BenchmarkReport = {
  generatedAt: string;
  frozen: boolean;   // true: values repeat the last issued fresh version
  basedOn: string;   // version label the published values come from
  cells: ReportCell[]; // listed rows only; a withheld quarterly series emits no rows
  stats: { published: number; suppressed: number; omittedSeries: number };
};

// The seller-side state carried between versions. It holds true review counts
// for every cell key, including suppressed ones, so it is internal
// bookkeeping, never a deliverable: it must not be shipped or committed with
// a sample. True distinct contributors are deliberately absent: on
// multi-recruiter cells they are the cross-recruiter linkage the
// version-stability rule must never depend on.
export type StateCell = ReportCell & {
  listed: boolean;          // the row appears in the report even when suppressed
  trueReviews: number;      // the cell's true review count, published or not
};

export type BenchmarkState = {
  version: string;
  generatedAt: string;
  fresh: boolean;
  lastFresh: { version: string; generatedAt: string; omittedSeries: number; cells: StateCell[] };
};

const THRESHOLD = 5;
const CHURN = 5;

export function keyString(key: CellKey): string {
  return [key.kind, key.region, key.size, key.dimension ?? '', key.period ?? ''].join('|');
}

export type Elem = { contributor: number; value: number };
export type Cell = {
  key: CellKey;
  elems: Map<number, Elem>;
  members: Set<number>;  // published recruiters feeding the cell; drives the column rule
  published: boolean;
};
const distinctContributors = (elems: Iterable<Elem>) => new Set([...elems].map(e => e.contributor)).size;
function cellStats(cell: Cell) {
  const values = [...cell.elems.values()];
  return {
    reviews: values.length,
    contributors: distinctContributors(values),
    average: values.reduce((sum, e) => sum + e.value, 0) / (values.length || 1),
  };
}

function subset(small: Map<number, Elem>, big: Map<number, Elem>): boolean {
  for (const id of small.keys()) if (!big.has(id)) return false;
  return true;
}

// RR-12 cohort-overlap rule: within one lattice (overall cells, one dimension's
// cells, or the quarterly cells), no published pair may leave a nonempty
// below-threshold remainder. Suppress the contained cell — publishing the more
// general aggregate is the useful one — and re-run: suppressing one cell can
// leave another pair publishable together (a cell equal to a suppressed sibling
// stops being recoverable through it), and pairs re-form as cells disappear.
// Exported for tests: the published-component drawing rule makes violations
// unreachable through store data, so the rule is exercised on synthetic
// lattices instead (see benchmark.test.ts).
export function enforceOverlap(lattice: Cell[]): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const a of lattice) {
      if (!a.published) continue;
      for (const b of lattice) {
        if (a === b || !b.published || !subset(a.elems, b.elems)) continue;
        const remainder = new Map([...b.elems].filter(([id]) => !a.elems.has(id)));
        if (remainder.size > 0 && distinctContributors(remainder.values()) < THRESHOLD) {
          a.published = false;
          changed = true;
          break;
        }
      }
    }
  }
}

// The shared eligibility filter: approved, current reviews of recruiter slots,
// with an active quarantine removing every contribution (RR-19).
const ELIGIBLE = `FROM rr8_slots s
  JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
  WHERE r.status = 'approved' AND s.recruiter_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)`;

const REVIEW_ROWS = `WITH eligible AS (
    SELECT s.recruiter_id, s.contributor_id, r.rating, r.occurred_at, r.id AS review_id ${ELIGIBLE}
  ), published AS (
    -- Only recruiters whose own profile clears the five-distinct bar enter the base
    -- (RR-10 published-component rule); an unpublished recruiter feeds nothing.
    SELECT recruiter_id FROM eligible GROUP BY recruiter_id HAVING COUNT(DISTINCT contributor_id) >= 5
  ), quarter_state AS (
    SELECT recruiter_id, EXTRACT(year FROM occurred_at)::int AS year, EXTRACT(quarter FROM occurred_at)::int AS quarter,
      COUNT(DISTINCT contributor_id)::int AS contributors
    FROM eligible WHERE occurred_at IS NOT NULL
    GROUP BY recruiter_id, EXTRACT(year FROM occurred_at), EXTRACT(quarter FROM occurred_at)
  ), residual AS (
    -- reviews/trends.ts: the reviews no published cell covers — undated reviews plus
    -- reviews in quarters below the threshold.
    SELECT e.recruiter_id, COUNT(*)::int AS reviews, COUNT(DISTINCT e.contributor_id)::int AS contributors
    FROM eligible e
    LEFT JOIN quarter_state qs ON qs.recruiter_id = e.recruiter_id
      AND qs.year = EXTRACT(year FROM e.occurred_at)::int
      AND qs.quarter = EXTRACT(quarter FROM e.occurred_at)::int
    WHERE e.occurred_at IS NULL OR qs.contributors < 5
    GROUP BY e.recruiter_id
  ), series AS (
    SELECT p.recruiter_id, (COALESCE(rs.reviews, 0) = 0 OR COALESCE(rs.contributors, 0) >= 5) AS shown
    FROM published p LEFT JOIN residual rs ON rs.recruiter_id = p.recruiter_id
  ), component_quarter AS (
    -- reviews/trends.ts firm rollup: a quarter cell may draw only on a component cell
    -- that publishes on its own — five distinct contributors in that quarter AND
    -- a component whose whole series is shown.
    SELECT qs.recruiter_id, qs.year, qs.quarter, ser.shown AND qs.contributors >= 5 AS publishes
    FROM quarter_state qs JOIN series ser ON ser.recruiter_id = qs.recruiter_id
  )
  SELECT e.review_id, e.recruiter_id, e.contributor_id, e.rating, r.region, c.size_bucket,
    EXTRACT(year FROM e.occurred_at)::int AS year, EXTRACT(quarter FROM e.occurred_at)::int AS quarter,
    COALESCE(cq.publishes, false) AS feeds_quarter
  FROM eligible e
  JOIN published p ON p.recruiter_id = e.recruiter_id
  JOIN recruiters r ON r.id = e.recruiter_id
  LEFT JOIN companies c ON c.id = r.company_id
  LEFT JOIN component_quarter cq ON cq.recruiter_id = e.recruiter_id
    AND cq.year = EXTRACT(year FROM e.occurred_at)::int
    AND cq.quarter = EXTRACT(quarter FROM e.occurred_at)::int
  WHERE r.region IS NOT NULL AND r.region <> ''
    AND c.size_bucket IS NOT NULL AND c.size_bucket <> ''`;

const METRIC_ROWS = `WITH eligible AS (
    SELECT s.recruiter_id, s.contributor_id, r.id AS review_id ${ELIGIBLE}
  ), published AS (
    SELECT recruiter_id FROM eligible GROUP BY recruiter_id HAVING COUNT(DISTINCT contributor_id) >= 5
  ), component_dimension AS (
    -- reviews/reviews.ts component_cells: every dimension carries its own five-distinct
    -- bar, and an aggregate may draw only on component cells that publish on their
    -- own; otherwise subtracting a sibling's published cell recovers the hidden one.
    SELECT s.recruiter_id, m.dimension
    FROM rr8_slots s
    JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
    JOIN rr8_metrics m ON m.review_id = r.id
    WHERE r.status = 'approved' AND s.recruiter_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)
    GROUP BY s.recruiter_id, m.dimension HAVING COUNT(DISTINCT s.contributor_id) >= 5
  )
  SELECT m.review_id, e.recruiter_id, e.contributor_id, m.dimension, m.score, r.region, c.size_bucket,
    (cd.recruiter_id IS NOT NULL) AS feeds_dimension
  FROM eligible e
  JOIN rr8_metrics m ON m.review_id = e.review_id
  JOIN published p ON p.recruiter_id = e.recruiter_id
  JOIN recruiters r ON r.id = e.recruiter_id
  LEFT JOIN companies c ON c.id = r.company_id
  LEFT JOIN component_dimension cd ON cd.recruiter_id = e.recruiter_id AND cd.dimension = m.dimension
  WHERE r.region IS NOT NULL AND r.region <> ''
    AND c.size_bucket IS NOT NULL AND c.size_bucket <> ''`;

type Lattice = { kind: CellKind; dimension: string | null; cells: Cell[]; byKey: Map<string, Cell> };

function periodLabel(year: number, quarter: number): string {
  return `Q${quarter} ${year}`;
}

// One lattice over the cohort keys: the (region x size) cohorts present in the
// base, the region and size marginals, and the market total. Elements are review
// ids — one metric row per review per dimension, so ids stay unique per lattice.
function buildLattice(kind: 'overall' | 'dimension', dimension: string | null, cohorts: Map<string, [string, string]>): Lattice {
  const cells: Cell[] = [];
  const byKey = new Map<string, Cell>();
  const put = (region: string, size: string) => {
    const key: CellKey = { kind, region, size, dimension, period: null };
    // Several cohorts share a region or a size; each marginal exists once.
    if (byKey.has(keyString(key))) return;
    const cell: Cell = { key, elems: new Map(), members: new Set(), published: false };
    cells.push(cell);
    byKey.set(keyString(key), cell);
  };
  for (const [region, size] of cohorts.values()) put(region, size);
  for (const [region] of cohorts.values()) put(region, '*');
  for (const [, size] of cohorts.values()) put('*', size);
  put('*', '*');
  return { kind, dimension, cells, byKey };
}

// The quarterly lattice is one series per (region x size) cohort plus the market
// series — marginal quarterly series are deliberately left out — over the axis of
// quarters in which at least one published component cell exists anywhere.
function buildQuarterLattice(cohorts: Map<string, [string, string]>, periods: string[]): Lattice {
  const cells: Cell[] = [];
  const byKey = new Map<string, Cell>();
  for (const [region, size] of [...cohorts.values(), ['*', '*'] as [string, string]])
    for (const period of periods) {
      const key: CellKey = { kind: 'quarter', region, size, dimension: null, period };
      const cell: Cell = { key, elems: new Map(), members: new Set(), published: false };
      cells.push(cell);
      byKey.set(keyString(key), cell);
    }
  return { kind: 'quarter', dimension: null, cells, byKey };
}

function addTo(lattice: Lattice, region: string, size: string, recruiterId: number, id: number, contributor: number, value: number): void {
  for (const [cellRegion, cellSize] of [[region, size], [region, '*'], ['*', size], ['*', '*']] as Array<[string, string]>) {
    const cell = lattice.byKey.get(keyString({ kind: lattice.kind, region: cellRegion, size: cellSize, dimension: lattice.dimension, period: null }));
    if (cell) { cell.elems.set(id, { contributor, value }); cell.members.add(recruiterId); }
  }
}

export async function benchmarkReport(previous: BenchmarkState | null, version: string) {
  const generatedAt = new Date().toISOString();
  const reviewRows = (await pool.query(REVIEW_ROWS)).rows as unknown as Array<Record<string, unknown>>;
  const metricRows = (await pool.query(METRIC_ROWS)).rows as unknown as Array<Record<string, unknown>>;

  // Cohorts classify a recruiter exactly as the public directory facets do: the
  // recruiter's own region and the firm's size bucket, matched case-insensitively.
  const cohorts = new Map<string, [string, string]>(); // normalized key -> display pair
  const norm = (region: string, size: string) => `${region.toLowerCase()}\u0000${size.toLowerCase()}`;
  for (const row of [...reviewRows, ...metricRows]) {
    const region = String(row.region), size = String(row.size_bucket);
    if (!cohorts.has(norm(region, size))) cohorts.set(norm(region, size), [region, size]);
  }
  // Rows feed their cohort's display pair, not their raw spelling: 'eu' and
  // 'EU' classify into one cohort (the directory facets match
  // case-insensitively), and raw spellings would leave the marginals and the
  // quarterly series not adding up.
  const displayPair = (region: string, size: string): [string, string] =>
    cohorts.get(norm(region, size)) ?? [region, size];

  const overall = buildLattice('overall', null, cohorts);
  // Every category on the list (reviews/categories.json) always carries cells for
  // every cohort, null where suppressed — the same shape a profile or firm
  // publishes, and a stable CSV schema for a buyer diffing versions.
  const dimensionLattices = new Map<string, Lattice>();
  for (const dimension of DIMENSIONS) dimensionLattices.set(dimension, buildLattice('dimension', dimension, cohorts));
  const periods = [...new Set(reviewRows
    .filter(row => row.feeds_quarter && row.year !== null && row.year !== undefined)
    .map(row => periodLabel(Number(row.year), Number(row.quarter))))]
    .sort((a, b) => {
      const [qa, ya] = a.split(' '), [qb, yb] = b.split(' ');
      return Number(ya) - Number(yb) || Number(qa[1]) - Number(qb[1]);
    });
  const quarterly = buildQuarterLattice(cohorts, periods);

  for (const row of reviewRows) {
    const id = Number(row.review_id), recruiterId = Number(row.recruiter_id),
      contributor = Number(row.contributor_id), rating = Number(row.rating);
    const [region, size] = displayPair(String(row.region), String(row.size_bucket));
    addTo(overall, region, size, recruiterId, id, contributor, rating);
    if (row.feeds_quarter && row.year !== null && row.year !== undefined) {
      const period = periodLabel(Number(row.year), Number(row.quarter));
      for (const [cellRegion, cellSize] of [[region, size], ['*', '*']] as Array<[string, string]>) {
        const cell = quarterly.byKey.get(keyString({ kind: 'quarter', region: cellRegion, size: cellSize, dimension: null, period }));
        if (cell) { cell.elems.set(id, { contributor, value: rating }); cell.members.add(recruiterId); }
      }
    }
  }
  for (const row of metricRows) {
    const dimension = String(row.dimension);
    // The report covers the store's public categories, the same list a profile
    // can publish (reviews/categories.json); metrics outside that list never feed a
    // public surface.
    if (!row.feeds_dimension || !(DIMENSIONS as readonly string[]).includes(dimension)) continue;
    const [region, size] = displayPair(String(row.region), String(row.size_bucket));
    addTo(dimensionLattices.get(dimension)!, region, size, Number(row.recruiter_id),
      Number(row.review_id), Number(row.contributor_id), Number(row.score));
  }

  // True review counts for every cell before any gate: the version-stability rule
  // measures change on these, published or not. Distinct contributors are
  // deliberately not tracked (see StateCell) — measuring them would make the
  // fresh/frozen bit depend on pool composition, which is cross-recruiter
  // linkage on multi-recruiter cells.
  const truth = new Map<string, number>();
  for (const lattice of [overall, ...dimensionLattices.values(), quarterly])
    for (const cell of lattice.cells)
      truth.set(keyString(cell.key), cell.elems.size);

  // Gate 1 — the five-distinct threshold on every cell.
  for (const lattice of [overall, ...dimensionLattices.values(), quarterly])
    for (const cell of lattice.cells) cell.published = distinctContributors(cell.elems.values()) >= THRESHOLD;

  // Gate 2 — the cohort-overlap subtraction rule, per lattice.
  enforceOverlap(overall.cells);
  for (const lattice of dimensionLattices.values()) enforceOverlap(lattice.cells);
  enforceOverlap(quarterly.cells);

  // Gate 3 — the trends residual rule, per quarterly series: the series shows only
  // when its overall cell publishes, at least one quarter cell survives, and the
  // pooled residual — its reviews no published quarter cell covers — is empty or
  // spans five distinct contributors. A withheld series removes rows only, so it
  // can never unsettle a pair Gate 2 resolved.
  const shownSeries = new Set<string>();
  let omittedSeries = 0;
  for (const [region, size] of [...cohorts.values(), ['*', '*'] as [string, string]]) {
    const seriesCells = quarterly.cells.filter(cell => cell.key.region === region && cell.key.size === size);
    if (seriesCells.length === 0) continue;
    const overallCell = overall.byKey.get(keyString({ kind: 'overall', region, size, dimension: null, period: null }))!;
    if (seriesShown(overallCell, seriesCells)) shownSeries.add(`${region}\u0000${size}`);
    else { omittedSeries += 1; for (const cell of seriesCells) cell.published = false; }
  }

  // Version stability (see header): a frozen issue repeats the last fresh values.
  const fresh = previous === null || !hasSmallChurn(truth, previous);
  if (!fresh) {
    const lastFresh = previous!.lastFresh;
    const cells: ReportCell[] = lastFresh.cells.filter(cell => cell.listed).map(cell => ({
      key: cell.key, published: cell.published,
      reviews: cell.published ? cell.reviews : null,
      contributors: cell.published ? cell.contributors : null,
      average: cell.published ? cell.average : null,
    }));
    return {
      report: {
        generatedAt, frozen: true, basedOn: lastFresh.version, cells,
        stats: {
          published: cells.filter(cell => cell.published).length,
          suppressed: cells.filter(cell => !cell.published).length,
          omittedSeries: lastFresh.omittedSeries,
        },
      },
      state: { version, generatedAt, fresh: false, lastFresh } as BenchmarkState,
    };
  }

  // Fresh issue. A quarterly series lists rows only when shown; every other cell
  // always lists, suppressed cells with null values.
  const stateCells: StateCell[] = [];
  const reportCells: ReportCell[] = [];
  const emit = (cell: Cell, listed: boolean) => {
    const stats = cellStats(cell);
    // Dimension cells publish their average only, and a cell drawing on two or
    // more recruiters publishes no distinct-contributor count: per-dimension
    // and cross-recruiter union counts are not sums of public per-firm numbers,
    // and a contributors column moving across versions would disclose whether
    // a new reviewer of one member also reviewed another (cross-recruiter
    // linkage). Review counts and averages are sums, or weighted means, of the
    // members' public profile numbers; a single-recruiter cell's contributors
    // are that firm's own public count.
    const multiMember = cell.members.size >= 2;
    const publishedValues = cell.published
      ? cell.key.kind === 'dimension'
        ? { reviews: null, contributors: null, average: stats.average }
        : multiMember
          ? { reviews: stats.reviews, contributors: null, average: stats.average }
          : { reviews: stats.reviews, contributors: stats.contributors, average: stats.average }
      : { reviews: null, contributors: null, average: null };
    stateCells.push({
      key: cell.key, listed, published: cell.published,
      trueReviews: stats.reviews,
      reviews: publishedValues.reviews, contributors: publishedValues.contributors, average: publishedValues.average,
    });
    if (!listed) return;
    reportCells.push({
      key: cell.key, published: cell.published,
      reviews: publishedValues.reviews, contributors: publishedValues.contributors, average: publishedValues.average,
    });
  };
  for (const cell of overall.cells) emit(cell, true);
  for (const lattice of dimensionLattices.values()) for (const cell of lattice.cells) emit(cell, true);
  for (const cell of quarterly.cells)
    emit(cell, shownSeries.has(`${cell.key.region}\u0000${cell.key.size}`));

  return {
    report: {
      generatedAt, frozen: false, basedOn: version, cells: reportCells,
      stats: {
        published: reportCells.filter(cell => cell.published).length,
        suppressed: reportCells.filter(cell => !cell.published).length,
        omittedSeries,
      },
    },
    state: {
      version, generatedAt, fresh: true,
      lastFresh: { version, generatedAt, omittedSeries, cells: stateCells },
    } as BenchmarkState,
  };
}

// Exported with enforceOverlap for the synthetic-lattice tests.
export function seriesShown(overallCell: Cell, seriesCells: Cell[]): boolean {
  if (!overallCell.published) return false;
  const published = seriesCells.filter(cell => cell.published);
  if (published.length === 0) return false;
  const covered = new Set<number>();
  for (const cell of published) for (const id of cell.elems.keys()) covered.add(id);
  const residual = [...overallCell.elems].filter(([id]) => !covered.has(id)).map(([, elem]) => elem);
  return residual.length === 0 || distinctContributors(residual) >= THRESHOLD;
}

// Version stability: any cell whose true review count moved by 1 to 4 against
// the last issued fresh version freezes the whole report (see header). Review
// counts only — contributor churn equals review churn exactly on
// single-recruiter cells (one current review per contributor per recruiter)
// and is the cross-recruiter linkage signal itself on multi-recruiter cells,
// so it is never measured.
function hasSmallChurn(truth: Map<string, number>, previous: BenchmarkState): boolean {
  const then = new Map(previous.lastFresh.cells.map(cell => [keyString(cell.key), cell.trueReviews]));
  for (const key of new Set([...truth.keys(), ...then.keys()])) {
    const delta = Math.abs((truth.get(key) ?? 0) - (then.get(key) ?? 0));
    if (delta > 0 && delta < CHURN) return true;
  }
  return false;
}
