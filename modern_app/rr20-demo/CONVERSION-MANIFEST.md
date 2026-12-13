# RR-20 demo data conversion manifest

Conversion of the legacy synthetic snapshot into RR-8 storage, recorded for the
RR-20 demo. Run `rr20-demo/provision-demo.sh` from `modern_app/` to reproduce it
against a fresh disposable database; the script verifies the dump and refuses a
different one.

## Source

- Dump: `rr-rich-synthetic-20261129.dump` (PostgreSQL 17 custom format),
  SHA-256 `9d0a4efc315ef867f17d66197d9e6579afc85f2c443e0c587f055f7afd09231f`.
  Newly generated fictional data from the legacy Rails seed: 20 companies,
  50 recruiters, 34 users (32 candidates, 1 moderator, 1 admin), 166 legacy
  interactions/experiences, 388 legacy metrics. Generated and documented in the
  host thread; its own manifest and audit output live in the orb backup.
- The generated website and LinkedIn-style URL strings were never contacted.

## Conversion rule (RR-8 store)

- One slot per contributor/recruiter pair. The 6 duplicated pairs keep only the
  latest legacy experience (ties on `created_at` broken by higher id), so
  166 legacy reviews become 160 stored reviews: 6 deduped.
- The 6 duplicated pairs each contribute exactly one dropped row; the kept rows
  carry the latest rating, outcome, date and metrics of each pair.
- Legacy free text (`experiences.body`) and job roles are deliberately not
  converted: RR-20 ships no public free text and no role context.
- Legacy submission timestamps are preserved in `rr8_submissions` so the
  rolling 10-per-24h limit applies to converted history exactly as to new
  submissions.

## Recorded conversion marker (`rr8_conversion`)

| field | value |
|---|---|
| source_sha256 | `9d0a4efc315ef867f17d66197d9e6579afc85f2c443e0c587f055f7afd09231f` |
| legacy_reviews | 166 |
| kept_reviews | 160 |
| deduped_reviews | 6 |
| approved_reviews | 153 |
| pending_reviews | 7 |
| metrics_kept | 370 |

Re-running the conversion on an already-converted database is refused by the
`rr8_conversion` marker row.

## Store state after conversion (per this dump)

- 160 slots, 160 reviews, 370 metrics; 153 approved and 7 pending.
- Recruiters with at least one approved review: 45; at or above the
  five-distinct-approved-contributor threshold: 14; at exactly four approved
  contributors: 3 (used by the demo to show the threshold crossing live).
- The remaining legacy `users` rows keep their roles; the demo seeds display
  names only (`Seed Reviewer NN`, `Demo Moderator`) in `rr20_demo_profiles`,
  which is a demo table and not part of the RR-8 store.
