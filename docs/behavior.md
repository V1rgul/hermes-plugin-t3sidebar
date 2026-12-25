# Sidebar behavior

[Back to the README](../README.md) · [Installation](installation.md)

## Shelves

- **Pinned:** pinned sessions, above everything else, grouped under one outline with a single pin. They stay pinned while working.
- **Ready:** conversations waiting for you, including pending approvals and questions.
- **Working:** running sessions, with a blue dashed circle and the time since the current piece of work started. A session also counts as working while its subagents run or while a background command it started will still report back. The time keeps running across the turns that continue the same work (a subagent or command reporting back, a `/heartbeat` tick, a message queued or sent while the session works) and restarts with a message sent once the session has finished. While the session compacts its context, the circle becomes a pinched ring.
- **Snoozed:** sessions put aside until a chosen time (+1h, +2h, +4h, +1 day, Monday, +1 week or a custom date). A snoozed session that is still working stays here and also shows its Working time. When the snooze expires, the session returns to Ready with a purple **Woke** badge.
- **Parked:** sessions put aside with no wake time, through **Indefinitely** at the bottom of the Snooze menu. The shelf appears only while it holds a session. A parked card shows its last activity; one that is still working stays here.
- **Archived:** Hermes's own archived sessions, including those archived outside this plugin. Archive and Unarchive use Hermes's native archival; history is kept. The shelf loads the 100 most recent first (**Browse older archives** loads more); an older one still open in a tab shows here too, with its full card.

Every shelf puts the most recent first: Working by turn start, Snoozed by wake time, the others by last activity. Working, Snoozed, Parked and Archived fold; folds are remembered per source and profile. Searching shows matching Working rows but never unfolds Snoozed, Parked or Archived.

Sending a prompt to a snoozed or parked session (a steer sent during a turn counts once the turn ends), or answering one of its questions, ends the snooze or park without a Woke badge, and the session returns to its usual shelf. While it waits for an answer or an approval it shows in Ready; approving or refusing a command keeps the snooze or park, so it goes back afterwards, as it does after heartbeats, background-command reports and subagent results.

## Cards

- **Badges:** orange **Input** (a question or approval), purple **Woke**, blue Working, then green **Done** for a completed turn, in that order of priority. Done is recorded by the backend, so every client sees the same state, also after Desktop was closed; it is not set for a turn that ends while a background process or a subagent result will still wake the session. Opening the session in a focused window clears it, as it clears Desktop's own unread dot.
- A provider mark and the total token count (whole thousands, `1.2M` for millions) appear when known.
- An unsent draft gives the card a dim yellow background and a small orange pencil. Drafts are synced through the backend every 30 seconds between Desktop clients; only text is synced, not attachments. A draft for a session that does not exist yet shows as its own card; opening it starts the session in the draft's folder.
- Empty, untitled sessions stay hidden unless they hold a draft.

## Actions

- **Hover:** Snooze and Archive (Unarchive on archived cards). On a parked card, **Unpark** replaces Snooze and acts at once, without a menu.
- **Right-click menu:** title with **Rename** and **Rename with AutoTitler** (when that plugin is installed), the session ID with **Copy**, the unsent draft with **Discard draft**, token and activity figures, then **Pin/Unpin**, **Delete session**, **Move to project** and the **Project** menu. Menus stay open after an action and show its result.
- **Project menu:** rename the project, filter by or copy each folder's path, and choose a color and icon. Right-click a project in the filter list for the same menu.
- **Move to project** moves an idle stored session to another project folder without opening it. It uses the same searchable project picker as **New session**, with the session's current folder highlighted.
- **Delete** keeps Hermes's confirmation dialog; busy sessions are not interrupted.
- Every action is reversed through an ordinary control (Unarchive, Unpin, Unsnooze, Unpark); there is no Undo toast. Unarchiving a snoozed or parked session returns it to Ready.

## Search, filter and new sessions

- Search filters the loaded sessions instantly by title, preview, folder and branch, ignoring accents; when older history can still be loaded, **Browse older sessions** is offered.
- A word of three letters or more also opens **In messages**, a column between the sidebar and the chat that searches what you and the agent wrote in every session, archived ones under their own heading. Tool output, cron jobs, subagents and the notices Hermes posts into a chat (background results, delegation reports) are left out. Results come by kind of match (whole word, word start, inside a word), then newest first; a match inside a path counts as inside a word. Once the first search has read the history, accents no longer matter (`ecran` finds `écran`, for spellings found in at least two messages), and a near spelling finds the word you meant, listed after real matches. Highlights follow the same order: a typed word on its own is framed in the accent colour, typed letters inside a longer word or a path get the accent alone, and a near spelling only a grey tint. Each result is a sidebar card, with the same first line, title, hover actions and right-click menu, followed by one line per distinct passage: who wrote it, its Markdown rendered on that line, the match centred. Five lines show; **+N more** unfolds the whole list into an area that scrolls past fifteen. Repeated near-identical passages count once. Resting on a line shows its wider passage beside the column, with links you can follow; once shown, it follows the pointer from line to line and closes half a second away from the lines. The column closes when the query drops below three letters, on its ×, or on Escape, which keeps the query; a second Escape clears it. ↑/↓ move between results.
- The **Scheduled results** button (calendar and clock) replaces the shelves with one list, newest first: every result delivered to Hermes's Inbox, plus the latest run of each active job. Its number is Hermes's own count of unread Inbox results; opening or archiving a result lowers it. Search and the project filter still apply. Results have no Snooze or Pin. An archived result leaves this list and stays in Hermes's Inbox. Replying to an Inbox result makes it an ordinary chat, which then also appears in the usual shelves. Press the button again to go back.
- The filter button selects a project; the new-session button opens a project picker and creates the session in that folder. Home is not offered, because the public SDK cannot select a detached workspace.

## Keyboard

↑/↓ or Home/End move between cards, Enter opens, Shift+F10 or the context-menu key opens the menu, and Shift+Enter archives an idle card and opens the next Ready or Pinned session (on an archived card it unarchives).

## Settings

In Desktop's Settings, under Plugins, in three groups. Their headings carry an icon that follows Desktop's interface (Tabler in the classic one, Pixelarticons in the redesign), and the rows sit in Desktop's own cards; each Working indicator and Pinned sessions choice shows the glyph or card height it gives.

- Session cards
  - **Working indicator**: **Detailed** makes the circle solid while the session's own turn runs, dashed while only subagents or a background command keep it busy, and adds the number of running subagents. Two pause bars appear inside the circle, which keeps its line, while no agent of the session can progress before a provider retry: the agent or each of its running subagents waits to retry after a rate limit or provider error, or only waits for subagents that do, and no background command will report back.
  - **Pinned sessions**: 2 lines (default) or 1 line per pinned card.
  - **Show token counts** (on by default).
- Snooze
  - **Snooze preset time** (09:00 by default): the time of day used by +1 day, Monday and +1 week.
- Sound
  - **Done/Input sound** (None by default): plays when a card newly shows Done or Input. Desktop's own Completion Sound plays at every turn end, including while subagents still work; the row says whether it is also on and links to it. Desktop's **Mute interface sounds** also mutes this sound.

Card geometry can be themed with three CSS variables: `--sf-card-content` (40px), `--sf-card-padding` (6px) and `--sf-card-margin` (1px).

## Limitations and compatibility

- The sidebar follows the focused chat or draft, matching where Hermes sends plugin requests. With no confirmed owner it uses the window’s gateway and profile. It never aggregates servers.
- The Desktop UI uses the public plugin SDK. The backend companion relies on version-sensitive Hermes internals for session listing, runtime status and archives; when they are unavailable, status shows as unknown and the actions that depend on it are disabled rather than guessed. Without the companion, the SDK's first 500 sessions remain browsable, without organization or archive actions.
- Pins and snoozes are plugin metadata, separate from Hermes's native pins. Snoozing never stops or resumes a session.
- Archived sessions that are also hidden in Hermes stay hidden after Unarchive.
- Done does not mark old history retroactively. The opt-in `codex_app_server` runtime relies on Hermes's early-return completion hook to report a successful turn.
- Older settlement metadata from the plugin's Session Flow days is kept but not treated as archival; archive those sessions explicitly.
- Drag and reorder, bulk selection and cross-profile aggregation are not implemented. T3 Code's worktree, PR and terminal orchestration are out of scope.
