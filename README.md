# Edge Node Kit

Web game client, game server, shared domain packages and automated test suites (Vitest unit tests, Playwright end-to-end tests and Node test suites).

## CI

Native GitHub Actions workflow: [`.github/workflows/test.yml`](.github/workflows/test.yml).

- Trigger manually (`workflow_dispatch`) with `suite` = `unit`, `playwright`, `game-unit`, `server-unit`, `test-hub` or `all`, or push to `main`.
- Playwright tests use Playwright-managed Chromium (`E2E_CHANNEL=bundled`) and native `--shard=i/N` matrix sharding.
- Static audio assets are distributed out-of-band from this repository's own GitHub Release (`assets-audio`) and cached with `actions/cache` keyed by the content hash in `.ci-audio-pack.json` (current pack hash: `189a98bcb4572596…`, 22440 files, 408.7 MiB).
- Each job reports per-file test results as structured log output only; no external services or secrets are required (`permissions: contents: read`).

## Run locally

Requires Node.js (see `.node-version`).

```bash
npm ci
npm --prefix game-client ci
npm --prefix game-server ci
npx playwright install chromium

# Unit suites
npm --prefix game-client test
npm --prefix game-server test

# End-to-end (Chromium)
E2E_CHANNEL=bundled node tools/testing/command.mjs game-e2e

# Test runner self-tests
node --test --test-concurrency=4 test-hub/tests/*.test.mjs
```
