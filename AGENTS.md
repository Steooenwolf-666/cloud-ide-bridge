## Architecture & Verification

- Protocol & module layout: see `docs/ARCHITECTURE.md` (CLI `bin/cide.mjs`, Adapter contract `src/adapter.mjs`, built-ins `adapters/`).
- Coding standards (read during review): see `CODING_STANDARDS.md`.
- Offline verification gate: `npm run verify:fast`; browser fixture suite: `npm run test:browser`.

## Agent skills

### Issue tracker

Issues and specs are tracked as local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at repo root). See `docs/agents/domain.md`.
