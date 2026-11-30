# Native archives: read-only companion API

The Archived shelf is native Hermes archival, not the plugin's legacy `settled` metadata. Sessions archived in another Hermes client appear without any plugin metadata. There is no metadata migration. The Python companion writes native history only for the user's own Archive, Unarchive, Rename and Delete actions, each through core's authenticated HTTP edit.

All paths below are relative to the authenticated `/api/plugins/hermes-t3sidebar` namespace. The host establishes the owning profile/home before the handler runs. An optional `profile` query is an exact assertion of that profile, not a selector; repeated values must all match. Unknown query parameters are rejected (422). Successful reads return `Cache-Control: no-store`.

## Listing

`GET /archives?offset=0&limit=500`

Returns `{profile, sessions, offset, limit, has_more}`. Offset must be nonnegative; limit is 1–500. `has_more` uses the same bounded-page convention as `/sessions`: a full page means another page may exist, so a final empty page can be necessary.

The Desktop plugin requests 100 rows for the first archive page, then 500-row pages starting at offsets 100, 600 and onward. The first page retains the existing five-second recovery poll. Older loaded pages are cached separately for up to 30 seconds; history events invalidate them, and a changed page's ordered membership invalidates its later offsets to reconcile shifts. One aggregate cache entry per feed replaces pagination-depth prefixes. The HTTP endpoint remains uncached and retains its 500-row default for other callers. No new socket, event payload or delta protocol is introduced.

The reader opens the served profile's native session store read-only, through Hermes's public storage interface, and runs the native rich listing with `archived_only=True`, compact rows, last-active ordering, and internal/cron source exclusion **before** native LIMIT/OFFSET. Native archived-only semantics intentionally recover archived-and-hidden sessions even though ordinary listings exclude hidden rows. There is no manual post-filter pagination or organization backfill for archives.

Both `/sessions` and `/archives` card rows include an `archived` JSON boolean. Rich project, branch, provider, model, timestamps, unread, compression lineage and conversation token metadata retain the ordinary listing projection. Provider evidence comes from the tip's explicit model configuration; tokens are summed once per lineage segment. Raw model configurations/system prompts are not exposed. `/sessions` continues excluding native archives, including its organized-row backfill.

## Exact archive-state verification

`GET /sessions/{session_id}/archive`

Returns `{profile, id, archived}` with `id` exactly equal to the validated requested ID. The native reader uses Hermes's public `sessions.list_row(session_id)`, an exact ID lookup of the listing columns only, without the stored system prompt and tool snapshots of the full record. When a listing column does not convert (a stored start time that is not a number), it answers from the exact full record (`get_session`) instead; store contention and any other storage error are not retried. It does not resolve aliases, titles, substrings, or foreign lineage roots. A missing stored ID is 404 (`session_not_found`), never a fabricated `archived: false`. An unavailable/incompatible native store is 503. Only the optional exact-profile assertion is accepted on this endpoint.

## Archive and unarchive

`POST /sessions/{session_id}/archive` with `{"archived": true|false}` and nothing else

The frontend passes the durable stored lineage root. The companion requires a native actor with session control over exactly this served home (hosted admission alone is 503 `native_archive_context_unavailable`, a foreign or read-only actor 403), reads the root's stored `runtime_revision`/`runtime_generation`, and calls core's `PATCH /api/sessions/{id}` handler with a fresh request ID fenced on them: `{archived: true, pinned: false}` to archive, as Desktop's own sidebar sends it, or `{archived: false}`. Core's owner applies it to the lineage without submitting a prompt or stopping execution, and publishes it to every viewer. The companion then reads the stored flag back and returns `{ok, profile, session_id, archived}`; a missing ID is 404, an invalid receipt 503 `native_archive_receipt_invalid`, a flag that did not change 503 `native_archive_verification_failed`. A value-setting edit is idempotent, so a retry after an ambiguous failure is a fresh fenced request.

Desktop's own `session.archive` RPC is not used: on the gateway protocol, Desktop sends it only at a revision it learned by opening the session, and refuses it for any other session with "Session revision unavailable; reopen the session before editing metadata".

Unarchive changes only the archive flag, not Hermes's independent hidden flag. An archived-and-hidden conversation is recoverable in the archive feed, but after Unarchive it remains excluded from ordinary listings while hidden. This native visibility behavior is not an archive-readback failure; the plugin does not silently unhide Bot Mode or other hidden conversations.

## Compatibility and tests

Legacy plugin `settle`/`restore` metadata actions remain for backward compatibility; their data store and behavior are unchanged. They do not set or clear native archive flags.

`create_router` accepts independent `archives_reader(profile, offset, limit)` and `archive_reader(profile, id)` test injections. Existing ordinary `sessions_reader` injections retain their four-positional-argument contract.

Run `npm run test:backend`. `tests/test_archives.py` uses real scratch native databases for compression root/tip archival, rich metadata, archive readback/restoration, archives created elsewhere, hidden recovery, cron/internal pre-pagination filtering, exact-ID false-positive rejection, profile assertions, and native byte-preservation checks. Native archive writes in these tests are fixture setup only, with `notify=False` so native archive lifecycle hooks do not load real profile plugins. No deployment or live-history writes are required. `tests/test_delete_endpoint.py` runs `POST /sessions/{id}/archive` through core's real HTTP edit on scratch stores, both offline and owned by a session authority.
