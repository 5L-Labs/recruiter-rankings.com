# Project Context

## Purpose

Recruiter-Rankings.com is a privacy-focused platform for de-identified recruiter quality signals and candidate reviews. The platform serves as a proof-of-concept targeting ~$5/month hosting costs while maintaining strong data privacy protections, content moderation, and k-anonymity for aggregate data.

## Application Boundaries

The only application is the Next.js app in `modern_app/`. The Rails app and Jekyll site were retired and removed from `main` by RR-35; they remain in Git history as a workflow and schema reference. Until the hosting cutover, production still serves the last Rails deploy (61d7295) with auto-deploy off, so merges to `main` do not redeploy it.

| Application | Status | Role |
|---|---|---|
| `modern_app/website/` | Active | The sole Next app (separate build): the RR-20 synthetic end-to-end workflow on fictional data, from sign-in and review submission through moderation; see `modern_app/website/README.md` |
| `modern_app/reviews/` | Active | RR-8 review store: callable store and schema for slots/reviews/metrics, thresholded aggregates, moderation, quarantine, bulk import. Disposable store schema, **not** a production migration |
| `modern_app/benchmarks/` | Kept | RR-12 disclosure-safe benchmark sample data and methodology |
| `modern_app/src/` | Active (shared helpers) | The shared `pg` pool (`src/lib/db.ts`) and test helpers (`src/test/db.ts`) used by the store, the site and the tooling |
| `modern_app/experiment/`, `modern_app/rr10-preview/`, `modern_app/rr10-browser-preview/`, the root Next foundation | Retired (RR-33) | Removed from the tree and preserved in Git history; `modern_app/docs/CONSOLIDATION.md` records the retirement, the old URL mapping and the hosting cutover |
| Production DB backups: root `scripts/`, `docs/`, `.github/workflows/backup.yml` | Kept until cutover | Daily backup and monthly restore test of the production Rails database; deleted at the RR-35 cutover |
| Rails app, Jekyll site and old agent tool folders | Removed (RR-35) | Preserved in Git history only; production serves the last Rails deploy until cutover |

### Modern app rules

- **Auth coexistence**: the sole Next app (`modern_app/website/`) runs real Clerk and the synthetic demo personas side by side — both at once is a supported configuration (RR-10). The demo personas exist only behind `RR20_DEMO_AUTH=enabled` (plus the hosted-preview switch in production), and demo-enabled startup fails closed unless the connected database carries the approved synthetic conversion marker (`rr8_conversion.source_sha256`). Clerk-only operation never consults that marker.
- **PostgreSQL versions**: the orb bootstrap (`.agents/setup`) installs PostgreSQL 15, but the RR-8/RR-20 stack targets PostgreSQL 17 everywhere: the approved synthetic dump is PG17 custom format, modern CI runs `postgres:17`, and the backup/restore rehearsals ran on 17.
- Entry commands and per-app rules: `modern_app/AGENTS.md`, `modern_app/README.md`; runbook `modern_app/docs/BACKUP-RESTORE.md`; consolidation record `modern_app/docs/CONSOLIDATION.md`.

## Tech Stack

- **App**: Next.js 16.5.3 (App Router, server actions) with React 19.2, TypeScript, in `modern_app/website/`
- **Database**: PostgreSQL 17 through plain `pg` queries (no ORM); baseline `modern_app/db/schema.sql` plus numbered migrations in `modern_app/migrations/`
- **Auth**: Clerk (`@clerk/nextjs`) for real sign-in; synthetic demo personas only behind the demo switch
- **Tests**: Vitest against a real disposable PostgreSQL; Playwright Chromium journey
- **Hosting**: Render.com. The hosted preview runs the Next app; production still runs the retired Rails deploy until cutover (see `modern_app/docs/CONSOLIDATION.md`)

## Project Conventions

### Code Style

- TypeScript with ESLint (`eslint-config-next`); `npm run lint` and `npm run typecheck` from `modern_app/`
- Schema changes land as a numbered migration with a verify line, never by editing a live database by hand

### Architecture Patterns

#### Privacy-First Design
- **k-Anonymity**: ratings stay hidden until a target has five distinct approved contributors, on every public surface
- **No public free text**: reviews are structured taps, recruiter replies are fixed phrases, intake messages are private and purgeable
- **Company Bucketing**: small companies (<50 employees) grouped as "Small company"
- **HMAC Hashing**: emails and anonymous senders are stored only as keyed hashes

#### Verification System
- Recruiter ownership is a moderator-approved claim; sign-in alone is never proof of ownership
- Verified listings carry the "Moderator Approved (No IDP)" badge

#### Role-Based Access Control
- **Roles**: candidate (reviewer), recruiter, moderator
- **Identity**: sessions resolve server-side; roles are enforced in the store, never taken from form fields
- **Moderation**: owner-only; pending → approved → public, or removed; quarantine blocks a user and pulls their reviews from aggregates until a moderator decides

### Testing Strategy

See `TESTING_STANDARDS.md` and `modern_app/AGENTS.md`.

### Git Workflow

- **Branching**: feature branches off `main`, merged via pull requests
- **Deployment**: the hosted preview deploys from its own branch; nothing deploys from `main` until the production cutover
- **Commit Messages**: concise, focus on "why" not "what"

## Domain Context

### Core Entities & Relationships

#### Entities
- **Users**: Candidates, recruiters, moderators, and admins with role-based permissions
- **Recruiters**: Public profiles with company affiliations, verified via LinkedIn/email
- **Interactions**: Verified professional interactions between Users and Recruiters (current model)
- **Experiences**: Qualitative feedback (rating, body, dimensions) linked to an Interaction (current model)
- **Reviews (Deprecated)**: Legacy feedback model used by admin moderation pipeline. Being replaced by Interaction/Experience. See `openspec/changes/document-dual-data-model/specs/data-model-migration/spec.md` for migration plan.
- **ReviewMetric**: Dimensional scores (belongs_to Experience despite the "review_" prefix — naming artifact)
- **Companies**: Recruiting target companies with size-based bucketing for privacy
- **Identity Challenges**: Token-based verification system for LinkedIn/email validation
- **ReviewResponse (Deprecated)**: Recruiter right-of-reply, currently linked to Review. Will migrate to Experience.

#### Workflows
1. **Review Submission**: User creates interaction → submits experience → moderation → approval → public display
2. **Recruiter Search**: Lookup by email/LinkedIn → return public aggregates with k-anonymity thresholds
3. **Moderation Queue**: Review pending content → approve/remove/flag → manage responses
4. **VerificationFlow**: Generate challenge token → add to LinkedIn profile → fetch and validate → mark verified

#### Rate Limiting Tiers
- **Unauthenticated**: Company aggregates and role listings only
- **Authenticated Human**: 2 reviews/month, email search (5/day), LinkedIn search (5/day)
- **Authenticated Bot**: 1 aggregate query per 6 months
- **Paid Authenticated Human**: Enhanced query limits and data access

### Privacy Constraints
- Companies with <50 employees always displayed as "Small company"
- Review aggregators hidden below minimum review count (default: 5)
- Public email addresses stored as HMAC hashes only
- Email addresses encrypted at rest with envelope encryption
- Right-of-reply system for verified recruiters to respond to reviews

## Important Constraints

### Budget & Hosting
- **Target**: $5/month on Render.com free tier
- **Architecture**: Single Next.js web service
- **Database**: Free tier PostgreSQL with connection limits
- **Storage**: Minimal external storage to avoid egress fees

### Performance
- **LinkedIn Fetch**: 5-second timeout for verification requests
- **Pagination**: 10 items per page, max 50 per page

### Security & Moderation
- **Rate Limits**: ≤10 reviews per 24 hours per IP
- **Minimum Account Age**: Required prevent abuse
- **Approval Required**: All reviews need moderator approval (except demo mode)
- **Moderator Access**: owner-only `/moderate`

### Regulatory & Privacy
- **k-Anonymity**: No aggregate data displayed below minimum thresholds
- **Data Minimization**: Only collect necessary information
- **Right-to-be-Forgotten**: Ability to remove reviews and pseudonyms
- **Company Privacy**: Small companies protected from identification

## External Dependencies

### Third-Party Services
- **Clerk**: Identity provider (hosted sign-in UI, JWT sessions, OAuth connections for LinkedIn/GitHub/email). Env vars are listed in `modern_app/.env.example`.
- **LinkedIn**: Public profile scraping for verification (no API usage)
- **Render.com**: Hosting platform with managed PostgreSQL

### External Systems
- **Email Delivery**: not yet chosen
- **GitHub**: Repository hosting and deployment triggers

### Infrastructure Dependencies
- **PostgreSQL**: Primary database with managed hosting
- **Redis**: Not currently used; potential future caching layer
- **CDN**: Cloudflare in front of Render

### Network Considerations
- **LinkedIn Access**: Requires custom user agent string and timeout handling
- **Database Access**: Only allowed from Render services (ipAllowList: [])
- **Static Assets**: served by the Next.js app

## Historical change records

`openspec/changes/` and `openspec/specs/` keep proposals written for the retired Rails app. Paths in them such as `web/` and `site/` point at code removed by RR-35 and are kept as the record of those decisions, not as live references.
