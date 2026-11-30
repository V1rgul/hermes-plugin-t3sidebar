# Sidebar interaction performance

## Measurement boundaries

The starting revision is `54fd7eed431308f961f001f471a0281686a631c1`. Browser measurements render the real plugin React tree with production React and synthetic SDK/session data in Chromium, with reduced motion enabled. They measure event-to-observed-DOM latency, not Windows Electron, IPC or network latency. Controlled controller tests delay only an unrelated refresh; native operations and readbacks use explicit synthetic fixtures. Backend probes use read-only native storage or isolated scratch stores, never live mutations.

## Confirmed bottlenecks

- History merge rescanned all previous lineage aliases for each incoming card. At 500 unique rows, a deterministic regression counted 125,250 lineage-array visits. A seven-sample Node merge-plus-classification benchmark with 50 runtime rows measured median 42.50 ms at 500 cards and 168.15 ms at 1,000 cards.
- Action promises awaited full-list invalidation after their operation and exact readback had already finished. A real-controller/React Query fixture with a 250 ms refresh measured Pin 252.0 ms, Archive 251.7 ms and Open 251.6 ms.
- Local toolbar, fold and filter state rebuilt and rendered every loaded card. Production Chromium at 1,000 cards measured median/p95 334.7/400.2 ms for search retaining all matches, 349.1/413.9 ms for Working fold/unfold, 338.5/374.3 ms for the toolbar filter, and 338.0/375.6 ms for session focus. Twenty samples were collected per interaction. Row-local context menus were already much cheaper, at 5.8/11.8 ms.
- Each card render constructed `Intl.NumberFormat` twice; measured formatting accounted for about 50 ms per 1,000-card full render. Broad session/subagent events also invalidated archives, metadata and older pages alongside runtime status. Streamed `message.delta` was already excluded and must remain so.
- Native organized-session backfill checked root keys rather than all covered aliases and repeated rich listing for each missing key. Scratch 10,000-session probes measured 109 ms with no backfill, 676 ms with ten old organized IDs and 3,044 ms with fifty. Metadata GETs took an immediate writer transaction even with no due snooze. Standalone subagent projection performed native DB reads under the process-wide session lock and synchronously on the async request path.

## Implemented and verified

The indexed merge retains direct-key priority, first matching lineage, archive/rich precedence and insertion order. Differential tests compare 120 deterministic randomized cases against the frozen original implementation. The 500-card regression now visits lineages linearly. In the same Node benchmark, merge-plus-classification fell to 3.83 ms at 500 cards and 7.40 ms at 1,000.

Action completion still waits for its exact native readback, but full-list reconciliation is background work. Verified archive/unarchive, rename and deletion update only existing scope-qualified rich cache rows; they do not fabricate history from runtime records. Concurrent profile-route discovery shares only in-flight work, not settled authority. Opening a session, reading the project list, creating a session in a project, plugin metadata actions such as pin and snooze, and reopening a draft in its folder skip that discovery: they act on the active source and profile through `host.request`, the companion and a route-less `host.openSession`, as the native Sessions list does, and the scope/epoch fence still refuses them after a switch. A draft without a folder still discovers its route, which Desktop's new chat takes. `host.profileRoutes()` enumerates every Desktop connection and waits for the slowest, up to 10 s each. On a live Windows Desktop (Hermes 0.23) with two connections (LAN and VPN), a sidebar click waited about 5 s before Desktop requested the transcript (backend nginx access log), while the native list opened the same session in under a second. Replaying the controller fixture independently measured Pin 1.5 ms, Archive 1.5 ms and Open 0.5 ms while the 250 ms refresh still completed separately.

Memoized data derivation, stable row callbacks and card comparisons keep unrelated toolbar changes out of the card tree. Token counts reuse one formatter and one formatted value per card. Search/filtering is separate from classification, while successful polling still refreshes ages and snooze deadlines even when React Query structurally shares unchanged data. Runtime/input/subagent lifecycle events invalidate runtime only; history changes also refresh stored lists and organization. Same-turn bursts coalesce, ongoing requests are not cancelled/restarted, and draft/project queries remain independent.

### Production Chromium, 1,000 synthetic cards

Each cell is median / p95 event-to-observed-DOM latency in milliseconds, from twenty samples. These are not network or Windows/Electron measurements.

| Interaction | Baseline | Optimized |
| --- | ---: | ---: |
| Search retaining all matches | 334.65 / 400.2 | 4.10 / 6.0 |
| Working fold/unfold | 349.10 / 413.9 | 10.80 / 13.3 |
| Toolbar filter open/close | 338.45 / 374.3 | 0.70 / 0.9 |
| Open/focus | 337.95 / 375.6 | 7.05 / 9.6 |
| Narrow search and clear | 403.35 / 619.0 | 187.50 / 381.3 |
| Project filter and clear | 426.60 / 568.0 | 146.30 / 281.1 |

Toolbar changes render no cards; focus typically renders two. Working folding renders its hundred affected cards instead of the full thousand. Clearing a narrow filter still remounts removed cards and rereads their drafts; this residual cost is not hidden by stale draft caching or private native-store access.

### Backend contention and redundant reads

Established, current-schema metadata with no due snooze now uses a read-only transaction. Due/migrating stores enter the existing writer path and recheck under its lock. Native session listing tracks every covered root/tip/lineage alias before organized backfill. Standalone runtime projection is offloaded with context-variable propagation, and its native lineage reads occur outside the global registry lock, with exact identity/profile/DB revalidation before publication.

| Controlled scratch measurement | Baseline | Optimized |
| --- | ---: | ---: |
| Metadata GET while a writer holds 250 ms | 329.488 ms | 0.285 ms |
| Maximum global-lock hold during native token wait | 247.986 ms | 0.179 ms |
| Maximum asyncio heartbeat gap | 251.845 ms | 10.237 ms |
| 500 compressed conversations plus 10 already-loaded aliases | 230.650 ms; 11 rich listings | 109.511 ms; 1 rich listing |

The runtime request itself still waits for a blocked native token read; the optimization frees the event loop and registry lock during that wait. Truly missing organized IDs retain the existing exact-match, paged per-ID recovery because the inspected native rich API offers no safe exact-ID batch filter. Authority-backed async ancillary projection is unchanged; no unsupported cross-loop/private adaptation was introduced.

## Verification

The integrated `npm run test:all` gate passed 144 frontend/integration tests, 94 backend tests and 137 Chromium checks. Added deterministic tests cover linear lineage visits, differential merge parity, verified completion before gated background refresh, scoped route coalescing, card render isolation/freshness, event-domain/burst behavior, read-only metadata under contention, alias-covered backfill, runtime replacement during blocked projection and profile context propagation.

## Frontend follow-up

The follow-up starts at `f37acfb335b27d66e6dd544928f1874ae5c2303f`. These changes eliminate deterministic work and duplicate reads; they do not establish new browser, Windows/Electron or network latency measurements:

- Unchanged polls without snoozes no longer rebuild/sort classification, while ages keep advancing; adding a snooze restores deadline-driven classification.
- Query tokens normalize once, and each searchable row's lowercase text is prepared on demand and reused across keystrokes until the classified snapshot changes. Whitespace, AND-token semantics, lineage search, changed titles and project visibility remain unchanged.
- Toolbar/dialog state reuses the logical visible-row list; membership/order changes still drive owned-focus recovery across virtualized sections.
- Project-picker grouping, sorting, display paths and search fields are prepared per catalog/home snapshot rather than per keystroke. Multi-folder identity, exact raw selection paths and context-menu ownership are preserved.
- Verified non-native metadata actions keep the independent readback but omit their immediate duplicate state-query invalidation. Active and mutation-disabled/re-enabled observers consume the published snapshot; failures, ambiguous writes, native operations, later events and ordinary polling retain recovery.
- Identical cached archive-tail references bypass order serialization; head changes, changed tails, shifted offsets and bounded recovery still reconcile normally.
- A workspace move discovers its route once and reuses it for project validation, without retaining authority across operations.

Regressions in `tests/frontend-derivation.test.mjs`, `tests/project-picker.test.mjs`, `tests/controller-optimization.test.mjs`, `tests/pagination-cache.test.mjs` and `tests/session-card-fixes.test.mjs` exercise the real React/controller code with synthetic SDK data. The new render-work tests were observed failing on the starting implementation before the production changes. Existing age/snooze-menu, empty-draft, classification-parity, menu/focus and viewport-bound tests remain applicable.

The follow-up's complete `npm run test:all` gate passed 274 frontend/integration tests, 185 backend tests and 291 Chromium checks; syntax checks and `git diff --check` also passed. Browser data remains explicitly synthetic, not live Electron or a deployed backend. No dependency, backend/core, installation or service changes are part of this follow-up.

## Scroll and clock work follow-up

The follow-up starts at `85f10b1`. These are deterministic work reductions, not new interaction-latency measurements:

- Viewport scrolling no longer runs full-history slot cleanup in a layout effect. Membership and enter/exit bookkeeping follow entry changes and reuse the key-position index; retained menu/focus owners and small-list card motion remain unchanged.
- Lists of eighty or fewer entries still refresh geometry caches and their imperative bottom fade, but do not publish unused viewport React state during scrolling or resize observations. Crossing into windowing synchronizes the current scroll position and last positive viewport height before paint.
- Snooze deadlines are sorted per metadata snapshot and searched on successful polls. Classification and its search-text index remain stable between deadline crossings, including after every deadline is already due. Exact deadlines, jumps across several deadlines and backwards clock movement still reclassify; ages and precise countdowns retain the ordinary poll clock.
- Working labels retain the single shared one-second ticker, but only subscribe while their shelf is expanded and only update state when the formatted string changes. Reopening or changing the run start refreshes before paint. Running Snoozed cards use the same visibility handling.

`tests/frontend-work.test.mjs` uses a test-loader-only export of the private components, synthetic SDK data and controlled clocks/resize observations. Running the new targeted tests against the starting implementation at `85f10b1` observed 537 key reads for a 500-row scroll, 24 row-render calls for small-list resize/scroll updates, eight shelf sorts across unchanged polls with future snoozes, and a committed render for an unchanged minute label. The optimized assertions require fewer than 100 scroll key reads and zero work for the other three cases. Additional regressions cover threshold transitions, keyboard reveal, deadline reversals/jumps, timer sharing, boundaries, changed starts and both foldable timer locations. Deadline equality uses an integer-second clock origin.

The Opus review identified a focus regression in the small-list optimization: re-revealing an already-focused card could leave a pending focus request because neither state setter needed a commit. The next blur then consumed that request and stole focus back from Search or the composer. A new React regression first reproduced that failure. Mounted reveal targets now focus immediately and clear pending; unmounted virtual targets retain deferred focus after mounting. React and real-keyboard Chromium cases cover End, Home, ArrowDown and ArrowUp after scrolling, plus the no-scroll Home variant, followed by an outside input click.

After this correction, the complete frontend/integration suite passes 291 tests, and Chromium smoke passes 350 checks, including large archives, ordinary/reduced motion, fold reversals, fixed fold-body geometry, card motion, independent scrolling and custom card stride. These browser checks use the SDK adapter and synthetic fixtures, not the user's Windows Electron client. No CSS, backend, dependency, deployment or service changes are included.

## Repeated-work cleanup and shared card menu

These changes start at `9ab3e6c`. They removed repeated work without adding caches or invalidation. The benchmarks in [development.md](development.md#performance-regression-benchmarks) measured each change against its baseline commit, interleaved, on synthetic fixtures in Linux Chromium. Medians are in milliseconds.

The cleanup, measured against `9ab3e6c`:
- **Limits:** plan weights are computed once per account rather than once per history row. The chart reuses its samples for the projection. Opening the page went from 10.4 to 9.5 ms and the lookback change from 4.6 to 4.0 ms.
- **Usage:** chart paths are built with the chart model rather than on every hover. Hovering went from 3.7 to 1.7 ms and period changes from 11.5–12.8 to 9.5–10.4 ms.
- **Time axis and labels:** one midnight list per axis and one zoned conversion per day. Label placement reads every box before writing.
- **Sidebar merge and classification:** rows are copied once. An inactive filter no longer clones each row. Alias checks no longer build arrays. A poll went from 12.2 to 10.1 ms.
- **Backend:** the Limits payload reads only the requested window, plus each account's newest sample. It went from 59.8 to 47.1 ms at 168 h on the benchmark store. A scratch measurement during review, not repeated since, gave 488 to 177 ms on a 131,040-row store of 5-minute samples over 35 days.
- **Backend statement counts:** usage history reads its table list and schema once per request, and billing providers use one `json_each` query. Each request now issues 1 to 5 fewer statements: the 30-day history went from 35 to 30. Outputs are identical.

Shared card menu, against `7c69e4f`: every card used to mount two closed popovers. Now the sidebar holds one menu, and only its card wraps a trigger. Component renders for a search clear that mounts 74 cards fell from 1026 to 597. The harness's SDK mock popover costs almost nothing, so measured against it, time fell by only 5–12%. A scratch build used Desktop's Radix 1.2 popover instead of the mock, and showed:

| Interaction | Before | After |
| --- | ---: | ---: |
| Narrow search clear (74 cards mount) | 36.0 | 23.8 |
| Project filter clear | 39.0 | 26.0 |
| Working/Snoozed fold | ~6.0 | ~4.2 |
| Project filter to the side project | 16.0 | 12.0 |

What remains of a search clear is about 21 ms of React work creating card DOM and about 16 ms of browser layout for those cards. The layout is forced in `SessionWindow`'s windowing layout effect, but it would happen before paint anyway. With `content-visibility: auto` on cards, measured latency fell by about 32%, but the next frame gap rose from about 18 to 31–37 ms. The layout only moved to the next frame, so this was not adopted. Budgets in `tests/perf/*-budgets.json` were recorded again from `443e4c0` on an idle host.

## Review optimizations

These changes start at `7b1c57a`. They remove repeated work found by review; the counts below come from deterministic tests run against that revision and against the change, on synthetic data.

- **Usage hover:** each chart builds its legend, totals, axes, gridlines and paths once per change of its data, drawing mode or period control, and hands React those same elements while a bucket is inspected, so only the crosshair, dots and tooltip follow it; the charts are memoized with a stable period control. Over eight inspection steps the charts formatted 360 figures before and only their 96 tooltip rows now; a refetch with unchanged data redraws no chart.
- **Limits mark labels:** every label is measured on its right side, then every label on its left, and the same greedy choice is made from those boxes. In JSDOM, a dense synthetic layer of 30 or more labels went from a style write to a geometry read 124 times before and at most 5 times now; these are boundaries where a browser may have to flush layout, not counted browser layouts. 250 generated layers place every label, flag row and arrow exactly as before, and in Chromium the old one-at-a-time placement, rerun on the real layout, moves no label.
- **Limits hover lookups:** the past step series and the projection are binary-searched. On 4,096 points a lookup reads at most 28 points instead of up to 8,190; at a reset's repeated time it still reads the level before the step up.
- **Limits window catalogs:** each provider's windows are gathered once per data snapshot and serve both the shared selector and the provider's fallback. Folding accounts or a fetch in flight read no history; the base read a history series' window field 4,340 times over one fold and unfold on the fixture.
- **Card clocks:** a card receives its age only where it is shown (no status badge, or its Snoozed countdown) and the precise countdown only while it holds the Snooze menu. A poll that only moves the clock re-rendered three fixture cards before and none now; the open menu still counts down.
- **Project pickers:** one held project editor per picker, as for the session menu; every choice keeps the public context-menu ownership trigger, and a project heading keeps its editor while the search matches any of its folders. A 240-choice picker with the test SDK's popover mounted 240 closed popovers before and none now, and a broad search re-renders no kept choice. Desktop's Radix popover cost and timing were not measured.
- **Limits payload:** each account's read extends back only to its own newest sample. On a scratch store with six accounts of 35 days of 5-minute samples and one account stopped 34 days ago, the one-hour read returned 157 rows instead of 117,517.
- **Runtime projects:** both runtime paths flatten the project catalog once per request, as listings and draft sync already did.

Against `7b1c57a`, the interleaved browser benchmark counted 48 component renders instead of 82 to open the project filter and 5 instead of 9 per Usage hover step, with every other count unchanged and medians within the gate; the two budgets were tightened to match. The backend benchmark's limits store has no stopped account, so no limits gain was expected: its limits medians moved +2.1% (168 h) and +4.9% (840 h), within the gate, and every statement count is unchanged.

## Review fixes

These changes start at `d270d27`. The route-discovery and delete timings come from controller tests under fake timers with stubbed delays, not from Desktop or a network, and the merge timings from a Node benchmark on synthetic rows; backend figures come from scratch measurements and from `npm run perf:backend` against `d270d27`.

- **Reads alongside route discovery:** the session list and the archive head page send their GET while the route is still being discovered. The answer is taken only once the route is known: a failed discovery still fails the read, the scope is checked as the read takes the answer, the answer must name the route's profile, and the read ticket discards it when a write started meanwhile. With a stubbed 100 ms discovery and a 100 ms GET, each settles at 100 ms instead of 200 ms. Pin, snooze and reopening a draft in its folder no longer wait for a discovery whose route they never used: the companion itself refuses to pin or snooze an archived session.
- **Delete verification:** a delete's removed ids are read back eight at a time and judged in id order. The first failing id decides the error, which is thrown as soon as it is known, without waiting for the later reads of its chunk, and no later chunk is sent. With 20 removed ids and a stubbed 10 ms per read-back, verification takes 30 ms instead of 200 ms.
- **History merge:** the sidebar keeps the merge of stored history, older pages and archives across runtime polls and overlays each runtime snapshot on it, so a runtime-only change rebuilds no stored row. A stored row that no single runtime matches keeps its identity across overlays. In Node, median of 200 runs, a runtime-only change among 50 runtimes went from 0.905 to 0.060 ms at 500 cards, 1.707 to 0.049 ms at 1,000 and 3.281 to 0.097 ms at 2,000; a counted test visits no stored row on two runtime-only changes, where it visited one per change.
- **Usage history change marker:** every history request, cache hits included, reads the newest message id and the message count as two scalar subqueries, which SQLite answers with a seek to the last rowid and a b-tree count instead of a scan of every message. On a 300,000-row scratch messages table the read went from 1,500,011 VM steps and 15.2 ms to 32 steps and 0.98 ms. Cached usage history in the backend benchmark went from 6.06, 6.20 and 5.85 ms to 3.31, 3.60 and 3.22 ms (1, 7 and 30 days), with identical output and statement counts.
- **Limits payload:** samples, account extras and sampler status are read through one connection in one read transaction, so they describe one state of the store. The payload takes 7 statements instead of 8 at 168 h and 840 h, with identical output, and both budgets are 7.
- **Limits Refresh:** requests waiting on a collection are woken by the collection's own thread instead of checking every 200 ms. Over 20 trials, a joined request answered a median 151 ms after the collection ended before, and about 7 ms now.
- **Exact archive, title and existence reads:** the archive state (its route, the archive readback and the pin/snooze refusal), rename's title readback and the statistics route's existence check read the listing columns or the title alone, not the full record with its stored system prompt and tool snapshots. On a session with a 300 KB stored prompt, the archive read went from 163 to 17 µs, the title from 199 to 10 µs and the existence check from 176 to 17 µs. No backend benchmark scenario covers these reads.

### Deliberately not optimized

- **A quiet draft sync still writes plugin storage.** Desktop's plugin storage swallows a failed write (quota, permission), so a returning write confirms nothing; the unconditional save at the end of every sync is what repairs an earlier write that silently failed.
- **`/runtime` reads its live rows one after another.** The worker thread started for a row's read cannot be cancelled, so concurrent rows need a drain that also survives a later cancellation of the request; the gain was only measured with a stubbed read.
- **Only the session list and the archive head page send their GET alongside discovery.** They discard a superseded answer through their read ticket. Runtime, statistics and the project home have no read ticket, and expanded history pages go through React Query's shared in-flight fetch and cached error, which the fences of one call cannot guard, so these wait for their route.
- **A reopened draft's handoff finishes once the new session's composer holds the text, even after a source or profile switch.** Refusing there would leave the text both in the original draft and in the new session, and reopening the original later would overwrite a newer edit saved in that session.
- **The narrow archive and existence reads fall back to the full record only when a listing column does not convert.** That fallback is a second observation of the store; store contention is not retried and still answers 503.

## Preserved contracts

Optimizations must retain profile/source/activation-epoch fences, native archive/delete/title verification, exact deletion retry identity, rich older-history recovery, native archive membership, Waiting precedence, running-subagent ownership, atomic snooze wake materialization and exact wake acknowledgments. Composer text read for the cards is immediately reduced to boolean presence, so card and query caches hold only whether a draft exists. Draft text belongs to draft sync alone: its in-memory state, its profile-scoped `ctx.storage` entry, the `/drafts/sync` request and the companion's draft table, and a synced draft is written back only into a mounted composer (`setDraft`). It must not enter logs, error messages, other caches or other requests. Polling remains a recovery mechanism rather than relying on event replay.
