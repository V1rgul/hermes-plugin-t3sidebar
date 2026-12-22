# Development

[Back to the README](../README.md)

The code is the reference: read it rather than expecting prose here.

```sh
npm ci --ignore-scripts --no-audit --no-fund && npm run lint && npm run test:all
```

GitHub runs the same checks on every push to `main` and every pull request, in Hermes's latest release image. `npm run lint` fails on dead code and broken hook order. Missing or extra hook dependencies are warnings, and one more than the ceiling in `package.json` fails: fix it, or raise the ceiling when it is deliberate.

`test:all` runs the frontend (Node test runner on the real React tree), backend (`unittest` with a real FastAPI client, one module per task across worker processes by `tests/run_backend.py`; `T3SIDEBAR_TEST_JOBS` sets the worker count) and Chromium suites concurrently; `--max-processes 1` runs them serially. The backend suite runs on Hermes's own Python environment; `HERMES_DISABLE_LAZY_INSTALLS=1` disables automatic dependency installs. The browser suite needs a Playwright Chromium (`npx playwright install chromium` or `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`); it never downloads one by itself.

Each suite runs through `tests/run-in-memory.mjs`, which points `TMPDIR` at a private directory in `/dev/shm` (when it has 1 GiB free) and removes it afterwards: the suites' SQLite and Chromium fsyncs on a disk shared with other worktrees used to stall for seconds and trip deadlines. Tests must not depend on wall-clock speed: drive clocks (`t.mock.timers`, injected clocks, Playwright `page.clock`), wait for the observed state instead of sleeping, and keep real deadlines only as generous hang guards. The browser suite writes its review screenshots to `t3-sidebar-ui-verification` in the outer `TMPDIR` only with `T3SIDEBAR_SCREENSHOTS=1`.

`npm run harness` serves the sidebar with synthetic data at `http://127.0.0.1:4173`, for quick visual checks only.

## Testing a change

Test changes in the real Hermes Webapp running in a container: it runs the actual Desktop renderer, gateway, plugin loader and routes. The container holds only invented data and a dedicated test account, never a real Hermes home or personal credentials, and does not touch the host's Hermes services.

```sh
tools/test-webapp/t3webapp.sh setup   # creates or reuses the container, installs and enables the plugin
tools/test-webapp/t3webapp.sh seed    # invented projects, Usage sessions and Limits samples
tools/test-webapp/t3webapp.sh sync    # after each change: copies the checkout (uncommitted edits included) and restarts
tools/test-webapp/t3webapp.sh browser # starts this checkout's test browser and signs it in
tools/test-webapp/t3webapp.sh drive 'return await shot("now")'  # one Playwright step (page, context, shot)
tools/test-webapp/t3webapp.sh login-url  # one-use sign-in link for any browser, valid 60 s
tools/test-webapp/t3webapp.sh stop    # stops browser and container, keeping data; start resumes
tools/test-webapp/t3webapp.sh destroy # linked worktree only: run before git worktree remove
tools/test-webapp/t3webapp.sh prune   # removes containers of worktrees that no longer exist
```

From the main checkout the script drives the shared container; from a linked worktree, that worktree's own container (cloned from the shared one on first `setup`, first free port from 19121), so worktrees can be tested in parallel. Run `destroy` before removing a worktree. Live turns need the container signed into a dedicated test account with a free model (`setup` prints the commands); never use personal accounts there. The container always runs the version of the Hermes installed on this machine: every command that starts it first recreates it, data kept, when Hermes was updated. Set `T3WEBAPP_IMAGE` only to reproduce a bug on another version. `T3WEBAPP_NAME`, `T3WEBAPP_DIR`, `T3WEBAPP_PORT`, `T3WEBAPP_IMAGE`, `T3WEBAPP_RUNTIME` and `T3WEBAPP_CDP_PORT` override the defaults.

README screenshots are captures of that Webapp: Midnight dark, en-GB locale, 2x.

## Performance regression benchmarks

Run before committing a change that can affect runtime cost (rule in [AGENTS.md](../AGENTS.md)):

```sh
npm run perf                      # Chromium: sidebar, message search, Usage and Limits pages
npm run perf:backend              # Python: native listings, message search, metadata, usage history and limits
npm run perf:all                  # both
npm run perf -- --baseline main   # explicit baseline ref; `none` skips the comparison
```

Both compare the working tree with a baseline (by default the merge base with `main`) on synthetic fixtures. Work counts (card renders and mounts, SQLite statements) are the primary gate because they do not depend on the machine; timings fail only when more than 25% and more than a few milliseconds slower. Budgets live in `tests/perf/browser-budgets.json` and `tests/perf/backend-budgets.json`; after an intentional cost change, rerun with `--update-budgets` (`npm run perf -- --update-budgets`, same for `perf:backend`) and commit the new budgets with the reason. `--only <suites>` selects suites, `--cpu 4` approximates a slower laptop in Chromium, and `perf:backend -- --allow-output-change` accepts an intended contract change.

SDK reference: https://hermes-agent.nousresearch.com/docs/developer-guide/desktop-plugin-sdk
