# Contributing

Thanks for helping. This repository is a Windows-first monorepo, so please test on Windows.

## Prerequisites

- Windows 10/11 x64
- Node.js 22
- Git

You do not need the model files to run the tests.

## Setup and tests

Run all suites before opening a pull request:

```powershell
cd cuckCoDe; npm ci; npm run typecheck; npm test; npm run build
cd ..\agent; npm test
cd ..\web-portal; node --test test.mjs communication/test/*.test.mjs
cd ..\brave-extension; node --test test/extension.test.mjs
cd ..; node --test scripts/test/*.test.mjs
node scripts/check-hygiene.mjs
```

If PowerShell's ExecutionPolicy blocks `npm`, call `npm.cmd` instead. In PowerShell, the `node --test` globs above are expanded by Node on recent versions; in doubt, run them from Git Bash.

## Style

- Keep the existing conventions of the component you touch (TypeScript in `cuckCoDe/`, dependency-free ES modules in `agent/`, `web-portal/` and `brave-extension/`).
- No new dependencies without discussing them in an issue first.
- Bug fixes need a test that fails before the fix.
- Do not commit binaries, models, build output or personal paths. `node scripts/check-hygiene.mjs` checks this and runs in CI.
- Use [Conventional Commits](https://www.conventionalcommits.org/) (`fix(agent): ...`, `feat(cuckcode): ...`).

## Pull request checklist

- [ ] Tests pass locally (suites above) and new behavior has tests
- [ ] `npm run typecheck` and `npm run build` pass in `cuckCoDe/`
- [ ] `node scripts/check-hygiene.mjs` passes
- [ ] No secrets, personal paths or large files
- [ ] Docs updated (`README.md` and `README.it.md`) if behavior changed
- [ ] Security-relevant change? Describe the threat model in the PR

Security issues: see [SECURITY.md](SECURITY.md), do not file them publicly.
