# hermes-t3sidebar

[Hermes Desktop](https://hermes-agent.nousresearch.com/docs/user-guide/desktop) plugin: T3 Code-style session sidebar with status shelves, pins, snooze, unsent-draft markers, project picker, [AutoTitler](https://github.com/Vocllum/hermes-auto-titler) rename, a token/cost **Usage** page and an OpenAI Codex / Anthropic Claude rate-limit **Limits** page.

- Plugin id: `hermes-t3sidebar`
- Parts: **Agent plugin** (backend companion) + **Desktop UI**
- Requires: Hermes `>=1.0.8`
- License: [MIT](LICENSE)
- Optional: `hermes-auto-titler` plugin (Hermes catalog id)

### Session shelves

- **Input**, **Done**, **Woke** badges: question or approval waiting, finished turn, expired snooze.
- Shelves: **Pinned** (one outlined group under a single pin, optionally one line per session), **Working** (elapsed time), **Snoozed**, **Parked** (no wake time), **Archived** (history kept).
- Yellow pencil: unsent draft, with a yellow background in a session you are not viewing. Drafts are synced across every Desktop connected to the same Hermes; a draft whose session no longer exists reopens in a new session in its folder.
- Cards: project, provider icon, token count including subagents.
- Pins, snoozes and completion markers shared between Desktop clients through the backend companion.

![Session sidebar in Hermes Desktop: yellow draft background on Ask gift card refund destination, Input and Done badges, a pinned session, Working, Snoozed and folded Archived shelves, Limits and Usage footer](docs/images/draft.png)

### AutoTitler: rename now

- Right-click a session → the AI pencil beside its title (**Rename with AutoTitler**): AutoTitler retitles it from its current topic, or keeps the title.
- Needs the [hermes-auto-titler](https://github.com/Vocllum/hermes-auto-titler) plugin loaded on the backend; otherwise the action stays visible, disabled, with the reason on hover.

![Session right-click menu: Rename with AutoTitler hovered beside Rename, at the end of the title line](docs/images/autotitler.png)

### Detailed Working indicator

- Optional setting: **Working indicator** → **Detailed**.
- Solid circle: the agent's own turn is running.
- Dashed circle: only subagents or a background command keep the session busy.
- `+N`: running subagents.
- Pinched ring: context compaction.
- Pause bars inside the circle: no work can progress until a provider retry (rate limit or provider error). One waiting subagent among working ones keeps the plain circle; the tooltip says who waits.

![Working shelf with the detailed indicator: compacting ring, solid circle with +2 subagents, dashed circle with +3 subagents, dashed circle for a background command](docs/images/working.png)

### Usage page

- Footer chart button → **Usage** page; click it again to return to your session.
- Charts on one time axis: tokens, API-equivalent cost, human user messages, as amounts per bucket sized to the period, and parallel agents with a dotted line for the most running at once.
- Configurable period, per-provider or per-model series, stacking.
- Read-only from Hermes's `session_model_usage`; no extra storage.

![Usage page: tokens, API-equivalent cost and user messages per hour over 7 days, stacked by provider with the largest on top, curved through every hourly value](docs/images/usage.png)

### Limits page

- Footer button: remaining units and verdict icon per provider → **Limits** page; click it again to return to your session, also after switching from Usage.
- Providers: OpenAI Codex, Anthropic and xAI Grok (SuperGrok / X Premium OAuth) credential pools; accounts pooled in units weighted by plan. An account whose plan has no known capacity is flagged and left out of the pool rather than given a guessed size. Anthropic's model-scoped weekly limits (such as Fable's) are shown as their own windows; a Grok subscription shows its weekly pool, shared by every Grok product.
- Chart: past quota, **Now**, projection; configurable averaging period and limit window. Unfold arrows at each end of the x axis set how far back and ahead it reaches (weekly 1d/7d/30d, 5-hour 5h/1d/7d), shared by every chart and remembered on the client.
- Verdicts: when the pool runs out before a reset, or how many units expire unused; the next meaningful event picks the icon. Run-out colour by time blocked in the 7 days (15 min grey, 2 h yellow, 6 h orange, 24 h red), expiry colour by units lost against capacity (5% grey, 15% yellow, 30% orange, 50% red); below that, no icon. A grey warning icon means the verdict cannot be computed (no drain data or stale readings).
- Markers: reset step-ups, units lost at each reset, Codex banked reset credit expiries.
- Per-account bars with reset times. Removed accounts leave the list on the next successful pool check. The chart keeps their past contributions at the plan each account had at the time.
- Codex banked resets: expiries for every pool account; per account, a **Use one** button: green when Codex accepts a reset (an allowance below 80% left), dashed and padlocked otherwise. Hovering it hatches on each bar what the reset would give back. It confirms with the share of the weekly allowance the reset discards, then redeems through Hermes's own `/usage reset --force` on that account.
- Anthropic limit resets (such as a Fable reset): one line each under the account's bars, with its own **Use one** button; hovering it hatches what that reset would give back. It confirms with the share of the window it refills that is lost, then uses that reset as Claude Code's `/limit-reset` does.
- Account status: one red badge per failing account, with the HTTP status and the provider's own code (`401 Unauthorized · token_expired`), removed once a reading succeeds; a stale read time turns orange. When a provider rejects a login Hermes still trusts, or the login has expired, **Refresh auth** renews it as `hermes auth refresh` does (which also lifts Hermes's quota cooldown on that account) and reads the limits again, for every provider on the page; for Claude Code's own login, which that command does not cover, it has Claude Code's login renewed instead, and **Sign in again** next to it covers a login that has ended: the sign-in page opens and the code it shows is pasted on the page, without a terminal; a login Hermes retired offers its `hermes auth add` command to copy.
- Backend sampler every 5 minutes, 35 days of history, read-only: never refreshes pool tokens, clears cooldowns or redeems resets. Two exceptions, both refreshed by Hermes itself: an expired Claude Code login, through the Hermes provider that uses it, and an expired xAI Grok token, through Hermes's own credential pool refresh.

![Limits page: Anthropic pool with units expiring unused by Friday and lost units, OpenAI Codex pool running out Sunday with reset markers, its two accounts unfolded with session and weekly bars and banked resets, averaging and time-to-empty measurements](docs/images/limits.png)

### Projects

- **New session** in a chosen project; sessions open in Hermes's normal chat workspace.

![New session menu with searchable projects, colored icons and workspace paths](docs/images/new-session.png)

- Search sessions or filter by project without changing workspace; a column beside the sidebar searches message text, typos included.
- **Scheduled results** swaps the shelves for one list of cron job results, with the number of unread ones on its button.

![Project filter menu with search, All projects and project choices](docs/images/filter.png)

- Right-click: title with rename and AutoTitler, session ID with copy, the start of an unsent draft with discard, then pin, delete, move to project and **Project**. **Project** menu: rename, then filter (a cross while that folder filters the list) and copy path for each folder, color and icon. Session, Project and Snooze menus stay open after an action, showing its reverse.

![Session right-click menu with the Project menu open: folder path with filter and copy, colors and icons](docs/images/session-project.png)

### Snooze

- +1h, +2h, +4h; +1 day, Monday or +1 week at the preset time; or a custom local date and time.
- **Indefinitely** parks the session with no wake time; **Unpark** on its card brings it back.
- A prompt or an answer to a question in the session ends a snooze or park; approvals do not.
- Never stops or resumes an agent.

![Snoozed session menu: wake date and time left, Unsnooze, +1h, +2h and +4h with their wake times, +1 day, Monday and +1 week at 9:00, custom date input, then Indefinitely → Parked below a rule](docs/images/snooze.png)

### Settings

- Session cards: Working indicator (Normal or Detailed), Pinned sessions (1 or 2 lines), Show token counts
- Snooze: preset time
- Sound: Done/Input sound, T3 Code's or one of Desktop's presets, played when a session shows Done or Input

![Plugin settings page in Desktop's Settings, under Plugins, in three groups with an icon each: Session cards (Working indicator Normal or Detailed with the dashed and solid rings, Pinned sessions 1 or 2 lines with a card glyph, Show token counts switch), Snooze (preset time field with alarm-clock picker) and Sound (Done/Input sound picker)](docs/images/settings.png)

## Install

1. Open **Capabilities → Plugins → Install from Git** in Hermes Desktop.
2. Enter `https://github.com/V1rgul/hermes-plugin-t3sidebar` and select **Agent plugin** + **Desktop UI**.
3. Enable both halves and open **t3sidebar**. If Chats hides the tabs, use **Show T3 sidebar** in the command palette (`Ctrl+K` or `⌘K`). You can hide the built-in **Sessions** pane using the normal layout controls.

Remote backend or upgrade: [installation guide](docs/installation.md), including when a backend restart is needed.

## Disclosure

- **Network:** for the Limits page only. Every 5 minutes per account: the Codex usage endpoint on `chatgpt.com`, through Hermes's own fetcher, and one GET of `api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1` per Anthropic account, sent by the plugin itself with that account's token instead of through Hermes, because Hermes drops the model-scoped limits (such as Fable's weekly) and the limit resets that body carries and reading both would send the same GET twice. Anthropic lists resets only to Claude Code, so that GET names itself as the Claude Code CLI installed on the host (`User-Agent: claude-cli/<version> (external, cli)`, the version read from `claude --version` at most every 6 hours, as T3 Code does); without an installed CLI it goes out as Hermes's own Anthropic usage fetch does (`claude-code/2.1.0`) and no resets are listed. At most once an hour: the banked reset credit list of every Codex pool account with its own token, named `codex-cli` as Hermes names its Codex reads; on a Hermes without the private Codex helpers that read needs, no list is read. For each xAI Grok OAuth account, one GET of `cli-chat-proxy.grok.com/v1/billing?format=credits`, the Grok CLI's own unofficial billing surface (Hermes has no xAI usage fetch), with that account's token, the Grok CLI's `x-xai-token-auth: xai-grok-cli` header the surface requires and Hermes's own xAI User-Agent (`Hermes-Agent/<version>`). The sampler sends only JWT-shaped tokens for accounts Hermes routes to `api.x.ai` or `cli-chat-proxy.grok.com` over HTTPS. In the root Hermes home and only while no named profile exists, it hands expired tokens to Hermes's own credential pool refresh first (a GET of `auth.x.ai/.well-known/openid-configuration` without credentials, then one POST to xAI's token endpoint, retried no sooner than 15 minutes while it fails). The plan comes from `cli-chat-proxy.grok.com/v1/settings`, at the sampler's first collection after Hermes starts, then hourly. In the Claude Code fallback only (no Anthropic account in Hermes): `api.anthropic.com/api/oauth/profile`, for the plan tier, at the sampler's first collection after Hermes starts, then hourly. Every Anthropic request names a Claude Code client, never httpx: `claude-code/2.1.0`, the identity Hermes's own Anthropic usage fetch sends, except the reset read and the reset claim, which Anthropic serves only to the Claude Code CLI. A Codex banked reset is redeemed only after a confirmed click, through Hermes's `/usage reset --force`. **Refresh auth** renews one login only on click, through Hermes's own credential pool refresh (one POST to that provider's token endpoint), or for Claude Code's own login through the usage read of the Hermes provider that uses it. An Anthropic limit reset is used only after a confirmed click: one `POST api.anthropic.com/api/organizations/<organization>/reset_rate_limits` with that account's own token and the same Claude Code User-Agent, preceded for a Hermes pool account by `api.anthropic.com/api/oauth/profile` for its organization (Claude Code's login takes it from its own `.claude.json`).
- **Background:** one sampler thread starts on the first Desktop poll after a backend start and keeps sampling every 5 minutes, also while Desktop is closed. The `pre_llm_call` and `on_session_end` hooks run on every turn and session end, to record completions for the Done badge.
- **Reads outside its own data:** Hermes `state.db` and `projects.db` (read-only), Hermes's credential pool via `read_credential_pool`, and Claude Code's `.credentials.json` (fallback only, disabled by `auth.adopt_external_logins: false`).
- **Writes:** session rename, archive and delete through Hermes's own session code, and the plugin's own `<HERMES_HOME>/plugin-data/hermes-t3sidebar/state.sqlite3` (including the text of unsent composer drafts, until sent or cleared) and `usage-limits.sqlite3` (35 days of samples). When Claude Code's token has expired, or on **Refresh auth**, Hermes's own resolver refreshes it under Hermes's cross-process lock and writes it back to Claude Code's credentials file; when a Hermes provider plugin serves that login instead, its usage read runs Claude Code, which renews its own file. **Sign in again** has Hermes run `claude auth login` on its host, with the pasted code as its input, and Claude Code writes its own file. When an xAI Grok token of the root Hermes home has expired and no named profile exists, or on **Refresh auth**, Hermes's own credential pool refresh rotates it under Hermes's cross-process lock and saves it to Hermes's `auth.json`, as after a failed Grok request. The plugin never refreshes or writes a token itself.
- **Not done:** no stored or logged credentials, no telemetry, no shell commands, no self-updating code.

## Documentation

- [Installation](docs/installation.md): remote backends, local checkouts, the old Session Flow name.
- [Sidebar behavior](docs/behavior.md): shelves, cards, actions, settings, compatibility limits.
- [Usage and Limits](docs/usage.md): what the charts show and how limits are sampled.
- [Development](docs/development.md): tests, test Webapp container, benchmarks.

The Desktop UI uses the public plugin SDK; some backend reads depend on version-sensitive Hermes internals: [limitations and compatibility](docs/behavior.md#limitations-and-compatibility).
