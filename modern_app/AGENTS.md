<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# modern_app (Next.js rewrite)

Replaces the retired Rails + Jekyll app (removed from `main` by RR-35; see Git history). The canonical app is `website/`
(the RR-20 synthetic end-to-end demo) on the RR-8 review store (`reviews/`); `src/` holds the
shared database/test helpers. The older Next foundation, the RR-10 previews and the RR-14
experiment were retired by the RR-33 consolidation — `docs/CONSOLIDATION.md` records what
went and where it still lives in Git history.

## Commands (run from `modern_app/`)

```bash
npm run lint && npm run typecheck   # static checks
npm test                            # Vitest against Postgres (TEST_DATABASE_URL, default rr_test)
npm run test:journey                # Playwright browser journey (provisions its own database, builds, runs)
npm run build                       # canonical RR-20 build; needs no database
npm run db:setup -- --seed          # load db/schema.sql + db/seed.sql into $DATABASE_URL if empty
```

In an Amp orb, `.agents/setup` installs PostgreSQL, creates `rr_dev` (seeded baseline)
and `rr_test`, and writes `.env.local`. Demo-enabled startup (`RR20_DEMO_AUTH=enabled`)
boots only against a store provisioned from the approved synthetic dump
(`website/provision-demo.sh`) — it verifies the approved conversion marker and
refuses otherwise — while Clerk-only startup never consults the marker
(`website/instrumentation.ts`). The documented service commands are in
`website/README.md`.

## Data rules

- No ORM: plain `pg` queries, each covered by tests that run against the real schema.
- `db/schema.sql` is the baseline schema and is owned here. It started as a dump of the
  retired Rails schema; change it directly and add a numbered migration under
  `migrations/` for every change an existing database needs.
- Ratings stay hidden until a target has five distinct approved contributors; the store
  (`reviews/`) enforces the threshold and public pages never query around it.
- No public free text: reviews are structured taps, recruiter responses are fixed
  phrases, and intake messages are private, purgeable content.
- Never trust user identity from form fields: sessions resolve server-side, roles are
  enforced in the store, and moderation is owner-only.
- Use a disposable PostgreSQL only; demo-enabled startup refuses to start unless
  the database carries the approved synthetic conversion marker, while
  Clerk-only startup is exempt (`website/instrumentation.ts`).
- `redirect()` throws to navigate; never call it inside `try/catch`.
