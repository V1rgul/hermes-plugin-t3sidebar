# Architecture and performance

[Back to the README](../README.md)

## Package layout

```text
hermes-t3sidebar/
├── plugin.yaml
├── __init__.py
├── dashboard/
│   ├── manifest.json
│   └── plugin_api.py
└── desktop/
    └── plugin.js
```

The Desktop half is plain ESM: no bundle, compile step or Hermes source changes. The companion stores organization metadata and synced composer drafts in the active Hermes profile’s `plugin-data/hermes-t3sidebar/state.sqlite3` and reads that profile’s native rich session list and authoritative runtime status. It uses Hermes’s authenticated plugin namespace, `/api/plugins/hermes-t3sidebar`.

The UI uses the supported Desktop SDK. The companion’s native session readers reuse **version-sensitive Hermes internals** for authenticated authority resolution and read-only rich listing; compatibility failures become explicit unavailable/unknown state rather than falling back to a process-wide runtime registry. Without a native session authority, as in a standalone dashboard, Working/Waiting comes from that dashboard process's own loaded session server for the active profile's exact home, another version-sensitive seam; a hosted plugin process without native actor context reports runtime as unavailable, never as idle. The remaining Home and hosted-context limits are listed under [Limitations and compatibility](behavior.md#limitations-and-compatibility).

## Performance

Local toolbar interactions avoid rebuilding every card, history lineage merges use an index, and verified actions no longer wait for an unrelated full-list refresh. Scoped lifecycle events refresh runtime only; history changes trigger broader reconciliation. The companion avoids writer transactions for ordinary metadata reads and keeps blocking standalone runtime reads off the event loop and outside the global session lock. Before/after measurements, regression coverage and remaining limitations are documented in [the performance report](performance.md).

Large sections mount only their visible cards plus a small overscan, retaining focused cards and open-menu owners. Counts, scroll ranges and keyboard ordering still cover every loaded session. Runtime classification uses an indexed join; organized-history recovery uses one bounded lookahead to avoid hundreds of native searches for archived metadata IDs. The [large-history report](large-history-performance.md) measures five hundred Ready plus five hundred Archived cards, both motion modes, search/filter clearing and backend reads.

Archive loading begins with 100 rows, with older history loaded in 500-row pages. A small fresh archive head is combined with individually cached older pages, whose 30-second recovery interval, existing history-event invalidation and ordered-boundary checks preserve reconciliation without repeating all archive reads every five seconds. Active and archived feeds each retain one aggregate rather than every pagination-depth prefix. See [native archive paging](native-archives.md).

Verified name/icon/color updates to an existing native project patch matching scoped history, archive-page, runtime and picker caches without evicting older history or refreshing unrelated resources. Project creation/adoption and ambiguous writes retain broader reconciliation; failures before dispatch do not invalidate history. Already-running reads cancelled for the edit resume after the writer exits, including a first older-history expansion with no previous data; settled history is not refetched. Exact project readback and source/profile/activation fences remain required.

When regular-session metadata references older IDs, native listing and enrichment share one request-local read snapshot. A short initial page then proves exhaustion and skips per-ID searches without retaining absence across requests; full pages keep the existing bounded lookahead and exact-ID fallback. Provider enrichment retains its batched SQL but selects only cards missing a concrete tip provider, including every segment of those cards' lineages for conflict detection. Explicit-provider cards do not query billing evidence.

Viewport height is cached from `ResizeObserver` after initial measurement, so ordinary scrolling and keyboard reveals do not repeatedly read `clientHeight`. Folding preserves the last positive height; older clients without the observer retain direct measurement as a fallback. Working uses a constant content-fit parent track and animates its own body track, retaining its empty/folded header and sparse-card fit. Dense Working stays capped during part of that intrinsic animation, so its easing differs slightly from the former calculated-height transition; this cleanup does not establish a new wall-clock speedup.

Clock-only successful polls keep classification stable when metadata contains no snoozes, while visible ages still advance. Any snoozed entry retains the clock-dependent path for due-wake movement and countdowns. Session search normalizes tokens once and lazily indexes row text for the classified snapshot; replacing that snapshot clears the index. Logical navigation rows are memoized independently of toolbar/dialog state, and focus recovery runs when their membership or order changes. Project pickers prepare grouping, ordering, shortened paths and search fields once per catalog/home snapshot, preserving original choice objects and multi-folder headings after filtering.

Successful non-native metadata mutations publish their independent verified state readback without immediately invalidating that same query. Failure/ambiguous outcomes, native actions, later event invalidation and recovery polling retain reconciliation. Identical cached archive tails skip order serialization without skipping read fences or head/boundary checks. Workspace moves reuse the freshly discovered route for their project-tree validation, and no later operation inherits it. The session list and the archive head page send their GET while the route is still being discovered and take the answer only once it is known; project reads, opening a session and plugin metadata actions such as pin and snooze take no route.
