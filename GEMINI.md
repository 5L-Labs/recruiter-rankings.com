# GEMINI.md

Guidance for Gemini-based agents. The project rules live in `AGENTS.md`; read it first.

- The only application is the Next.js app in `modern_app/` (canonical app:
  `modern_app/website/`). Commands, data rules and verification are in
  `modern_app/AGENTS.md`; configuration and service commands are in
  `modern_app/website/README.md` and `modern_app/.env.example`.
- The project definition is `openspec/project.md`.
- The retired Rails app and Jekyll site were removed from `main` by RR-35. Use Git
  history if you need them as a reference; never restore or extend them.
