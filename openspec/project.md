# Project Context

## Purpose

Recruiter-Rankings.com is a privacy-focused platform for de-identified recruiter quality signals and candidate reviews. The platform serves as a proof-of-concept targeting ~$5/month hosting costs while maintaining strong data privacy protections, content moderation, and k-anonymity for aggregate data.

## Application Boundaries

The active development target is the Next.js rewrite in `modern_app/`. The Rails app and Jekyll site are retired: keep them as the workflow and schema reference, and do not fix or extend them.

| Application | Status | Role |
|---|---|---|
| `modern_app/website/` | Active | The sole Next app (separate build): the RR-20 synthetic end-to-end workflow on fictional data, from sign-in and review submission through moderation; see `modern_app/website/README.md` |
| `modern_app/reviews/` | Active | RR-8 review store: callable store and schema for slots/reviews/metrics, thresholded aggregates, moderation, quarantine, bulk import. Disposable store schema, **not** a production migration |
| `modern_app/benchmarks/` | Kept | RR-12 disclosure-safe benchmark sample data and methodology |
| `modern_app/src/` | Active (shared helpers) | The shared `pg` pool (`src/lib/db.ts`) and test helpers (`src/test/db.ts`) used by the store, the site and the tooling |
| `modern_app/experiment/`, `modern_app/rr10-preview/`, `modern_app/rr10-browser-preview/`, the root Next foundation | Retired (RR-33) | Removed from the tree and preserved in Git history; `modern_app/docs/CONSOLIDATION.md` records the retirement, the old URL mapping and the hosting cutover |
| `web/` + `site/` | Legacy, retiring | Rails + Jekyll app: workflow and schema reference only |

### Modern app rules

- **Auth coexistence**: the sole Next app (`modern_app/website/`) runs real Clerk and the synthetic demo personas side by side — both at once is a supported configuration (RR-10). The demo personas exist only behind `RR20_DEMO_AUTH=enabled` (plus the hosted-preview switch in production), and demo-enabled startup fails closed unless the connected database carries the approved synthetic conversion marker (`rr8_conversion.source_sha256`). Clerk-only operation never consults that marker.
- **PostgreSQL versions**: the orb bootstrap (`.agents/setup`) installs PostgreSQL 15 (Rails-era local docs say 16), but the RR-8/RR-20 stack targets PostgreSQL 17 everywhere: the approved synthetic dump is PG17 custom format, modern CI runs `postgres:17`, and the backup/restore rehearsals ran on 17.
- Entry commands and per-app rules: `modern_app/AGENTS.md`, `modern_app/README.md`; runbook `modern_app/docs/BACKUP-RESTORE.md`; consolidation record `modern_app/docs/CONSOLIDATION.md`.

## Tech Stack

### Legacy: Ruby on Rails Application (`web/`) — retiring, reference only
- **Ruby**: 3.4.7
- **Rails**: 8.1+
- **Database**: PostgreSQL (managed via Render.com)
- **Server**: Puma web server
- **Asset Pipeline**: Propshaft (modern Rails asset management)
- **Key Gems**:
  - `pg` (PostgreSQL adapter)
  - `rack-attack` (rate limiting)
  - `clerk-sdk-ruby-backend` (Clerk identity provider SDK)
  - `pay` + `paddle` (payment processing)
  - `jekyll` (static site integration)
  - `faker` (seed data generation)
  - `capybara` + `selenium-webdriver` (system testing)
  - `brakeman` (security scanning)

### Static Site (`site/`)
- **Jekyll**: Static site generator for marketing pages
- Builds into Rails `public/` directory for unified hosting

### Infrastructure & Deployment
- **Platform**: Render.com (single free-tier service)
- **CI/CD**: Automatic deployment on push to main branch via `render.yaml`
- **Database**: Managed PostgreSQL with connection string injection
- **Regional**: Oregon (us-west-2)

## Project Conventions

### Code Style

- **Ruby Style**: Follow standard Rails conventions with Rubocop-style formatting
- **Naming**: Snake_case for variables and methods, PascalCase for classes
- **Controllers**: RESTful resource-oriented actions
- **Views**: ERB templates following Rails conventions
- **Migrations**: Descriptive action verbs (e.g., `add_index_to_users_on_email`)
- **No Comments**: Avoid adding comments unless explicitly requested

### Architecture Patterns

#### Hybrid Deployment Pattern
- **Monolithic Hosting**: Rails app and Jekyll site share single service
- **Build Pipeline**: Jekyll builds to `web/public/` before Rails compilation
- **Static Asset Serving**: Rails serves both dynamic and static content

#### Privacy-First Design
- **Data Anonymization**: Recruiters displayed with generated pseudonyms (RR-XXXXXXXXX format)
- **Envelope Encryption**: Two-tier encryption system with KEK (key-encryption-key)
- **k-Anonymity**: Aggregate data hidden until minimum thresholds met
- **Company Bucketing**: Small companies (<50 employees) grouped as "Small company"
- **HMAC Hashing**: Public email verification uses cryptographic pepper

#### Verification System
- **Challenge Token Pattern**: Users add tokens to LinkedIn profiles for verification
- **No LinkedIn API**: Simple HTTP fetch with custom user agent
- **Email Verification**: Envelope-encrypted storage with public HMAC hashes

#### Role-Based Access Control
- **Roles**: candidate, recruiter, moderator, admin
- **Identity Provider**: Clerk (hosted sign-in, JWT session tokens, provider verification)
- **Auth abstraction**: `AuthenticationService` wraps Clerk SDK; `ClerkAuthenticatable` + `AuthPolicy` concerns gate controllers
- **Policy requirements**: `:candidate_submit` (email or LinkedIn), `:admin` (email + LinkedIn + GitHub + 2FA)
- **Protected Namespaces**: Admin interface at `/admin/` gated by `require_admin!` (full Clerk credentials)
- **Moderation Pipeline**: pending → approved → public (or removed/flagged)

### Testing Strategy

- **Framework**: Minitest (Rails built-in)
- **Auth in tests**: `ClerkTestHelper#sign_in_as_clerk(role:, providers:, two_factor:)` — injects a fake Clerk session; `FakeClerkMiddleware` swaps the real Clerk middleware in test env
- **Test Types**: Primarily integration tests covering user flows
- **Key Coverage Areas**:
  - Site endpoint functionality
  - Admin moderation workflows
  - Recruiter profile and JSON APIs
  - Locale persistence
  - Response creation workflows
- **Execution**: `rails test` runs full suite with parallel execution enabled
- **System Tests**: Capybara + Selenium for end-to-end browser testing

### Git Workflow

- **Branching**: Feature branches off main, merged via pull requests
- **Deployment**: Automatic on push to main branch via Render.com
- **Commit Messages**: Concise, focus on "why" not "what"
- **Pre-commit Hooks**: Run Brakeman security scanning in development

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
- **Architecture**: Single service shared between Rails app and Jekyll site
- **Database**: Free tier PostgreSQL with connection limits
- **Storage**: Minimal external storage to avoid egress fees

### Performance
- **LinkedIn Fetch**: 5-second timeout for verification requests
- **Pagination**: 10 items per page, max 50 per page
- **Concurrency**: 2 workers × 5 threads per worker on Render

### Security & Moderation
- **Rate Limits**: ≤10 reviews per 24 hours per IP
- **Minimum Account Age**: Required prevent abuse
- **Approval Required**: All reviews need moderator approval (except demo mode)
- **Admin Access**: Clerk auth on `/admin/*` (email + LinkedIn + GitHub + 2FA required)

### Regulatory & Privacy
- **k-Anonymity**: No aggregate data displayed below minimum thresholds
- **Data Minimization**: Only collect necessary information
- **Right-to-be-Forgotten**: Ability to remove reviews and pseudonyms
- **Company Privacy**: Small companies protected from identification

## External Dependencies

### Third-Party Services
- **Clerk**: Identity provider (hosted sign-in UI, JWT sessions, OAuth connections for LinkedIn/GitHub/email). See `GEMINI.md` for required env vars.
- **LinkedIn**: Public profile scraping for verification (no API usage)
- **Render.com**: Hosting platform with managed PostgreSQL
- **Paddle**: Payment processing via Pay gem

### External Systems
- **Email Delivery**: Rails ActionMailer (SMTP configuration TBD)
- **GitHub**: Repository hosting and deployment triggers

### Infrastructure Dependencies
- **PostgreSQL**: Primary database with managed hosting
- **Redis**: Not currently used; potential future caching layer
- **CDN**: Not currently used; direct asset serving from Rails

### Network Considerations
- **LinkedIn Access**: Requires custom user agent string and timeout handling
- **Database Access**: Only allowed from Render services (ipAllowList: [])
- **Static Assets**: Served directly from Rails public directory