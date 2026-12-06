# Coding Standards

Judgement-call standards enforced during `/code-review` (mechanical checks live in `npm run verify:fast`).

## Platform Adapter Boundary

- Route all platform-specific URL validation, target ownership checks, workbench detection, frame origin checks, and login/SSO classification through `src/adapter.mjs`.
- Never hardcode portal-specific selectors, hostnames, or query assumptions directly in `src/` or `bin/`; extend the Adapter contract or add a reference adapter under `adapters/` instead.

## Driver & CLI Structure

- Keep `src/puppeteer-driver.mjs` focused on orchestration rather than adding new standalone utilities or transport protocols directly to it; extract cohesive helpers into focused `src/*.mjs` modules.
- Share validation helpers across `bin/` and `src/` instead of duplicating range or path checks across subcommands.
