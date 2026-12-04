---
name: coverage-gate-ops
description: Fix the cloudless.gr Unit Tests coverage-gate failure (lines <99.5% in vitest.config.mts thresholds). Use when a PR's "Unit Tests" check fails with "Coverage for lines (X%) does not meet global threshold (99.5%)". Covers local repro, extracting uncovered lines from coverage-final.json, targeting NEW code in the PR diff, and verifying the delta without another full CI cycle.
---

# coverage-gate-ops

The Unit Tests job runs `vitest run --coverage` and enforces ratchet
thresholds in `vitest.config.mts` (~line 133): **lines 99.5, functions 95,
branches 87, statements 97**. Only `src/**/*.{ts,tsx}` counts — `scripts/`,
`__tests__/`, `.mjs` ETL files are excluded by the `include`/`exclude` globs.

A PR fails when it adds executable `src/` lines without tests. The gap is
usually tiny — 99.48% vs 99.5% was ~6 uncovered lines (PR #2538, 2026-12-04).

## Workflow

### 1. Reproduce locally (full suite, ~10 min)

```bash
cd ~/cloudless.gr   # or a worktree of the PR branch
pnpm exec vitest run --coverage \
  --coverage.reporter=json --coverage.reporter=text-summary
```

`coverage/vitest/coverage-final.json` is written even when the threshold
check exits 1. (~730 files / ~8100 tests, mostly jsdom env startup.)

### 2. Find the uncovered lines

```bash
python3 .devin/skills/coverage-gate-ops/scripts/uncovered-lines.py \
  coverage/vitest/coverage-final.json 'src/lib/roi.ts' 'admin/crm/page.tsx'
```

No filters = every file with uncovered lines, sorted by count.

### 3. Target NEW code first

```bash
gh pr diff <PR> --name-only | grep '^src/'
```

Intersect with the uncovered list. Pre-existing uncovered lines (error
paths, auth guards) were already counted against main's baseline — the PR
only needs to cover **its own** additions. Typical misses:

- New exported helpers in `src/lib/` never called by tests (route tests
  `vi.mock` the whole module, so the real function body stays at 0 hits).
- New JSX branches in admin pages (toggles, conditional badges) — page
  smoke tests render once; interaction paths need fireEvent tests.
- `catch { return [] }` fallback branches in API wrappers.

### 4. Add tests in the existing harness style

- Lib functions: `__tests__/*-client.test.ts` files already mock
  `@/lib/integrations`, `@/lib/espocrm-cache` (`readThrough` passthrough),
  and `fetch` — copy the neighboring `it()` block.
- Pages: `__tests__/admin-crm-pages-tails.test.tsx` pattern — mock
  `@/lib/fetch-with-auth`, `@/i18n/navigation` Link, render inside
  `act`, `fireEvent` for interactions.

### 5. Verify the delta

Re-run coverage only if the fix is big; otherwise estimate:
`covered_lines_needed = ceil(total_lines * 0.995) - current_covered`.
Each covered statement line counts once. When in doubt, run the single
test file first (`pnpm exec vitest run <file>`), then the full coverage
pass before pushing — CI takes ~5 min anyway and a wrong guess costs a
cycle.

## Gotchas

- V8 coverage counts **lines**, not branches — a multi-line statement
  block uncovered counts every line in its range.
- `vi.clearAllMocks()` does NOT reset `mockImplementation` — a persistent
  mock set in one `describe` leaks into later ones. Scope overrides with
  `mockImplementationOnce` or set them inside the describe's `beforeEach`.
- `isolate: false` would cut runtime ~400s but changes coverage numbers —
  don't use it for gate verification.
- The thresholds are a ratchet: comments in `vitest.config.mts` say raise,
  never lower. If main itself dips below, that's a separate incident —
  fix coverage, don't edit the threshold.
