# RR-12 B2B benchmark sample — methodology

Aggregate-only recruiter benchmark data for B2B sales: overall, per-dimension and
quarterly scores by cohort (recruiter region × firm size), with region, size and
market marginals. Everything is synthetic — generated from the project's
fictional legacy Rails seed, converted into RR-8 storage — and contains no
review text, roster or contact data, no target names, slugs or identifiers.
Region and firm size are the only population attributes, and they are the same
facets the public directory filters on.

**Licensing: owner approval required.** No real sale, export or distribution of
benchmark data may happen until the owner approves this methodology and the
licensing terms.

## Population

Only **published recruiters** enter the benchmark: recruiters whose own profile
clears the five-distinct-contributor bar. A recruiter below the bar feeds
nothing, so no cohort cell can ever contain, or be subtracted down to, a hidden
recruiter's pool. Eligible reviews are the current approved reviews of
recruiter slots, with actively quarantined contributors removed everywhere
(RR-19). A cohort is the recruiter's own `region` and the firm's `size_bucket`,
matched case-insensitively — exactly how the public directory facets classify
recruiters. A cohort with no published member is not listed at all.

## Disclosure rules

None of these rules are invented for the benchmark; each reuses a publication
rule the site already applies, extended where the host required.

1. **Five-distinct-contributor threshold** (RR-7/RR-8). Every cell — cohort,
   marginal, market, per-dimension, per-quarter — publishes only with at least
   five distinct approved contributors. A cell that does not clear the bar is
   listed with null values: it discloses only "not enough reviews yet", the
   same contract as a suppressed profile aggregate. All eight dimensions carry
   cells for every cohort, null where suppressed, exactly as a profile always
   lists all eight dimensions.

2. **Published-component drawing** (RR-10 firm rollup). A cell may draw only on
   components that publish on their own: a published recruiter's reviews for
   overall cells; its quarter cells only when its whole trend series is shown
   (`rr8/trends.ts`); its dimension cells only when five distinct contributors
   scored that dimension (`rr8/reviews.ts`). An unpublished component feeds
   nothing, so subtracting a sibling's published component from a cell can
   never recover a hidden component's pool.

3. **Hidden-remainder and cohort-overlap subtraction** (RR-10 quarterly trends,
   extended to cohort overlap per RR-12). Two rules from the same principle —
   no published pair may leave a remainder that is nonempty and below the bar:
   - *Per series (residual rule, from quarterly trends):* a cohort's quarterly
     series publishes only when its overall cell publishes, at least one
     quarter cell clears the bar, and the pooled residual — its reviews no
     published quarter cell covers — is empty or spans five distinct
     contributors.
   - *Per lattice (overlap rule, the host's example):* no two published cells
     within one lattice (overall, one dimension, or the quarterly cells) may
     have a review-set difference that is nonempty and below the bar —
     otherwise subtracting EU+Enterprise from EU (or a size marginal from the
     market) would recover that below-threshold remainder exactly. A violating
     pair suppresses the contained cell, and the check re-runs to a fixpoint,
     because suppressing one cell can re-enable another pair.

   On store data both are structurally satisfied by rule 2: every cell is a
   union of published component pools, each of which spans at least five
   distinct contributors, so every difference is empty or clears the bar. They
   are kept and tested anyway (synthetic lattices in `benchmark.test.ts`) as
   defense in depth — they are what stops a leak if drawing rules ever change,
   for example if firm-direct reviews entered the base. The overlap fixpoint
   is deterministic for a given database state but not unique; it never fires
   on store data.

4. **Version stability** (differencing across issued versions). A buyer holding
   two versions must learn nothing about any sub-threshold change between
   them. A new version is issued fresh only when every cell's true
   distinct-contributor count changed by 0 or at least 5 since the last issued
   *fresh* version; any smaller change anywhere re-issues the previous values
   verbatim, whole-report. Per-cell freezing is not sound on its own: a fresh
   cell containing a frozen one (EU vs EU+Enterprise, or the market total)
   lets a differencer mix vintages and recover the frozen cell's small delta
   exactly, so the freeze applies to the whole report. Churn is measured
   against the last fresh state, never updated by frozen issues, so a sequence
   of frozen versions cannot accumulate small steps into a leak. The rule
   measures distinct contributors — the unit the threshold protects.
   Review-count-only changes and value changes from a contributor replacing a
   review are already publicly visible on profiles, so repeating them reveals
   nothing the site does not.

Dimension cells publish their **average only** — a profile or firm publishes
dimension averages, never per-dimension counts, and publishing counts here
would let a buyer subtract a dimension cell from the overall count and learn
exactly how many reviews a dimension hides. Overall and quarter cells publish
review count, distinct contributors and average, all of which the site already
publishes per target (profile counts, trends contributors) or are sums of them.

## Deliverables and internal state

`rr12-benchmark-sample.csv` and `rr12-benchmark-summary.md` are the buyer-facing
deliverables. The generator also writes `rr12-benchmark-state.json` — the
seller-side state carried between versions, holding true counts for suppressed
cells. The state file is internal bookkeeping, never a deliverable: it is
gitignored here and must never be shipped with a sample.

## Provenance

The sample is generated from the synthetic preview snapshot (see the summary's
`Source` line and SHA-256) — fictional data produced by the legacy Rails
synthetic seed, converted into RR-8 storage keeping the latest review per
duplicate contributor/recruiter pair, with quarantined contributors excluded.
No real person, company, recruiter, review or URL is involved; generated
website and LinkedIn URLs are never contacted.
