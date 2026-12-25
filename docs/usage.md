# Usage and Limits pages

[Back to the README](../README.md)

The sidebar footer's **Usage** and **Limits** buttons open their page. Clicking the shown page's button again closes it and returns to the session or new-session draft that was open before either page.

## Usage tab

Four charts on one time axis: tokens, API-equivalent cost, user messages and parallel agents.

- **Periods:** 24 h in ten-minute buckets; 7, 30 and 90 days in hourly, six-hour and daily buckets from local midnight. Each period ends with the bucket in progress. Bars show the amount in each bucket, not a rate.
- **Split** draws one series per provider or per model; **Mode** stacks them or draws each from zero.
- **Focus:** hovering a legend item dims every other series in all four charts and their tooltips. Clicking legend items keeps those series lit together, to compare several; a second click releases one, Escape or another split releases them all.
- **Timing is approximate.** Hermes stores token totals per session and model, not per call, so each total is spread over the calls that produced it. Totals are exact; their placement in time is not.
- **Cost** is the list price of the matching API, including subscription traffic that Hermes records as $0. Models without a known price count as $0 and are named under the charts.
- **User messages** counts only messages typed by a person: cron, internal and subagent sessions, and notifications Hermes injects, are excluded.
- **Parallel agents** is the mean number of agents running at once in each bucket, subagents, cron and Kanban included. Time waiting for you is not counted. A dotted line shows the peak, the most agents running at the same instant in each bucket: one line for the total when stacked, since peaks of different series do not add up, and one per series otherwise. The **peak** chip in the legend shows or hides it, and the chart rescales to what it shows.

## Limits tab

For each provider and window (5-hour, weekly or model-scoped), the chart converts each account's remaining percentage to units using its plan at that time, then adds the units. The vertical scale covers the largest capacity in view. The headline, **Accounts** card and future resets use the current pool. Removing an account takes effect at the next successful pool check, without erasing its history or counting the drop in capacity as usage. A window that no current account reports, such as the monthly window of a plan an account has since left, stays in the **Window** selector only while the chart's past range still shows its samples. Windows of any other length are named by it (`30 days`, `2 hours`).

Past samples are a solid area; after the **Now** line, a dashed projection drains at the recent average rate (twelve hours by default, adjustable from one hour to 30 days with the pencil beside the averaging label) and steps up when an account's window resets. When a range change brings a different capacity into view, both axes glide together unless reduced motion is enabled. The **Accounts** card under each chart lists each account with its pool priority, plan, windows and reset times.

- **Sampled providers:** OpenAI Codex, Anthropic and xAI Grok credential-pool accounts. With no Anthropic account in Hermes, the page reads Claude Code's own login on the host. Samples are taken every 5 minutes in the backend, also while Desktop is closed, and kept 35 days.
- **Refresh** reads the providers immediately, at most once every 30 seconds per Hermes process and profile. Codex accounts with an unconfirmed credential destination are skipped. After a 429, the affected account waits for Hermes's retry deadline before polling again; other accounts continue updating.
- **Expired logins:** an expired Claude Code login is refreshed through the Hermes provider that uses it: the built-in one, or a plugin that runs Claude Code. An expired Grok token is renewed through Hermes's own refresh when Hermes has no named profile; otherwise it shows as expired until **Refresh auth** or Hermes's next Grok request renews it.
- **Grok** usage comes from the Grok CLI's own billing endpoint, which is unofficial and may change. It reports one weekly pool per account. Plans are weighted by their published pool size relative to Plus (Plus 4, Premium 16, Super 60, Ultra 200 units; older plans take the plan that replaced them).
- **Codex banked resets:** each account lists its banked reset credits (read at most hourly). **Use one** is enabled once an account-wide allowance has less than 80% left, as OpenAI requires; hovering it shows what the reset gives back, and the confirmation shows the allowance it discards. It runs Hermes's own `/usage reset --force` for that account. The `catalog` branch does not list individual credits.
- **Account status:** a failing account shows one red badge with the HTTP status and the provider's code (`401 Unauthorized · token_expired`), or the reason Hermes retired its login (`credential_dead · invalid_grant`); it disappears at the next successful reading. A stale read time is orange. On a 401 or an expired token, **Refresh auth** does what `hermes auth refresh <provider> <account>` does, including lifting Hermes's quota cooldown on that account, then reads every account again. Claude Code's own login is not in Hermes's pool, so there the button has Claude Code's login renewed instead; if the badge stays, the login itself has ended: **Sign in again** opens Claude's sign-in page, takes the code it shows and reads the limits again. Hermes runs `claude auth login` on its host for this, so it needs a Hermes provider plugin that runs Claude Code; without one, run that command on the Hermes host. A retired login offers its `hermes auth add` command to copy.
- **Anthropic limit resets** are listed only when the Claude Code CLI is installed on the host, since Anthropic serves them only to Claude Code. Each reset has its own **Use one** button, locked with Anthropic's reason when it would be refused; the confirmation shows the share of the window that is lost.

Network requests and credential handling are listed under **Disclosure** in the README.
