// hermes-t3sidebar — independent T3-inspired session browser; plain disk-plugin ESM.
import * as sdk from '@hermes/plugin-sdk';
import { cloneElement, createContext, createElement as h, Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useContext, useMemo, useRef, useState, useSyncExternalStore } from 'react';

const { host, useValue, useQuery, useMutation, useQueryClient, queryClient, gatewayActivationEpoch } = sdk;
export const SECTIONS = ['pinned', 'active', 'working', 'snoozed', 'archived'];
const LABELS = { active: 'Ready', pinned: 'Pinned', working: 'Working', snoozed: 'Snoozed', archived: 'Archived' };
const EMPTY_STATE = { version: 1, sessions: {} };
const EMPTY_ROWS = [];
const DEFAULT_META = { state: 'active', pinned: false };
const ARCHIVE_FIRST_PAGE_SIZE = 100;
const HISTORY_PAGE_SIZE = 500;
// Drafts sync with one call per interval, both ways; the backend caps an edit's reported age to the same slot.
const DRAFT_SYNC_MS = 30_000;
// How often the focused composer is compared with the draft state, locally: no request, only what the next sync sends.
const DRAFT_FOCUS_MS = 2000;
// Received drafts a client keeps; deletion markers, the oldest first, are forgotten beyond it.
const DRAFT_STATE_LIMIT = 500;
// Characters of a draft shown in its session's action menu; the line fades out long before this.
const DRAFT_PREVIEW_LENGTH = 200;
// The companion's request limits: DraftSync.changes in dashboard/plugin_api.py, and session_drafts.MAX_TEXT_LENGTH, which counts code points.
const DRAFT_SYNC_BATCH = 200;
const DRAFT_TEXT_LIMIT = 200_000;
const draftFits = text => text.length <= DRAFT_TEXT_LIMIT || [...text].length <= DRAFT_TEXT_LIMIT;
export const draftSyncKey = scope => ['hermes-t3sidebar-draft-sync', scope.connectionId, scope.profile, scope.epoch];
const ARCHIVE_TAIL_STALE_MS = 30000;
const HISTORY_PAGE_GC_MS = 300000;
// Snapshot reads a delete sends at once to verify the sessions it removed (compression segments and delegated children).
const DELETE_VERIFY_CHUNK = 8;
const tokenFormatter = Intl.NumberFormat('en', { useGrouping: false, maximumFractionDigits: 0 });
const millionTokenFormatter = Intl.NumberFormat('en', { useGrouping: false, minimumFractionDigits: 1, maximumFractionDigits: 1 });
const shortDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'short' });
const shortTime = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
// Snooze day buttons: a short weekday then the day number under each word (Sat 14 in every locale, where en-US alone would write 14 Sat), the full date in the tooltip.
const shortWeekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
// The Snooze menu's hour buttons reveal their wake time beside +Nh, where a 12-hour "10:38 PM" does not fit: they use the 24-hour clock, like the preset time under the calendar.
const hourTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayLabel = { format: date => `${shortWeekday.format(date)} ${date.getDate()}` };
const longDay = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
const SNOOZE_TIME_KEY = ['hermes-t3sidebar-preferences', 'snooze-time'];
const validSnoozeTime = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
function readSnoozeTime(ctx) {
  try { const value = ctx.storage.get('snooze-time', '09:00'); return validSnoozeTime(value) ? value : '09:00'; }
  catch (_) { return '09:00'; }
}
function useSnoozeTime(ctx) {
  return useQuery({ queryKey: SNOOZE_TIME_KEY, queryFn: () => readSnoozeTime(ctx), initialData: () => readSnoozeTime(ctx), staleTime: Infinity }).data;
}
// Opt-in detailed Working badge (solid/dashed ring and +N subagents). Off keeps the plain dashed circle and time.
const WORKING_DETAILS_KEY = ['hermes-t3sidebar-preferences', 'working-details'];
function readWorkingDetails(ctx) {
  try { return ctx.storage.get('working-details', false) === true; } catch (_) { return false; }
}
function useWorkingDetails(ctx) {
  return useQuery({ queryKey: WORKING_DETAILS_KEY, queryFn: () => readWorkingDetails(ctx), initialData: () => readWorkingDetails(ctx), staleTime: Infinity }).data;
}
// Pinned card height in text lines: 2 keeps the ordinary card, 1 puts the title beside its metadata to save vertical space.
const PINNED_LINES_KEY = ['hermes-t3sidebar-preferences', 'pinned-lines'];
function readPinnedLines(ctx) {
  try { return ctx.storage.get('pinned-lines', 2) === 1 ? 1 : 2; } catch (_) { return 2; }
}
function usePinnedLines(ctx) {
  return useQuery({ queryKey: PINNED_LINES_KEY, queryFn: () => readPinnedLines(ctx), initialData: () => readPinnedLines(ctx), staleTime: Infinity }).data;
}
const SHOW_TOKENS_KEY = ['hermes-t3sidebar-preferences', 'show-tokens'];
function readShowTokens(ctx) {
  try { return ctx.storage.get('show-tokens', true) !== false; } catch (_) { return true; }
}
function useShowTokens(ctx) {
  return useQuery({ queryKey: SHOW_TOKENS_KEY, queryFn: () => readShowTokens(ctx), initialData: () => readShowTokens(ctx), staleTime: Infinity }).data;
}
// Desktop's own completion sound plays on every turn end, including one that leaves subagents or an awaited background command running, and plugins can neither add a sound to that setting, hold it back nor change it (host.settings does not expose it). This sound follows the Done and Input badges instead; off by default so it never doubles Desktop's cue unasked. Its choices are T3 Code's sound and Desktop's own presets, ported below.
const COMPLETION_SOUND_KEY = ['hermes-t3sidebar-preferences', 'completion-sound'];
const validCompletionSound = value => value === 'none' || value === 't3' || /^hermes-(?:[1-9]|1[0-4])$/.test(value);
function readCompletionSound(ctx) {
  try { const value = ctx.storage.get('completion-sound', 'none'); return validCompletionSound(value) ? value : 'none'; } catch (_) { return 'none'; }
}
function useCompletionSound(ctx) {
  return useQuery({ queryKey: COMPLETION_SOUND_KEY, queryFn: () => readCompletionSound(ctx), initialData: () => readCompletionSound(ctx), staleTime: Infinity }).data;
}
// Desktop's own Completion Sound row (Settings → Notifications → Sounds), which the user switches there.
const NATIVE_SOUND_SETTING = '/settings?tab=notifications&page=sounds&setting=completionSound';
// Desktop's sound and mute preferences, read from the keys its own stores persist (store/completion-sound.ts, store/haptics.ts); read only, never written. Null when the keys are unreadable or unknown, so a renamed key shows an unknown state rather than a wrong one.
export function readNativeSound(storage = globalThis.localStorage) {
  try {
    const muted = storage.getItem('hermes.desktop.hapticsMuted'), stored = storage.getItem('hermes.desktop.completionSoundVariantId');
    const variant = stored === null ? 1 : Number(stored);
    if (!Number.isInteger(variant) || variant < 0 || variant >= HERMES_SOUNDS.length || muted !== null && muted !== 'true' && muted !== 'false') return null;
    return { variant, muted: muted === 'true' };
  } catch (_) { return null; }
}
// T3 Code's notification-completion.mp3 (MIT, see THIRD_PARTY_NOTICES.md), inlined because a disk plugin is a single file.
const T3_COMPLETION_MP3 = '//uQZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWGluZwAAAA8AAAAZAAAuqwAICAgaGhoaKCgoKDs7OztGRkZGUlJSUmBgYGBra2treXl5eYKCgoKOjo6OnJycnKenp6ezs7OzwcHBwc3Nzc3Y2NjY5ubm5vLy8vL09PT09vb29vn5+fn7+/v7/f39/f////8AAAA5TEFNRTMuMTAwAroAAAAALkwAADTAJAaZTQAAwAAALqucS9MBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//uARAAAAAAAaQUAAAgAAA0goAABEeT1M7naAAI6nqZ3O0AAdstdqtFotFolEYTAIA3kYck2ZumWZqSWRT3YsGQ4WmDgCmMwZGcg6Z4GFITgIMzCsHR4SGhIKBjxIGyKAEi+GFwbfBsbAgDEKBeny8Fo4n8cwEIEMLh6ofn8PXJ4cAyZYC6sYhARlyKflw+g1Y7CRSIINAv/00S+brL6bGhmZpImf/TTpvTsbsdN2CaP/uQ7Za7XaLRaLRKJAmAQBvIw5JczVMMzcicDStYsGQIVmDQBmNQaGcg6dwMJwlAwXmFIOjQkNCQUDHhwNkSAJF8N/Bt8GxYFAIhQL0+XgtHE/kEBCBDC4eqH5/D1yeIIMmcC6sYBFRlyKfmh9Bqx2EibEEGgX/6aJmbrL7sXDMzSMTP/pp03p2N2Om7BNH/3IaBQKBQKBQKAwEAQAAAD4n7x86rrloMb0TgTyqhJAxR4t6PAIFbzTWDxszP/+9BkFYAJnGzHbn+gAOOsmJHP0AALWBsTPfAAAzW6H4O+wAFgwtMNyAsDANQG4wzYFockwtEdQMHTFUQMA7mADAAlS+ZraedmRIBALUsy87Df03tKo4SOUUAsGAKuz/811Io1tXoyWU8wSSIkAFwZRK/3/mJZ5GUJbmYxcDyKmYIRPtTt2cKV6//8SJ0xMEcwlEQLB2YIB6YIBY2KVV6lXD///8wVB0MAsoDQSCswTAowIA0KgNMympHaurv////g0BBkAwoAS5EIy/CGqCypcvrVs5qtnc//////UxY0vN8WWMTeZprzMOaT/7x+rjq7v///////98HSdtrEse+BHdd6MuzBUBx2Mfr9Zbua/X////////////+/8/IIvForPRqU1pVM3P62i67RABDAUQcUwRMB1MCKDjTA1ACIwlkZ0NJ0HXDAVwA1sZgy4HOYHuBFiQtmYJOC+Q8/AWASDAPgAwDAxZgPwDuXioBwEgCwMDJRQOotL5qbgHGwMKBDxgYGAAwJAyp5B0IjwgQfIWgMCPAw4wIhQoEQTXiDBZ44xO5SAIChzAuGE9BtzfIgQAqJni+JCQYQlGUFakMv9yfMDQuIpjuHKJIgJ0c0jPv03m6CBotyKlIrk0bk6Yk6Uv/Wm6FrLd1MXjMyOnjFklG1Wr26rNe+r3UYuipFTpJorNQozuu/o27f6xCIWPWAAAX/IgYNSH9GLskdxoU9A8aQxxAmaVFEJj+AlKYKUBeGB6gkRgmIIcYFcBZmA2AGJgBAAIYAqABCL67FSMPDIfA5R70rRY1FbS3r//+Ufv9X/7v/4p3+v/84YuELHmEaAzBk28AYf6Ni2mfKFtJkeAxOYYABKmBGgeBgooLsYH4BqmBAAJ4cAkiIAJMASAA2WJDKDOMSRBLNZMhKBsFSwlAeBsWoTEEQaqiqJJNMXDotGTka5cry01yPv+tIXX6wradLUxTabdjvY7RuvuW+s/SlrWp1Mmy27DeXdtalO/P/3LQWtaN69aa//azv4y9+U6r2bfNncxy161cl1uuWz9jy2TLG1/s2nZ89+8803bpx6Ka26LtzbfOWtnzz9LY5PLOLTog5uRW/AAMILBMzB+xt//uwZAUAAkkHRJV8AACIJ2gRr4wAUHzzExn5AANnw9+XPpABkzRkHYPu3olDBChgAxMwEIMFjAxTAUwMcwN0BjMA5AfzARwAMwAkAFVs9/+eiiZgVXPD5bDqG//////9P//1MAYPiBWmDiih5jmpAUdvafoGFAheBgrgKuYK+A8mAjgQYCAmwuASmAUgAIFABWbXd4ax14Rn+Uyd1M2QwqdmJv9bMjYiWXogryf7FJDJdZ/sadU+/dLOE5QyPDHD5m1y/1v5feP8dmOa99972+JgxjxyJCin+nY30l1uTakUHX7L41u8KbotacAAIEEGgAAxpp6JOcIJpDGPhP88zYHnMOEV8Dgyiz8w3gEV8xHAF80YI0CaBgC9v+aMBUAHjAKwCG64Afhjl/C+gWsCc69uLIEeDrHH16+NskCDjvKH0fzQtHzQ0M/19u7sbm6Dfv9X2dA0aDJ9wtFLL8uNPnF9u39em0QZv81/Qzo/9AACAgABiXkp+aC8a8GN3LU53sQvMYtAY2HgNCYpg1gRXOlYglKjESgd5OuksU996IEOkUzIEG111IJNpCgUqxNMSgK0CNoybnaikIEM9XbOUpplgUPKNGEza+G3MYjYssgkVjDIunsoQfyDLdDUPZoq/FVF1HViNJJhtEf6xbUlEtg2uuiSZ12yX8oNTPtoKvFUfKtFzEm53aArvashXbNmZ528upUhVtkkZIWjM0KsyKdlj0EnyRtpNsMy71Zf//////9zirVzZ2TC25///////904rziBvdcIgww0AAMWrEsjBNg1kwmcp2MLTbuDAaAdY2V0fnMEQB1DC6QZEw8AOCP/+9BkFIAK03nJFn9gAuWrCQbPYAAJwEEYXfEAApoY4ou9gAADIAUzMjgZgwEQCHMAPAkDAqgFYwSoEDMDsA3TAXACMwC4AtPXsTm30hJjDA8LgBfI18nNIBDDSM0ZFMZIjPSpN1G4uUZOFmgGBkw4BiQycocswMCMXGC5Tgvy8Q0dGLEhkwUZ+WmPiYEAzDAMsi/JeF0Wcs5lUuAROWdMXITIQczIeMQBDBAdQJDZiT/JFR2JP8/1Wyjgh4YYJAIgMbCy6b9lsmstNlsMrFSFmpTGYzl2qXnMFBwgPAQwvT0EgAAC9DlOtt/ljJDQzOyqtTU2+VqtLiy+/g7blv26l7OGH8jLus5pr9LNP87VXn/j3////4o/fcI2/8vhzn0kYlkvt1pmMv7W7jWjUaxx/dL//////////3dPbllJYt/+eef/////////8pytZflWxpaXQUAACEAAAACYABYxkkB6mBqYcYfonxjWgumvWpqYIQGBgDgAmIMBMRAAGSqLKYeQBhcda6l69TBhBdAQMa9JuCF1HPo+eLsQZw1q7KgEwTOFAPxF5RLIaiMOv6DoJ3F6Hbd9/5fRSvlWM1pcGEWWjm1lTeXw5GLFqkpvpo1VpcofmopTRicjdPbxp7dLurKa1rLksxp7NP2WUmGqSxL7fdVqbHHHeNLn3C/hzDme69ukww1hYp89Zd1lTbx3vHmfd953XP53eedjDn4czz7z6ugaLBUFVhI84PHz6WQIGD8mCH+eiUJKMIADAqAQEwSQKbMVWIkTNcjKgxn4lxPo4JrDDwA9MwmgJXMJIB7TBSQWQwPMCaMCPAPjATgFYtCsVrtFWE9HfsQAUcKXkL+sMBhPjmOoACRTE2FNMN4OUxaCdzDFTaMp6x86FpdDOBHYMVkOAWCvAIBJgXAShABpgBAVGAWAIuswAADTAWAdMCACE2mT6dFE0tKWlLkl4UwYtAKmKYq6YrHmHKmcmHbNaGn+cpnTlS25DT/Q9Lu1aWmprXcaspjMZtbq0tLZ5rLHHHn5ZU1NS/TU1Nay7zLLLL91aWqeEoKnYKtLA0dUItWYrWivN6WP9+07/rUhAAEIEgYF2CsmD0CXRkkCk+Y7//ugRAmM0tYeRBP8aaBvY9hif5M0DVh5Ci/tpoIVD2DB/aj48uJHxlJiZiWQccYP6DRnLI4a2WBqc7mgCkadSgkP4EN2TT/5UPUAD5cJBNRPdX1e3mJQLg4yXLB5Of+3/6P/9H//o9n///+ggQAMABAtDASQcEwZgWoMTiWNTF/I1w8/RVJMOQESDBtwfE5BNjZCqNjmM1AODW6SFjO9h80dfpNxqCtQOLxzBjC+kOs3qWqy1/VkaNAigs8cZIDuaisu0Y9JjfUyo3/c5v/m1elKttHVfu/5jLaUMgYGaBhGB7AcphK4EcbMahjGE941hqLxyqYUeG3GBFAupkFIbMEHIiBvg+bqbEUFITZq/oPjuFiHgLIT0oHRwv7t27oKRHiTCook10+uR83ufYX6s1x+zaQvFW+/88nFfX/sjd1nU5rq2TRgWoF0YJYBqmFRgfJrwqbwYpzzeGTgnLpiJYbwYKAC1mZwBpwqcaiG/I4K6haWitrH9f//vmfMXiUdQsQiXLCLrKZ7ureqLY40FIUAMBZEkfsSzKwAiTRv84XFQGl2oXkVhZKwipceAtovvYpRizDfXc15OSDTzaSh19QCZL1uGlVizEPMqlkAAwDsBkMAHAjzBlgXc4mw3JMUN2yD0eSpUxUsJcMGoA3TixQwRLNPYDTF001nDnaMtX8Rd/XYNRw0VN15//ugZB8Ig5AdwhP7QaCPzEhKewg0CkwhEM3/oEKIO9/J/BjRR4jfdNLl4e3HAqHvLtYtNzjovcfFfC9lN9qWYUp7CDHHrtfWb9J1RDITKoz+wAX+1Zm97wAC+UkaKKTSDgGzBiDnODgG4xFtsDcIQ5MA0NIwAQUTZ4DYGzlFQNpLLF0tXdS+ricY9I/EjWOFhtRDY9mpyUsYFlNKF7DwfYhSN3nILu6rqleqm/rlfrrWrq+FqO/mNJa+eY/5lVe6tBs3erv162vy1Xv7S1/VRy0NO/fKrbsvEea06ICRoDjS6EJrl1H/rPfyqm1rx00iYK+FKGeDh/ZjBKBocumDEHnoDmkwPGQohmEojgQPCELxEJasV3TU116o8BH0TQRWssIjQswwb2tZbstrR8n/6kXsX+tCU9P/TVQEgAGApgNRgLwGCYEuFqGSIkJJhiq3QaC2KEmD3gjhgSADSe3AA59keJndZNLeY2nu1fttUxct62LqtvxjYgaTK4sgh6oqU2Piopt74ytKjvrS+/ovT+MZ3yTJbWfNn0Q+7ntvmZT3EYz531+y/lN6zv9/QdpvJd17tT+Z3+8/dr/P4xLs6HbLh97VdZDP8l4u2rYyTjdnJyyrzHj5TxOnWP3VUAwsdTD0gMBjEpTPhjiQxa0tZPN3JFjDiQeswVgDyPDqza281hMM7NzPHcaB//uwZBaNkzAIQguf2CCEjigVfyM0VL3o/A/wZsIou2AF/IzRKewFo1tZZ7aBxy2c1HzQARdFRnKVaAuU4scDyWJv+88589Y9r7bply69td4yl6zknLKp4onjlK3oAIcBEAHmAUAExgOoK2YOAMHGFDk8xpPIBeGBkwGBBDzTMNUUOJCSVVvtnlnv6lsjJ0t+Pw5kkRd3Ie1XyqKZLr5RU5WNz2JsmbL4c7tTzLrlnyzpPSp+fp3bEZ6Ttay5fleH5UvObQrfyvspZtaX321f2nLurl5b+nmZMpglFWVkSO6eQwBwAXMAnAZTA6hbgwdtu3MUX37T6WVEQwi8QrMEQB2jbcNNXn814ODToZNVJseTkHyy1mfgztu/izEEEkpkU3GoIMlCIaUuRjhRheyAR5MZWIdPtWvrQ5CSR1HE51VTi7g9VkWR4jOuYUwjg1gvd0VOtpwQRozgyarSBoFpJddkLSghmpykUCk1NYAkESGDDAwM0xJntLSoshlwTu4bcnPqRyVIBKRIYQABpgEwGAYlQLBmDzgG5pSoUgYKGAzmAzAFB1umSiYBANDAjMs3Cy3fXpzPnTi5ecIhhNMzWCjpxtoxE07N3LNnfPX6Z6iAfDIrU9ywR6l6mhFFplmc5mUuhrHmc9SLPJEOkdEXP2wuqmdL9kkmiO7EpHpuZqSua9Z7zKZOfCNf+NDuwKVqGaUwHIDhAgNMYMWJ0mpYs+Bgw3K2aN8d8GGnBrpgY4LoYfRgLLOQITeS4HeA1EzyuBTw5h4hQqgoXFfBs567n6i/zek5Kd88EYOxhZiCxbahIsDRxaiOGRDjGQV1CvKouBH/+6BkMA+FFnM/A/sZonQraCB7QiZVieT6D+xmiVyDoeT+4AiDa9gsVhjSllCLRWji6WkM1UEpIRal+CCBqzOQOlVSq4cdDZjdVUiDJrNoZkDhNhgbe4NhygAhgrptoFCZaAnBxguRW8wDADDBVAxNFsuoxOWCTh5JgPHvNAmMaRAQMMAJJlsXy2tEe7TpoiSOrKllbf+jGO7WMtH962I5dfVXZHYpqupFOu5EUlnVjyL7zda2Wt7MjblorUW10+p6+9na74J3Il7a1DTU7sxZddL7vGeydcjVzq5gcAFiYLCBaGGFAuJt1xzGZThacnyhDUxi4gL+YQOAuHvIRkkAYs+mVtBlDwHKNNT6YcwUaaGcDJXZCM0AYO2Q4QnLqZB6OoM1SQWGcWhZEFA7bQKjkxbh9BAaG2GV0E9UQbBtrTNRZmGFCRAsYMzpimciBNRIvdUzA5IANYQwIlw7uNq4qYYaDEHOC0Z1DoV1YVM4TSMOgEdAmHd7h2ZDQxRxDUSY/lTzi0JzlXf01BHQBcYHByTgQYecKYpnUcvoTnrkbywNCaJjyzUwXUK0l5JI0yWKhhQIoYEwk9jmmIXe6kAmePWv99gtcMoElq32N0qWZfclz0CWHGDRWI8ew0HL1RCAWEgEyYGWGcGztgwxjCB/Off0LRmJOAgxg0YEyedGGrOxmbCYonGMxS7/+7BkFY2FW3o+g/sxoGEg6Dh32hAYHdL4L+0miScK4aXcnIjZjVbiLlo6bGCq5kMre3aFQS/YqL945r25JjrOem7y0/zWNjTBpudsRer0+NP5ISyz2+7WEtL2bcz5mZkJNBZcZMXzufVOsvCWIwf59NhqFPdwtC2rGLT3tMYTSwoubQmrr/r0xLxBs1mspzEgZM/1MtfZj7iLvez6l8Q6LeM2FMAAQBARVpY6LRzueZg6JCmlIF4eAqHGmOQQ6LtOBIaWl0qmnrQVVHoCAwMqbZa9InRAgtupY5AT7RygswaUeDeIpgKodoQsm3dFLjbD5AT3OG3Q284c10i9FzHZ0Br0NKnWGApAGZgUIDUYLQHQmlPEnBjcCbseGQUtmGYBAxgooHqd1TG0NBraOZ8XGkuQ8NyCakUl+vi8XRRtR205ZiS6EdSTgsfQpkqt3BS1Z3Oj8ZU9WlpQk+JdSak7xE+ffWtpJ3qaqq6fzykgVdvSrZyXbvdxBUl/ezWQI20eMRUypwhKp5demWabZlcdYk/MWSUe3GUHwf1JUvEuyd8DM5KqoNahH1F+MyktFPGu2fXupMO10YQIdptGts0eTbuKHBTdAyNSArWU5gsGpkcgBjQs59QC5PQRBtMfQLiADm36NbpWlPvYdcp7pg4lqzXaq7/Z7nfuuZsvT1M9zlscproy887b0qY1ybPSizUqAMt6SSJpMwBQGgsCSFhNjJFRzMEqUw13C9x2WApuZUlGUBw8HlYAYuCIE72yKWcOkOREZulNMhTWCeSQfWmr2SIrra6SqnG7DSXS9L5om+TOUM7K6EZ7B4pMj5cy82vCZP/7kGQwgJQyYsLT2xkwSGDYVnO5EBUl4vzP4MaJRYOhCcwwgKhSybv7nD5W5ApPpCM3kFG1f4iRCOGLhwGXjGGGw4MA3Z9tgoUAESgARxW8wAJjKEZMWDGPQiFOAYu2sRyIfjD7PU2aF1K6xYssGg77xous6lXmh6PrXc2/Zv/cr5Fi/fzyP/LG3szXkX7evNzACikAAwCkAUIgJgwMUFTMQ/IYDCnVGAzMMSXMGhA6jAegEkD2CxTi43LAYyZWr85qW+25HVKe0V6zsReRSgZMmTI8sGPZTQgjRmeSyExDzzkP8aYSydRq2TaC2+nZGa2d49xnbHx7iqc3SqSysRyWRKj61RsNpJ2g2LP+f6iudO6sV/l12NzGTxcVuGV3e8f9v/rNH83KZW1vvNL2/6qtzeVis3HvXl8RZGR/n9TPOArYQeY+cmxEpeYSFg3UGUdTLJlhliknHtQSIixUaaYCA0k0lpODqL72L29Hb1MN3sZS6vUxD6g9W25UW2Bgk3sXciiJs65lZJDGC9UBBAGAGgDAMANzAVgMYyWwdDMJ5P/7oGQKCYVxeD6r+TGiT0NoWXDCMhWJ5voP8MTJLYOhIcwkgOSDXywRcwgMBEBQKCe5IJZFWBAmKxq+sq6KnvS+1T1e1G/H9J5ajsSLmjzEBMwcVSqZOudeXAFEPN1phlp7twpLYO2ZtBrIvOyhuJ1uJp2r25MnR96VZmoY8F0Qf4ipNaF9ryYLdTkPB/1R/KYh/OmPHRySTYzWjLS8HNZcrh8zlXrFl2Yk75sbJsN5LMfZtbO22dh/nU4s8WwAAQrSKLWm2Sm5iqQ6A0iVSzTggSkkRY9fWiMRqWavIZUn7diBdCb+sB1xlei1E7F6c8tkWqyqnr2PazcszEdCJRgtRYtA3xK6vculqOq5JgEIAMBgJ0wNECQMjLDEDDUwcI1acLIPQns0oODIovMLiEwMFAKCwAH4cl3rXemvXRvvqNEPdLlntaJEvUvfejbrxJK7rVmSRw3b+5ZZimbl+KxaljNS8lRuVbuebDn0bmUV4YteZrPqDtNwxr4Vh6eOfZ7ac6jcTuco03eWx1Pmo/KdDP3LbEz2tb7VfItLNyIusvUsQUzTiVo4VpTWlhVQ+6tnu7MbaMi4OFDAQD/NZBoMNgiUxrPj2IVFxM1E6aypeS0JQtDs5roEwEU8wlT+hBr+j7qjylGoxT8yutdNCMJsFqzlzTK3hBUlbdr3JlFqddtI7xUgDAKAfP/7sGQCidV0eb6L2zEyVkDYMXMJIBUJ6PivbMTBVQOgxa4YSMAkFAwMhVzcIKGMPeJE9rzmjobUzZIMdIzDwkHDgYHmDBqnqZLvXTKxySR7FuW6tu0cZ1bSidqOLBjuW5WFL7nImnXJZp6dnposV55kdHM2sRNeHOmrRJGWbRh2HFpG5aLkaq1wXj7fbn9r0maZObXXCvh7aG1D//MeC3hF6VMmTBGyyq29JoUf49vW601EECs9I34jCvqf6W7jWl1+0Ff1gG1mHzK85BlCArwAOg80AaDEZcP9hoW2yQC0ZAuXjBkUQxq0lRwvOkkhaoBeLlCXQti/acPPRQ4Tta5KA28IpS247G1nEEQlWMc6uJLE3j+oWQgkpGtC9dayPFT7TLUAclRcQh/GiSdOYDtwJl7mkGpToVNAuHoHjwaNAQkCq036Txyk8jDcgpWVVjKOWhkqupyj11GpWihido4vKSjZvNusd8Hs+y3yUze3Z2nIdojEy3Sf3r50nTWs2iDMiyUXy+hhamnA03iKP+uL7oOZSGo4QTPdqjNq7F4Qo7kLa+PK+GjDC6lzj0tNOizYNszCKdYegarXgjBpwIalEMy50nszUkHa+TtmVVFwdxmDUSdZGyC7uAMmhZuXFI+1LzDBIA2wffMi414mk0ojKmx9iyR1y1WjL1sTc8mPtFyYXLIQbH45tE0xVskjehHFH3uaWElKJChE6ftY8ycFlTAIAVMAUDggEHMHlHoxIJTTh0HIMNAFkwMwFEDVpF3UhkMGrYVDDTHt0GDyKUOmLd6GGaMK4fQHpNUi1SH2YdRNCCG0q7Ok9FuBXcab1bEn//ugZCgP1X13PgPIM3JXoMgxJ28CFVXg+A9gxolrgyCBrYxISx0Zjl+pdeL/LKMffpifWxk0ZjLLNgxArNM5fBWlI0GkuH0otCzH1ZZ/cqsIVcWIlqGO6ZtwfGkv6aw6iWXhqcoGmH4NXtYifkvSii7Mi7LYpsBLWpM1Gi2CcBXw50mTARGE9zPVoK6ZtJcPdSQ4804aMWNETEhK0WMDR9xN7Vk5QehR+LnEjlcxtbc0PhCqWa5goLk1s1BlJpdlw1LRI4i9MUa2VRnDo0WD2Y97mMY3FxQCEk1khIAEHAXmCsC8ZYRl5jKJJnUcCyEDWAoH85ALcIzqoEoKW4+RjlvBTO8bt1VzxP3HarxWJJaY+m6qxjDVw6oOIqQ/N3b72nGqZAi2sYdbShcUQLPOKBMdBkYOQ6Y1My9tC9udYpkO5xkrhNJO0TiTNEtfYDAtMp9KKyLYs0q9psLTalSjZhvRfoacRvDvyEanWE66abMfZE+IPlCEyZU28j5Xd9A2kl2tMpLPSy5rp4EZhGecILKWy4iUckkaisI6bC4FkGPQl5FEBo1uFM0saw9rNmyqgiLlGHxOFVHGk0qN0qHOS9MVDK31GlQcCqTlYhkTJB8XQxiAQXe4sxxlgBFqsPLIKW5KqmAqA4ZzYyxhXDDHFMLCf5gZ8SYQEhISLWEQyn7vKXjnFnOYGMhI//ugZBSN1XV6PgPaMTBbw0ghbGI8VTni+E9kxMlqgqCAHOwBsQYpHWaYMO0kbUPH6MzN6sL5SVL9jUekoosp9WilsTkAx5yblrWnmoIXNHIILLC8KCCeuaaTTDdaacxa0bWn5xij9mJw9j+8M56gtpj0YBSmyXRUT7us7C1pNgyjUPT6fEon/ZwCItyrU5xpBscs077OkTkEHUap/puYYSTPgnsoJ0gfiEEB+bYhKyAjaP2ijEnEJUTOXl/zyi2W121+2HJkIQ73EVMfH2Qten+mYq/5qLkfj7SX7Aw/9/xwyZ/rvXS11Pg2/t4Pm56rz1jIXTcrog/fD+6G951Qz5/t+3f7IwQcmeYEAGJl7AtmE8hQaQgu5vdGCWXAToXuzRh0L5S3kgdphbPZRhJzWvYRyYW7QgSNJj5JCRJAGMYCpIDONxdHsQrDDZ50LebS58IdcbvIzpsnp3BS7AhcLvWg3/SS2o7T6YlDQT3Dk7LPL30JMrFRG4dfXGi0e1C53WqQZ/zWSs40mi6JrbifbA8EoqEiB/x0tXmNWIOUW9dy5Y01gtV/riTba3NYgdMETMTsIGgU74BZpP2MAz31mFWz8rduY/mvs91/1J/67jRra+7LPY3SSPDfvB1vtvq76c7Pcb9u31tmgy/SjM/2YM99lfj2/6bdN3O/vKL9/owpz+T/r0uvY3Jx//uwZAAIlWN4vgvJMvBVIxg2aCM6ErnU/y6gc8lggeCAHGgAMAusDADTAFBwMeUU0wUUUjEHERMCkCgGAAs+nW2dUJj7V9astlZlpy6UtlcoXbPTZTbpSbmQedP5ArNMogGRSJEJENmOyaZC9IITmOow22zUSowgk9FYx+bLu10QdqiFapO2NoRSWI74hk3KNKfomUYifubcFjUZhPotkdIolPFmahVHFcoyolW8aPxjerKMK1I3UMc7t8/Ok0qVQKk4ydbnhDH0yKq1MJSjpaBAYAAyutgAJUUaHYCwxTgsJbFPa91j52+r3p9QwwxIHUVFJlr2ELRIuaS2toJalX01I6C64HgUNPYPmFGkFXDjwo9FZUO3jajzVrV+KhrqafATOqGQIblgLTiBcITG41jEN+DnsNQwSk8YXK6arK+7q7z13VyzTf1oHwr30eOogOrdWtgUESeaKsQosKkxirI7kDKoyuhsti6zbkwx6NKjHVZHuNflJIEOJgZUKtxIy1wxmgogalV3b6TGRufENqtrBOLCRMPzI6SKiumFkGrfHj2UrJtCSlHGoZilhGpsbj7LWSm1BnpSDYAEGVglw7KCwGNQWFVPHoWODwRxYjMlnKiRwSIOck6B6XCmAHsex0VGGVJSKPh5EdFC4erbHXkkl2hs8YKCjDr6qR5+zfeBiyi4fRWgk0CqhxMQCVRZ50utCgBLAAEaZCQBEZYJWYtowf5h4JDeNAAuuG5RGxCiox6kpJtuZNds0qygZjmsYsgnS1kkGiORYUDpEurzDV8KOSJJpcCQaoQwpKv6xNCoyUkKly9q1s8JGv8Yq71aLpL/+6BkLwnVWHk+M6ky8lbBWCBkIzIVMeT2DuDEyXENoIWgiPklYN+p+oiM2tnWMhhRWholyiSH8SNP2V7Ni6fU4hNNj3nlKUfd3VpGuaMJ6ZFSR7GAcNCRbYhiUJbFDnojrEVecd2nRyIeolnwgVQi29boDMFHdA+eLXnx+vKocjOoH6GAIc3BQacQueEBkVyTyAdRe5DVDBjgxICje9ALiQUBhB5ASUQsVAscNS4SoHSoy5Q0moWJXrprUWSRVD9ASJbgrkIuNkaxDAsBzS87jGVMTz0mD+suwpu77+P2+v6lS88HGFEqlyIKs+iy0oMHnfrPLt0tYgYUdhM9RAoNIxGWcSkdE3SBQIk2/SyN6WBmBoRBVE8pEw9MEZtKWcknLUQgeT3KhJJeMMPTU+nJyg6J11V3dMLgDR1eHwQoDlzESGFaapJp89ru1ZZv1RuFXOS7SkHNWZbwR04hRGzYv75NXMh1GkYKvW/Q9ObCCXnJnephIsIRROGk9geGPmQJIyiSqW6Mf2eeV3OP+eWuvjOc7FeW79165Mt0//fwYqZcxzuMNmnjoV9/cQW1z+Qb3gutn6y9/45qmI7nRFdb3a19bGyTLu647m7eYIpJFJscGZxImmA/SdDSggA7VATEM0LSBFdoQQNmWbGPS69LwkgzbSR7hKBfSsBbW27AVE9QdJJCxpIBGBL/+6BkHggVeXo9g4wxoFxE2CVkIz4S5dr/LGzCQWcsoJUgjvlLmNRsBi9okU8k5UcIIGE7KOwZphlsGTrm3hSiAc73yC2hInYHizSVmmFvuMXBt25BBnMdiztVJc3GSMG0WUTMwNBN1cOmkgyIks1ZOrcnBpReUQJmbCZUpgQGLNGWiSo41Z+Ho3JPT0CAqZMGRZa0HboGACED9SUaEX2JxT/DZEp3eHatT2zt3hx4hNV9SZL2stHlPLq+YSRDBuRSQW08e4mDKDoJqWh6ZErixprxYIlkJWWQoYcNEiTgLpEwsNFgC0qYkfNqkCTYFXODMVLgw9LKF5VCTDw76Gfc4giQA3hASgFcJw5J9NzU7IkEnx3x15KJoKssiB6ZiHEu+ydaRnTQlEnZVl6ezueaglN3hzalWotnlzf5as2yLsdqFRSWHlflYLvYfcai0uvLjYsrECKO1Lq+qKtK2lPCzstK2mdyCMtL3Z0ey29bsrfOz46crdv7zZc1z3XOzObTNvzt/Dn903KgQMAEEDAegnYEyM72rrX7tWutV61WRyhdWT51d2jLsqTNXRT0XaJ7l9yayYn2zB7kpsOiMBhmNnVqaueMyM4Djs5m4kqI2t7iOI/z5vPrp4SesGKof46Xkm2WaoHV0qtm/OrqMHKcNHiLMnllyv1L++jYXZubd7FXbaaL1eLdiK3/+7BkEoEU43m/M4ky8GRtSBVgIi5UYeL9LiTLyaK8oAEwjji6zVNFCCyotYaWfjV0LA0KnSNkEKJ7bMZ5MOKyvSL7M60nIfWr0/cL++CkX9ofvFX+lsafIY7/DYlGFUe20/eMa92mUWgByXRWwqnTw/LYmPY1BKIO0QizFkunfc50QM7ZljCvCbIlVbOUjsbURhWKSQo93fXt1OCgwMq1NTEkV0BZszk0zVmiUyaOcXTe2SpITRQ6piTIWDds+h0ZdG3R6Ojs6b3Uahtr1ctHel3RmZFRkRKyVtr2rffOxlU2slV6Z7XWkiemiztuxSoZWMENwq95jG6gJoZg60KdAXda5vW5Y75ggCnBgSnxA8ssV6xTM1dibMjD125eDaNEibUQVa8UK7L1WKoHjckSiTAGDcPJQTRcocG0o3N/0Tt2FOm7WKTt0GYu4PU2raXxjCUMDw8t6IRpSJe+rsHs8Lma0hBHcQffL2QrKSzuyzmlaRqLRh4YoEzJtWF7pcRu/ekeEGJryT3RMIr1CfiXAhL54bN2pjO3bWtSE7jXPLwgUao+DQ4LgLpsy0UVmmcPVPEMqWhQvIyzINjcVPRAnKYlhZZZUl1i5GEWReZb7xj6xCXSlv+COwGZmZQfrEa6azCNblPq87ynXElFmbnJU8sHA6wvyVTv78USzru8LME1PabGGZky/oYEdQCEAl6C4gLjhBNhlIMIFIc++VcKSm51oSQjLc7oHl1ka6ah6YMuNQcmBz3GNu3Rt3CX/d2X/Lr18p30qKbLZF+Bxf8vGu7Fb85W4VdvfuCjMIZW+dqINed9Sd3Boz95gjpaZOpm+f/7oEQzCgRjdj8pOzCWk49H1TNGEhKFovgsMMkKCTOgHPMNuB64dp9MRoRjVsu0nHR5uPPLIb9dX/5Hb/j/ZBUdbLxvbo5/R74ksAGApVoVjEQ8RVuEUGAAohQtPSMWV/jByzsineiieWSUgba0AmypZWkxcDsxHd85ZaoOVeTE2hCKCu+tZkUmk+dtELPRMx9m4tkbe9aWPiiBiD0pjLLC7/K/MH6MztXxhxAOutm44MLztWf7QVLO/xqYGHFa0di027ROds+Vum/dLd/eJ5+zvetG92fG75U4z+extBdFgTWVgjW5b0KplSylCGsSCqTiEdvjsctFV1h4yL6QZM0MmVRzrbC492xwUR8ka5pQUTQPUVmHLMTIw5sEt7JGxOzBKsWcdzSkmuUTcrfLNWFo569U+TlO2+tZ5ayn7tXfJctHGJJVrS3f/1+j89ORInDkf/yM2Rx2O14yXbXlHtslLZLl0WJG9Fq4m9Oi+ch9EdoAZbRiTaGocnTCAfQAiVeDdfxJYl5EqPJbOPCWtgMXBaqOXskSiY0lQMoGAwlFpFE0s9WRw5dTG7Hq4nZsKJZSDMywcBpUEOgqBgEBUgLY11UvZgYpgIUcMBL9SY/ZqArDVWVSDCjupMe3Dq4WHDXJqTZfnszKUPvSoVjWNBVDH8rklaJDOJDOMGgVAQkBkl9AWOhHSwGCBv/7EEQKj/BtBT2AYxgQDSCG4CRjAAAAAaQAAAAgAAA0gAAABLWLf4t/tUxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//sQZB8P8AAAaQAAAAgAAA0gAAABAAABpAAAACAAADSAAAAEVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/+xBkQQ/wAABpAAAACAAADSAAAAEAAAGkAAAAIAAANIAAAARVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/7EGRjD/AAAGkAAAAIAAANIAAAAQAAAaQAAAAgAAA0gAAABFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//sQZIUP8AAAaQAAAAgAAA0gAAABAAABpAAAACAAADSAAAAEVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/+xBkpw/wAABpAAAACAAADSAAAAEAAAGkAAAAIAAANIAAAARVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==';
// Desktop's completion presets, ported from apps/desktop/src/lib/completion-sound.ts (Hermes Agent, MIT, see THIRD_PARTY_NOTICES.md): the same voices, notes and signal path, so a preset sounds as it does in Desktop's settings.
function toneVoice(ac, master, t0, { freq, dur, gain = 0.5, attack = 0.006, type = 'sine', start = 0 }) {
  const osc = ac.createOscillator(), env = ac.createGain(), at = t0 + start, end = at + dur;
  osc.type = type; osc.frequency.setValueAtTime(freq, at);
  env.gain.setValueAtTime(0.0001, at); env.gain.exponentialRampToValueAtTime(Math.max(gain, 0.0002), at + attack); env.gain.exponentialRampToValueAtTime(0.0001, end);
  osc.connect(env); env.connect(master); osc.start(at); osc.stop(end + 0.02);
}
function pluckVoice(ac, master, t0, { freqFrom, freqTo, gain, decay, attack = 0.004, glide = 0.16, start = 0 }) {
  const osc = ac.createOscillator(), env = ac.createGain(), at = t0 + start, end = at + decay;
  osc.type = 'triangle'; osc.frequency.setValueAtTime(freqFrom, at); osc.frequency.exponentialRampToValueAtTime(freqTo, at + glide);
  env.gain.setValueAtTime(0.0001, at); env.gain.exponentialRampToValueAtTime(Math.max(gain, 0.0002), at + attack); env.gain.exponentialRampToValueAtTime(0.0001, end);
  osc.connect(env); env.connect(master); osc.start(at); osc.stop(end + 0.02);
}
function bloomVoice(ac, master, t0, { freq, freqTo, gain, attack, decay, hold = 0.08, detune = 0, type = 'sine', start = 0 }) {
  const osc = ac.createOscillator(), env = ac.createGain(), at = t0 + start, end = at + attack + hold + decay;
  osc.type = type; osc.frequency.setValueAtTime(freq, at);
  if (freqTo) osc.frequency.exponentialRampToValueAtTime(freqTo, at + attack + hold * 0.6);
  osc.detune.setValueAtTime(detune, at);
  env.gain.setValueAtTime(0.0001, at); env.gain.exponentialRampToValueAtTime(Math.max(gain, 0.0002), at + attack);
  env.gain.setValueAtTime(Math.max(gain, 0.0002), at + attack + hold); env.gain.exponentialRampToValueAtTime(0.0001, end);
  osc.connect(env); env.connect(master); osc.start(at); osc.stop(end + 0.02);
}
function noiseSource(ac, seconds) {
  const length = Math.floor(ac.sampleRate * seconds), buffer = ac.createBuffer(1, length, ac.sampleRate), data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
  const source = ac.createBufferSource(); source.buffer = buffer;
  return source;
}
function noiseVoice(ac, master, t0, seconds, { freq, freqTo, gain, decay, q, start = 0 }, rise) {
  const source = noiseSource(ac, seconds), filter = ac.createBiquadFilter(), env = ac.createGain(), at = t0 + start, end = at + decay;
  filter.type = 'bandpass'; filter.frequency.setValueAtTime(freq, at);
  if (freqTo) filter.frequency.exponentialRampToValueAtTime(freqTo, end);
  filter.Q.setValueAtTime(q, at);
  env.gain.setValueAtTime(0.0001, at); env.gain.exponentialRampToValueAtTime(Math.max(gain, 0.0002), at + rise); env.gain.exponentialRampToValueAtTime(0.0001, end);
  source.connect(filter); filter.connect(env); env.connect(master); source.start(at); source.stop(end + 0.02);
}
const airPuff = (ac, master, t0, { q = 1.2, ...spec }) => noiseVoice(ac, master, t0, 0.12, { ...spec, q }, 0.018);
const whooshVoice = (ac, master, t0, { freqFrom, q = 0.8, ...spec }) => noiseVoice(ac, master, t0, 0.4, { ...spec, freq: freqFrom, q }, 0.03);
function sweepVoice(ac, master, t0, { freqFrom, freqTo, gain, decay, attack = 0.003, type = 'triangle', start = 0 }) {
  const osc = ac.createOscillator(), env = ac.createGain(), at = t0 + start, end = at + decay;
  osc.type = type; osc.frequency.setValueAtTime(freqFrom, at); osc.frequency.exponentialRampToValueAtTime(freqTo, end - 0.02);
  env.gain.setValueAtTime(0.0001, at); env.gain.exponentialRampToValueAtTime(Math.max(gain, 0.0002), at + attack); env.gain.exponentialRampToValueAtTime(0.0001, end);
  osc.connect(env); env.connect(master); osc.start(at); osc.stop(end + 0.02);
}
const [A2, A3, A4, A5, B5, C3, C4, E4, E5, E6, G4, G5, C5, C6] = [110, 220, 440, 880, 987.77, 130.81, 261.63, 329.63, 659.25, 1318.51, 392, 783.99, 523.25, 1046.5];
// Index = Desktop's variant id; 0 is its None.
export const HERMES_SOUNDS = [null,
  { name: 'Two-note comfort', play: (ac, m, t) => { toneVoice(ac, m, t, { freq: E4, dur: 0.22, gain: 0.05, attack: 0.03 }); toneVoice(ac, m, t + 0.08, { freq: C4, dur: 0.52, gain: 0.07, attack: 0.08 }); toneVoice(ac, m, t + 0.08, { freq: C3, dur: 0.46, gain: 0.02, attack: 0.1 }); } },
  { name: 'Glass ping', play: (ac, m, t) => { toneVoice(ac, m, t, { freq: C6, dur: 0.55, gain: 0.032, attack: 0.002 }); toneVoice(ac, m, t + 0.01, { freq: E5, dur: 0.42, gain: 0.018, attack: 0.004 }); airPuff(ac, m, t, { freq: 3200, gain: 0.004, decay: 0.1, q: 1.4 }); } },
  { name: 'Soft marimba', play: (ac, m, t) => { pluckVoice(ac, m, t, { freqFrom: E5, freqTo: G5, gain: 0.03, decay: 0.14, glide: 0.08 }); bloomVoice(ac, m, t + 0.04, { freq: C5, gain: 0.028, attack: 0.08, hold: 0.04, decay: 0.62 }); bloomVoice(ac, m, t + 0.06, { freq: G4, gain: 0.014, attack: 0.12, hold: 0.06, decay: 0.55 }); } },
  { name: 'Tri-tone message', play: (ac, m, t) => { toneVoice(ac, m, t, { freq: C6, dur: 0.14, gain: 0.045, attack: 0.004 }); toneVoice(ac, m, t + 0.1, { freq: A5, dur: 0.16, gain: 0.04, attack: 0.004 }); toneVoice(ac, m, t + 0.2, { freq: G5, dur: 0.22, gain: 0.035, attack: 0.006 }); } },
  { name: 'Airy whoosh', play: (ac, m, t) => { whooshVoice(ac, m, t, { freqFrom: 4200, freqTo: 900, gain: 0.022, decay: 0.28, q: 0.7 }); toneVoice(ac, m, t + 0.12, { freq: A5, dur: 0.35, gain: 0.02, attack: 0.02 }); } },
  { name: 'Discovery cluster', play: (ac, m, t) => { [-14, -5, 0, 7, 12].forEach((detune, i) => bloomVoice(ac, m, t + i * 0.03, { freq: A3, gain: 0.012, attack: 0.38, hold: 0.12, decay: 1.05, detune })); bloomVoice(ac, m, t + 0.1, { freq: E4, gain: 0.008, attack: 0.45, hold: 0.08, decay: 0.9, detune: 3 }); } },
  { name: 'Systems online', play: (ac, m, t) => { toneVoice(ac, m, t, { freq: C5, dur: 0.16, gain: 0.04, attack: 0.006 }); toneVoice(ac, m, t + 0.09, { freq: G5, dur: 0.28, gain: 0.042, attack: 0.008 }); toneVoice(ac, m, t + 0.09, { freq: C4, dur: 0.24, gain: 0.012, attack: 0.01 }); } },
  { name: 'IBM terminal', play: (ac, m, t) => { toneVoice(ac, m, t, { freq: B5, dur: 0.12, gain: 0.038, attack: 0.002, type: 'square' }); toneVoice(ac, m, t + 0.14, { freq: E5, dur: 0.1, gain: 0.028, attack: 0.002, type: 'square' }); } },
  { name: 'Modem chirp', play: (ac, m, t) => { sweepVoice(ac, m, t, { freqFrom: 320, freqTo: 2200, gain: 0.024, decay: 0.16 }); sweepVoice(ac, m, t + 0.1, { freqFrom: 480, freqTo: 1400, gain: 0.014, decay: 0.12, type: 'sine' }); } },
  { name: 'Wind chimes', play: (ac, m, t) => [G5, C6, E5, A5].forEach((freq, i) => toneVoice(ac, m, t + i * 0.13, { freq, dur: 0.72, gain: 0.028 - i * 0.003, attack: 0.003 })) },
  { name: 'Singing bowl', play: (ac, m, t) => { bloomVoice(ac, m, t, { freq: A3, gain: 0.022, attack: 0.58, hold: 0.16, decay: 1.35 }); bloomVoice(ac, m, t + 0.08, { freq: E4, gain: 0.01, attack: 0.62, hold: 0.12, decay: 1.2, detune: 4 }); bloomVoice(ac, m, t + 0.14, { freq: A4, gain: 0.006, attack: 0.68, hold: 0.08, decay: 1.05, detune: -3 }); } },
  { name: 'Harp lift', play: (ac, m, t) => { [C5, E5, G5, C6].forEach((freq, i) => toneVoice(ac, m, t + i * 0.075, { freq, dur: 0.38, gain: 0.034 - i * 0.004, attack: 0.012 })); bloomVoice(ac, m, t + 0.2, { freq: C4, gain: 0.01, attack: 0.18, hold: 0.06, decay: 0.7 }); } },
  { name: 'Sonar ping', play: (ac, m, t) => { toneVoice(ac, m, t, { freq: A2, dur: 0.95, gain: 0.036, attack: 0.008 }); toneVoice(ac, m, t + 0.42, { freq: A3, dur: 0.55, gain: 0.014, attack: 0.01 }); airPuff(ac, m, t, { freq: 600, gain: 0.005, decay: 0.2, q: 0.5 }); } },
  { name: 'Music box', play: (ac, m, t) => [E6, C6, G5, E5].forEach((freq, i) => pluckVoice(ac, m, t + i * 0.09, { freqFrom: freq, freqTo: freq * 0.998, gain: 0.02 - i * 0.002, decay: 0.2, glide: 0.06 })) }
];
// The plugin's choices: None, T3 Code's sound, then Desktop's presets by their Desktop names.
export const COMPLETION_SOUNDS = [{ id: 'none', label: 'None' }, { id: 't3', label: 'T3 Code', plugin: true },
  ...HERMES_SOUNDS.flatMap((sound, id) => sound ? [{ id: `hermes-${id}`, label: sound.name }] : [])];
// One lazily created AudioContext, only once a sound is wanted. Browsers keep it suspended until a gesture, so a gesture also resumes it and decodes T3's sound ahead of the first cue.
export function createSoundPlayer(win = globalThis.window, data = T3_COMPLETION_MP3) {
  let context = null, buffer = null, playingUntil = 0, reverb = null, playing = false, ended = null, queued = Promise.resolve(), generation = 0;
  // The settings page disables its play buttons while a sound plays, since a preview started meanwhile is dropped (see play).
  const listeners = new Set();
  const setPlaying = value => { if (playing !== value) { playing = value; listeners.forEach(listener => listener()); } };
  const audio = () => {
    const Context = win?.AudioContext || win?.webkitAudioContext;
    if (!Context) return null;
    try { context ??= new Context(); } catch (_) { return null; }
    if (context.state === 'suspended') void context.resume().catch(() => {});
    return context;
  };
  const decoded = ac => buffer ??= Promise.resolve().then(() => ac.decodeAudioData(Uint8Array.from(win.atob(data), char => char.charCodeAt(0)).buffer))
    .catch(error => { buffer = null; throw error; });
  // Desktop's chain: voices → master → low-pass → dry + a short generated room reverb → out. Returns how long the preset lasts: until its last voice stops, which the voices schedule themselves, reverb tail excluded.
  function synth(ac, sound) {
    if (!reverb) {
      const length = Math.floor(ac.sampleRate * 1.6);
      reverb = ac.createBuffer(2, length, ac.sampleRate);
      for (let channel = 0; channel < 2; channel++) { const samples = reverb.getChannelData(channel); for (let i = 0; i < length; i++) samples[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 2.6; }
    }
    const now = ac.currentTime, master = ac.createGain(), tone = ac.createBiquadFilter(), dry = ac.createGain(), wet = ac.createGain(), room = ac.createConvolver();
    tone.type = 'lowpass'; tone.frequency.setValueAtTime(3800, now); tone.Q.setValueAtTime(0.32, now);
    master.gain.setValueAtTime(0.48, now); dry.gain.setValueAtTime(0.88, now); wet.gain.setValueAtTime(0.34, now); room.buffer = reverb;
    master.connect(tone); tone.connect(dry); dry.connect(ac.destination); tone.connect(room); room.connect(wet); wet.connect(ac.destination);
    let end = now;
    const timed = source => { const stop = source.stop.bind(source); source.stop = when => { end = Math.max(end, when); stop(when); }; return source; };
    const voices = { sampleRate: ac.sampleRate, createGain: () => ac.createGain(), createBiquadFilter: () => ac.createBiquadFilter(), createBuffer: (...args) => ac.createBuffer(...args),
      createOscillator: () => timed(ac.createOscillator()), createBufferSource: () => timed(ac.createBufferSource()) };
    sound.play(voices, master, now + 0.01);
    return end - now;
  }
  // Starts the sound unless one still plays: two sounds at once would blur into one.
  async function play(choice) {
    const hermes = /^hermes-(\d+)$/.exec(choice)?.[1], preset = hermes && HERMES_SOUNDS[Number(hermes)];
    if (choice !== 't3' && !preset) return false;
    const ac = audio();
    if (!ac) return false;
    try {
      const sound = preset ? null : await decoded(ac);
      if (context !== ac || ac.currentTime < playingUntil) return false;
      let length;
      if (preset) length = synth(ac, preset);
      else { const source = ac.createBufferSource(); source.buffer = sound; source.connect(ac.destination); source.start(); length = sound.duration; }
      playingUntil = ac.currentTime + length;
      win.clearTimeout(ended); setPlaying(true);
      ended = win.setTimeout(() => { ended = null; setPlaying(false); }, length * 1000);
      return true;
    } catch (_) { return false; }
  }
  const busy = () => !!context && context.currentTime < playingUntil;
  const wait = () => new Promise(resolve => win.setTimeout(resolve, Math.max(0, (playingUntil - (context?.currentTime ?? 0)) * 1000)));
  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    playing: () => playing,
    unlock() { const ac = audio(); if (ac) void decoded(ac).catch(() => {}); },
    play,
    // Notifications are never dropped: each waits for the sound before it, so sessions settling together give one sound each, in turn. A preview starting in the gap pushes the next one back again; the timer can also fire just before the audio clock, hence the retries.
    queue(choice) {
      const owner = generation;
      const next = async () => { for (let tries = 0; tries < 8 && owner === generation; tries++) { if (busy()) await wait(); if (owner !== generation || await play(choice) || !busy()) return; } };
      queued = queued.then(next, next);
      return queued;
    },
    dispose() { generation++; const ac = context; context = null; buffer = null; reverb = null; playingUntil = 0; win?.clearTimeout(ended); ended = null; setPlaying(false); listeners.clear(); void ac?.close?.().catch(() => {}); }
  };
}
// The sound follows the cards' own Done and Input badges (cardStatus): it plays when a card newly shows Input, or when a new completion marker reaches a card that no Working status outranks, once for each such card. Done comes from the backend's completion markers, recorded only for a turn that leaves nothing to report back, so a turn ending while subagents or a notifying background command still run gives none. A marker that arrives while the card still reads Working waits for it to stop, even if the open session acknowledges it meanwhile, which hides its badge. The first snapshot and cards that only appear later (older history) set the baseline without a sound.
const HELD_MARKER_LIMIT = 200;
export function attentionCue(state, sections, completions) {
  const rows = new Map(SECTIONS.flatMap(section => sections[section] || EMPTY_ROWS).map(row => [row.key, row]));
  const status = new Map([...rows].map(([key, row]) => [key, cardStatus(row, false)]));
  const input = new Set([...status].filter(([, value]) => value === 'input').map(([key]) => key));
  const markers = new Map(Object.entries(completions || {}).filter(([, marker]) => marker?.done_token).map(([key, marker]) => [`${key}\n${marker.done_token}`, key]));
  // Native unread has no marker identity: it counts only for cards already listed.
  const unread = new Set([...rows.values()].filter(row => status.get(row.key) === 'done' && !row.completion?.done_token).map(row => `${row.key}\nunread`));
  if (!state.seen) { Object.assign(state, { seen: new Set([...markers.keys(), ...unread]), held: new Map(), input, keys: new Set(rows.keys()) }); return 0; }
  // One cue per card: a card that ends on a question and releases its completion in the same poll counts once.
  const cues = new Set([...input].filter(key => state.keys.has(key) && !state.input.has(key)));
  for (const id of unread) { const key = id.slice(0, id.lastIndexOf('\n')); if (!state.seen.has(id) && state.keys.has(key)) cues.add(key); }
  for (const [id, key] of markers) if (!state.seen.has(id)) { state.held.delete(key); state.held.set(key, id); }
  for (const [key] of state.held) {
    const value = status.get(key);
    // Not listed yet (a session newer than the list), or still Working: keep waiting.
    if (value === undefined || value === 'working') continue;
    state.held.delete(key);
    cues.add(key);
  }
  while (state.held.size > HELD_MARKER_LIMIT) state.held.delete(state.held.keys().next().value);
  // A completion stays known while its marker exists, so a card that leaves Done (a new turn) and returns to it with the same marker stays silent.
  state.seen = new Set([...markers.keys(), ...unread]);
  state.input = input; state.keys = new Set(rows.keys());
  return cues.size;
}
const activationEpoch = sdk.atom(gatewayActivationEpoch());
// Plugin pages currently mounted, newest last. Desktop mounts a route page in the workspace only while the router is on its path and exposes no route state to plugins, so each page publishes its own presence; the sidebar then drops the session highlight and lights the page's footer button, as the native sidebar does on its own pages.
const shownPages = sdk.atom([]);
const NO_SESSION = sdk.atom(null);
// For a Desktop without host.state.awaitingResponse.
const NO_FLAG = sdk.atom(false);
function useShowPage(route) {
  useLayoutEffect(() => {
    shownPages.set([...shownPages.get(), route]);
    return () => { const pages = [...shownPages.get()], index = pages.lastIndexOf(route); if (index >= 0) pages.splice(index, 1); shownPages.set(pages); };
  }, [route]);
}
// The page in front of the user, or null while a chat is: a focused session tile keeps its own chat on screen beside a page, and its runtime id then differs from the primary one (hosts without focusedSessionId count as primary).
export function useShownPage() {
  const pages = useValue(shownPages), focused = useValue(host.state.focusedSessionId ?? NO_SESSION), primary = useValue(host.state.activeSessionId ?? NO_SESSION);
  return host.state.focusedSessionId && focused !== primary ? null : pages.at(-1) ?? null;
}
export const durableId = row => row._lineage_root_id || row.id;
export const aliases = row => [...new Set([row.id, row.resolved_id, durableId(row), ...(row._lineage_ids || [])].filter(Boolean))];
// Membership without building the alias array, for checks that run over every row.
const hasAlias = (row, id) => !!id && (row.id === id || row.resolved_id === id || durableId(row) === id || !!row._lineage_ids?.includes(id));
export function seconds(value) {
  if (typeof value === 'number') return value > 1e12 ? value / 1000 : value;
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed / 1000 : 0;
}
export function relative(value, now = Date.now() / 1000) {
  const at = seconds(value);
  if (!at) return '—';
  const delta = now - at, n = Math.abs(delta);
  const text = n < 60 ? 'now' : n < 3600 ? `${Math.floor(n / 60)}m` : n < 86400 ? `${Math.floor(n / 3600)}h` : `${Math.floor(n / 86400)}d`;
  return delta < -60 ? `in ${text}` : text;
}
export function scopeKey(scope) { return ['hermes-t3sidebar', scope.connectionId, scope.profile, scope.epoch]; }
// Reconnect epochs fence requests, but must not reset durable UI preferences.
const foldStorageKey = scope => JSON.stringify(['folds', scope.connectionId, scope.profile]);
function readFolds(ctx, scope) {
  try {
    const value = ctx.storage.get(foldStorageKey(scope), {});
    return Object.fromEntries(['working', 'snoozed', 'archived'].filter(key => typeof value?.[key] === 'boolean').map(key => [key, value[key]]));
  } catch (_) { return {}; }
}
export function sameScope(a, b) { return a.connectionId === b.connectionId && a.profile === b.profile && a.epoch === b.epoch; }
export function captureScope() {
  return { connectionId: host.state.connectionId.get(), profile: host.state.profile.get() || 'default', epoch: gatewayActivationEpoch() };
}
// Desktop names the local connection 'local' in session owners, where a scope holds null.
const ownsScope = (owner, scope) => owner?.connectionId === (scope.connectionId ?? 'local') && owner?.profile === scope.profile;
// The profile a response must name: the route's target when discovery gave one, otherwise the scope's own.
const servedProfile = (scope, route) => route?.targetProfile || scope.profile;
// captureScope as React state: a source, profile, gateway or activation change renders again with a new scope.
function useScope() {
  const connectionId = useValue(host.state.connectionId), profile = useValue(host.state.profile);
  useValue(host.state.gateway);
  useValue(activationEpoch);
  const epoch = gatewayActivationEpoch();
  return useMemo(() => ({ connectionId, profile: profile || 'default', epoch }), [connectionId, profile, epoch]);
}
export function currentRoute(scope, routes) {
  const route = routes.find(r => r.connectionId === scope.connectionId && r.profile === scope.profile);
  if (!route && scope.connectionId !== null) throw new Error('Active source/profile route is unavailable. Retry after reconnecting.');
  return route || null;
}
export function validState(value) {
  if (value?.version !== 1 || !value.sessions || typeof value.sessions !== 'object' || Array.isArray(value.sessions)) throw new Error('Unsupported hermes-t3sidebar backend response.');
  for (const item of Object.values(value.sessions)) {
    if (!item || !['active', 'settled', 'snoozed'].includes(item.state) || typeof item.pinned !== 'boolean' ||
      (item.state === 'snoozed' && !(Number.isFinite(item.wake_at) && item.wake_at > 0)) ||
      (item.woke_at != null && !(Number.isFinite(item.woke_at) && item.woke_at > 0))) throw new Error('Invalid hermes-t3sidebar metadata.');
  }
  if (value.completions !== undefined) {
    if (!value.completions || typeof value.completions !== 'object' || Array.isArray(value.completions)) throw new Error('Invalid completion state.');
    for (const item of Object.values(value.completions)) if (!item || typeof item.done_token !== 'string' || !item.done_token.length || item.done_token.length > 256 || !Number.isFinite(item.done_at) || item.done_at <= 0) throw new Error('Invalid completion marker.');
  }
  if (value.runs !== undefined) {
    if (!value.runs || typeof value.runs !== 'object' || Array.isArray(value.runs)) throw new Error('Invalid turn state.');
    for (const item of Object.values(value.runs)) if (!item || !Number.isFinite(item.started_at) || item.started_at <= 0 || item.ended_at != null && !(Number.isFinite(item.ended_at) && item.ended_at > 0) || item.pending !== undefined && typeof item.pending !== 'boolean') throw new Error('Invalid turn start.');
  }
  return value;
}
// Elapsed Working time counts from when the user's work began: the hook keeps that start across automatic wake-ups (subagent results, background-process notices, heartbeats) while its turn is open or ended with background work pending, otherwise the native in-flight turn is the start (the backend reports a manual compaction's first observation there too). A session kept Working only by subagents or awaited background processes counts from the hook's start. The hook's open turn covers runtimes without native starts.
export function workingSince(status, matches, run) {
  if (status !== 'working') return null;
  const own = matches.filter(item => item.status === 'working' || item.status === 'starting');
  const native = own.map(item => item.turn_started_at).filter(value => Number.isFinite(value) && value > 0);
  const continued = run && (run.ended_at == null || run.pending === true) ? run.started_at : null;
  if (native.length) return Math.min(...native, ...(continued == null ? [] : [continued]));
  if (!run) return null;
  return own.length && continued == null ? null : run.started_at;
}
export const visibleSource = row => !['cron', 'tool', 'oneshot', 'kanban', 'subagent'].includes(String(row.source || '').toLowerCase());
// The conversation's own turn is in flight: a bare "starting" (agent rebuild on open) is not work.
const ownTurn = item => item.status === 'working' || item.status === 'starting' && item.turn_started_at > 0;
// Running subagents across the card's runtimes, for display. A runtime whose count is unknown in this snapshot lends its
// last known count (rememberSubagents); runtimes that never reported one are skipped. Null when no runtime has a count.
function displayedSubagents(matches) {
  const counts = new Map();
  for (const item of matches) {
    const count = Number.isInteger(item.running_subagents) ? item.running_subagents : item.remembered_subagents;
    if (Number.isInteger(count) && count >= 0) counts.set(item.id || item.session_key, Math.max(count, counts.get(item.id || item.session_key) ?? 0));
  }
  return counts.size ? [...counts.values()].reduce((sum, count) => sum + count, 0) : null;
}
// When a successful poll cannot read a runtime's subagents (null), keep showing that runtime's last known count instead of
// dropping it. Display only: classification still uses the fresh value. The memory is per scope and forgets runtimes that
// leave the snapshot. Returns the same array when nothing was filled in, so memoized classification is unaffected.
export function rememberSubagents(live, memory, scope) {
  if (memory.scope !== scope) { memory.scope = scope; memory.counts = new Map(); }
  const next = new Map();
  let filled = false;
  const result = live.map(item => {
    const id = `${item.session_key}\u0000${item.id}`;
    if (Number.isInteger(item.running_subagents)) { next.set(id, item.running_subagents); return item; }
    const last = memory.counts.get(id);
    if (last === undefined) return item;
    next.set(id, last); filled = true;
    return { ...item, remembered_subagents: last };
  });
  memory.counts = next;
  return filled ? result : live;
}
// Hover title for a Working card. Null when the subagent count is unknown: the badge then shows only the elapsed time.
export function workingDetail(row) {
  if (row.working !== true) return null;
  const subagents = row.workingSubagents > 0 ? `${row.workingSubagents} subagent${row.workingSubagents > 1 ? 's' : ''} running` : null;
  if (row.workingCompacting) return ['Compacting context', subagents].filter(Boolean).join(' · ');
  if (!Number.isInteger(row.workingSubagents)) return null;
  if (row.workingMain) return ['Agent working', subagents].filter(Boolean).join(' · ');
  return subagents || 'Waiting on a background command';
}
export function compactTokens(row) {
  const valid = value => Number.isFinite(value) && value >= 0;
  const total = valid(row.total_tokens) ? row.total_tokens : valid(row.input_tokens) && valid(row.output_tokens) ? row.input_tokens + row.output_tokens : null;
  return total === null ? '—' : tokenCount(total);
}
export function tokenCount(total) {
  if (total === 0) return '0';
  const thousands = Math.round(total / 1000);
  return thousands < 1000 ? `${tokenFormatter.format(thousands)}K` : `${millionTokenFormatter.format(total / 1000000)}M`;
}
export function isEmptySession(row, runtimes = [], ids = aliases(row)) {
  if (ids.length > 1) return false; // Native counts describe only the tip, not ancestor history.
  const knownCount = value => Number.isInteger(value) && value >= 0;
  const runtimeCounts = runtimes.map(item => item.message_count).filter(knownCount);
  const count = knownCount(row.message_count) ? row.message_count : runtimeCounts.includes(0) ? 0 : null;
  const contentful = item => typeof item.title === 'string' && item.title.trim() && !/^untitled session$/i.test(item.title.trim()) || typeof item.preview === 'string' && item.preview.trim();
  // Missing counts are unknown history, not proof of a fresh session. Content wins
  // over a stale zero count; runtime evidence is already source/profile-qualified.
  return count === 0 && !runtimeCounts.some(value => value > 0) && ![row, ...runtimes].some(contentful);
}
export const sessionTitle = row => row.newSession ? 'New session' : row.title || 'Untitled session';
// A content fingerprint: which text a composer held when it last matched a draft.
export function draftHash(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) { hash ^= text.charCodeAt(index); hash = Math.imul(hash, 0x01000193); }
  return `${(hash >>> 0).toString(16)}:${text.length}`;
}
const validDraft = draft => typeof draft?.session_id === 'string' && draft.session_id && (draft.text === null || typeof draft.text === 'string') &&
  Number.isSafeInteger(draft.seq) && Number.isFinite(draft.edited_at) && (draft.cwd === null || typeof draft.cwd === 'string');
// A server draft whose session has neither stored history nor a live runtime here becomes its own card; opening it starts a session in its folder.
export function withDraftRows(rows, drafts) {
  if (!drafts?.length) return rows;
  const known = new Set(rows.flatMap(aliases));
  const extra = drafts.filter(draft => !known.has(draft.session_id)).map(draft => ({ id: draft.session_id, source: 'desktop', message_count: 0,
    cwd: draft.cwd ?? null, project: draft.project ?? null, last_active: draft.edited_at, _limited: !draft.cwd, _liveOnly: true, _draftOnly: true }));
  return extra.length ? [...rows, ...extra] : rows;
}
const draftIdentity = row => JSON.stringify([durableId(row), row.resolved_id || row.id]);
const draftKey = (scope, row) => ['hermes-t3sidebar-drafts', scope.connectionId, scope.profile, scope.epoch, durableId(row), row.resolved_id || row.id];
const knownWorkspace = row => typeof row.cwd === 'string' || row.project?.is_home === true;
const knownProvider = value => typeof value === 'string' && value.trim().length > 0 && !/^(auto|unknown|default|none)$/i.test(value.trim());
const searchTokens = query => query.trim().toLowerCase().split(/\s+/).filter(Boolean);
function matchesFilters(row, tokens, project, index) {
  if (project !== '*' && ((row._limited && !knownWorkspace(row)) || (row.cwd || '') !== project)) return false;
  if (!tokens.length) return true;
  let text = index?.get(row);
  if (text === undefined) {
    text = [sessionTitle(row), row.preview, row.cwd, row.git_branch, ...aliases(row)].filter(Boolean).join(' ').toLowerCase();
    index?.set(row, text);
  }
  return tokens.every(token => text.includes(token));
}
export function mergeRows(rich, extra = [], live = [], extraRich = false, archives = []) {
  return overlayLive(mergeStored(rich, extra, extraRich, archives), live);
}
// The stored half of the merge: ordered history rows and every alias they cover. Runtime polls change far more often than history, so the
// sidebar keeps this result while overlayLive applies each new runtime snapshot to it.
export function mergeStored(rich, extra = [], extraRich = false, archives = []) {
  const rows = new Map(), aliasIndex = new Map(), order = new Map();
  let sequence = 0;
  // Archive feed wins over stale active pages, and remains rich/project-filterable.
  for (const [list, limited] of [[extra, !extraRich], [rich, false], [archives, false]]) for (const row of list) {
    const key = durableId(row);
    if (!key || !visibleSource(row)) continue;
    const incoming = aliases(row);
    let previousKey = rows.has(key) ? key : undefined;
    if (previousKey === undefined) {
      // Index aliases once; retain the original first-insertion match when an
      // unusual overlapping lineage refers to more than one existing card.
      for (const alias of incoming) for (const candidate of aliasIndex.get(alias) || []) {
        if (previousKey === undefined || order.get(candidate) < order.get(previousKey)) previousKey = candidate;
      }
    }
    const previous = rows.get(previousKey), previousAliases = previous ? aliases(previous) : [];
    for (const alias of previousAliases) {
      const owners = aliasIndex.get(alias);
      owners.delete(previousKey);
      if (!owners.size) aliasIndex.delete(alias);
    }
    if (previousKey && previousKey !== key) { rows.delete(previousKey); order.delete(previousKey); }
    const lineage = [...new Set([...previousAliases, ...incoming])];
    if (!rows.has(key)) order.set(key, sequence++);
    rows.set(key, { ...previous, ...row, _limited: limited, _lineage_ids: lineage });
    for (const alias of lineage) {
      if (!aliasIndex.has(alias)) aliasIndex.set(alias, new Set());
      aliasIndex.get(alias).add(key);
    }
  }
  const stored = [...rows.values()];
  return { rows: stored, known: new Set(stored.flatMap(aliases)) };
}
// The live half: runtimes lend stored rows what they lack and add live-only rows, without changing the stored result they read. A stored
// row's key is one of its own aliases, so a live-only row never replaces one and always comes after them.
export function overlayLive({ rows, known }, live = []) {
  const byStoredId = new Map(), liveOnly = [], added = new Set();
  for (const item of live) {
    if (!visibleSource(item) || !item.session_key) continue;
    // Ambiguous runtimes cannot lend one another workspace/provider metadata.
    byStoredId.set(item.session_key, byStoredId.has(item.session_key) ? null : item);
    if (known.has(item.session_key) || added.has(item.session_key)) continue;
    liveOnly.push({ ...item, id: item.session_key, _limited: !knownWorkspace(item), _liveOnly: true }); added.add(item.session_key);
  }
  return (liveOnly.length ? [...rows, ...liveOnly] : rows).map(row => {
    const runtime = byStoredId.get(row.resolved_id || row.id);
    if (!runtime) return row;
    // Unknown runtime evidence must not erase stored facts. Workspace is one
    // projection: an explicit Home object proves detachment; null alone does not.
    const fields = {};
    if (isEmptySession(row, [runtime]) && knownWorkspace(runtime) && runtime.project) Object.assign(fields, { cwd: runtime.cwd ?? null, project: runtime.project });
    // The first persisted prompt makes the card nonempty before usage records its provider.
    if (!knownProvider(row.provider) && knownProvider(runtime.provider)) fields.provider = runtime.provider;
    return { ...row, ...fields };
  });
}
function projectFromRows(rows, cwd) {
  const inProject = row => !row._limited && (typeof row.cwd === 'string' ? row.cwd : row.project?.is_home ? '' : null) === cwd;
  const row = rows.find(row => inProject(row) && row.project?.name) || rows.find(inProject);
  return row ? { ...row.project, cwd, nativeName: !!row.project?.name, name: row.project?.name || cwd || 'No project' } : { name: cwd || 'No project' };
}
export function buildSections(rows, metadata, live, { now = Date.now() / 1000, runtimeKnown = true, runtimeStale = false, query = '', project = '*', draftIds = null } = {}) {
  const result = Object.fromEntries(SECTIONS.map(section => [section, []]));
  const tokens = searchTokens(query);
  const runtimeIndex = new Map();
  for (let index = 0; index < live.length; index++) {
    for (const id of new Set([live[index].session_key, live[index].id])) {
      if (!runtimeIndex.has(id)) runtimeIndex.set(id, []);
      runtimeIndex.get(id).push(index);
    }
  }
  for (const row of rows) {
    if (!visibleSource(row)) continue;
    const meta = metadata.sessions[durableId(row)] || DEFAULT_META;
    const ids = aliases(row);
    // Preserve snapshot order and repeated entries, but do not rescan every runtime per card.
    const positions = new Set();
    for (const id of ids) for (const index of runtimeIndex.get(id) || EMPTY_ROWS) positions.add(index);
    const matches = [...positions].sort((a, b) => a - b).map(index => live[index]);
    // Waiting wins over every metadata shelf and working signal, across the entire lineage.
    // Native "starting" means the agent is being built. Opening an old session rebuilds it with no turn, which is not work:
    // only a prompt submitted meanwhile (an in-flight turn with its start) makes it Working. A bare "starting" card stays
    // where it was, without a badge, and is not idle, so archive/delete/move stay refused until the build settles.
    const observed = !runtimeKnown ? 'unknown' : matches.some(i => i.status === 'waiting') ? 'waiting'
      : matches.some(i => ownTurn(i) || Number.isInteger(i.running_subagents) && i.running_subagents > 0 || i.awaiting_processes === true) ? 'working'
      : matches.some(i => !['idle', 'working', 'starting', 'waiting'].includes(i.status)) ? 'unknown' : matches.some(i => i.status === 'starting') ? 'starting' : 'idle';
    // After a failed poll the last snapshot still places the card, so one failure does not dump every shelf into Ready,
    // but its status is no longer confirmed: reporting unknown keeps archive/delete/move refused until a poll succeeds.
    const status = runtimeStale ? 'unknown' : observed;
    const woke = Number.isFinite(meta.woke_at) && meta.woke_at > 0 || meta.state === 'snoozed' && meta.wake_at <= now;
    const section = observed === 'waiting' ? 'active'
      : row.archived === true ? observed === 'working' ? 'working' : 'archived'
      : observed === 'unknown' ? 'active'
      : meta.state === 'snoozed' && !woke ? 'snoozed'
      : meta.pinned ? 'pinned'
      : observed === 'working' ? 'working' : 'active';
    const newSession = isEmptySession(row, runtimeKnown ? matches : [], ids);
    // A draft saved on the server, typed here or on another client: it keeps an empty session's card and tints any card.
    const drafted = !!draftIds?.size && ids.some(id => draftIds.has(id));
    if ((tokens.length || project !== '*') && !matchesFilters({ ...row, newSession }, tokens, project)) continue;
    // Runtime last_active is also a resume/reattach clock, not conversation progress.
    const activity = seconds(row.last_active || row.updated_at || row.started_at || row.created_at);
    // The Working badge follows the last snapshot even after a failed poll (status is then unknown, for action safety):
    // a solid ring when the conversation's own turn runs, dashed when only subagents or a background command keep it busy,
    // and the running subagent count. Primitive fields keep card memoization exact.
    const working = observed === 'working';
    result[section].push({ ...row, key: durableId(row), meta, completion: metadata.completions?.[durableId(row)] || null, runStartedAt: workingSince(observed, matches, metadata.runs?.[durableId(row)]), section, status, woke, newSession, drafted,
      activity,
      working, workingMain: working && matches.some(ownTurn), workingSubagents: working ? displayedSubagents(matches) : null,
      workingCompacting: working && matches.some(i => i.compacting === true) });
  }
  for (const section of SECTIONS) result[section].sort((a, b) => {
    if (section === 'active' && (a.status === 'waiting') !== (b.status === 'waiting')) return a.status === 'waiting' ? -1 : 1;
    // Every shelf puts the most recent first: Working by its turn start (shortest elapsed time on top; activity moves on every
    // message, which made cards jump), falling back to activity when the start is unknown; Snoozed by the nearest wake time;
    // the others by last activity (native history has no archive timestamp).
    const delta = section === 'snoozed' ? a.meta.wake_at - b.meta.wake_at
      : section === 'working' ? (b.runStartedAt ?? b.activity) - (a.runStartedAt ?? a.activity) : b.activity - a.activity;
    return delta || a.key.localeCompare(b.key);
  });
  return result;
}
export function snoozeRemaining(wakeAt, now = Date.now() / 1000) {
  const remaining = Math.max(0, wakeAt - now), minutes = Math.max(remaining > 0 ? 1 : 0, Math.round(remaining / 60));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(remaining / 3600);
  return hours < 24 ? `${hours}h` : `${Math.round(remaining / 86400)}d`;
}
export function snoozePreciseRemaining(wakeAt, now = Date.now() / 1000) {
  const minutes = Math.max(0, Math.ceil((wakeAt - now) / 60));
  // Leading zero units are dropped (12h 14min, not 0d 12h 14min); minutes always remain, and inner zeros keep their place.
  const units = [[Math.floor(minutes / 1440), 'd'], [Math.floor(minutes / 60) % 24, 'h'], [minutes % 60, 'min']];
  const first = units.findIndex(([value], index) => value > 0 || index === units.length - 1);
  return `${units.slice(first).map(([value, unit]) => `${value}${unit}`).join(' ')} left`;
}
// The snooze menu's two rows: hours from now, then days at the configured preset time.
export function snoozePresets(now = Date.now(), presetTime = '09:00') {
  const [hour, minute] = (validSnoozeTime(presetTime) ? presetTime : '09:00').split(':').map(Number);
  const labelTime = `${hour}:${String(minute).padStart(2, '0')}`;
  // Calendar arithmetic preserves the configured local time across daylight-saving changes.
  const day = offset => { const date = new Date(now); date.setDate(date.getDate() + offset); date.setHours(hour, minute, 0, 0); return date; };
  const preset = (label, name, offset, span = 1) => { const date = day(offset); return { label, name, span, date, wake_at: Math.floor(date.getTime() / 1000) }; };
  // Monday is the next Monday, never today. On a Sunday it is also +1 day, on a Monday also +1 week: the two choices then merge into one button spanning both columns.
  const mondayOffset = (8 - new Date(now).getDay()) % 7 || 7;
  const days = mondayOffset === 1 ? [preset('+1 day = Monday', 'Tomorrow, Monday', 1, 2), preset('+1 week', 'In 1 week', 7)]
    : mondayOffset === 7 ? [preset('+1 day', 'Tomorrow', 1), preset('Monday = +1 week', 'Monday, in 1 week', 7, 2)]
    : [preset('+1 day', 'Tomorrow', 1), preset('Monday', 'Monday', mondayOffset), preset('+1 week', 'In 1 week', 7)];
  const relative = [1, 2, 4].map(hours => ({ label: `+${hours}h`, name: `In ${hours} hour${hours > 1 ? 's' : ''}`, wake_at: Math.floor(now / 1000) + hours * 3600 }));
  return { labelTime, relative, days };
}
export function parseLocalWake(value, now = Date.now()) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) throw new Error('Choose a local date and time.');
  const date = new Date(value), wake = date.getTime();
  const [year, month, day, hour, minute] = value.split(/[-T:]/).map(Number);
  if (!Number.isFinite(wake) || date.getFullYear() !== year || date.getMonth() + 1 !== month || date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute) throw new Error('That local time does not exist.');
  if (wake <= now) throw new Error('Choose a future time.');
  return Math.floor(wake / 1000);
}
export function verifyAction(state, id, payload) {
  const item = state.sessions[id];
  const expected = payload.action === 'ack_done' ? !!state.completions && state.completions[id]?.done_token !== payload.done_token
    : payload.action === 'ack_wake' ? item?.woke_at !== payload.woke_at : payload.action === 'settle' ? item?.state === 'settled'
    : payload.action === 'restore' ? item?.state === 'active'
    : payload.action === 'snooze' ? item?.state === 'snoozed' && item?.wake_at === payload.wake_at
    : payload.action === 'pin' ? item?.pinned === true : item?.pinned === false;
  if (!expected) throw new Error('The server did not confirm this change. Refresh and retry.');
  return state;
}
// A read overlapping a plugin write is discarded so it cannot publish pre-write data. That is not a failure:
// the query retries after the writer exits instead of entering an error state.
class SupersededRead extends Error {}
// The single writer rejects overlapping writes; background work treats this as a transient state to retry, not a failure to report.
class WriterBusy extends Error {}
const retrySuperseded = (failures, error) => error instanceof SupersededRead && failures < 6;
const retrySupersededDelay = failures => Math.min(250 * 2 ** failures, 4000);
// A single metadata writer per plugin instance. Every await is fenced by activation epoch.
// Read generations + React Query cancellation prevent an old poll overwriting a write.
export function createController(ctx, client = queryClient, env = { capture: captureScope, routes: () => host.profileRoutes(), host }) {
  let disposed = false, writing = false, generation = 0;
  let pendingRoutes = null, archiveHead = null;
  const wakeAcks = new Map(), doneAcks = new Map(), deleteRequests = new Map(), draftStates = new Map();
  // Per source and profile, kept in plugin storage across restarts: the sync cursor, the drafts as last received (deleted ones as markers,
  // each with the fingerprint of the text this client's composer last matched), and local changes not yet acknowledged, so text typed
  // before Desktop prunes it or closes survives until the next sync.
  function draftState(scope) {
    const key = `drafts:${scope.connectionId ?? 'local'}:${scope.profile}`;
    if (draftStates.has(key)) return draftStates.get(key);
    let stored;
    try { stored = ctx.storage.get(key, null); } catch (_) { stored = null; }
    const entries = value => Object.entries(value && typeof value === 'object' ? value : {});
    const optional = (value, type) => value == null || typeof value === type;
    // Each record is checked whole and dropped alone when invalid, so one damaged entry cannot break the view or take the others with it.
    const validKnown = entry => entry && (entry.text === null || typeof entry.text === 'string') && optional(entry.cwd, 'string') && Number.isFinite(entry.edited_at) &&
      optional(entry.seen, 'string') && optional(entry.project, 'object') && !Array.isArray(entry.project);
    const validPending = change => change && typeof change.text === 'string' && Number.isFinite(change.edited_at) && optional(change.cwd, 'string') &&
      (change.discarded === undefined || typeof change.discarded === 'string');
    // settled: the focused session once its composer has been reconciled; until then it is being entered, and an empty composer there is
    // a copy not restored yet, never a deletion. unsaved / unshown: changed since last stored / since the cards last got the view; every change of
    // cursor, known or pending sets unsaved, which only a successful write clears, so a quiet sync writes nothing and a failed write is retried.
    // reads: counts the reads of the focused composer, so that only the latest one applies.
    // deleted: sessions whose deletion was verified here, kept for the controller's life so that nothing begun before the deletion (a sync answer, even one the companion handled afterwards, a composer read, the leave hook) can bring their draft back; the accepted cost is that a draft another client writes for one of them afterwards is not shown here, though it stays on the companion and on that client.
    const state = { key, running: null, settled: null, unsaved: false, unshown: false, reads: 0, deleted: new Set(),
      cursor: Number.isSafeInteger(stored?.cursor) && stored.cursor >= 0 ? stored.cursor : 0,
      known: new Map(entries(stored?.known).filter(([, entry]) => validKnown(entry))),
      pending: new Map(entries(stored?.pending).filter(([, change]) => validPending(change))) };
    draftStates.set(key, state);
    return state;
  }
  function saveDraftState(state) {
    // A marker's edit time is when its draft was deleted; Map order is only when its session was first seen.
    if (state.known.size > DRAFT_STATE_LIMIT) {
      const markers = [...state.known].filter(([, entry]) => entry.text === null).sort((a, b) => a[1].edited_at - b[1].edited_at);
      for (const [id] of markers.slice(0, state.known.size - DRAFT_STATE_LIMIT)) { state.known.delete(id); state.unsaved = true; }
    }
    try {
      ctx.storage.set(state.key, { cursor: state.cursor, known: Object.fromEntries(state.known), pending: Object.fromEntries(state.pending) });
      state.unsaved = false;
    } catch (_) { /* Sync still works for this run. */ }
  }
  // What the cards need: every session with a nonblank draft, local changes first. No text, so the query cache never holds composer contents.
  function draftView(state) {
    const view = [];
    for (const id of new Set([...state.known.keys(), ...state.pending.keys()])) {
      const known = state.known.get(id), pending = state.pending.get(id);
      if (pending ? pending.text : known?.text) view.push({ session_id: id, cwd: pending?.cwd ?? known?.cwd ?? null, project: known?.project ?? null, edited_at: pending?.edited_at ?? known.edited_at });
    }
    return view;
  }
  function publishDrafts(scope, state) {
    saveDraftState(state);
    state.unshown = false;
    if (!disposed && sameScope(scope, env.capture())) client.setQueryData(draftSyncKey(scope), draftView(state));
  }
  // Cards' own draft markers, which only the focused card polls: rereads their composers once a draft was deleted or changed elsewhere.
  const refreshCardDrafts = scope => refresh(scope, { queryKey: ['hermes-t3sidebar-drafts', scope.connectionId, scope.profile, scope.epoch] });
  const draftKeyFor = (state, target) => target.ids?.find(id => state.known.has(id) || state.pending.has(id)) ?? target.key;
  /* Compares one composer with the draft state. The most recent edit wins:
     - a composer unchanged since it last matched the draft, while the draft changed (or was deleted) elsewhere since, takes the newer text;
     - entering a session whose composer is empty under an existing draft: Desktop's dead-session prune erased the local copy of a session
       without stored history, so the draft is put back (as it is into a composer that never held this draft);
     - any other difference is a local edit, kept as pending and sent with the next sync (blank text deletes the draft).
     Only a mounted composer is written. False means retry once it is: a failed write, or, when entering, a composer not mounted yet. */
  async function reconcileDraft(scope, state, target, { mounted = () => false, entering = false, current = () => true, left = false } = {}) {
    const raw = await readComposer(scope, target.address, left);
    // A newer read has started since: it sees at least as recent a composer, and acts on it.
    if (!current()) return true;
    if (raw === null) return !entering;
    const key = draftKeyFor(state, target), local = raw.trim() ? raw : '', localHash = draftHash(local);
    if (state.deleted.has(key)) return true;
    const known = state.known.get(key), pending = state.pending.get(key);
    if (local === (pending ? pending.text : known?.text ?? '')) {
      if (known && !pending && known.seen !== localHash) { known.seen = localHash; state.unsaved = true; }
      // Typed before its session was listed: the folder is known now.
      if (pending && !pending.cwd && target.cwd) { pending.cwd = target.cwd; state.unsaved = state.unshown = true; }
      return true;
    }
    // A composer without a fingerprint never matched any version of this draft: still empty, it last matched its absence.
    if (!pending && known && (known.seen === localHash || known.seen == null && !local || entering && known.text !== null && (!local || known.seen == null))) {
      if (!mounted()) return true;
      if (!(await writeComposer(scope, target.address, known.text ?? ''))) return false;
      known.seen = draftHash(known.text ?? '');
      state.unsaved = true;
      return true;
    }
    // The same prune can erase text not synced yet; a pending deletion has no text to put back.
    if (entering && !local && pending?.text) return !mounted() || writeComposer(scope, target.address, pending.text);
    // A copy of a draft discarded here whose deletion is not synced yet, as when its clear failed: cleared like one deleted elsewhere, never an edit.
    if (local && pending?.discarded === localHash) return !mounted() || writeComposer(scope, target.address, '');
    state.pending.set(key, { text: local, cwd: target.cwd ?? pending?.cwd ?? known?.cwd ?? null, edited_at: Date.now() / 1000 });
    state.unsaved = state.unshown = true;
    return true;
  }
  // The focused composer, by whichever reader comes first after a focus change (entry, the local poll or a sync).
  // Focus can move to another session of the same scope while a read is in flight: the reader of the session it left then neither writes that composer nor marks it settled, which would make the session focused now count as entered again, and a clear there as a prune.
  async function reconcileFocused(scope, state, target) {
    if (!ownsFocus(scope)) return false;
    const focused = () => ownsFocus(scope) && target.ids.includes(env.host.state?.focusedStoredSessionId?.get());
    // Reads complete out of order, also across leaving and re-entering one session: a read of a session no longer focused supersedes none.
    const ticket = focused() ? ++state.reads : state.reads, current = () => state.reads === ticket;
    const done = await reconcileDraft(scope, state, target, { mounted: focused, entering: state.settled !== target.key, current });
    if (done && focused() && current()) state.settled = target.key;
    return done;
  }
  // A composer still holding the exact text of a draft deleted since (discarded here, sent or cleared elsewhere), which Desktop keeps until that
  // session is next focused and cleared: it no longer counts as a draft. Any edit after that text does.
  function deletedCopy(state, id, text) {
    const pending = state.pending.get(id), known = state.known.get(id), hash = draftHash(text);
    return pending ? pending.text === '' && pending.discarded === hash : known?.text === null && known.seen === hash;
  }
  // Deletes a draft with the next sync. Composers still holding its text are cleared when next focused, as for a draft sent elsewhere.
  // local: the composer's text when it was read; the copy it still holds, possibly typed since the last poll, is the one to retire.
  function dropDraft(state, id, cwd = null, local = null) {
    const text = local?.trim() && local || state.pending.get(id)?.text || state.known.get(id)?.text;
    if (text) { state.pending.set(id, { text: '', cwd, edited_at: Date.now() / 1000, discarded: draftHash(text) }); state.unsaved = true; }
  }
  // A deleted session's draft goes with it, so no draft-only card brings it back and no pending edit is sent for it again; the companion marks its own row deleted.
  function forgetDrafts(scope, ids) {
    const state = draftState(scope);
    for (const id of ids) {
      state.deleted.add(id);
      if (state.pending.delete(id)) state.unsaved = true;
      const known = state.known.get(id);
      if (known && known.text !== null) { state.known.set(id, { ...known, text: null, edited_at: Date.now() / 1000 }); state.unsaved = true; }
    }
    publishDrafts(scope, state);
  }
  const ownsFocus = scope => ownsScope(env.host.state?.focusedSessionOwner?.get(), scope);
  // Text of one composer, or null when nothing answers for it (an unmounted session falls back to Desktop's local copy until its prune).
  // left: the session focus has just left, whose local copy Desktop wrote from its composer as focus moved, before any prune can erase it; Desktop's getter answers an empty copy with null, which then means empty.
  async function readComposer(scope, address, left = false) {
    const composer = env.host.composer;
    if (typeof composer?.getDraft !== 'function' || !address) return null;
    try { const text = await fenced(scope, () => composer.getDraft(address)); return typeof text === 'string' ? text : left && text === null ? '' : null; }
    catch (_) { check(scope); return null; }
  }
  // Only a mounted composer accepts text; false tells the caller to retry once it is.
  async function writeComposer(scope, address, text) {
    const composer = env.host.composer;
    if (typeof composer?.setDraft !== 'function' || !address) return false;
    try { return await fenced(scope, () => composer.setDraft(address, text)) === true; }
    catch (_) { check(scope); return false; }
  }
  function check(scope) { if (disposed || !sameScope(scope, env.capture())) throw new Error('Source/profile changed; refresh before trying again.'); }
  async function fenced(scope, fn) { check(scope); const result = await fn(); check(scope); return result; }
  async function routeFor(scope) {
    check(scope);
    // profileRoutes refreshes native profile inventory. Share concurrent work,
    // but never retain settled route authority for a later read or user action.
    if (!pendingRoutes || !sameScope(pendingRoutes.scope, scope)) pendingRoutes = { scope: { ...scope }, work: fenced(scope, () => env.routes()) };
    const pending = pendingRoutes;
    try { return currentRoute(scope, await fenced(scope, () => pending.work)); }
    finally { if (pendingRoutes === pending) pendingRoutes = null; }
  }
  // A GET-only read sends its request while the route inventory is still being discovered: its route only validates the answer's profile, and
  // host.profileRoutes() waits for the slowest Desktop connection. Discovery still decides first: its failure wins whatever the request did, and
  // the answer is handed over, as a getter that returns or throws it, only once the route is known.
  // The getter checks the scope as the read takes the answer: an answer that arrived early has passed its fences before discovery ended, and
  // a switch or a disposal can still come between them and the read.
  async function withRoute(scope, request) {
    const discovery = routeFor(scope);
    const answer = handOver(scope, request());
    const route = await discovery;
    return [route, await answer];
  }
  const handOver = (scope, request) => request.then(value => () => { check(scope); return value; }, error => () => { check(scope); throw error; });
  // runtime, stats and projectHome have no read ticket to refuse an answer a write overtook. When a write started after their early GET went
  // out, that answer may predate the write: the GET goes once more, now that the route is known, which is when these reads used to send it.
  async function withRouteGet(scope, path) {
    const sent = generation, get = () => fenced(scope, () => ctx.rest(path));
    const [route, answer] = await withRoute(scope, get);
    return [route, sent === generation ? answer : await handOver(scope, get())];
  }
  // The scope is always the active source and profile, which host.request and a route-less openSession reach directly, as the native Sessions list does. A click must not wait for routeFor: host.profileRoutes() enumerates every registry source and waits for the slowest (Desktop allows each 10 s), which delayed every open and project list by seconds while one source was unreachable. The epoch fence still refuses the work after a source or profile switch.
  const activeRequest = (scope, method, params) => fenced(scope, () => env.host.request(method, params));
  // Without a route, the tree comes from the active backend; an operation that already holds a route reuses it.
  async function projectsFor(scope, route) {
    const params = { preview_limit: 0 };
    const value = await (route === undefined ? activeRequest(scope, 'projects.tree', params) : fenced(scope, () => env.host.requestProfile(route, 'projects.tree', params)));
    if (!Array.isArray(value?.projects)) throw new Error('Invalid native project tree.');
    const home = { id: '__no_project__', name: 'Home', path: null, isNoProject: true };
    const projects = value.projects.filter(p => p.id !== home.id && !p.isNoProject).flatMap(p => {
      const paths = [...new Set([p.path, ...(p.repos || []).map(repo => repo.path)].filter(path => typeof path === 'string' && path))];
      return paths.map(path => ({ id: `${p.id}:${path}`, projectId: p.id, name: p.label || p.name || p.id, path, icon: p.icon || null, color: p.color || null, isNoProject: false,
        sessionCount: Number.isInteger(p.sessionCount) ? p.sessionCount : null }));
    });
    return { projects: [home, ...projects] };
  }
  function qualified(value, scope, route) {
    if (value?.profile !== servedProfile(scope, route) || !Array.isArray(value?.sessions)) throw new Error('Invalid current-profile listing response.');
    return value;
  }
  function readTicket(scope, ticket) {
    check(scope);
    if (writing || ticket !== generation) throw new SupersededRead('Superseded session listing.');
  }
  async function archiveFlag(scope, route, id) {
    const value = await fenced(scope, () => ctx.rest(`/sessions/${encodeURIComponent(id)}/archive`));
    if (value?.profile !== servedProfile(scope, route) || value?.id !== id || typeof value?.archived !== 'boolean') throw new Error('The server did not confirm the exact native archive state. Refresh and retry.');
    return value.archived;
  }
  async function deleteSnapshot(scope, route, id) {
    const value = await fenced(scope, () => ctx.rest(`/sessions/${encodeURIComponent(id)}/snapshot`));
    if (value?.profile !== servedProfile(scope, route) || value?.session_id !== id || typeof value.exists !== 'boolean' ||
      !Number.isInteger(value.runtime_revision) || value.runtime_revision < 0 ||
      (value.exists ? !Number.isInteger(value.runtime_generation) || value.runtime_generation < 0 : value.runtime_revision !== 0 || value.runtime_generation !== null)) {
      throw new Error('The server did not confirm the exact session deletion snapshot.');
    }
    return value;
  }
  function refresh(scope, filters) {
    if (disposed || !sameScope(scope, env.capture())) return;
    // Exact readback confirms an action; full-list refresh is background work.
    // Query errors must not replace the write result or escape unhandled.
    try { void Promise.resolve(client.invalidateQueries(filters)).catch(() => {}); } catch (_) { /* background refresh */ }
  }
  const archiveOrder = value => JSON.stringify([value.has_more, value.sessions.map(row => [durableId(row), row.id])]);
  async function invalidateArchiveTail(scope, offset, ticket) {
    await client.invalidateQueries({ queryKey: [...scopeKey(scope), 'archive-page'], predicate: query => query.queryKey[5] > offset, refetchType: 'none' });
    readTicket(scope, ticket);
  }
  function updateRows(scope, ids, patch, archived) {
    check(scope);
    if (typeof client.getQueriesData !== 'function') return; // Minimal cache adapters may have no loaded lists.
    const matches = row => aliases(row).some(id => ids.has(id)) || ids.has(row.session_key);
    const queries = client.getQueriesData({ queryKey: scopeKey(scope) })
      .filter(([key, data]) => ['sessions', 'expanded', 'archives', 'page', 'archive-page', 'runtime'].includes(key[4]) && Array.isArray(data?.sessions));
    // Transfer only an already-loaded native row, never manufacture a rich row
    // from a runtime or metadata record. Preserve project/history richness.
    let known;
    for (const [key, data] of queries) {
      if (key[4] !== 'runtime') known = data.sessions.find(matches);
      if (known) break;
    }
    for (const [key, data] of queries) {
      const destination = archived === undefined || key[4] === 'runtime' ? null : archived ? 'archives' : 'sessions';
      let sessions = data.sessions.flatMap(row => {
        if (!matches(row)) return [row];
        if (patch === null || destination && key[4] !== destination) return [];
        return [{ ...row, ...patch }];
      });
      if (destination === key[4] && known && !sessions.some(matches)) sessions = [...sessions, { ...known, ...patch }];
      if (sessions.length !== data.sessions.length || sessions.some((row, i) => row !== data.sessions[i])) client.setQueryData(key, { ...data, sessions });
    }
  }
  return {
    dispose() { disposed = true; generation++; pendingRoutes = null; archiveHead = null; deleteRequests.clear(); doneAcks.clear(); }, check,
    async hasDraft(scope, row) {
      check(scope);
      // The public getter is ID-addressed, not route-qualified. Use the same tip as open().
      const composer = env.host.composer, id = row.resolved_id || row.id;
      if (typeof composer?.getDraft !== 'function' || !id) return false;
      const ownerMatches = () => {
        if (!hasAlias(row, env.host.state?.focusedStoredSessionId?.get())) return true;
        const owner = env.host.state?.focusedSessionOwner?.get();
        return ownsScope(owner, scope);
      };
      if (!ownerMatches()) return false;
      try {
        // Reduce at the SDK boundary: no composer text enters QueryCache or plugin storage.
        const present = await fenced(scope, async () => {
          const text = await composer.getDraft(id);
          return typeof text === 'string' && text.trim().length > 0 && !(!hasAlias(row, env.host.state?.focusedStoredSessionId?.get()) && deletedCopy(draftState(scope), id, text));
        });
        return ownerMatches() && present;
      } catch (_) { check(scope); return false; }
    },
    // The start of a session's draft for its action menu, read when the menu opens. It goes to that menu's own state only, never to the query cache.
    async draftPreview(scope, row) {
      check(scope);
      const state = draftState(scope), id = row.resolved_id || row.id;
      // The composer is the newest copy; the synced state answers for a session without one (a draft-only card, another client's draft).
      // The composer getter is ID-addressed, so a focused session owned by another source or profile is not read, as in hasDraft.
      const foreign = hasAlias(row, env.host.state?.focusedStoredSessionId?.get()) && !ownsFocus(scope);
      const local = row._draftOnly || foreign ? null : await readComposer(scope, id);
      check(scope);
      let text = local?.trim() && !deletedCopy(state, id, local) ? local : null;
      for (const alias of text ? [] : aliases(row)) {
        const pending = state.pending.get(alias), stored = pending ? pending.text : state.known.get(alias)?.text;
        if (stored?.trim()) { text = stored; break; }
      }
      return text ? text.replace(/\s+/g, ' ').trim().slice(0, DRAFT_PREVIEW_LENGTH) : null;
    },
    async list(scope) {
      const ticket = generation;
      readTicket(scope, ticket);
      const [route, answer] = await withRoute(scope, () => fenced(scope, () => ctx.rest(`/sessions?offset=0&limit=${HISTORY_PAGE_SIZE}`)));
      try {
        const value = qualified(answer(), scope, route);
        readTicket(scope, ticket); return value;
      } catch (error) {
        readTicket(scope, ticket);
        const value = await fenced(scope, () => env.host.listPersistedSessions(route, { profile: servedProfile(scope, route), limit: HISTORY_PAGE_SIZE }));
        readTicket(scope, ticket);
        return { ...value, capped: true, companionError: error.message };
      }
    },
    async archives(scope, pages = 0) {
      const ticket = generation;
      readTicket(scope, ticket);
      const request = (offset, limit) => fenced(scope, () => ctx.rest(`/archives?offset=${offset}&limit=${limit}`));
      // Only the head page goes out alongside discovery; older pages follow it as before.
      const [route, head] = await withRoute(scope, () => request(0, ARCHIVE_FIRST_PAGE_SIZE)), sessions = [];
      let has_more = true;
      for (let page = 0; page <= pages && has_more; page++) {
        const offset = page ? ARCHIVE_FIRST_PAGE_SIZE + (page - 1) * HISTORY_PAGE_SIZE : 0;
        const limit = page ? HISTORY_PAGE_SIZE : ARCHIVE_FIRST_PAGE_SIZE;
        const pageKey = [...scopeKey(scope), 'archive-page', offset];
        const previous = page ? client.getQueryData?.(pageKey) : null;
        const read = async () => {
          const value = qualified(page ? await request(offset, limit) : head(), scope, route);
          readTicket(scope, ticket);
          if (typeof value.has_more !== 'boolean' || value.sessions.some(row => row.archived !== true)) throw new Error('Invalid native archive listing response.');
          return value;
        };
        // Poll the small head normally. Older pages reconcile on history events, shifted boundaries or a bounded recovery interval, not every head poll.
        const value = page ? await fenced(scope, () => client.fetchQuery({ queryKey: pageKey,
          staleTime: ARCHIVE_TAIL_STALE_MS, gcTime: HISTORY_PAGE_GC_MS, queryFn: read })) : await read();
        readTicket(scope, ticket);
        if (!page || previous !== value) {
          const signature = archiveOrder(value);
          const priorSignature = page ? previous && archiveOrder(previous) : archiveHead && sameScope(archiveHead.scope, scope) && archiveHead.signature;
          // Offset pagination shifts every later boundary after an insertion/removal.
          if (priorSignature !== signature) await invalidateArchiveTail(scope, offset, ticket);
          if (!page) archiveHead = { scope, signature };
        }
        sessions.push(...value.sessions); has_more = value.has_more;
      }
      return { sessions, has_more };
    },
    async runtime(scope) {
      const [route, answer] = await withRouteGet(scope, '/runtime');
      return qualified(answer(), scope, route);
    },
    async expanded(scope, pages) {
      const ticket = generation;
      readTicket(scope, ticket);
      // Not read alongside discovery like the polled reads: an expansion is a user action, and its pages go through React Query, whose shared
      // in-flight fetch and cached error the fences of one call cannot guard.
      const route = await routeFor(scope), sessions = [];
      let has_more = true;
      for (let page = 1; page <= pages && has_more; page++) {
        const offset = page * HISTORY_PAGE_SIZE;
        const value = await fenced(scope, () => client.fetchQuery({ queryKey: [...scopeKey(scope), 'page', offset], staleTime: Infinity, gcTime: HISTORY_PAGE_GC_MS,
          queryFn: async () => { const value = qualified(await fenced(scope, () => ctx.rest(`/sessions?offset=${offset}&limit=${HISTORY_PAGE_SIZE}`)), scope, route); readTicket(scope, ticket); return value; } }));
        readTicket(scope, ticket);
        sessions.push(...value.sessions); has_more = value.has_more;
      }
      return { sessions, has_more };
    },
    async metadata(scope) {
      if (writing) throw new SupersededRead('hermes-t3sidebar is saving a change.');
      const ticket = generation;
      const value = await fenced(scope, () => ctx.rest('/state'));
      if (ticket !== generation) throw new SupersededRead('Superseded metadata read.');
      return validState(value);
    },
    async mutate(scope, id, payload) {
      check(scope);
      if (writing) throw new WriterBusy('Another hermes-t3sidebar change is still saving.');
      writing = true; generation++;
      const key = [...scopeKey(scope), 'metadata'];
      const native = payload.action === 'archive' || payload.action === 'unarchive';
      let confirmed = false;
      try {
        await client.cancelQueries({ queryKey: native ? scopeKey(scope) : key, exact: !native }); check(scope);
        if (native) {
          const route = await routeFor(scope), archived = payload.action === 'archive';
          const before = await archiveFlag(scope, route, id); // Unsupported/missing durable rows cannot be written.
          // Native authenticated HTTP, as the native sidebar archives: Desktop's gateway protocol refuses the session.archive RPC for a session this window has not opened.
          const saved = await fenced(scope, () => ctx.rest(`/sessions/${encodeURIComponent(id)}/archive`, { method: 'POST', body: { archived } }));
          if (saved?.ok !== true || saved.profile !== servedProfile(scope, route) || saved.session_id !== id || saved.archived !== archived) throw new Error('The server did not confirm this native archive change. Refresh and retry.');
          updateRows(scope, new Set([id]), { archived }, archived);
          let state;
          try {
            state = validState(await fenced(scope, () => ctx.rest('/state')));
            const meta = state.sessions[id];
            // Record an explicit Ready restoration even for external archives with no plugin metadata,
            // so the companion's organized-row backfill retains an older unarchived conversation.
            const metadataPayload = !archived && (!meta || meta.state !== 'active') ? { action: 'restore' } : null;
            if (metadataPayload) {
              await fenced(scope, () => ctx.rest(`/sessions/${encodeURIComponent(id)}`, { method: 'POST', body: metadataPayload }));
              state = verifyAction(validState(await fenced(scope, () => ctx.rest('/state'))), id, metadataPayload);
            }
          } catch (error) { check(scope); throw new Error(`Native ${archived ? 'archive' : 'unarchive'} confirmed, but organization restore failed: ${error.message}`); }
          check(scope); client.setQueryData(key, state);
          return { archived, before };
        }
        try { await fenced(scope, () => ctx.rest(`/sessions/${encodeURIComponent(id)}`, { method: 'POST', body: payload })); }
        catch (error) {
          // The companion refuses pinning or snoozing an archived session itself (HTTP 409 native_session_archived); the transport reports it as "409: <body>".
          // Only that exact refusal is translated; any other status, detail or unparsable body keeps its own error.
          const body = /(?:^|error:\s*)409:\s*(\{.*\})\s*$/is.exec(String(error?.message ?? error))?.[1];
          let detail;
          try { detail = body && JSON.parse(body).detail; } catch (_) { /* not the companion's JSON error body */ }
          if (['pin', 'snooze'].includes(payload.action) && detail === 'native_session_archived') throw new Error('Unarchive this session before pinning or snoozing it.');
          throw error;
        }
        const value = verifyAction(validState(await fenced(scope, () => ctx.rest('/state'))), id, payload);
        await client.cancelQueries({ queryKey: key, exact: true }); check(scope);
        client.setQueryData(key, value);
        confirmed = true;
        return value;
      } finally {
        writing = false;
        if (!disposed && sameScope(scope, env.capture())) {
          if (native) client.removeQueries({ predicate: query => sameScope({ connectionId: query.queryKey[1], profile: query.queryKey[2], epoch: query.queryKey[3] }, scope) && query.queryKey[0] === 'hermes-t3sidebar' && query.queryKey[4] === 'page' });
          if (native || !confirmed) refresh(scope, { queryKey: native ? scopeKey(scope) : key, exact: !native });
        }
      }
    },
    async rename(scope, row, input) {
      check(scope);
      const title = input.trim();
      if (!title) throw new Error('Enter a non-empty session title.');
      if (writing) throw new WriterBusy('Another hermes-t3sidebar change is still saving.');
      writing = true; generation++;
      try {
        const route = await routeFor(scope);
        const ids = new Set(aliases(row));
        if (row._liveOnly) throw new Error('This unsaved session has no stored history to rename.');
        // Native authenticated HTTP, as the native sidebar renames: Desktop's gateway protocol refuses the session.title RPC for a session this window has not opened.
        await client.cancelQueries({ queryKey: scopeKey(scope) }); check(scope);
        const saved = await fenced(scope, () => ctx.rest(`/sessions/${encodeURIComponent(row.id)}/title`, { method: 'POST', body: { title } }));
        if (saved?.ok !== true || saved.profile !== servedProfile(scope, route) || saved.session_id !== row.id || typeof saved.title !== 'string' || !saved.title) {
          throw new Error('The server did not confirm this session title. Refresh and retry.');
        }
        updateRows(scope, ids, { title: saved.title });
        return saved.title;
      } finally {
        writing = false;
        if (!disposed && sameScope(scope, env.capture())) {
          client.removeQueries({ queryKey: [...scopeKey(scope), 'page'] });
          refresh(scope, { queryKey: scopeKey(scope) });
        }
      }
    },
    // One call both ways, every DRAFT_SYNC_MS: the focused composer's change and every pending one go up, and the drafts changed since this
    // client's cursor come back. Concurrent callers share the call in flight.
    async syncDrafts(scope, focus) {
      const state = draftState(scope);
      // The state outlives an activation, but a call in flight is fenced to the one that started it.
      if (state.running && sameScope(state.running.scope, scope)) return state.running.work;
      const work = (async () => {
        const target = focus?.();
        if (target) await reconcileFocused(scope, state, target);
        const route = await routeFor(scope);
        // At most one batch per call, the rest in the calls that follow at once; a text the companion would refuse stays pending here without holding up the others.
        const tried = new Set(), sendable = ([id, change]) => !tried.has(id) && draftFits(change.text);
        let received = false, more;
        do {
          const sent = [...state.pending].filter(sendable).slice(0, DRAFT_SYNC_BATCH);
          for (const [id] of sent) tried.add(id);
          const body = { since: state.cursor, sent_at: Date.now() / 1000,
            changes: sent.map(([session_id, change]) => ({ session_id, text: change.text, edited_at: change.edited_at, ...(change.cwd ? { cwd: change.cwd } : {}) })) };
          const value = await fenced(scope, () => ctx.rest('/drafts/sync', { method: 'POST', body }));
          if (value?.profile !== servedProfile(scope, route) || !Number.isSafeInteger(value.cursor) || value.cursor < 0 || typeof value.reset !== 'boolean' ||
            !Array.isArray(value.drafts) || !value.drafts.every(validDraft)) throw new Error('Invalid current-profile drafts response.');
          // The companion returns the current row of every changed session, once: anything else is not an acknowledgment of what was sent.
          const listed = new Set(value.drafts.map(draft => draft.session_id));
          if (listed.size !== value.drafts.length || !sent.every(([id]) => listed.has(id)) || value.drafts.some(draft => draft.seq > value.cursor)) {
            throw new Error('Invalid current-profile drafts response.');
          }
          if (value.reset) {
            for (const [id, entry] of state.known) if (entry.text !== null && !listed.has(id)) { state.known.set(id, { ...entry, text: null }); state.unsaved = true; }
          }
          for (const draft of value.drafts) {
            if (state.deleted.has(draft.session_id)) continue;
            state.known.set(draft.session_id, { text: draft.text, cwd: draft.cwd, project: draft.project ?? null, edited_at: draft.edited_at, seen: state.known.get(draft.session_id)?.seen ?? null });
            state.unsaved = true;
          }
          for (const [id, change] of sent) {
            // The composer held the sent text, so an edit that lost to a newer one is then replaced like any remote change.
            const known = state.known.get(id);
            if (known) known.seen = change.discarded ?? draftHash(change.text);
            if (state.pending.get(id) === change) state.pending.delete(id);
            state.unsaved = true;
          }
          if (state.cursor !== value.cursor) { state.cursor = value.cursor; state.unsaved = true; }
          received ||= value.drafts.length > 0;
          more = [...state.pending].some(sendable);
          if (more) saveDraftState(state);
        } while (more);
        if (target) await reconcileFocused(scope, state, target);
        if (state.unsaved) saveDraftState(state);
        if (received) refreshCardDrafts(scope);
        state.unshown = false;
        return draftView(state);
      })();
      const running = { scope: { ...scope }, work };
      state.running = running;
      try { return await work; } finally { if (state.running === running) state.running = null; }
    },
    localDrafts(scope) { return draftView(draftState(scope)); },
    flushDrafts(scope) { refresh(scope, { queryKey: draftSyncKey(scope) }); },
    // Entering a session: apply a newer or lost draft, retrying while its composer mounts. Leaving one: record its last text, which Desktop's
    // prune may erase before the next sync. Neither makes a request.
    async enterDraft(scope, target) {
      if (!ownsFocus(scope)) return;
      const state = draftState(scope);
      if (state.settled === target.key) state.settled = null;
      for (let attempt = 0; attempt < 20 && state.settled !== target.key && !(await reconcileFocused(scope, state, target)); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      publishDrafts(scope, state);
    },
    // The focused composer between syncs: records a change so its card, and the edit time sent with the next sync, follow it within DRAFT_FOCUS_MS.
    async noteDraft(scope, target) {
      if (!ownsFocus(scope)) return;
      const state = draftState(scope);
      await reconcileFocused(scope, state, target);
      // Pending text is stored as soon as it changes, so closing Desktop keeps it; the cards are only told when what they show changed.
      if (state.unshown) publishDrafts(scope, state);
      else if (state.unsaved) saveDraftState(state);
    },
    async leaveDraft(scope, target) {
      const state = draftState(scope);
      // Only a session entered and reconciled had its composer copied as focus left; a prompt sent and left before the next focused poll leaves that copy empty, and its text must not stay pending as a draft.
      const settled = state.settled === target.key;
      if (settled) state.settled = null;
      await reconcileDraft(scope, state, target, { left: settled });
      publishDrafts(scope, state);
    },
    // A draft whose session has no stored history and no live runtime here reopens in a new session in the same folder, then moves onto it.
    async openDraft(scope, row) {
      const state = draftState(scope), id = aliases(row).find(alias => state.pending.get(alias)?.text ?? state.known.get(alias)?.text);
      const text = id && (state.pending.has(id) ? state.pending.get(id).text : state.known.get(id)?.text);
      if (!text) throw new Error('This draft is no longer saved. Refresh and retry.');
      const cwd = state.pending.get(id)?.cwd ?? state.known.get(id)?.cwd ?? null;
      // The version copied is its text in its folder, where it reopens: a change to either during the handoff is newer content, and stays.
      const source = () => JSON.stringify([state.pending.has(id) ? state.pending.get(id).text : state.known.get(id)?.text, state.pending.get(id)?.cwd ?? state.known.get(id)?.cwd ?? null]);
      const copied = source();
      let created = null;
      // Only the Home branch hands Desktop a route; a folder draft creates its session on the active backend, as a project's new chat does.
      if (cwd) {
        check(scope);
        created = await this.newChat(scope, { id: cwd, path: cwd }, `hermes-t3sidebar:draft:${id}:${draftHash(text)}`);
      } else {
        const route = await routeFor(scope); check(scope);
        // A Home draft: the public SDK opens a fresh chat without a session id, so the text moves into it and leaves the server.
        await fenced(scope, () => env.host.newChat(route));
      }
      const address = created ? created.stored_session_id : 'new';
      let written = false;
      for (let attempt = 0; attempt < 20 && !(written = await writeComposer(scope, address, text)); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
      if (!written) throw new Error('A new session opened, but the draft could not be put into its composer. It stays saved.');
      if (created) { state.pending.set(created.stored_session_id, { text, cwd, edited_at: Date.now() / 1000 }); state.unsaved = true; }
      // Only the version copied leaves: one received or typed during the handoff is newer, and stays.
      if (source() === copied) dropDraft(state, id, cwd);
      publishDrafts(scope, state);
      this.flushDrafts(scope);
    },
    async discardDraft(scope, row) {
      const state = draftState(scope);
      for (const id of aliases(row)) dropDraft(state, id, null, row._draftOnly ? null : await readComposer(scope, id));
      if (!row._draftOnly && ownsFocus(scope) && hasAlias(row, env.host.state?.focusedStoredSessionId?.get())) await writeComposer(scope, row.resolved_id || row.id, '');
      publishDrafts(scope, state);
      refreshCardDrafts(scope);
      this.flushDrafts(scope);
    },
    // The session menu's figures, read only while the menu is open; the response carries the displayed figures and nothing else.
    async stats(scope, row) {
      check(scope);
      const id = durableId(row);
      const [route, answer] = await withRouteGet(scope, `/sessions/${encodeURIComponent(id)}/stats`);
      const value = answer();
      if (value?.profile !== servedProfile(scope, route) || value?.id !== id) throw new Error('The server did not confirm this session\'s statistics.');
      const count = item => Number.isInteger(item) && item >= 0 ? item : null;
      return { tokens: { main: count(value.tokens?.main), subagents: count(value.tokens?.subagents), hermes: count(value.tokens?.hermes) },
        subagents: { count: count(value.subagents?.count), simultaneous: count(value.subagents?.simultaneous) },
        workingSeconds: count(value.working_seconds), messages: count(value.messages), modelCalls: count(value.model_calls), toolCalls: count(value.tool_calls), compressions: count(value.compressions) };
    },
    // The backend's command catalog lists commands actually registered by loaded plugins, not merely installed files.
    async autotitlerAvailable(scope) {
      const route = await routeFor(scope);
      const catalog = await fenced(scope, () => env.host.requestProfile(route, 'commands.catalog', {}));
      // A discovery error means the plugin list is unknown, so the action stays unavailable rather than guessing.
      return !catalog?.plugin_discovery_error && !!catalog?.plugin_commands && Object.hasOwn(catalog.plugin_commands, 'autotitler');
    },
    async autotitlerRename(scope, row) {
      check(scope);
      if (row._liveOnly) throw new Error('This unsaved session has no stored history to title yet.');
      // AutoTitler titles the session it is given; the surfaced tip is the segment whose title the card shows.
      const id = row.resolved_id || row.id;
      try {
        const route = await routeFor(scope);
        // Not a metadata write: holding the writer lock would block list reads for the whole model call.
        const result = await fenced(scope, () => env.host.requestProfile(route, 'command.dispatch', { name: 'autotitler', arg: `rename-now ${id}` }, 120_000));
        const output = result?.type === 'plugin' && typeof result.output === 'string' ? result.output.trim() : '';
        // AutoTitler replies "<first 8 id chars> <action> <title or reason>".
        const [, prefix, outcome, detail = ''] = /^(\S+)\s+(\S+)\s*([\s\S]*)$/.exec(output) || [];
        if (!prefix || !id.startsWith(prefix)) throw new Error(output ? `AutoTitler: ${output}` : 'AutoTitler did not report a result.');
        if (outcome !== 'renamed' && outcome !== 'keep') throw new Error(`AutoTitler ${outcome}${detail ? `: ${detail}` : ''}.`);
        return { outcome, title: detail };
      } finally {
        if (!disposed && sameScope(scope, env.capture())) {
          client.removeQueries({ queryKey: [...scopeKey(scope), 'page'] });
          refresh(scope, { queryKey: scopeKey(scope) });
        }
      }
    },
    async delete(scope, row) {
      check(scope);
      if (writing) throw new WriterBusy('Another hermes-t3sidebar change is still saving.');
      if (row.status !== 'idle') throw new Error('Delete requires confirmed idle status; no agent will be stopped automatically.');
      if (row._liveOnly) throw new Error('This unsaved session has no stored history to delete. Use the native session controls to close it.');
      const id = durableId(row), requestKey = JSON.stringify([...scopeKey(scope), id]);
      writing = true; generation++;
      try {
        const route = await routeFor(scope);
        await client.cancelQueries({ queryKey: scopeKey(scope) }); check(scope);
        let payload = deleteRequests.get(requestKey);
        if (!payload) {
          const before = await deleteSnapshot(scope, route, id);
          if (before.exists) {
            payload = { request_id: globalThis.crypto.randomUUID(), expected_revision: before.runtime_revision,
              expected_generation: before.runtime_generation };
            deleteRequests.set(requestKey, payload);
          }
        }
        let deletedIds = [id];
        if (payload) {
          // Retain the exact request/fences after an ambiguous failure; never repeat
          // an irreversible mutation under a fresh identity merely because it timed out.
          const result = await fenced(scope, () => ctx.rest(`/sessions/${encodeURIComponent(id)}/delete`, { method: 'POST', body: payload }));
          if (result?.ok !== true || result.profile !== servedProfile(scope, route) || result.session_id !== id || result.request_id !== payload.request_id || result.operation !== 'delete' || result.verified_absent !== true ||
            typeof result.already_absent !== 'boolean' || (!result.already_absent && (result.revision !== payload.expected_revision + 1 || result.execution_generation !== payload.expected_generation)) ||
            !Array.isArray(result.deleted_ids) || !result.deleted_ids.includes(id) ||
            !result.deleted_ids.every(item => typeof item === 'string' && item.length > 0) || new Set(result.deleted_ids).size !== result.deleted_ids.length) {
            throw new Error('The server did not confirm this exact session deletion.');
          }
          // Read back in bounded chunks while polls are held off. The reads of a chunk go out together, each with its outcome captured at once so
          // none escapes unhandled; they are then judged in id order, so the first failing id decides the error exactly as when they were read one
          // by one, and that error is thrown as soon as it is known, without waiting for the rest of the chunk. No later chunk goes out after it.
          for (let start = 0; start < result.deleted_ids.length; start += DELETE_VERIFY_CHUNK) {
            const chunk = result.deleted_ids.slice(start, start + DELETE_VERIFY_CHUNK);
            const outcomes = chunk.map(deletedId => deleteSnapshot(scope, route, deletedId).then(value => ({ value }), reason => ({ failed: true, reason })));
            for (const outcome of outcomes) {
              const { failed, reason, value } = await outcome;
              if (failed) throw reason;
              if (value.exists) throw new Error('Deletion was acknowledged, but stored history still exists. Retry to verify.');
            }
          }
          deletedIds = result.deleted_ids;
        }
        check(scope);
        updateRows(scope, new Set(deletedIds), null);
        forgetDrafts(scope, deletedIds);
        const owner = env.host.state?.focusedSessionOwner?.get();
        if (ownsScope(owner, scope) && hasAlias(row, env.host.state?.focusedStoredSessionId?.get())) {
          await fenced(scope, () => env.host.newChat(route));
        }
        deleteRequests.delete(requestKey);
      } finally {
        writing = false;
        if (!disposed && sameScope(scope, env.capture())) {
          client.removeQueries({ queryKey: [...scopeKey(scope), 'page'] });
          refresh(scope, { queryKey: scopeKey(scope) });
        }
      }
    },
    async moveProject(scope, row, project) {
      check(scope);
      if (row.status !== 'idle' || row._liveOnly) throw new Error('Moving requires a stored session with confirmed idle status.');
      if (!project?.path || project.isNoProject) throw new Error('Choose a project folder.');
      if (writing) throw new WriterBusy('Another hermes-t3sidebar change is still saving.');
      writing = true; generation++;
      try {
        // Native workspace.move updates one stored segment, not the whole lineage.
        // Move the same surfaced tip that open() resumes, never an ended root.
        const route = await routeFor(scope), id = row.resolved_id || row.id;
        const choices = await projectsFor(scope, route);
        const target = choices.projects.find(item => item.id === project.id && item.path === project.path && !item.isNoProject);
        if (!target) throw new Error('This project changed or was removed. Refresh and retry.');
        const live = qualified(await fenced(scope, () => ctx.rest('/runtime')), scope, route);
        const ids = new Set(aliases(row));
        if (live.sessions.some(item => (ids.has(item.session_key) || ids.has(item.id)) && (item.status !== 'idle' || item.running_subagents > 0 || item.awaiting_processes === true))) {
          throw new Error('Moving requires confirmed idle status; this session is now busy.');
        }
        await client.cancelQueries({ queryKey: scopeKey(scope) }); check(scope);
        const result = await fenced(scope, () => env.host.requestProfile(route, 'session.workspace.move', { session_key: id, cwd: target.path }));
        const saved = await fenced(scope, () => ctx.rest(`/sessions/${encodeURIComponent(id)}/workspace`));
        if (result?.cwd !== target.path || saved?.profile !== servedProfile(scope, route) || saved?.id !== id || saved.cwd !== target.path || !saved.project) {
          throw new Error('The server did not confirm this exact session workspace move. Refresh and retry.');
        }
        updateRows(scope, new Set(aliases(row)), { cwd: saved.cwd, git_branch: saved.git_branch, git_repo_root: saved.git_repo_root, project: saved.project });
      } finally {
        writing = false;
        if (!disposed && sameScope(scope, env.capture())) {
          client.removeQueries({ queryKey: [...scopeKey(scope), 'page'] });
          refresh(scope, { queryKey: scopeKey(scope) });
        }
      }
    },
    async copyId(scope, row) {
      check(scope);
      const ok = await fenced(scope, () => ctx.os.writeClipboard(durableId(row)));
      if (!ok) throw new Error('Clipboard access is unavailable. The session ID was not copied.');
    },
    async copyProjectPath(scope, project) {
      check(scope);
      if (!project?.cwd || project.is_home) throw new Error('Project path is unavailable.');
      const ok = await fenced(scope, () => ctx.os.writeClipboard(project.cwd));
      if (!ok) throw new Error('Clipboard access is unavailable. The project path was not copied.');
    },
    async updateProject(scope, project, patch) {
      check(scope);
      if (!project?.id || !project.cwd || project.is_home) throw new Error('A named project is required.');
      const fields = Object.keys(patch);
      if (!fields.length || fields.some(key => !['name', 'color', 'icon'].includes(key) || patch[key] !== null && typeof patch[key] !== 'string')) throw new Error('Invalid project change.');
      const expected = { ...patch };
      for (const field of ['color', 'icon']) if (field in expected) expected[field] ||= null;
      if ('name' in patch) {
        if (typeof patch.name !== 'string' || !patch.name.trim()) throw new Error('Enter a non-empty project name.');
        expected.name = patch.name.trim();
      }
      if (writing) throw new WriterBusy('Another hermes-t3sidebar change is still saving.');
      const interrupted = client.getQueryCache().findAll({ queryKey: scopeKey(scope), type: 'active', fetchStatus: 'fetching' }).map(query => query.queryKey);
      writing = true; generation++;
      let dispatched = false, confirmed = false, adopted = false;
      try {
        const route = await routeFor(scope);
        const rpc = (method, params) => fenced(scope, () => env.host.requestProfile(route, method, params));
        await client.cancelQueries({ queryKey: scopeKey(scope) }); check(scope);
        const catalog = await rpc('projects.list', {});
        if (!Array.isArray(catalog?.projects)) throw new Error('Invalid native project catalog.');
        let target = catalog.projects.find(item => item.id === project.id);
        // Re-resolve path-ID adoption on every edit so a retry cannot create a second project record.
        const automatic = project.id === project.cwd;
        if (!target && automatic) target = catalog.projects.find(item => item.folders?.some(folder => folder.path === project.cwd));
        if (target?.archived || target && !target.folders?.some(folder => folder.path === project.cwd) || !target && !automatic) throw new Error('This project changed or was removed. Refresh and retry.');
        const payload = Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, value === null ? '' : value]));
        let id;
        if (target) {
          id = target.id;
          adopted = id !== project.id;
          dispatched = true;
          await rpc('projects.update', { id, ...payload });
        } else {
          adopted = true;
          dispatched = true;
          const created = await rpc('projects.create', { name: project.name, folders: [project.cwd], primary_path: project.cwd,
            icon: project.icon || null, color: project.color || null, use: false, ...expected });
          id = created?.project?.id;
          if (typeof id !== 'string' || !id) throw new Error('Project creation did not return a native identity. Refresh and retry.');
        }
        const saved = (await rpc('projects.get', { id }))?.project;
        if (saved?.id !== id || saved.archived || !saved.folders?.some(folder => folder.path === project.cwd) ||
          fields.some(key => (saved[key] ?? null) !== (expected[key] || null))) throw new Error('The server did not confirm this project change. Refresh and retry.');
        check(scope);
        for (const [key, data] of client.getQueriesData({ queryKey: scopeKey(scope) })) {
          if (['sessions', 'expanded', 'archives', 'page', 'archive-page', 'runtime'].includes(key[4]) && Array.isArray(data?.sessions)) {
            const sessions = data.sessions.map(row => row.project?.id === project.id || row.project?.id === id
              ? { ...row, project: { ...row.project, id, name: saved.name, icon: saved.icon, color: saved.color } } : row);
            if (sessions.some((row, index) => row !== data.sessions[index])) client.setQueryData(key, { ...data, sessions });
          } else if (key[4] === 'projects' && Array.isArray(data?.projects)) {
            const projects = data.projects.map(choice => choice.projectId === project.id || choice.projectId === id
              ? { ...choice, id: `${id}:${choice.path}`, projectId: id, name: saved.name, icon: saved.icon, color: saved.color } : choice);
            if (projects.some((choice, index) => choice !== data.projects[index])) client.setQueryData(key, { ...data, projects });
          }
        }
        confirmed = true;
        return saved;
      } finally {
        writing = false;
        if (!disposed && sameScope(scope, env.capture())) {
          if (dispatched && (!confirmed || adopted)) {
            client.removeQueries({ queryKey: [...scopeKey(scope), 'page'] });
            refresh(scope, { queryKey: scopeKey(scope) });
          } else {
            if (confirmed) refresh(scope, { queryKey: [...scopeKey(scope), 'projects'] });
            // Cancellation must not strand a first expansion with no data or recovery poll; resume only reads already in progress, not settled history.
            for (const queryKey of interrupted) {
              try { void client.refetchQueries({ queryKey, exact: true, type: 'active' }, { cancelRefetch: false }).catch(() => {}); } catch (_) { /* background recovery */ }
            }
          }
        }
      }
    },
    async ackWake(scope, row) {
      const woke_at = row.meta?.woke_at;
      if (!(Number.isFinite(woke_at) && woke_at > 0)) return;
      const key = JSON.stringify([...scopeKey(scope), durableId(row), woke_at]);
      if (wakeAcks.has(key)) return wakeAcks.get(key);
      const work = this.mutate(scope, durableId(row), { action: 'ack_wake', woke_at });
      wakeAcks.set(key, work);
      try { return await work; } finally { wakeAcks.delete(key); }
    },
    async ackDone(scope, row) {
      const done_token = row.completion?.done_token;
      if (!done_token) return;
      const key = JSON.stringify([...scopeKey(scope), durableId(row), done_token]);
      if (doneAcks.has(key)) return doneAcks.get(key);
      const work = this.mutate(scope, durableId(row), { action: 'ack_done', done_token });
      doneAcks.set(key, work);
      try { return await work; } finally { doneAcks.delete(key); }
    },
    async open(scope, row) {
      if (row._draftOnly) return this.openDraft(scope, row);
      try {
        await fenced(scope, () => env.host.openSession(row.resolved_id || row.id, { profile: scope.profile, intent: 'in-place' }));
      } catch (error) {
        // Another client's unsaved session has no stored history to resume here; its draft still reopens in its folder.
        if (row._liveOnly && row.drafted) return this.openDraft(scope, row);
        throw error;
      }
      await this.ackWake(scope, row);
      await this.ackDone(scope, row);
      check(scope); refresh(scope, { queryKey: [...scopeKey(scope), 'sessions'] });
    },
    async projects(scope) {
      // The tree carries no creation time; the catalog has it for created projects. Without the catalog the pickers only lose their New labels.
      const [tree, catalog] = await Promise.all([projectsFor(scope), activeRequest(scope, 'projects.list', {}).catch(() => null)]);
      const created = new Map((Array.isArray(catalog?.projects) ? catalog.projects : []).filter(p => Number.isFinite(p?.created_at)).map(p => [p.id, p.created_at]));
      return { projects: tree.projects.map(choice => created.has(choice.projectId) ? { ...choice, createdAt: created.get(choice.projectId) } : choice) };
    },

    async projectHome(scope) {
      const [route, answer] = await withRouteGet(scope, '/environment');
      const value = answer();
      if (value?.profile !== servedProfile(scope, route) || typeof value.home !== 'string' || !value.home) throw new Error('Current-profile backend home path unavailable.');
      return value.home;
    },

    async newChat(scope, project, idempotencyKey) {
      if (project === undefined) { const route = await routeFor(scope); return fenced(scope, () => env.host.newChat(route)); } // Preserve archive-and-advance fallback.
      if (project.isNoProject || project.id === '__no_project__') throw new Error('Home creation is unavailable: the public Desktop SDK cannot select a detached workspace. No session was created. Use native Home new chat.');
      if (typeof project.path !== 'string' || !project.path || !idempotencyKey) throw new Error('Choose a project folder before creating a session.');
      const create = params => activeRequest(scope, 'session.create', params);
      let created;
      try {
        created = await create({ source: 'desktop', cwd: project.path, cwd_explicit: true, close_on_disconnect: false, idempotency_key: idempotencyKey });
      } catch (error) {
        // The canonical gateway protocol (the Webapp, Hermes 0.23) refuses these two keys in the client before anything is sent, so this retry cannot create a second session; that protocol de-duplicates on request_id instead.
        if (!/does not support explicit session options/.test(String(error?.message ?? error))) throw error;
        created = await create({ source: 'desktop', cwd: project.path, cwd_explicit: true, request_id: idempotencyKey });
      }
      if (!created?.stored_session_id || !created?.session_id) throw new Error('Session creation did not return stored and runtime identities.');
      await fenced(scope, () => env.host.openSession(created.stored_session_id, {
        profile: scope.profile, intent: 'in-place', awaitHydration: true, expectHistory: false
      }));
      const owner = env.host.state.focusedSessionOwner.get();
      if (env.host.state.focusedStoredSessionId.get() !== created.stored_session_id ||
        !ownsScope(owner, scope)) {
        throw new Error('Workspace handoff cancelled: selection changed after session creation. No final workspace update was sent.');
      }
      const info = await activeRequest(scope, 'session.cwd.set', { session_id: created.session_id, cwd: project.path });
      if (info?.cwd !== project.path) throw new Error('The session workspace was not confirmed. Do not send a message until the native workspace is checked.');
      return created;
    }
  };
}

// Cut text fades out over its last 1.5em instead of ending in an ellipsis. Overflow is read in CSS: the element is its own scroll container, and a scroll-driven animation is active only while it has a scroll range, so --sf-cut is 1 when the text is cut and 0 when it fits. Fades are registered lengths so that a state change (the hover reveal) transitions them. Clients without scroll-driven animations keep the ellipsis.
const shortFade = selector => `@property --sf-cut{syntax:'<number>';inherits:false;initial-value:0}@property --sf-fade-start{syntax:'<length>';inherits:false;initial-value:0px}@property --sf-fade-end{syntax:'<length>';inherits:false;initial-value:0px}@keyframes sf-cut{from,to{--sf-cut:1}}
@supports(animation-timeline:scroll()){${selector}{text-overflow:clip;--sf-fade-end:1.5em;mask-image:linear-gradient(to right,transparent,#000 var(--sf-fade-start),#000 calc(100% - var(--sf-cut) * var(--sf-fade-end)),transparent);animation:sf-cut linear both;animation-timeline:scroll(self inline)}}`;
const CSS = `
/* Desktop's --ui-purple (#9e94d5 in both modes) is 2.7:1 on light backgrounds, and --ui-blue (#0053fd in both modes, Midnight included) about 3.3:1 on dark ones. Mixing in the base text darkens them in light mode and lightens them in dark mode; raising OKLCH chroma restores the saturation the mix removes (blue 62% at ×1.6: saturated yet light enough at 12px). */
.sf,.sf-menu{--sf-blue:color-mix(in srgb,var(--ui-blue,#0053fd) 66%,var(--ui-base,var(--ui-text-primary)));--sf-blue:oklch(from color-mix(in oklab,var(--ui-blue,#0053fd) 62%,var(--ui-base,var(--ui-text-primary))) l calc(c * 1.6) h);--sf-purple:color-mix(in srgb,var(--ui-purple,#9e94d5) 70%,var(--ui-base,var(--ui-text-primary)));--sf-purple:oklch(from color-mix(in oklab,var(--ui-purple,#9e94d5) 65%,var(--ui-base,var(--ui-text-primary))) l calc(c * 2) h);--sf-active-fill:color-mix(in srgb,var(--ui-text-primary) 10%,transparent)}
@property --sf-floor-cards{syntax:'<integer>';inherits:false;initial-value:0}
/* Card geometry: --sf-card-content (two text lines), --sf-card-padding and --sf-card-margin (vertical, per side). Defaults are fallbacks rather than declarations, so :root, a theme or any ancestor can set them; the stride used by windowing and shelf minimums derives from them. */
.sf{--sf-card-stride:calc(var(--sf-card-content,40px) + 2 * var(--sf-card-padding,6px) + 2 * var(--sf-card-margin,1px))}
.sf{position:relative;isolation:isolate;display:flex;flex-direction:column;height:100%;min-height:0;min-width:220px;font:12px/1.4 var(--font-sans,inherit);color:var(--ui-text-primary)}
.sf *{box-sizing:border-box}.sf button,.sf input,.sf select{font:inherit}.sf button{cursor:pointer}.sf button:disabled{cursor:default;opacity:.4}
.sf button:focus-visible,.sf input:focus-visible,.sf select:focus-visible{outline:2px solid var(--ui-accent);outline-offset:-2px}
.sf-header{padding:6px 12px;display:flex;align-items:center;gap:5px;height:40px;flex-shrink:0}.sf-icon{display:inline-flex;flex-shrink:0;align-items:center;justify-content:center;width:27px;height:27px;padding:4px;border:0;border-radius:4px;color:var(--ui-text-tertiary);background:transparent}
/* Toolbar and footer icons share one prominence: the tertiary tone at full opacity, a 16px box and a 1.33px line (Tabler stroke 2 at 16px). Desktop's Button otherwise shrinks unsized icons to 12px (a 0.8px line at stroke 1.6) while Usage drew 16px in the darker secondary tone, so controls of equal rank read at different strengths. */
.sf-header .sf-icon>svg,.sf-search>svg{width:16px;height:16px;stroke-width:2}
.sf-icon:hover,.sf-icon[aria-expanded=true],.sf-row:hover,.sf-row:focus-within,.sf-row[data-menu-open=true],.sf-section-toggle:hover{background:var(--chrome-action-hover,var(--ui-bg-quaternary));color:var(--ui-text-primary)}
/* A search query or project filter narrowing the list keeps the picker's selected-row fill while unfocused, the same on both, so a narrowed list shows at a glance. Search focus keeps its own fill and accent ring. */
.sf-search[data-active=true]:not(:focus-within),.sf-header .sf-icon[data-filtered=true]{background:var(--sf-active-fill);color:var(--ui-text-primary)}.sf-header .sf-icon[data-filtered=true]:hover,.sf-header .sf-icon[data-filtered=true][aria-expanded=true]{background:color-mix(in srgb,var(--ui-text-primary) 15%,transparent)}
.sf-search{display:flex;align-items:center;gap:8px;flex:1;min-width:0;height:27px;margin-left:-6px;padding:0 6px;border-radius:4px;color:var(--ui-text-tertiary)}.sf-search:focus-within{background:var(--chrome-action-hover,var(--ui-bg-quaternary));color:var(--ui-text-primary);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ui-accent) 70%,transparent)}.sf .sf-search input:focus-visible{outline:none}.sf-search svg{flex-shrink:0}
.sf-search input{width:100%;min-width:0;padding:0;border:0;background:transparent;color:var(--ui-text-primary);outline:none}
.sf-search input::-webkit-search-cancel-button{-webkit-appearance:none}.sf-search .sf-clear{width:20px;height:20px;padding:2px;visibility:visible;opacity:1}
.sf-header input{font-size:14px}.sf-menu select{max-width:260px;background:var(--ui-bg-quaternary);color:var(--ui-text-primary);border:1px solid var(--ui-stroke-secondary)}
.sf-scroll{overflow:hidden;flex:1;min-height:0;display:flex;flex-direction:column;padding:0 6px;gap:1px}
.sf{interpolate-size:allow-keywords}.sf-shelves{display:flex;flex-direction:column;flex:1;min-height:0;gap:1px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--ui-text-primary) 28%,transparent) transparent}.sf-shelves>.sf-section{flex:1 1 0;transition:flex-grow .22s ease,min-height .22s ease,max-height .22s ease}.sf-shelves>.sf-section[data-section=active]{min-height:max(calc(min(var(--sf-count),1) * var(--sf-card-stride)),min(40%,calc(var(--sf-count) * var(--sf-card-stride)),calc(100% - 93px - var(--sf-floor-cards,0) * var(--sf-card-stride))));max-height:max-content;margin-bottom:auto}.sf-shelves>.sf-section:is([data-section=working],[data-section=snoozed],[data-section=archived]){min-height:max(calc(30px + min(var(--sf-count),1) * var(--sf-card-stride)),min(calc(30px + min(var(--sf-count),2) * var(--sf-card-stride)),calc(20% - 1px)));max-height:max-content}.sf-shelves>.sf-section[data-section=archived]{max-height:40%;max-height:calc-size(max-content,min(size,40%))}.sf-shelves>.sf-section[data-closed=true]{flex-grow:0;min-height:30px;max-height:30px}
/* Shelves are a flex column: every section starts from zero and takes an equal share (flex-grow), bounded by its min/max heights, so constrained sections end up the same height. The 20% minima give up 1px each for the gaps, so 40% + 3 × 20% fits exactly. Ready takes up to 40% first (its minimum) and absorbs unused space below its cards (auto margin) so headings stay at the bottom. Working and Snoozed keep up to two cards (20% in short panes) and can grow to all their cards; Archived stops at 40%. No shelf holding a card ever drops below its header and one whole card, whatever the share: a title is never cut to its metadata line. Ready's 40% gives way first to the other shelves' floors (three 30px headings, their gaps and one card per open populated shelf, counted in --sf-floor-cards); only when the floors alone exceed a short pane does the shelves area scroll as a whole instead of clipping the lowest shelves. Folding transitions flex-grow plus min/max-height (interpolate-size makes max-content animatable), so the edge moves from the first frame whether the section is squeezed or fits its cards. */
.sf-section{display:flex;flex-direction:column;min-height:0;overflow:hidden}/* Pinned sessions are meant to stay in sight: the group keeps its natural height and Ready shrinks first. Oversized groups scroll past 60% of the list or what leaves 450px for Ready and the shelves; short sidebars fall back to 18% so every shelf keeps a body. */.sf-section[data-section=pinned]{flex:none;max-height:max(18%,min(60%,calc(100% - 450px)))}
/* Pinned cards form one outlined group marked by a single pin on its top border, rather than a pin per card. The outline runs exactly along the cards' backgrounds (inside their transparent margin border, with the same inner corner radii) and under them: cards keep Ready's width, and a hovered or selected card covers its part of the outline, including the gap the outline's mask leaves behind the pin, so the pin needs no background colour of its own. */
.sf-section[data-section=pinned][data-populated=true]{position:relative;isolation:isolate;padding-top:calc(7px - var(--sf-card-margin,1px))}
.sf-section[data-section=pinned][data-populated=true]::before{content:'';position:absolute;z-index:-1;inset:7px 0 var(--sf-card-margin,1px);border:1px solid var(--ui-stroke-secondary);border-radius:6px/calc(6px - var(--sf-card-margin,1px));pointer-events:none;-webkit-mask:linear-gradient(#000 0 0) 10px 0/19px 1px no-repeat,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask:linear-gradient(#000 0 0) 10px 0/19px 1px no-repeat,linear-gradient(#000 0 0);mask-composite:exclude}
/* Centred on the outline's top line; above the first card, whose hover background would otherwise cover the pin's lower half. */
.sf-pinned-mark{position:absolute;z-index:1;left:10px;top:1px;display:flex;justify-content:center;width:19px;height:13px;color:var(--ui-accent)}.sf-pinned-mark svg{width:13px;height:13px;stroke-width:2}
/* One-line pinned cards: the project name and provider go and the title sits between the project icon and the metadata. The content variable becomes one 19px text line, so the row height and the stride lists read from it agree. */
.sf-scroll[data-pinned-lines="1"]>.sf-section[data-section=pinned]{--sf-card-content:19px;--sf-card-stride:calc(var(--sf-card-content) + 2 * var(--sf-card-padding,6px) + 2 * var(--sf-card-margin,1px))}
.sf-scroll[data-pinned-lines="1"]>.sf-section[data-section=pinned] .sf-open{flex-direction:row;align-items:center;justify-content:flex-start;gap:8px}
.sf-scroll[data-pinned-lines="1"]>.sf-section[data-section=pinned] .sf-card-meta{display:contents}
.sf-scroll[data-pinned-lines="1"]>.sf-section[data-section=pinned] .sf-project{flex:none}
.sf-scroll[data-pinned-lines="1"]>.sf-section[data-section=pinned] :is(.sf-project-name,.sf-provider){display:none}
.sf-scroll[data-pinned-lines="1"]>.sf-section[data-section=pinned] .sf-row-title{order:1;flex:1;min-width:0;width:auto}
.sf-scroll[data-pinned-lines="1"]>.sf-section[data-section=pinned] .sf-wait{order:2}
.sf-scroll[data-pinned-lines="1"]>.sf-section[data-section=pinned] .sf-token{order:3}
.sf-scroll[data-pinned-lines="1"]>.sf-section[data-section=pinned] .sf-time{order:4}
.sf-scroll[data-pinned-lines="1"]>.sf-section[data-section=pinned] .sf-draft-mark{order:5}
/* Centred in the single-line row, as the inset aligns it with the metadata line of a two-line card. */
.sf-scroll[data-pinned-lines="1"]>.sf-section[data-section=pinned] .sf-hover{--sf-hover-inset:calc((var(--sf-card-stride) - 2 * var(--sf-card-margin,1px) - 19px) / 2)}
/* Pinned cancels the list's 1px gap: the populated group then sits 2px above Ready's first card background, the gap between any two cards, and an empty Pinned stays mounted (zero height) so its last card can animate out. */
.sf-section[data-section=pinned]{margin-bottom:-1px}
.sf-section-body{overflow:auto;overscroll-behavior:contain;min-height:0;flex:1 1 auto;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--ui-text-primary) 28%,transparent) transparent}
/* Fade the bottom edge only while more content lies below, so lists never run hard into the next heading. */
.sf-section-body[data-more-below=true]{mask-image:linear-gradient(to bottom,#000 calc(100% - 18px),transparent)}.sf-section-toggle{display:flex;flex-shrink:0;align-items:center;gap:5px;width:100%;height:30px;min-height:30px;padding:9px 6px 3px;border:0;background:transparent;color:var(--ui-text-secondary);font-size:11px;text-align:left}.sf-section-label{font-weight:500;color:var(--ui-accent)}.sf-section[data-populated=false]>.sf-section-toggle .sf-section-label{color:var(--ui-text-tertiary)}.sf-count{color:var(--ui-text-tertiary);font-variant-numeric:tabular-nums}.sf-section-label,.sf-count,.sf-section-chevron{flex-shrink:0}.sf-section-line{flex:1;min-width:0;height:1px;background:var(--ui-stroke-secondary)}.sf-section-chevron{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px}
/* The margin is a transparent border clipping each card's background: adjacent hovered/selected/draft cards stay visually separate while the stride stays exact. */
.sf-row{position:relative;height:var(--sf-card-stride);flex-shrink:0;padding:0 10px;border-block:var(--sf-card-margin,1px) solid transparent;border-radius:6px}.sf .sf-row{background-clip:padding-box!important}/* the hover/selected/draft background shorthands would reset it */.sf-row[data-current=true]{background:var(--ui-bg-quaternary);box-shadow:inset 2px 0 var(--ui-accent)}
/* Drafts take Desktop's yellow, through its variable so a theme that sets it is followed: orange belongs to Input, which can show on the same card. */
.sf-row[data-has-draft=true][data-current=false]{background:color-mix(in srgb,var(--ui-yellow,#c08532) 10%,transparent)}
.sf-row[data-has-draft=true][data-current=false]:hover,.sf-row[data-has-draft=true][data-current=false]:focus-within{background:color-mix(in srgb,var(--ui-yellow,#c08532) 14%,transparent)}
/* Keyboard focus rings the card rather than its inner button. An inset shadow is clipped to the padding box, so it follows the visible rounded background inside the transparent margin border and replaces the selected card's accent bar while focused; the button's own rectangular outline goes. */
.sf .sf-row>.sf-open:focus-visible{outline:none}.sf-row:has(>.sf-open:focus-visible){box-shadow:inset 0 0 0 2px var(--ui-accent)}
/* The draft tint is colour-only; a pencil in the same yellow names it, inline on the project line so the card keeps its height and the title its left edge. */
.sf-draft-mark{display:inline-flex;flex-shrink:0;color:var(--ui-yellow,#c08532)}.sf-draft-mark svg{width:13px;height:13px}
/* Metadata motion (useMetaMotion): animated items keep their content on their right edge, so a width narrower than the content during a slide spills to the left, never past the card's right edge where a scroll container would grow. A rolling number's own text turns transparent under the overlay drawing the roll; the leaving characters and the time slot's previous content are laid over the slot's right edge. */
.sf-draft-mark,.sf-time,.sf-row [data-roll]{justify-content:flex-end}.sf-time,.sf-row [data-roll]{position:relative}.sf-row [data-roll]{display:inline-flex}
.sf-row [data-rolling]{-webkit-text-fill-color:transparent}
/* Transform animations (the rolling characters, the Limits disclosure chevron) run on the compositor, which cannot tell where the moving part will be: Chromium lifts everything painted after it that might overlap into a separate transparent layer while it moves, so that content loses its subpixel text and icon rendering. Beside a ticking Working time the cards below flickered once a second. These parts are positioned with a z-index so they paint last and leave nothing to lift; the plugin roots isolate those z-indexes, so they never rise above Desktop's menus and tooltips. */
.sf-roll-fx{position:absolute;z-index:1;top:0;right:0;display:flex;white-space:pre;pointer-events:none;-webkit-text-fill-color:currentColor}.sf-roll-keep,.sf-roll-in,.sf-roll-out,.sf-roll-hold{display:inline-block;white-space:pre}
.sf-roll-was{position:absolute;top:0;right:0;display:flex}.sf-roll-hold{visibility:hidden}
.sf-time>.sf-meta-ghost{position:absolute;top:0;right:0;bottom:0;display:inline-flex;align-items:center}.sf-time>.sf-meta-ghost.sf-age{color:var(--ui-text-secondary)}
/* Recede only the neutral title so status labels, colored icons and metadata stay readable. */
.sf-row[data-dimmed=true]:not([data-unread=true]) .sf-row-title{color:var(--ui-text-secondary)}.sf-row[data-dimmed=true]:hover .sf-row-title,.sf-row[data-dimmed=true]:focus-within .sf-row-title,.sf-row[data-dimmed=true][data-menu-open=true] .sf-row-title{color:var(--ui-text-primary)}
/* Native semantic blue is independent of the user's configurable accent. */
.sf-row[data-working=true] .sf-time{color:var(--sf-blue)}
.sf-open{display:flex;flex-direction:column;justify-content:center;gap:1px;width:100%;height:100%;min-width:0;padding:var(--sf-card-padding,6px) 0;border:0;background:transparent;text-align:left;color:inherit}.sf-card-meta{display:flex;align-items:center;gap:8px;width:100%;min-width:0;font-size:12px;color:var(--ui-text-tertiary);height:19px}.sf-project{display:flex;align-items:center;gap:7px;flex:1;min-width:0}.sf-project-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sf-project-icon{display:inline-flex;align-items:center;justify-content:center;width:19px;height:19px;border-radius:4px;background:transparent;flex-shrink:0}.sf-project-icon svg{width:13px;height:13px}/* Quieter than the other metadata. The filled provider logo covers about 2.3x more of its box than digits do, so at equal colour it reads heavier; 0.7 opacity (about the square root of that ratio) evens them out. */
.sf-row .sf-token,.sf-row .sf-provider{color:color-mix(in srgb,var(--ui-base,var(--ui-text-primary)) 30%,transparent)}.sf-row .sf-provider{opacity:.7}
.sf-provider{display:flex;width:14px;height:14px;flex-shrink:0}.sf-provider svg{width:14px;height:14px}.sf-token,.sf-time{flex-shrink:0;white-space:nowrap;font-variant-numeric:tabular-nums}.sf-time{display:inline-flex;align-items:center}.sf-row-title{display:block;width:100%;font-size:14px;line-height:19px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sf-wait{color:var(--ui-accent);flex-shrink:0;display:inline-flex}.sf-pin{display:inline-flex;flex-shrink:0}/* The actions take the metadata line's 19px box, as T3 Code keeps them on its first line, clear of the title even with the 1px line gap. The line starts after the card padding and half the content box's slack around the two 19px lines and their gap; the strip sits as far from the card's right edge as from its top. */
.sf-hover{position:absolute;--sf-hover-inset:calc(var(--sf-card-padding,6px) + (var(--sf-card-content,40px) - 39px) / 2);right:var(--sf-hover-inset);top:var(--sf-hover-inset);height:19px;display:flex;visibility:hidden;align-items:center;gap:2px;background:var(--ui-bg-elevated,var(--ui-bg-quaternary));border-radius:4px}.sf-hover .sf-icon{width:22px;height:19px}.sf-hover .sf-archive{width:auto;gap:4px;white-space:nowrap}.sf-row:hover .sf-hover{visibility:visible}/* The SDK Button's transition-all would keep hidden actions visible for its 100ms: swap instantly. */.sf-hover .sf-icon{transition:none}/* Desktop's buttons draw both hover icons in 12px boxes, where the round alarm (about 9px of ink) reads smaller than the square Archive mark (about 10px). A 15px box with a 1.6 stroke keeps its 1px line and gives about 10.7px of round ink, optically level with Archive. */.sf-hover .sf-icon svg[data-icon^=Alarm]{width:15px;height:15px;flex-shrink:0;stroke-width:1.6}/* Desktop's ghost buttons use the secondary text color, and its 12px icon boxes thin the 1.6-stroke Archive mark to 0.8px: hover actions use the primary text color and a 1px Archive line, like the alarm. */.sf .sf-hover .sf-icon{color:var(--ui-text-primary)}.sf-hover .sf-archive svg{stroke-width:2}.sf-row:hover .sf-provider,.sf-row:hover .sf-token,.sf-row:hover .sf-time,.sf-row:hover .sf-draft-mark{visibility:hidden}
.sf-context-trigger{position:absolute;right:8px;top:4px;width:1px;height:1px;clip-path:inset(50%);overflow:hidden;padding:0;border:0}
.sf-row[data-menu-open=true] .sf-hover{visibility:visible}.sf-row[data-menu-open=true] .sf-provider,.sf-row[data-menu-open=true] .sf-token,.sf-row[data-menu-open=true] .sf-time,.sf-row[data-menu-open=true] .sf-draft-mark{visibility:hidden}
.sf-empty{padding:7px 20px;color:var(--ui-text-quaternary);font-size:11px}.sf-note{margin:5px 10px;padding:7px;border:1px solid var(--ui-stroke-secondary);border-radius:4px;font-size:11px;color:var(--ui-text-secondary)}
.sf-group{padding:6px 12px 2px;font-size:10px;color:var(--ui-text-quaternary)}
/* Status strip: one 24px line above the list; its details unfold below it and scroll when long. */
.sf-strip{flex-shrink:0;margin:0 6px 2px;border-radius:4px;font-size:11px;color:var(--ui-text-secondary)}.sf-strip[data-error=true]{background:color-mix(in srgb,var(--ui-red) 8%,transparent)}.sf-strip-line{display:flex;align-items:center;gap:2px;height:24px}.sf-strip-toggle{display:flex;align-items:center;gap:6px;flex:1;min-width:0;height:24px;padding:0 6px;border:0;border-radius:4px;background:transparent;color:inherit;text-align:left}.sf-strip-toggle:hover{background:var(--chrome-action-hover,var(--ui-bg-quaternary));color:var(--ui-text-primary)}.sf-strip-icon,.sf-strip-chevron{display:inline-flex;flex-shrink:0}.sf-strip-icon svg{width:13px;height:13px}.sf-strip[data-error=true] .sf-strip-icon{color:var(--ui-red)}.sf-strip[data-error=false] .sf-strip-icon,.sf-strip-more,.sf-strip-chevron{color:var(--ui-text-tertiary)}.sf-strip-summary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sf-strip-more{flex-shrink:0;font-variant-numeric:tabular-nums}.sf-strip-chevron{margin-left:auto}.sf-strip-chevron svg{width:12px;height:12px}.sf-strip-retry{flex-shrink:0}.sf-strip-details{display:flex;flex-direction:column;gap:4px;max-height:30vh;margin:0;padding:2px 6px 6px 25px;overflow:auto;list-style:none;overflow-wrap:anywhere}.sf-strip-details[hidden]{display:none}
/* The strip reports a list-wide unknown runtime once; the cards' "?" would only repeat it. */
.sf-scroll[data-runtime-unknown=true] .sf-wait{display:none}
/* Skeleton cards share the card stride and text lines, so the first real cards take their place without a shift. */
.sf-skeleton{flex-shrink:0}.sf-skeleton-card{display:flex;flex-direction:column;justify-content:center;gap:1px;height:var(--sf-card-stride);padding:var(--sf-card-padding,6px) 10px;border-block:var(--sf-card-margin,1px) solid transparent}.sf-skeleton-meta,.sf-skeleton-title,.sf-stats-bone{display:block;border-radius:3px;background:linear-gradient(90deg,color-mix(in srgb,var(--ui-text-primary) 7%,transparent) 40%,color-mix(in srgb,var(--ui-text-primary) 13%,transparent) 50%,color-mix(in srgb,var(--ui-text-primary) 7%,transparent) 60%) 0 0/300% 100%;animation:sf-shimmer 1.4s ease-in-out infinite}.sf-skeleton-meta{width:45%;height:10px;margin:4.5px 0}.sf-skeleton-title{width:75%;height:12px;margin:3.5px 0}.sf-skeleton-card:nth-child(3) .sf-skeleton-title{width:60%}.sf-skeleton-card:nth-child(4) .sf-skeleton-title{width:68%}
@keyframes sf-shimmer{from{background-position:100% 0}to{background-position:0 0}}
/* No-match state at the top of the list, under the search field. */
.sf-empty.sf-no-match{display:flex;flex-direction:column;gap:2px;flex-shrink:0;padding:6px 10px 8px;font-size:12px;color:var(--ui-text-tertiary)}.sf-no-match-hint{font-size:11px;color:var(--ui-text-quaternary)}.sf-no-match-actions{display:flex;flex-wrap:wrap;gap:4px;margin:2px 0 0 -6px}
/* The cards' shared tooltip anchor: an empty box laid over the hovered part, never hit by the pointer. */
/* The shared tip's anchor copies the hovered element's box, which may lie outside the sidebar (a menu beside it). Desktop's sidebar container scrolls, so an anchor overflowing the sidebar would raise a scrollbar and shrink the whole sidebar: the clipping layer keeps it out of the overflow while its box still places the tip. */.sf-tip-layer{position:absolute;inset:0;overflow:hidden;pointer-events:none}.sf-tip-anchor{position:absolute;pointer-events:none}.sf-tip-wrap{display:flex;flex-direction:column}.sf-tip-wrap>:disabled{pointer-events:none}
/* Plugin menus fade in while sliding 6px out of the side they open from (from the left for a menu opening on the right of its card), and only fade out. Radix keeps the closing popover mounted until its animation ends. A menu remounted to follow its moving card skips the enter. */@keyframes sf-popover-in{from{opacity:0;transform:var(--sf-popover-from)}}@keyframes sf-popover-out{to{opacity:0}}.sf-popover{--sf-popover-from:translateX(-6px)}.sf-popover[data-side=left]{--sf-popover-from:translateX(6px)}.sf-popover[data-side=bottom]{--sf-popover-from:translateY(-6px)}.sf-popover[data-side=top]{--sf-popover-from:translateY(6px)}.sf-popover[data-state=open]:not([data-sf-following]){animation:sf-popover-in 150ms cubic-bezier(.2,.7,.3,1)}.sf-popover[data-state=closed]{animation:sf-popover-out 150ms ease-in forwards}@media (prefers-reduced-motion:reduce){.sf-popover{--sf-popover-from:none}}
.sf-menu{display:flex;flex-direction:column;gap:4px;padding:8px;min-width:200px;max-width:290px;color:var(--ui-text-primary)}.sf-menu button{justify-content:flex-start}.sf-menu-title{font-size:11px;color:var(--ui-text-tertiary);margin-bottom:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sf-menu label{font-size:11px}.sf-menu input{width:100%;background:var(--ui-bg-quaternary);color:var(--ui-text-primary);border:1px solid var(--ui-stroke-secondary);padding:5px}.sf-menu p{font-size:10px;color:var(--ui-text-tertiary);margin:4px 0}.sf-error{color:var(--ui-accent)}
.sf-row .sf-project{gap:4px}/* Start the glyph at the title's left edge; Codicons also carry a 1/16em side bearing. */.sf-row .sf-project-icon{width:auto;min-width:13px;justify-content:flex-start}.sf-row .sf-project-icon>.codicon{margin-left:calc(-1em / 16)}/* Outranks the Working time color: a snoozed card can still be running. */
.sf-row .sf-time.sf-snooze-time{display:inline-flex;align-items:center;gap:4px;color:var(--sf-purple);font-weight:400}.sf-snooze-time svg{width:16px;height:16px;flex-shrink:0;stroke-width:1.6}.sf-menu button.sf-unsnooze{color:var(--ui-green,#1f8a65)}
/* Snooze menu: an existing snooze on one purple line ending with Unsnooze, then rows that lead with their icon outside the buttons (hours from now, days at the preset time written under the calendar), and the custom field aligned with the buttons. */.sf-menu.sf-snooze-menu{box-sizing:border-box;width:300px;max-width:calc(100vw - 18px)}.sf-menu .sf-snooze-info{display:flex;flex-direction:row;align-items:center;gap:6px;padding-left:2px;color:var(--sf-purple);font-size:12px;white-space:nowrap}.sf-snooze-info-mark{display:inline-flex}.sf-snooze-info-mark svg{width:14px;height:14px}.sf-snooze-remaining{margin-left:auto;text-align:right}.sf-menu .sf-snooze-info .sf-unsnooze{color:var(--ui-green,#1f8a65)}
.sf-menu .sf-snooze-grid,.sf-menu .sf-snooze-custom{display:grid;grid-template-columns:28px repeat(3,minmax(0,1fr));gap:4px;align-items:center}.sf-menu .sf-snooze-custom{grid-template-columns:28px minmax(0,1fr) auto}.sf-snooze-lead{display:flex;flex-direction:column;align-items:center;gap:2px;color:var(--ui-text-secondary)}.sf-snooze-lead svg{width:16px;height:16px}.sf-snooze-lead small{font-size:10px;line-height:1;font-variant-numeric:tabular-nums}.sf-menu .sf-snooze-choice{justify-content:center;min-width:0;height:26px;padding:0 4px;background:color-mix(in srgb,var(--ui-text-primary) 6%,transparent);font-variant-numeric:tabular-nums}.sf-menu .sf-snooze-choice:hover:not(:disabled){background:var(--ui-control-hover-background,color-mix(in srgb,var(--ui-text-primary) 12%,transparent))}.sf-menu .sf-snooze-choice.sf-snooze-hour,.sf-menu .sf-snooze-choice.sf-snooze-day{display:flex;flex-direction:column;align-items:center;height:auto;padding:4px 2px;gap:0;line-height:1.2}.sf-menu .sf-snooze-span{grid-column:span 2}.sf-snooze-label,.sf-snooze-detail{display:block;white-space:nowrap}
/* Two lines per button: the choice in primary text at Desktop's button weight, then where it lands, smaller, regular and tertiary, so the two read apart at a glance. */.sf-snooze-label{font-size:12px;font-weight:500;color:var(--ui-text-primary)}.sf-snooze-detail{font-size:11px;font-weight:400;color:var(--ui-text-tertiary)}
/* The custom field takes the buttons' fill, corners (Desktop's Button is rounded-[2.5px]) and hover instead of an input border; Desktop's select chevron is laid over the native picker button, which stays clickable but transparent. */.sf-snooze-field{position:relative;display:flex;min-width:0}.sf-menu .sf-snooze-field input{flex:1;height:28px;padding:0 8px 0 10px;border:0;border-radius:2.5px;background:color-mix(in srgb,var(--ui-text-primary) 6%,transparent);font-size:12px;font-variant-numeric:tabular-nums;color-scheme:inherit;transition:background-color 100ms cubic-bezier(.4,0,.2,1)}.sf-menu .sf-snooze-field input:hover:not(:disabled){background:var(--ui-control-hover-background,color-mix(in srgb,var(--ui-text-primary) 12%,transparent))}.sf-snooze-field input::-webkit-calendar-picker-indicator{width:16px;height:16px;margin:0;padding:0;opacity:0;cursor:pointer}.sf-snooze-chevron{position:absolute;right:8px;top:50%;transform:translateY(-50%);display:inline-flex;pointer-events:none;color:var(--ui-text-primary);opacity:.6}.sf-snooze-field:hover .sf-snooze-chevron{opacity:1}
/* The snooze menu's title line keeps the session menu's 24px height, set there by its buttons. */.sf-menu .sf-snooze-head{min-height:24px}
.sf-project-choice{display:flex;align-items:center;gap:7px;min-width:0}.sf-project-choice[aria-expanded=true]{background:var(--chrome-action-hover,var(--ui-bg-quaternary));color:var(--ui-text-primary)}.sf-project-picker .sf-project-choice[aria-pressed=true]{background:var(--sf-active-fill);color:var(--ui-text-primary)}
.sf-project-picker{box-sizing:border-box;width:min(440px,calc(100vw - 18px));min-width:0;max-width:none;max-height:min(720px,calc(100dvh - 24px),calc(var(--radix-popover-content-available-height,100dvh) - 2px));overflow:hidden}.sf-project-picker>strong,.sf-project-picker>input{flex-shrink:0}.sf-project-picker>input{box-sizing:border-box;min-width:0}.sf-menu.sf-project-picker>.sf-project-options{gap:0;overflow-y:auto;overscroll-behavior:contain;min-height:0}.sf-project-picker .sf-project-choice{box-sizing:border-box;flex-shrink:0;width:100%;height:24px;min-height:24px;padding:4px 8px;font-size:12px;line-height:16px;gap:8px;border:0}.sf-project-picker .sf-project-icon{width:14px;height:14px}.sf-project-details{display:flex;align-items:center;gap:12px;flex:1;min-width:0;text-align:left}.sf-project-details>.sf-project-name,.sf-project-path{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}.sf-project-details>.sf-project-name{max-width:55%}.sf-project-path{flex:1;margin-left:auto;text-align:right;font-size:11px;font-weight:400;line-height:16px;color:var(--ui-text-tertiary)}
/* A project created in the last day with no session yet. The negative margin halves the details gap so the label reads as part of the name. */
.sf-project-new{flex-shrink:0;margin-left:-6px;padding:0 5px;border-radius:3px;font-size:10px;font-weight:600;line-height:14px;letter-spacing:.02em;color:var(--ui-accent);background:color-mix(in srgb,var(--ui-accent) 18%,transparent)}
.sf-project-group{display:flex;flex-direction:column;gap:0;flex-shrink:0}.sf-project-picker .sf-project-folder{padding-left:30px}.sf-project-folder .sf-project-path{text-align:left;margin-left:0}.sf-project-heading .sf-project-name{max-width:100%}.sf-project-heading[aria-disabled=true]{opacity:1;cursor:default}
.sf-menu .sf-menu-action{display:flex;align-items:center;gap:8px}.sf-menu-icon{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex-shrink:0}.sf-menu-icon svg{width:14px;height:14px}.sf-menu button.sf-menu-action[data-destructive=true]{color:var(--ui-red)}
.sf-menu-label{display:flex;align-items:center;flex:1;min-width:0}
:where(.sf-menu>div:not(.sf-menu-title)),:where(.sf-menu form){display:flex;flex-direction:column;gap:4px}
/* Session and project menus: a heading line with icon-only actions at its end, grey monospace detail lines (session ID, project folders) with Copy, the draft line, then a toolbar sharing the width. */
.sf-menu.sf-session-menu,.sf-menu.sf-project-submenu{box-sizing:border-box;width:520px;max-width:calc(100vw - 18px)}.sf-menu .sf-menu-line{display:flex;flex-direction:row;align-items:center;gap:2px;min-width:0}.sf-menu-heading{flex:1;min-width:0;padding-left:2px;font-size:13px;font-weight:500;color:var(--ui-text-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.sf-menu-id,.sf-menu-path{flex:1;min-width:0;padding-left:2px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:16px;color:var(--ui-text-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.sf-menu .sf-menu-edit{display:flex;flex-direction:row;align-items:center;gap:4px;flex:1;min-width:0}.sf-menu-edit input{flex:1;min-width:0}
.sf-menu-tool-wrap{display:inline-flex;flex-direction:row;flex:none}.sf-menu .sf-menu-tool{justify-content:center;flex-shrink:0;width:24px;height:24px;padding:0;color:var(--ui-text-primary)}.sf-menu .sf-menu-tool svg{flex-shrink:0;width:14px;height:14px}.sf-menu .sf-menu-tool[data-destructive=true]{color:var(--ui-red)}.sf-menu .sf-menu-tool.sf-copied{color:var(--ui-green,#1f8a65)}.sf-menu .sf-menu-tool[aria-expanded=true]{background:var(--chrome-action-hover,var(--ui-bg-quaternary))}
.sf-menu .sf-menu-draft{display:flex;flex-direction:row;align-items:center;gap:6px;min-width:0;padding-left:2px}.sf-menu-draft-mark{display:inline-flex;color:var(--ui-yellow,#c08532)}.sf-menu-draft-mark svg{width:13px;height:13px}.sf-menu-draft-text{flex:1;min-width:0;font-size:11px;color:var(--ui-text-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sf-menu .sf-menu-separator{height:1px;margin:2px -8px;background:var(--ui-stroke-secondary)}
/* The ID's hash is a grey label, 4px from the ID like the stats icons from their figures; line icons sit 1px up to centre on the digits' ink. */
.sf-menu .sf-menu-id-mark{display:inline-flex;flex:none;margin-left:2px;color:var(--ui-text-tertiary)}.sf-menu-id-mark svg{position:relative;top:-1px;width:12px;height:12px}
/* Session figures: a token line whose bar stretches to fill what its figures leave, then an activity line spread edge to edge. Two 16px lines, which the loading bones match. */
.sf-menu .sf-stats{display:flex;flex-direction:column;gap:4px;padding:0 2px;font-size:11px;line-height:16px;color:var(--ui-text-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.sf-menu .sf-stats-line{display:flex;flex-direction:row;align-items:center;gap:14px;min-width:0}.sf-menu .sf-stats-line[data-spread=true]{justify-content:space-between;gap:8px}
.sf-stat{display:inline-flex;align-items:center;gap:4px;min-width:0}.sf-stat>svg,.sf-stat>.codicon{position:relative;top:-1px;flex:none;width:12px;height:12px}.sf-stat b{font-weight:400;color:var(--ui-text-secondary)}
/* Desktop's reset makes every svg a block, which would break the subagent detail around its arrow. */
.sf-stat-mark{margin-right:-10px}.sf-stat-aside svg{display:inline-block;width:11px;height:11px;margin-right:3px;vertical-align:-2px}
.sf-stats-bar{display:flex;flex:1 1 72px;min-width:72px;height:4px;border-radius:2px;overflow:hidden}.sf-stats-bar>span{flex-basis:0;min-width:2px;height:100%}
.sf-stat-key{flex:none;width:8px;height:8px;border-radius:2px}
/* Main agent in the theme accent, subagents a lighter shade of it (the popover blended in), Hermes a neutral grey. */
.sf-stats [data-part=main]{background:var(--ui-accent)}.sf-stats [data-part=subagents]{background:color-mix(in oklab,var(--ui-accent) 45%,var(--ui-bg-elevated,var(--ui-bg-quaternary)))}.sf-stats [data-part=hermes]{background:color-mix(in srgb,var(--ui-text-primary) 30%,transparent)}
.sf-stats-bone{height:10px;margin:3px 0}.sf-stats-bone:first-child{width:78%}.sf-stats-bone+.sf-stats-bone{width:94%}.sf-menu .sf-menu-toolbar{flex-direction:row;align-items:center;gap:0}.sf-menu-toolbar>.sf-menu-tool-wrap{flex:1}.sf-menu .sf-menu-toolbar .sf-menu-tool{width:100%}.sf-menu-toolbar-divider{flex:none;width:1px;height:16px;margin:0 2px;background:var(--ui-stroke-secondary)}
.sf-project-submenu{max-height:min(calc(100vh - 32px),var(--radix-popover-content-available-height,100vh));overflow:auto}.sf-project-submenu fieldset{border:0;padding:0;margin:4px 0;min-width:0}.sf-project-submenu legend{font-size:11px;color:var(--ui-text-tertiary);margin-bottom:7px}.sf-project-submenu fieldset:disabled{opacity:.5}
/* The glyph column holds the project mark on the name line, then each folder's Filter. Under it, a tall reset button left of the palette and of the icon grid. */.sf-menu .sf-project-head{display:grid;grid-template-columns:24px minmax(0,1fr) auto;align-items:center;gap:1px 4px}.sf-project-head-mark{display:flex;justify-content:center}.sf-project-head .sf-menu-heading,.sf-project-head .sf-menu-path{padding-left:0}.sf-menu .sf-project-head .sf-menu-edit{grid-column:2 / 4}
.sf-project-submenu .sf-project-choices{display:flex;align-items:stretch;gap:6px}.sf-project-choices>.sf-project-colors,.sf-project-choices>.sf-project-icon-categories{flex:1;min-width:0}.sf-project-submenu .sf-project-reset{flex:none;display:flex;align-items:center;justify-content:center;width:30px;padding:0;border:1px dashed color-mix(in srgb,var(--ui-text-tertiary) 55%,transparent);border-radius:6px;background:transparent;color:var(--ui-text-secondary);cursor:pointer}.sf-project-submenu .sf-project-reset:hover{background:var(--ui-control-hover-background);color:var(--ui-text-primary);border-style:solid}.sf-project-submenu .sf-project-reset[aria-pressed=true]{border-style:solid;border-color:color-mix(in srgb,var(--ui-text-primary) 45%,transparent);color:var(--ui-text-primary)}
.sf-project-colors{display:grid;grid-template-columns:repeat(24,minmax(0,1fr));gap:4px;padding:3px;box-sizing:border-box}.sf-project-colors button{display:block;box-sizing:border-box;width:100%;aspect-ratio:1/1.618033989;padding:0;border:0;border-radius:4px;cursor:pointer}.sf-project-colors button:hover{box-shadow:0 0 0 1px var(--ui-text-primary)}.sf-project-colors button[aria-pressed=true],.sf-project-colors button:focus-visible{outline:2px solid var(--ui-text-primary);outline-offset:1px}
.sf-project-icon-categories{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px 10px}.sf-project-submenu .sf-project-icon-category{margin:0}.sf-project-submenu .sf-project-icon-category{min-width:0}.sf-project-submenu .sf-project-icon-category legend{font-size:10px;margin-bottom:2px;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.sf-project-icons{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:2px}.sf-project-icons button{display:flex;align-items:center;justify-content:center;height:25px;min-width:0;padding:3px;border:0;border-radius:4px;background:transparent;color:var(--sf-project-color)}.sf-project-icons button:hover,.sf-project-icons button[aria-pressed=true]{background:var(--ui-control-hover-background);color:var(--sf-project-color)}
@media(max-width:520px){.sf-project-icon-categories{grid-template-columns:repeat(2,minmax(0,1fr))}}
.sf-status{font-weight:600}
.sf-project,.sf-time{color:var(--ui-text-secondary)}.sf-status{display:inline-flex;align-items:center;gap:4px}.sf-status svg{width:13px;height:13px;flex-shrink:0}.sf-status[data-status=done]{color:var(--ui-green,#1f8a65)}.sf-status[data-status=woke]{color:var(--sf-purple)}.sf-status[data-status=input]{color:var(--ui-orange,#db704b)}.sf-status[data-status=working]{color:var(--sf-blue)}.sf-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}.sf-working-duration{font-variant-numeric:tabular-nums}/* The subagent count touches the ring, so the ring and count read as one group apart from the elapsed time. */.sf-subagents{margin-left:-4px;font-weight:400;font-variant-numeric:tabular-nums}.sf-row[data-unread=true] .sf-row-title{font-weight:600}
/* Folding moves only the section edge: pinned lists keep their size and slide under a fade at that edge instead of resizing (and toggling scrollbars) every frame. */
.sf-section[data-pinned=true]>.sf-section-body{flex:none}
.sf-section[data-pinned=true]{mask:linear-gradient(#000,#000) top/100% 30px no-repeat,linear-gradient(to bottom,#000 calc(100% - 18px),transparent)}
.sf-section[data-pinned=true][data-section=active]{mask:linear-gradient(to bottom,#000 calc(100% - 18px),transparent)}
.sf-section[data-closed=true] .sf-section-body{visibility:hidden;transition:visibility 0s .22s}.sf-section-chevron{transition:transform .22s ease}.sf-row{transition:background-color .16s ease,box-shadow .16s ease}.sf-custom-time{display:flex;align-items:center;gap:8px}/* The custom checkmark is a visible button (filled like a control), bold (Tabler stroke 2 is 1px in Desktop's 12px icon box; 3.5 draws about 1.75px), and green once the time is valid. */.sf-menu .sf-custom-time .sf-icon{width:28px;height:28px;padding:0;justify-content:center;border-radius:4px;background:var(--ui-control-hover-background,var(--ui-bg-quaternary))}.sf-menu .sf-custom-time .sf-icon svg{stroke-width:3.5}.sf-menu .sf-custom-time .sf-icon[data-valid=true]{color:var(--ui-green,#1f8a65);background:color-mix(in srgb,var(--ui-green,#1f8a65) 18%,transparent)}.sf-custom-time input{min-width:0;flex:1}.sf-custom-time .sf-icon{flex-shrink:0}
/* Empty-state text waits for leaving cards to collapse instead of appearing under them (visibility only, no fade). */
@keyframes sf-after-exit{from{visibility:hidden}}.sf-empty{animation:sf-after-exit .22s step-end}
/* T3's sidebar utility row: fixed height below the list, so shelves keep their flex allocation within a shorter column. */
.sf-footer{display:flex;align-items:center;gap:2px;flex-shrink:0;min-width:0;height:36px;padding:4px 6px}.sf .sf-footer .sf-utility{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--ui-text-tertiary)}.sf .sf-footer .sf-utility:hover,.sf .sf-footer .sf-utility:focus-visible{background:var(--chrome-action-hover,var(--ui-bg-quaternary));color:var(--ui-text-primary)}.sf-footer .sf-utility svg{width:16px;height:16px;flex-shrink:0}
/* The single Limits button after Usage, sized to its content but free to shrink: its item strip wraps and clips its second line, so a pane too narrow for every provider drops whole items instead of squeezing or overflowing; clip (not hidden) keeps focus from scrolling it. Without data it is a 28px icon button like Usage. */
.sf-footer-end{display:inline-flex;flex-shrink:0;margin-left:auto}.sf .sf-footer .sf-limits{display:inline-flex;align-items:center;justify-content:flex-start;flex:0 1 auto;gap:0;min-width:0;max-width:100%;height:28px;padding:0 6px;border:0;border-radius:4px;background:transparent;color:var(--ui-text-tertiary);font:inherit;font-size:11px;font-weight:400;line-height:1;white-space:nowrap;overflow:clip;cursor:pointer}
.sf .sf-footer .sf-limits[data-empty=true]{flex-shrink:0;justify-content:center;width:28px;padding:0}.sf-footer .sf-limits[data-empty=true] svg{width:16px;height:16px;flex-shrink:0}
.sf .sf-footer .sf-limits:hover,.sf .sf-footer .sf-limits:focus-visible{background:var(--chrome-action-hover,var(--ui-bg-quaternary));color:var(--ui-text-primary)}
/* The footer button of the page in front of the user carries the selected-card background, since no card is selected then. */.sf .sf-footer :is(.sf-utility,.sf-limits)[aria-current=page]{background:var(--ui-bg-quaternary);color:var(--ui-text-primary)}
.sf-limits-items{display:flex;flex-wrap:wrap;align-items:center;column-gap:10px;min-width:0;height:28px;overflow:clip}
.sf-limit{display:inline-flex;align-items:center;gap:4px;flex-shrink:0;height:28px}
.sf-limit svg[data-provider-mark]{width:13px;height:13px;flex-shrink:0}
.sf-limit-value{font-variant-numeric:tabular-nums;white-space:nowrap}.sf-limit-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sf-limit .su-verdict-icon{display:inline-flex;flex-shrink:0}/* Stroke 2.29 keeps the toolbar's 1.33px line in the 14px verdict box. */.sf-limit .su-verdict-icon svg{width:14px;height:14px;stroke-width:2.29}
/* Verdict glyph colour follows severity (hours blocked or units lost, see BLOCKED_BANDS and LOST_BANDS), the same rule as the Limits page: muted, yellow, orange, red. Red is the theme's destructive colour: dark mode's --ui-red is pinkish, and more so at the 0.75 opacity below. */
.sf-limit .su-verdict-icon[data-severity=caution]{color:var(--ui-yellow,#c08532)}.sf-limit .su-verdict-icon[data-severity=medium]{color:var(--ui-orange,#db704b)}.sf-limit .su-verdict-icon[data-severity=high]{color:var(--dt-destructive,#cf2d56)}
/* Saturated hues read stronger than the neutral icons beside them at equal lightness contrast; 0.75 opacity brings the coloured glyphs to the same visual weight in light and dark themes. */.sf-limit .su-verdict-icon:is([data-severity=caution],[data-severity=medium],[data-severity=high]){opacity:.75;transition:opacity .1s}
/* Hover, focus and the open page lift the neutral items to the primary text colour; the coloured glyphs rise with them to full opacity, over the Button's own 100ms colour transition. */.sf .sf-footer .sf-limits:is(:hover,:focus-visible,[aria-current=page]) .su-verdict-icon{opacity:1}
@media(prefers-reduced-motion:reduce){.sf-empty,.sf-skeleton-meta,.sf-skeleton-title,.sf-stats-bone{animation:none}.sf-shelves,.sf-shelves>.sf-section,.sf-section-body,.sf-section-chevron,.sf-row{transition:none!important}}

/* Last, so it overrides the ellipsis each rule above keeps for older clients. */
${shortFade(':is(.sf-row-title,.sf-project-name,.sf-project-details>.sf-project-name,.sf-strip-summary,.sf-menu-title,.sf-project-path,.sf-limit-name,.sf-menu-heading,.sf-menu-id,.sf-menu-path,.sf-menu-draft-text)')}
/* While a hover scrolls a cut title (useTitleReveal), its left edge fades in as the text starts moving, and its right edge fades out as the end arrives; both return as the title glides back. */
@supports(animation-timeline:scroll()){.sf-row-title{transition:--sf-fade-start .3s ease,--sf-fade-end .3s ease}.sf-row-title[data-reveal]{--sf-fade-start:1.5em}.sf-row-title[data-reveal=end]{--sf-fade-end:0px}}
`;
// Monochrome 24x24 provider marks: LobeHub Icons, @lobehub/icons-static-svg 1.95.1 (MIT, Copyright (c) 2023 LobeHub; notice in
// THIRD_PARTY_NOTICES.md), pinned to a release at least 7 days old. Only the marks of Hermes providers are bundled, not the whole
// set. Drawn with the even-odd rule; [d, opacity] keeps a path's own fill-opacity.
const LOBEHUB_PATHS = {
  alibabacloud: ["M14.752 4.64h5.274C22.242 4.64 24 6.475 24 8.691V15.8a3.947 3.947 0 01-3.974 3.975h-5.274l1.299-1.835 3.822-1.222c.688-.23 1.146-.918 1.146-1.605v-5.81c0-.687-.458-1.375-1.146-1.605L16.05 6.475l-1.3-1.835zM2.98 15.111c0 .688.46 1.376 1.147 1.606l3.822 1.146 1.3 1.835H3.974A3.947 3.947 0 010 15.723V8.69c0-2.216 1.758-4.05 3.975-4.05h5.273L7.95 6.474 4.127 7.697c-.688.23-1.146.918-1.146 1.606v5.808z","M16.051 11.213H8.025v1.835h8.026v-1.835z"],
  anthropic: ["M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z"],
  arcee: ["M13.236 2.377L2.751 20.493H0L11.863 0l1.373 2.377zm3.554 6.156l-9.606 11.96H4.13L15.511 6.32l1.279 2.212zm6.908 11.96H14.05l8.406-2.151 1.242 2.15zm-3.42-5.922l-7.843 5.92H8.482l10.597-7.997 1.2 2.077z"],
  azureai: [["M16.233 0c.713 0 1.345.551 1.572 1.329.227.778 1.555 5.59 1.555 5.59v9.562h-4.813L14.645 0h1.588z",0.5],"M23.298 7.47c0-.34-.275-.6-.6-.6h-2.835a3.617 3.617 0 00-3.614 3.615v5.996h3.436a3.617 3.617 0 003.613-3.614V7.47z","M16.233 0a.982.982 0 00-.989.989l-.097 18.198A4.814 4.814 0 0110.334 24H1.6a.597.597 0 01-.567-.794l7-19.981A4.819 4.819 0 0112.57 0h3.679-.016z"],
  bedrock: ["M13.05 15.513h3.08c.214 0 .389.177.389.394v1.82a1.704 1.704 0 011.296 1.661c0 .943-.755 1.708-1.685 1.708-.931 0-1.686-.765-1.686-1.708 0-.807.554-1.484 1.297-1.662v-1.425h-2.69v4.663a.395.395 0 01-.188.338l-2.69 1.641a.385.385 0 01-.405-.002l-4.926-3.086a.395.395 0 01-.185-.336V16.3L2.196 14.87A.395.395 0 012 14.555L2 14.528V9.406c0-.14.073-.27.192-.34l2.465-1.462V4.448c0-.129.062-.249.165-.322l.021-.014L9.77 1.058a.385.385 0 01.407 0l2.69 1.675a.395.395 0 01.185.336V7.6h3.856V5.683a1.704 1.704 0 01-1.296-1.662c0-.943.755-1.708 1.685-1.708.931 0 1.685.765 1.685 1.708 0 .807-.553 1.484-1.296 1.662v2.311a.391.391 0 01-.389.394h-4.245v1.806h6.624a1.69 1.69 0 011.64-1.313c.93 0 1.685.764 1.685 1.707 0 .943-.754 1.708-1.685 1.708a1.69 1.69 0 01-1.64-1.314H13.05v1.937h4.953l.915 1.18a1.66 1.66 0 01.84-.227c.931 0 1.685.764 1.685 1.707 0 .943-.754 1.708-1.685 1.708-.93 0-1.685-.765-1.685-1.708 0-.346.102-.668.276-.937l-.724-.935H13.05v1.806zM9.973 1.856L7.93 3.122V6.09h-.778V3.604L5.435 4.669v2.945l2.11 1.36L9.712 7.61V5.334h.778V7.83c0 .136-.07.263-.184.335L7.963 9.638v2.081l1.422 1.009-.446.646-1.406-.998-1.53 1.005-.423-.66 1.605-1.055v-1.99L5.038 8.29l-2.26 1.34v1.676l1.972-1.189.398.677-2.37 1.429V14.3l2.166 1.258 2.27-1.368.397.677-2.176 1.311V19.3l1.876 1.175 2.365-1.426.398.678-2.017 1.216 1.918 1.201 2.298-1.403v-5.78l-4.758 2.893-.4-.675 5.158-3.136V3.289L9.972 1.856zM16.13 18.47a.913.913 0 00-.908.92c0 .507.406.918.908.918a.913.913 0 00.907-.919.913.913 0 00-.907-.92zm3.63-3.81a.913.913 0 00-.908.92c0 .508.406.92.907.92a.913.913 0 00.908-.92.913.913 0 00-.908-.92zm1.555-4.99a.913.913 0 00-.908.92c0 .507.407.918.908.918a.913.913 0 00.907-.919.913.913 0 00-.907-.92zM17.296 3.1a.913.913 0 00-.907.92c0 .508.406.92.907.92a.913.913 0 00.908-.92.913.913 0 00-.908-.92z"],
  commandcode: ["M19.334 0a4.67 4.67 0 0 0-4.666 4.668v2H9.334v-2A4.67 4.67 0 0 0 4.668 0 4.67 4.67 0 0 0 0 4.668a4.67 4.67 0 0 0 4.668 4.665h2v5.334h-2A4.67 4.67 0 0 0 0 19.334 4.67 4.67 0 0 0 4.668 24a4.67 4.67 0 0 0 4.666-4.666v-2h5.334v2A4.67 4.67 0 0 0 19.334 24 4.67 4.67 0 0 0 24 19.334a4.67 4.67 0 0 0-4.666-4.667h-2V9.333h2A4.67 4.67 0 0 0 24 4.668 4.673 4.673 0 0 0 19.334 0m-2 6.666v-2c0-1.107.893-2 2-2s2 .893 2 2-.893 2-2 2zm-12.668 0c-1.107 0-2-.893-2-2s.893-2 2-2 2 .893 2 2v2zm4.666 8V9.334h5.334v5.334zm10.002 6.667c-1.107 0-2-.893-2-2v-2h2c1.107 0 2 .892 2 2 0 1.107-.893 2-2 2m-14.668 0c-1.107 0-2-.893-2-2 0-1.108.893-2 2-2h2v2c0 1.107-.893 2-2 2"],
  deepinfra: ["M3.294 7.821A2.297 2.297 0 011 5.527a2.297 2.297 0 012.294-2.295A2.297 2.297 0 015.59 5.527 2.297 2.297 0 013.294 7.82zm0-3.688a1.396 1.396 0 000 2.79 1.396 1.396 0 000-2.79zM3.294 14.293A2.297 2.297 0 011 11.998a2.297 2.297 0 012.294-2.294 2.297 2.297 0 012.295 2.294 2.297 2.297 0 01-2.295 2.295zm0-3.688a1.395 1.395 0 000 2.788 1.395 1.395 0 100-2.788zM3.294 20.761A2.297 2.297 0 011 18.467a2.297 2.297 0 012.294-2.295 2.297 2.297 0 012.295 2.295 2.297 2.297 0 01-2.295 2.294zm0-3.688a1.396 1.396 0 000 2.79 1.396 1.396 0 000-2.79zM20.738 7.821a2.297 2.297 0 01-2.295-2.294 2.297 2.297 0 012.294-2.295 2.297 2.297 0 012.295 2.295 2.297 2.297 0 01-2.294 2.294zm0-3.688a1.396 1.396 0 101.395 1.395c0-.77-.626-1.395-1.395-1.395zM20.738 14.293a2.297 2.297 0 01-2.295-2.295 2.297 2.297 0 012.294-2.294 2.297 2.297 0 012.295 2.294 2.297 2.297 0 01-2.294 2.295zm0-3.688c-.769 0-1.395.625-1.395 1.393a1.396 1.396 0 002.79 0c0-.77-.626-1.393-1.395-1.393zM20.738 20.761a2.297 2.297 0 01-2.295-2.294 2.297 2.297 0 012.294-2.295 2.297 2.297 0 012.295 2.295 2.297 2.297 0 01-2.294 2.294zm0-3.688a1.396 1.396 0 101.395 1.395c0-.77-.626-1.395-1.395-1.395zM12.016 11.057a2.297 2.297 0 01-2.294-2.294 2.297 2.297 0 012.294-2.295 2.297 2.297 0 012.295 2.295 2.297 2.297 0 01-2.295 2.294zm0-3.688a1.396 1.396 0 101.395 1.395c0-.77-.625-1.395-1.395-1.395zM12.017 4.589a2.297 2.297 0 01-2.295-2.295A2.297 2.297 0 0112.017 0a2.297 2.297 0 012.294 2.294 2.297 2.297 0 01-2.294 2.295zm0-3.688a1.396 1.396 0 101.395 1.395c0-.77-.626-1.395-1.395-1.395zM12.017 17.529a2.297 2.297 0 01-2.295-2.295 2.297 2.297 0 012.295-2.294 2.297 2.297 0 012.294 2.294 2.297 2.297 0 01-2.294 2.295zm0-3.688a1.396 1.396 0 101.395 1.395c0-.77-.626-1.395-1.395-1.395zM12.016 24a2.297 2.297 0 01-2.294-2.295 2.297 2.297 0 012.294-2.294 2.297 2.297 0 012.295 2.294A2.297 2.297 0 0112.016 24zm0-3.688a1.396 1.396 0 101.395 1.395c0-.77-.625-1.395-1.395-1.395z","M8.363 8.222a.742.742 0 01-.277-.053l-1.494-.596a.75.75 0 11.557-1.392l1.493.595a.75.75 0 01-.278 1.446h-.001zM8.363 14.566a.743.743 0 01-.277-.053l-1.494-.595a.75.75 0 11.557-1.393l1.493.596a.75.75 0 01-.278 1.445h-.001zM17.124 11.397a.741.741 0 01-.277-.054l-1.493-.595a.75.75 0 11.555-1.392l1.493.595a.75.75 0 01-.278 1.446zM17.124 5.05a.744.744 0 01-.277-.054L15.354 4.4a.75.75 0 01.555-1.392l1.493.596a.75.75 0 01-.278 1.445zM17.124 17.739a.743.743 0 01-.277-.053l-1.494-.596a.75.75 0 11.556-1.392l1.493.596a.75.75 0 01-.278 1.445zM6.91 17.966a.75.75 0 01-.279-1.445l1.494-.595a.749.749 0 11.556 1.392l-1.493.595a.743.743 0 01-.277.053H6.91zM6.91 11.66a.75.75 0 01-.279-1.446l1.494-.595a.75.75 0 01.556 1.392l-1.493.595a.743.743 0 01-.277.053H6.91zM6.91 5.033a.75.75 0 01-.279-1.446l1.494-.595a.75.75 0 01.556 1.392l-1.493.596a.744.744 0 01-.277.053H6.91zM8.363 21.364a.743.743 0 01-.277-.053l-1.494-.596a.75.75 0 01.555-1.392l1.494.595a.75.75 0 01-.278 1.446zM15.63 8.223a.75.75 0 01-.278-1.447l1.494-.595a.75.75 0 01.556 1.393l-1.494.595a.744.744 0 01-.276.054h-.002zM15.63 14.567a.75.75 0 01-.278-1.446l1.494-.596a.75.75 0 01.556 1.394l-1.494.595a.743.743 0 01-.276.053h-.002zM15.63 21.363a.749.749 0 01-.278-1.445l1.494-.595a.75.75 0 11.555 1.392l-1.494.595a.741.741 0 01-.277.053z"],
  deepseek: ["M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z"],
  fireworks: ["M14.8 5l-2.801 6.795L9.195 5H7.397l3.072 7.428a1.64 1.64 0 003.038.002L16.598 5H14.8zm1.196 10.352l5.124-5.244-.699-1.669-5.596 5.739a1.664 1.664 0 00-.343 1.807 1.642 1.642 0 001.516 1.012L16 17l8-.02-.699-1.669-7.303.041h-.002zM2.88 10.104l.699-1.669 5.596 5.739c.468.479.603 1.189.343 1.807a1.643 1.643 0 01-1.516 1.012l-8-.018-.002.002.699-1.669 7.303.042-5.122-5.246z"],
  gemini: ["M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z"],
  githubcopilot: ["M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0 1.2.135 1.592.654l.73.964c.21.278.323.61.323.955v2.62c0 .339-.173.669-.453.868C20.239 19.602 16.157 21.5 12 21.5c-4.6 0-9.205-2.583-11.547-4.258-.28-.2-.452-.53-.453-.868v-2.62c0-.345.113-.679.321-.956l.73-.963c.392-.517.974-.654 1.593-.654l.029-.297c.25-2.446.81-4.213 2.082-5.52 2.461-2.54 5.71-2.851 7.146-2.864h.198c1.436.013 4.685.323 7.146 2.864zm-7.244 4.328c-.284 0-.613.016-.962.05-.123.447-.305.85-.57 1.108-1.05 1.023-2.316 1.18-2.994 1.18-.638 0-1.306-.13-1.851-.464-.516.165-1.012.403-1.044.996a65.882 65.882 0 00-.063 2.884l-.002.48c-.002.563-.005 1.126-.013 1.69.002.326.204.63.51.765 2.482 1.102 4.83 1.657 6.99 1.657 2.156 0 4.504-.555 6.985-1.657a.854.854 0 00.51-.766c.03-1.682.006-3.372-.076-5.053-.031-.596-.528-.83-1.046-.996-.546.333-1.212.464-1.85.464-.677 0-1.942-.157-2.993-1.18-.266-.258-.447-.661-.57-1.108-.32-.032-.64-.049-.96-.05zm-2.525 4.013c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zm5 0c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zM7.635 5.087c-1.05.102-1.935.438-2.385.906-.975 1.037-.765 3.668-.21 4.224.405.394 1.17.657 1.995.657h.09c.649-.013 1.785-.176 2.73-1.11.435-.41.705-1.433.675-2.47-.03-.834-.27-1.52-.63-1.813-.39-.336-1.275-.482-2.265-.394zm6.465.394c-.36.292-.6.98-.63 1.813-.03 1.037.24 2.06.675 2.47.968.957 2.136 1.104 2.776 1.11h.044c.825 0 1.59-.263 1.995-.657.555-.556.765-3.187-.21-4.224-.45-.468-1.335-.804-2.385-.906-.99-.088-1.875.058-2.265.394zM12 7.615c-.24 0-.525.015-.84.044.03.16.045.336.06.526l-.001.159a2.94 2.94 0 01-.014.25c.225-.022.425-.027.612-.028h.366c.187 0 .387.006.612.028-.015-.146-.015-.277-.015-.409.015-.19.03-.365.06-.526a9.29 9.29 0 00-.84-.044z"],
  huggingface: ["M16.781 3.277c2.997 1.704 4.844 4.851 4.844 8.258 0 .995-.155 1.955-.443 2.857a1.332 1.332 0 011.125.4 1.41 1.41 0 01.2 1.723c.204.165.352.385.428.632l.017.062c.06.222.12.69-.2 1.166.244.37.279.836.093 1.236-.255.57-.893 1.018-2.128 1.5l-.202.078-.131.048c-.478.173-.89.295-1.061.345l-.086.024c-.89.243-1.808.375-2.732.394-1.32 0-2.3-.36-2.923-1.067a9.852 9.852 0 01-3.18.018C9.778 21.647 8.802 22 7.494 22a11.249 11.249 0 01-2.541-.343l-.221-.06-.273-.08a16.574 16.574 0 01-1.175-.405c-1.237-.483-1.875-.93-2.13-1.501-.186-.4-.151-.867.093-1.236a1.42 1.42 0 01-.2-1.166c.069-.273.226-.516.447-.694a1.41 1.41 0 01.2-1.722c.233-.248.557-.391.917-.407l.078-.001a9.385 9.385 0 01-.44-2.85c0-3.407 1.847-6.554 4.844-8.258a9.822 9.822 0 019.687 0zM4.188 14.758c.125.687 2.357 2.35 2.14 2.707-.19.315-.796-.239-.948-.386l-.041-.04-.168-.147c-.561-.479-2.304-1.9-2.74-1.432-.43.46.119.859 1.055 1.42l.784.467.136.083c1.045.643 1.12.84.95 1.113-.188.295-3.07-2.1-3.34-1.083-.27 1.011 2.942 1.304 2.744 2.006-.2.7-2.265-1.324-2.685-.537-.425.79 2.913 1.718 2.94 1.725l.16.04.175.042c1.227.284 3.565.65 4.435-.604.673-.973.64-1.709-.248-2.61l-.057-.057c-.945-.928-1.495-2.288-1.495-2.288l-.017-.058-.025-.072c-.082-.22-.284-.639-.63-.584-.46.073-.798 1.21.12 1.933l.05.038c.977.721-.195 1.21-.573.534l-.058-.104-.143-.25c-.463-.799-1.282-2.111-1.739-2.397-.532-.332-.907-.148-.782.541zm14.842-.541c-.533.335-1.563 2.074-1.94 2.751a.613.613 0 01-.687.302.436.436 0 01-.176-.098.303.303 0 01-.049-.06l-.014-.028-.008-.02-.007-.019-.003-.013-.003-.017a.289.289 0 01-.004-.048c0-.12.071-.266.25-.427.026-.024.054-.047.084-.07l.047-.036c.022-.016.043-.032.063-.049.883-.71.573-1.81.131-1.917l-.031-.006-.056-.004a.368.368 0 00-.062.006l-.028.005-.042.014-.039.017-.028.015-.028.019-.036.027-.023.02c-.173.158-.273.428-.31.542l-.016.054s-.53 1.309-1.439 2.234l-.054.054c-.365.358-.596.69-.702 1.018-.143.437-.066.868.21 1.353.055.097.117.195.187.296.882 1.275 3.282.876 4.494.59l.286-.07.25-.074c.276-.084.736-.233 1.2-.42l.188-.077.065-.028.064-.028.124-.056.081-.038c.529-.252.964-.543.994-.827l.001-.036a.299.299 0 00-.037-.139c-.094-.176-.271-.212-.491-.168l-.045.01c-.044.01-.09.024-.136.04l-.097.035-.054.022c-.559.23-1.238.705-1.607.745h.006a.452.452 0 01-.05.003h-.024l-.024-.003-.023-.005c-.068-.016-.116-.06-.14-.142a.22.22 0 01-.005-.1c.062-.345.958-.595 1.713-.91l.066-.028c.528-.224.97-.483.985-.832v-.04a.47.47 0 00-.016-.098c-.048-.18-.175-.251-.36-.251-.785 0-2.55 1.36-2.92 1.36-.025 0-.048-.007-.058-.024a.6.6 0 01-.046-.088c-.1-.238.068-.462 1.06-1.066l.209-.126c.538-.32 1.01-.588 1.341-.831.29-.212.475-.406.503-.6l.003-.028c.008-.113-.038-.227-.147-.344a.266.266 0 00-.07-.054l-.034-.015-.013-.005a.403.403 0 00-.13-.02c-.162 0-.369.07-.595.18-.637.313-1.431.952-1.826 1.285l-.249.215-.033.033c-.08.078-.288.27-.493.386l-.071.037-.041.019a.535.535 0 01-.122.036h.005a.346.346 0 01-.031.003l.01-.001-.013.001c-.079.005-.145-.021-.19-.095a.113.113 0 01-.014-.065c.027-.465 2.034-1.991 2.152-2.642l.009-.048c.1-.65-.271-.817-.791-.493zM11.938 2.984c-4.798 0-8.688 3.829-8.688 8.55 0 .692.083 1.364.24 2.008l.008-.009c.252-.298.612-.46 1.017-.46.355.008.699.117.993.312.22.14.465.384.715.694.261-.372.69-.598 1.15-.605.852 0 1.367.728 1.562 1.383l.047.105.06.127c.192.396.595 1.139 1.143 1.68 1.06 1.04 1.324 2.115.8 3.266a8.865 8.865 0 002.024-.014c-.505-1.12-.26-2.17.74-3.186l.066-.066c.695-.684 1.157-1.69 1.252-1.912.195-.655.708-1.383 1.56-1.383.46.007.889.233 1.15.605.25-.31.495-.553.718-.694a1.87 1.87 0 01.99-.312c.357 0 .682.126.925.36.14-.61.215-1.245.215-1.898 0-4.722-3.89-8.55-8.687-8.55zm1.857 8.926l.439-.212c.553-.264.89-.383.89.152 0 1.093-.771 3.208-3.155 3.262h-.184c-2.325-.052-3.116-2.06-3.156-3.175l-.001-.087c0-1.107 1.452.586 3.25.586.716 0 1.379-.272 1.917-.526zm4.017-3.143c.45 0 .813.358.813.8 0 .441-.364.8-.813.8a.806.806 0 01-.812-.8c0-.442.364-.8.812-.8zm-11.624 0c.448 0 .812.358.812.8 0 .441-.364.8-.812.8a.806.806 0 01-.813-.8c0-.442.364-.8.813-.8zm7.79-.841c.32-.384.846-.54 1.33-.394.483.146.83.564.878 1.06.048.495-.212.97-.659 1.203-.322.168-.447-.477-.767-.585l.002-.003c-.287-.098-.772.362-.925.079a1.215 1.215 0 01.14-1.36zm-4.323 0c.322.384.377.92.14 1.36-.152.283-.64-.177-.925-.079l.003.003c-.108.036-.194.134-.273.24l-.118.165c-.11.15-.22.262-.377.18a1.226 1.226 0 01-.658-1.204c.048-.495.395-.913.878-1.059a1.262 1.262 0 011.33.394z"],
  kilocode: ["M0 0v24h24V0H0zm22.222 22.222H1.778V1.778h20.444v20.444zm-7.555-4.964h2.222v1.778h-2.794L12.89 17.83v-2.794h1.778v2.222zm4 0h-1.778v-2.222h-2.222v-1.778h2.793l1.207 1.207v2.793zm-7.556-2.591H9.333v-1.778h1.778v1.778zm-5.778-1.778h1.778v4h4v1.778H6.54L5.333 17.46V12.89zm13.334-3.556v1.778h-5.778V9.333h1.987V7.111h-1.987V5.333h2.558l1.206 1.207v2.793h2.014zm-11.556-2h2.222l1.778 1.778v2H9.333v-2H7.111v2H5.333V5.333h1.778v2zm4 0H9.333v-2h1.778v2z"],
  kimi: ["M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z","M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z"],
  lmstudio: [["M2.84 2a1.273 1.273 0 100 2.547h14.107a1.273 1.273 0 100-2.547H2.84zM7.935 5.33a1.273 1.273 0 000 2.548H22.04a1.274 1.274 0 000-2.547H7.935zM3.624 9.935c0-.704.57-1.274 1.274-1.274h14.106a1.274 1.274 0 010 2.547H4.898c-.703 0-1.274-.57-1.274-1.273zM1.273 12.188a1.273 1.273 0 100 2.547H15.38a1.274 1.274 0 000-2.547H1.273zM3.624 16.792c0-.704.57-1.274 1.274-1.274h14.106a1.273 1.273 0 110 2.547H4.898c-.703 0-1.274-.57-1.274-1.273zM13.029 18.849a1.273 1.273 0 100 2.547h9.698a1.273 1.273 0 100-2.547h-9.698z",0.3],"M2.84 2a1.273 1.273 0 100 2.547h10.287a1.274 1.274 0 000-2.547H2.84zM7.935 5.33a1.273 1.273 0 000 2.548H18.22a1.274 1.274 0 000-2.547H7.935zM3.624 9.935c0-.704.57-1.274 1.274-1.274h10.286a1.273 1.273 0 010 2.547H4.898c-.703 0-1.274-.57-1.274-1.273zM1.273 12.188a1.273 1.273 0 100 2.547H11.56a1.274 1.274 0 000-2.547H1.273zM3.624 16.792c0-.704.57-1.274 1.274-1.274h10.286a1.273 1.273 0 110 2.547H4.898c-.703 0-1.274-.57-1.274-1.273zM13.029 18.849a1.273 1.273 0 100 2.547h5.78a1.273 1.273 0 100-2.547h-5.78z"],
  meta: ["M6.897 4c1.915 0 3.516.932 5.43 3.376l.282-.373c.19-.246.383-.484.58-.71l.313-.35C14.588 4.788 15.792 4 17.225 4c1.273 0 2.469.557 3.491 1.516l.218.213c1.73 1.765 2.917 4.71 3.053 8.026l.011.392.002.25c0 1.501-.28 2.759-.818 3.7l-.14.23-.108.153c-.301.42-.664.758-1.086 1.009l-.265.142-.087.04a3.493 3.493 0 01-.302.118 4.117 4.117 0 01-1.33.208c-.524 0-.996-.067-1.438-.215-.614-.204-1.163-.56-1.726-1.116l-.227-.235c-.753-.812-1.534-1.976-2.493-3.586l-1.43-2.41-.544-.895-1.766 3.13-.343.592C7.597 19.156 6.227 20 4.356 20c-1.21 0-2.205-.42-2.936-1.182l-.168-.184c-.484-.573-.837-1.311-1.043-2.189l-.067-.32a8.69 8.69 0 01-.136-1.288L0 14.468c.002-.745.06-1.49.174-2.23l.1-.573c.298-1.53.828-2.958 1.536-4.157l.209-.34c1.177-1.83 2.789-3.053 4.615-3.16L6.897 4zm-.033 2.615l-.201.01c-.83.083-1.606.673-2.252 1.577l-.138.199-.01.018c-.67 1.017-1.185 2.378-1.456 3.845l-.004.022a12.591 12.591 0 00-.207 2.254l.002.188c.004.18.017.36.04.54l.043.291c.092.503.257.908.486 1.208l.117.137c.303.323.698.492 1.17.492 1.1 0 1.796-.676 3.696-3.641l2.175-3.4.454-.701-.139-.198C9.11 7.3 8.084 6.616 6.864 6.616zm10.196-.552l-.176.007c-.635.048-1.223.359-1.82.933l-.196.198c-.439.462-.887 1.064-1.367 1.807l.266.398c.18.274.362.56.55.858l.293.475 1.396 2.335.695 1.114c.583.926 1.03 1.6 1.408 2.082l.213.262c.282.326.529.54.777.673l.102.05c.227.1.457.138.718.138.176.002.35-.023.518-.073.338-.104.61-.32.813-.637l.095-.163.077-.162c.194-.459.29-1.06.29-1.785l-.006-.449c-.08-2.871-.938-5.372-2.2-6.798l-.176-.189c-.67-.683-1.444-1.074-2.27-1.074z"],
  minimax: ["M16.278 2c1.156 0 2.093.927 2.093 2.07v12.501a.74.74 0 00.744.709.74.74 0 00.743-.709V9.099a2.06 2.06 0 012.071-2.049A2.06 2.06 0 0124 9.1v6.561a.649.649 0 01-.652.645.649.649 0 01-.653-.645V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v7.472a2.037 2.037 0 01-2.048 2.026 2.037 2.037 0 01-2.048-2.026v-12.5a.785.785 0 00-.788-.753.785.785 0 00-.789.752l-.001 15.904A2.037 2.037 0 0113.441 22a2.037 2.037 0 01-2.048-2.026V18.04c0-.356.292-.645.652-.645.36 0 .652.289.652.645v1.934c0 .263.142.506.372.638.23.131.514.131.744 0a.734.734 0 00.372-.638V4.07c0-1.143.937-2.07 2.093-2.07zm-5.674 0c1.156 0 2.093.927 2.093 2.07v11.523a.648.648 0 01-.652.645.648.648 0 01-.652-.645V4.07a.785.785 0 00-.789-.78.785.785 0 00-.789.78v14.013a2.06 2.06 0 01-2.07 2.048 2.06 2.06 0 01-2.071-2.048V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v3.8a2.06 2.06 0 01-2.071 2.049A2.06 2.06 0 010 12.9v-1.378c0-.357.292-.646.652-.646.36 0 .653.29.653.646V12.9c0 .418.343.757.766.757s.766-.339.766-.757V9.099a2.06 2.06 0 012.07-2.048 2.06 2.06 0 012.071 2.048v8.984c0 .419.343.758.767.758.423 0 .766-.339.766-.758V4.07c0-1.143.937-2.07 2.093-2.07z"],
  nebius: ["M20 2.306v16.797s4-.242 4-4.815V2.306h-4zM4 22.001V5.204s-4 .242-4 4.816V22h4z","M16.318 16.51L11.286 4.94c-.824-1.872-2.168-2.926-4.077-2.926-1.908 0-3.211 1.54-3.211 3.19 0 0 2.405-.333 3.68 2.593l5.036 11.57c.821 1.87 2.168 2.926 4.075 2.926 1.905 0 3.211-1.541 3.211-3.19 0 0-2.406.333-3.682-2.594z"],
  nousresearch: ["M5.938 12.835c.127-.039.285.02.373.143.028.038.036.092.046.14.003.014-.02.033-.04.05-.124-.098-.24-.194-.354-.291-.011-.01-.016-.027-.025-.042zM8.396 9.412c.195-.032.39-.06.588-.05a.54.54 0 01.148.026c.202.071.402.147.601.224.028.01.05.036.075.055l-.013.027a9.203 9.203 0 01-.26-.089c-.115-.038-.213-.077-.315-.098-.25-.05-.25-.046-.292-.014l.574.144c.275.139.55.276.823.417.042.022.09.057.107.098.026.06.063.076.117.072.066-.006.132-.017.213-.027l-.04.086c.051.08.142.02.216.064-.074.13-.247.09-.334.199l.061.074-.12.087c0 .106-.038.168-.306.243l.026.085-.196.042.07.124h-.25l-.007.137c-.081-.01-.161-.018-.244-.027l-.053.123c-.027-.008-.052-.011-.073-.023-.067-.038-.128-.056-.195.006-.019.017-.063.014-.093.008-.026-.006-.05-.029-.07-.042-.11.095-.11.095-.208.003-.057.046-.12.074-.186.011-.063.027-.123-.02-.178-.014-.07.007-.097-.035-.133-.07l-.13.033c-.013-.236-.194-.19-.34-.203.005-.072.05-.092.095-.094a.474.474 0 01.159.022c.164.05.32.12.496.138.203.021.405.029.601-.015.265-.059.52-.149.707-.365.049-.056.083-.127.117-.195.019-.038.02-.084-.02-.116a1.397 1.397 0 00-.382-.217c.024.12-.031.182-.115.221 0 .014-.004.025 0 .03.08.115.084.16-.007.267a1.39 1.39 0 01-.218.211.477.477 0 01-.641-.05 1.36 1.36 0 01-.133-.152c-.078-.107-.076-.108-.033-.236-.165-.08-.128-.226-.104-.364.008-.05.028-.096.049-.163-.04.014-.067.017-.087.032a.897.897 0 00-.316.357c-.007.016-.01.034-.02.047-.012.015-.034.038-.045.035-.02-.006-.037-.027-.05-.045-.008-.012-.007-.032-.012-.057h-.126l.053-.172a14.82 14.82 0 00-.039-.049l.11-.284c-.06.026-.091.044-.124.051-.03.007-.064 0-.095 0 0-.031-.01-.07.004-.092.149-.22.305-.428.593-.476z","M8.06 10.788c-.003-.038-.004-.075.037-.062.016.006.034.048.028.067-.01.04-.038.032-.064-.005z","M11.981.009c.226-.012.453-.011.679 0 .247.01.495.024.74.062.401.064.798.157 1.19.273.463.138.92.299 1.356.511a7.31 7.31 0 012.948 2.642c.292.469.536.963.739 1.479.219.556.446 1.11.623 1.683.204.654.329 1.326.458 1.997.097.504.182 1.01.29 1.511.156.722.329 1.44.494 2.16.186.812.4 1.615.63 2.415.102.355.193.713.282 1.072.11.436.202.876.254 1.323.031.278.066.557.073.837a7.56 7.56 0 01-.017.88c-.037.413-.1.818-.226 1.212a5.017 5.017 0 01-.915 1.649l-.13.156.018.023c.043-.023.088-.041.127-.068.2-.138.373-.307.531-.49.4-.46.721-.973.975-1.529a3.59 3.59 0 00.325-1.72c-.024-.424-.097-.834-.3-1.213-.013-.027-.015-.06-.03-.121.05.035.082.048.101.072.107.13.22.258.315.398.33.494.46 1.052.486 1.64a3.75 3.75 0 01-.47 1.97c-.36.655-.887 1.14-1.526 1.506-.193.111-.394.21-.595.308-.157.078-.248.211-.318.365a.522.522 0 00-.033.406.359.359 0 01.013.139c-.005.077-.077.155-.14.162-.054.006-.125-.043-.15-.116a1.206 1.206 0 01-.06-.233c-.04-.314-.155-.6-.308-.87a3.906 3.906 0 00-.73-.91 2.129 2.129 0 00-.897-.524 4.093 4.093 0 00-.692-.131c-.075-.008-.15-.04-.22.01.18.06.363.11.538.18.434.173.82.43 1.18.728.308.255.58.543.794.884.098.155.186.315.227.496.027.123.042.25.067.375.013.062-.002.109-.053.144-.047.033-.122.034-.163-.01a.455.455 0 01-.08-.14c-.03-.073-.038-.159-.078-.225a7.314 7.314 0 00-1.423-1.664c-.16-.137-.329-.26-.537-.323-.376-.114-.753-.203-1.15-.154-.213.025-.427.032-.64.053a1.6 1.6 0 00-.736.278 5.14 5.14 0 00-.834.72c-.329.342-.642.699-.955 1.055-.136.155-.264.319-.314.531a5.227 5.227 0 00-.012.051.096.096 0 01-.09.076h-.31c-.046 0-.082-.048-.072-.094.023-.108.045-.216.07-.324.075-.325.19-.635.368-.917.024-.039.04-.088.104-.08l.01.049.027.077c.28-.435.571-.834.996-1.135.283-.204.584-.378.89-.55a.196.196 0 00-.098-.002c-.162.043-.325.084-.485.134-.402.124-.764.33-1.11.566-.147.1-.298.193-.414.333a7.314 7.314 0 00-1.07 1.767.845.845 0 00-.04.12.075.075 0 01-.072.056h-.494c-.04 0-.062-.051-.036-.082.123-.14.246-.282.377-.415.275-.281.58-.532.777-.884.027-.048.063-.09.095-.135.238-.333.54-.607.818-.902.082-.086.175-.16.26-.24.029-.027.053-.057.079-.085l-.018-.025-.135.041c-.034.017-.07.031-.102.05-.248.144-.494.292-.743.433-.408.23-.825.439-1.209.711-.281.2-.591.358-.889.533-.02.012-.044.015-.08.028-.015-.135.143-.201.108-.336-.033.014-.064.02-.085.038-.111.096-.227.19-.328.296-.148.157-.284.325-.425.488-.125.143-.25.286-.373.431A.153.153 0 019.89 24H8.762a.316.316 0 00.016-.042c.028-.09.085-.172.083-.28-.091-.018-.162.001-.212.077a4.45 4.45 0 00-.136.215c-.01.016-.024.03-.042.03h-.093c-.019 0-.029-.022-.017-.037.071-.088.14-.178.209-.268.001-.002-.006-.012-.012-.024-.014.004-.03.006-.045.013-.176.09-.352.181-.527.274a.363.363 0 01-.168.042H5.202c-.026 0-.039-.036-.019-.053.21-.178.402-.374.558-.605.335-.496.538-1.047.667-1.629.004-.02-.003-.043-.006-.091-.037.048-.059.072-.076.1a1.943 1.943 0 01-.334.415c-.28.258-.59.448-.983.464-.297.012-.588 0-.865-.127-.46-.21-.722-.57-.794-1.072-.025-.17-.017-.171-.182-.219A3.513 3.513 0 011.97 20.6a2.286 2.286 0 01-.808-1.13 3.569 3.569 0 01-.16-1.245c.002-.034.016-.067.024-.1.032.023.046.043.05.066.033.153.059.308.096.46.086.355.257.664.516.92.258.256.571.419.91.532.358.118.717.138 1.07-.016a1.89 1.89 0 00.621-.452c.328-.348.533-.76.648-1.223.009-.034.005-.071.007-.11-.015.006-.026.006-.03.011-.031.05-.064.1-.093.152-.284.502-.679.887-1.196 1.135-.351.17-.718.255-1.11.159a1.607 1.607 0 01-.971-.64 2.006 2.006 0 01-.368-.924 2.903 2.903 0 01.02-.886c.05-.439.466-1.17.742-1.271-.02.063-.035.112-.053.16-.043.116-.097.227-.13.345a1.901 1.901 0 00-.05.82c.033.212.09.416.204.6.147.236.346.407.62.465.11.023.225.014.338.018a.576.576 0 00.386-.131c.164-.128.282-.292.366-.481.168-.375.24-.777.309-1.179.05-.296.093-.594.133-.893.039-.281.071-.563.104-.845.026-.232.048-.464.074-.696.024-.228.052-.455.076-.683.024-.227.047-.455.069-.683.013-.14.022-.28.034-.42l.037-.417c.022-.25.041-.5.065-.748.008-.082-.02-.132-.09-.177a2.46 2.46 0 01-.492-.418c-.1-.109-.188-.228-.282-.342-.035-.042-.056-.097-.116-.118a2.084 2.084 0 00.275.597c.06.092.131.176.196.265.063.086.182.115.234.226-.028.003-.046.01-.06.006a4.74 4.74 0 01-.22-.057 2.71 2.71 0 01-1.287-.819c-.435-.487-.656-1.076-.71-1.723a5.206 5.206 0 01.014-1.06c.072-.602.22-1.186.45-1.745.155-.376.338-.741.526-1.102.205-.393.466-.75.765-1.076.512-.559 1.104-1.024 1.726-1.448.717-.49 1.478-.898 2.277-1.233C8.244.828 8.767.632 9.31.494c.655-.166 1.31-.33 1.982-.415.229-.03.458-.058.688-.07zm-1.847 22.82c-.07.06-.147.111-.207.18-.238.27-.464.549-.668.869l-.044.108a.177.177 0 00.093-.057c.174-.19.351-.378.519-.574.104-.122.195-.255.288-.386.024-.034.03-.08.046-.12l-.027-.02zm1.65-3.695a5.51 5.51 0 00-.653.593l-.37.386a.963.963 0 01-.377.25 1.372 1.372 0 01-.467.09c-.044 0-.087.006-.151.012.028.058.043.097.064.131.15.242.301.482.45.724.136.22.276.438.399.666.068.125.105.267.156.404.077.027.14-.018.202-.048.29-.135.579-.274.867-.412.213-.101.437-.186.636-.31.347-.215.68-.455 1.018-.685.015-.01.026-.028.042-.046-.023-.019-.038-.037-.056-.044-.287-.111-.527-.3-.77-.482a5.319 5.319 0 01-.506-.42 1.757 1.757 0 01-.41-.653c-.019-.049-.045-.095-.075-.156zm-5.847.264c-.06.096-.097.194-.132.293a3.38 3.38 0 01-.555 1.01c-.2.25-.455.412-.762.493-.23.06-.464.076-.7.07-.048-.002-.097.002-.158.005.016.04.021.066.035.085.1.145.23.246.4.295.157.046.316.034.498.023.181-.037.343-.115.485-.234.238-.199.402-.454.536-.732.175-.363.264-.751.342-1.144.01-.053.008-.11.011-.164zm14.945-4.586c.008.029.016.057.027.107.024.155.051.31.072.464.03.219.067.437.078.657.017.344.027.689-.014 1.033-.037.315-.063.633-.116.946a6.153 6.153 0 01-.46 1.518c-.008.018-.01.039-.02.082.047-.03.077-.042.098-.064.085-.083.17-.167.248-.255.271-.305.458-.66.596-1.043.18-.498.228-1.011.145-1.531-.103-.65-.33-1.263-.597-1.881a9.055 9.055 0 00-.024-.055l-.033.022zM5.797 8.29a.26.26 0 00.018.153c.124.251.25.501.379.75.025.049.066.09.03.163-.284.06-.578.119-.88.255.059.038.097.06.132.087.042.032.112.058.09.12-.01.033-.075.048-.117.072.017.01.043.021.067.036.166.102.33.207.447.368.138.192.229.404.188.644-.079.469-.306.85-.69 1.132-.054.04-.106.083-.161.122a.243.243 0 00-.103.245.77.77 0 00.055.195c.083.196.22.35.375.492.083.076.159.164.222.257a.37.37 0 01.025.377c-.023.05-.05.099-.076.148-.03.06-.028.111.022.162.041.042.08.089.112.138.038.058.078.079.147.05a.486.486 0 01.333-.006c.16.046.302.126.444.21.13.077.264.149.4.219.067.035.14.05.219.026.071-.022.124.01.145.076.02.064-.003.108-.074.139-.07.03-.137.063-.209.088-.1.035-.201.073-.314.077-.013-.107.11-.088.127-.159-.206-.126-.643-.145-.801-.034.063.112.035.21-.096.313-.13-.1-.025-.202.002-.3a.209.209 0 00-.249.17c-.015.101.067.216.178.224.108.007.218-.005.326-.012.06-.005.12-.027.199 0-.103.123-.248.127-.357.19.002.05.07.086.019.131-.053.048-.095-.001-.132-.03-.08-.063-.16-.126-.231-.197a.474.474 0 01-.157-.311.52.52 0 00-.043-.172c-.032-.074-.032-.137.033-.19-.018-.03-.028-.053-.045-.072a1.222 1.222 0 01-.196-.369c-.053-.137-.046-.264.048-.381.024-.03.05-.06.064-.095a.664.664 0 00.047-.168c.017-.165-.064-.287-.182-.387-.186-.156-.36-.322-.46-.551-.005-.011-.024-.017-.037-.026-.011.017-.024.027-.025.038-.019.185-.045.37-.052.557-.014.377.058.743.162 1.104.118.41.289.798.488 1.173.267.502.537 1.002.812 1.5.055.098.13.189.208.27.198.202.452.272.724.273.202 0 .404-.006.605-.026.295-.03.59-.073.884-.113.183-.025.365-.057.548-.08.21-.026.38.073.522.21.16.156.305.327.447.5.22.265.397.56.554.867.05.098.07.1.147.03.13-.121.26-.242.394-.36.067-.059.088-.12.067-.213a3.535 3.535 0 01-.085-.796c.002-.157.006-.314.018-.471.015-.224.03-.45.06-.672a59.114 59.114 0 01.362-2.298c.087-.493.182-.984.268-1.477.06-.347.118-.694.162-1.043.034-.273.055-.55.063-.825.011-.332.003-.665.002-.998 0-.077.004-.155-.01-.23-.028-.142-.01-.155-.162-.19a5.826 5.826 0 00-.607-.107c-.146-.018-.207-.053-.221-.19-.006-.049-.025-.098-.041-.146-.009-.025-.024-.048-.046-.09l-.025.264c-.009.096-.029.116-.127.115-.055 0-.11-.008-.164-.008-.476 0-.952-.008-1.426.032-.095.008-.173-.015-.226-.103-.04-.066-.088-.126-.134-.186-.063-.084-.086-.093-.182-.06-.195.068-.388.138-.582.21a2.71 2.71 0 00-.675.394.986.986 0 01-.323.168c-.033.01-.07.008-.127.013.02-.066.024-.114.047-.15.064-.105.135-.205.205-.306.023-.033.049-.063.073-.095l-.015-.023-.201.037c-.146.04-.296.07-.437.122-.148.053-.266.023-.386-.072a3.623 3.623 0 01-.733-.786l-.093-.132zm8.592 8.963l-.147.09c-.22.134-.44.266-.659.402-.093.058-.184.12-.27.188-.085.07-.124.161-.072.272.047.1.093.2.147.294.047.08.124.138.213.147.11.01.228.012.336-.012.217-.05.372-.205.528-.357a.291.291 0 00.087-.308c-.046-.18-.079-.365-.118-.547-.011-.052-.027-.103-.045-.169zm-.257-2.409c-.12.291-.205.597-.325.91-.151.433-.294.87-.435 1.323.036-.01.054-.01.067-.018.261-.16.522-.324.785-.484.054-.033.071-.078.065-.138-.012-.13-.024-.262-.034-.393l-.068-.886c-.008-.103-.02-.206-.029-.31-.009 0-.017-.002-.026-.004zm3.081-8.13l.099.285c.08.231.159.463.24.714l.58 1.952c.187.63.372 1.262.558 1.893.114.382.235.762.343 1.146.072.257.126.519.186.799.044.206.087.413.127.64.034.106.023.226.077.325l.025-.006-.068-.362c-.038-.206-.077-.412-.113-.638-.015-.07-.029-.141-.046-.211-.095-.396-.177-.796-.29-1.187-.196-.685-.413-1.364-.618-2.046-.165-.549-.322-1.1-.488-1.648-.069-.227-.15-.45-.226-.695l-.117-.336c-.037-.107-.075-.216-.115-.322-.04-.106-.084-.21-.127-.314a7.558 7.558 0 01-.027.01zM6.225 14.304c-.063-.001-.115.014-.134.083a.35.35 0 00.41.012 4.533 4.533 0 00-.276-.095zM5.23 11.98c-.026-.027-.057-.048-.075.002-.012.032-.007.07-.01.113.082-.037.082-.037.085-.115zm.062-1.189a.135.135 0 00-.088.056.197.197 0 00-.025.11c.005.152.01.306.026.457a.751.751 0 00.066.218c.061.136.157.167.288.101.055-.027.06-.054.025-.11a4.52 4.52 0 01-.129-.211c-.015-.068-.066-.131-.033-.207.04-.09-.076-.116-.074-.19V10.874c-.003-.038-.006-.087-.056-.083zm-.017-.968a.867.867 0 00-.467.127c-.076.045-.084.07-.05.158.034.087.07.173.115.254.064.117.09.125.21.077a.657.657 0 01.336-.053c.202.022.357.136.504.264l.092.077c.007-.006.014-.013.022-.018-.019-.105-.035-.226-.149-.264-.157-.053-.324-.075-.508-.117l-.24-.005c.24-.169.452-.044.687.009-.063-.115-.153-.147-.23-.193-.082-.05-.17-.092-.25-.144-.06-.037-.12-.08-.072-.172zm10.233.325c-.23-.01-.427.08-.608.211-.034.026-.06.065-.105.117.087.026.15.046.232.065.044-.015.088-.03.13-.046.306-.114.61-.115.904.031.126.063.237.04.366-.005-.02-.031-.03-.054-.045-.071a.986.986 0 00-.448-.273c-.14-.044-.284-.024-.426-.03zM7.99 6.483a.308.308 0 00.002.133c.08.321.156.643.242.962.104.387.27.75.456 1.103.02.037.061.08.098.087a.404.404 0 00.253-.051l-.472-.84c-.23-.448-.405-.92-.579-1.394zM10.397.497c-.2-.008-.405.004-.603.034-.236.035-.47.087-.7.152-.287.08-.569.18-.852.273-.04.013-.074.038-.11.058.028.014.05.018.07.014.287-.068.58-.085.873-.09.134-.002.269.009.402.025.19.024.382.048.57.09.456.104.874.3 1.265.556.464.306.888.66 1.257 1.078.205.232.395.475.56.739.17.274.315.561.449.856.273.601.456 1.232.6 1.876.04.173.07.348.1.524.017.104.065.167.17.19.122.028.2.105.22.251-.003.102-.06.174-.129.24a1.065 1.065 0 00-.268.358.164.164 0 00.083-.039c.08-.086.162-.172.235-.265a.56.56 0 00.13-.333c.009-.05.022-.1.024-.15.007-.124-.017-.15-.143-.168-.025-.004-.049-.014-.073-.015-.082-.007-.125-.063-.137-.131-.033-.198-.004-.355.247-.408.086-.018.174-.03.26-.042.158-.023.315-.053.473-.067.14-.012.19.033.226.167.008.029.018.057.021.087.019.179-.008.225-.141.288-.027.013-.055.024-.078.042a.148.148 0 00-.051.067c-.039.144.073.382.206.445l.673.32c.023.011.05.015.075.023l.018-.026c-.015-.008-.032-.013-.044-.024a2.27 2.27 0 00-.544-.32 4.898 4.898 0 00-.173-.075.203.203 0 01-.126-.191c-.003-.085.045-.154.128-.187l.059-.025c.099-.044.118-.076.112-.187a.384.384 0 00-.008-.063c-.067-.294-.123-.59-.205-.88a9.478 9.478 0 00-.826-2.036 7.465 7.465 0 00-1.39-1.805 4.536 4.536 0 00-1.177-.824 3.656 3.656 0 00-1.016-.328 6.155 6.155 0 00-.712-.074zm6.719 5.955c.01.014.018.028.038.034l-.022-.044-.016.01zM4.103 3.917a.062.062 0 01-.03.012.455.455 0 01-.04.039c-.01.01-.02.02-.045.04l-.363.354c-.088.085-.17.178-.266.253-.284.22-.425.53-.544.855a.132.132 0 00-.007.071c.013.055.033.108.052.168l.074.026c-.017.056-.03.105-.047.152-.058.164-.118.327-.175.491-.005.015.008.036.019.077.08-.175.158-.33.225-.489.228-.544.484-1.074.819-1.561.09-.133.182-.266.283-.401.004-.006.007-.013.022-.03.001-.016.003-.032.015-.04l.008-.017zm12.976 2.408a.023.023 0 01.009.019.073.073 0 00-.006.01.188.188 0 00.007.02l.018.022c.002-.007.007-.016.005-.021-.003-.01-.012-.018-.02-.038a1.331 1.331 0 01-.013-.012zM4.199 4.48c-.003.004-.008.008-.027.014-.005.013-.011.025-.031.047a2.085 2.085 0 01-.124.167c-.048.07-.116.055-.181.041-.134-.028-.228.016-.287.143-.089.187-.187.37-.273.56-.049.108-.11.216-.118.36.081.003.154.007.228.008h.228a2.563 2.563 0 01-.079.264c-.01.052-.022.103-.033.155l.02.004c.018-.046.037-.092.067-.153.066-.142.13-.285.2-.426.02-.04.034-.1.116-.092 0 .043.004.084 0 .124-.005.045-.017.09-.028.143.141.043.086.174.115.269.102-.022.104-.195.248-.144v.205l.017.002.439-1.059c-.13 0-.246-.02-.358.033-.024.011-.058-.001-.108-.004.075-.15.139-.278.211-.417a.128.128 0 01.025-.036c0-.015-.001-.03.008-.038l.006-.02c-.005.006-.01.011-.028.017-.004.012-.009.024-.026.045a.085.085 0 01-.032.033c-.123.157-.09.164-.258.106-.079-.027-.078-.028-.047-.144.028-.046.056-.093.098-.15 0-.016-.001-.032.007-.042L4.2 4.48zm2.073-.67c-.003.006-.007.011-.027.016-.094.125-.194.246-.28.377-.155.238-.301.481-.451.723-.14.224-.345.368-.575.481-.017.008-.04.006-.079.011.012-.059.016-.109.033-.153a6.076 6.076 0 01.229-.518l-.007-.02a.138.138 0 01-.035.025c-.028.05-.055.1-.093.164-.26.424-.443.817-.442.95.024.004.048.011.073.013.177.013.188.007.26-.165.03-.07.077-.12.147-.15l.175-.07c.044-.018.085-.057.146-.032.003.05-.01.11.014.145.042.062.044.125.047.193.002.049.017.098.026.147.029-.034.039-.065.05-.097.142-.39.277-.782.428-1.17.1-.256.22-.504.33-.756.013-.03.013-.067.03-.092V3.81zm3.987-.34c0 .045.01.084.021.123.042.16.094.318.124.48.024.133.023.27.028.406 0 .033-.019.067-.032.11-.094-.058-.047-.158-.106-.215h-.125c-.015.072-.01.152-.046.2-.066.085-.155.154-.236.227-.043.038-.078.018-.103-.025l-.046-.087c-.065.035-.117.069-.172.093-.116.051-.235.095-.35.147-.085.038-.09.053-.07.147.014.075.034.148.047.223.013.072.05.109.123.124.233.05.462.115.657.265.058-.102.058-.102.168-.151.03-.014.06-.03.092-.042.08-.03.115-.017.15.06.023.048.041.098.066.158.06-.14-.042-.267.017-.416.157.18.24.39.375.567a.235.235 0 00.022-.098c.002-.124 0-.247.002-.371 0-.034.013-.067.02-.1l.032-.003c.11.155.13.354.226.52a3.036 3.036 0 00-.01-.392c-.004-.045 0-.074.05-.088.08.036.116.14.215.158-.03-.275-.423-1.137-.798-1.635-.114-.127-.2-.28-.34-.386zm-2.667.696c-.019.034-.03.05-.037.067-.061.185-.125.37-.18.556-.031.105-.087.169-.195.19-.09.019-.178.052-.268.073-.038.009-.089.015-.118-.003-.024-.016-.025-.069-.036-.106-.064.076-.082.087-.17.047-.133-.062-.262-.135-.393-.201-.048-.025-.093-.063-.17-.03-.043.12-.091.25-.137.382-.099.28-.087.242.095.453.046.048.102.03.154.023.054-.009.106-.03.16-.036.13-.013.26-.08.367-.015.204-.064.387-.122.571-.178.05-.015.089.005.114.054.022.042.034.093.082.121.038-.056-.013-.128.063-.178l.14.241-.042-1.46zm.278.358c-.096-.01-.107.01-.11.108-.002.038-.003.078.002.115.03.2.099.386.174.57.002.006.012.01.022.015l.078-.05c.052.036.081.088.153.088.205-.002.41.014.616.012.099-.001.158.042.205.12.018.03.024.077.088.066l-.08-.394c-.05-.195-.085-.395-.172-.589-.057.057-.114.068-.18.046a.72.72 0 00-.135-.028c-.22-.028-.44-.059-.66-.08zm10.254-1.727c.089.163.155.316.139.491-.016.168.026.342-.044.516-.047-.033-.088-.082-.112-.075-.117.035-.164-.057-.227-.115a4.772 4.772 0 01-.286-.29l-.104-.113a4.856 4.856 0 01-.023.019c.035.046.07.093.11.156.04.064.084.127.122.193.034.058.065.118.031.205-.082-.01-.164-.019-.246-.032-.06-.01-.101 0-.124.07-.031.098-.037.096-.15.09.02.042.036.08.057.116.041.074.03.138-.03.196-.06.06-.118.122-.178.181a.175.175 0 01-.185.046c-.222-.061-.447-.113-.67-.174-.032-.009-.063-.04-.086-.068-.03-.04-.052-.087-.08-.13-.044-.07-.09-.138-.136-.207a.18.18 0 00-.014.105c.012.127.03.253.035.38.005.1-.024.12-.121.104-.104-.017-.206-.04-.31-.058-.064-.012-.131-.028-.202.03l.081.208c.09 0 .166-.01.237.002a.819.819 0 01.458.251c.078.083.154.168.241.26l.018-.005c-.004-.006-.008-.013-.01-.04.014-.056-.062-.118.018-.178.031.03.064.057.088.09.058.078.111.159.169.257l.089.141.024-.013a2093.819 2093.819 0 01-.427-.934c.055.007.083.007.108.016.193.07.385.142.577.216.074.028.147.06.219.094.062.028.112.018.157-.033.05-.056.102-.112.154-.167.05-.051.095-.046.132.014.016.025.026.053.04.08.071.138.143.277.217.433l.159.308.025-.011c-.044-.106-.07-.218-.138-.334-.057-.182-.168-.346-.206-.545.136.034.362.326.567.732l.057.074.018-.011a1.563 1.563 0 01-.052-.127c-.046-.145-.097-.29-.136-.436-.022-.083-.036-.173.022-.26l.109.058-.026-.207.027-.016c.022.02.05.036.065.06.073.108.143.22.215.33.01.016.029.029.043.043-.036-.217-.2-.38-.229-.626l.155.112c.014-.166.012-.319.042-.465.032-.158-.023-.297-.063-.445.024.004.036.006.055.025.092.124.183.249.277.371.02.027.05.047.069.087l.04.063.019-.015a.293.293 0 01-.053-.082 27.922 27.922 0 01-.332-.49c-.221-.311-.363-.467-.485-.521zm-6.57.327c-.003.161.092.275.069.415l-.368.087c.09.139.032.237-.052.331-.05.057-.092.122-.143.178-.037.04-.046.078-.018.126l.16.275c.029.048.072.066.128.064.076-.003.152 0 .228-.001.116-.003.216.022.275.137.006.014.02.024.044.052.004-.059-.003-.098.01-.13.016-.04.04-.099.072-.108.084-.023.173-.024.26-.03.013-.001.027.018.04.029l.071.065c.019-.11-.082-.198-.024-.31l.126.04c-.026-.123-.07-.245-.071-.366 0-.123.051-.243.115-.36.107.062.16.156.234.253.183.265.36.533.494.834.165-.078.27.068.407.088-.003-.106-.133-.441-.197-.492a.142.142 0 00-.102-.028c-.06.011-.119.039-.191.063-.025-.039-.056-.078-.077-.122a3.936 3.936 0 00-.473-.783c-.076-.094-.16-.182-.228-.26l-.391.285c-.049.035-.094.03-.132-.017l-.169-.207c-.025-.03-.053-.059-.097-.108z"],
  novita: ["M9.167 4.17v5.665L0 19.003h9.167v-5.666l5.666 5.666H24L9.167 4.17z"],
  nvidia: ["M10.212 8.976V7.62c.127-.01.256-.017.388-.021 3.596-.117 5.957 3.184 5.957 3.184s-2.548 3.647-5.282 3.647a3.227 3.227 0 01-1.063-.175v-4.109c1.4.174 1.681.812 2.523 2.258l1.873-1.627a4.905 4.905 0 00-3.67-1.846 6.594 6.594 0 00-.729.044m0-4.476v2.025c.13-.01.259-.019.388-.024 5.002-.174 8.261 4.226 8.261 4.226s-3.743 4.69-7.643 4.69c-.338 0-.675-.031-1.007-.092v1.25c.278.038.558.057.838.057 3.629 0 6.253-1.91 8.794-4.169.421.347 2.146 1.193 2.501 1.564-2.416 2.083-8.048 3.763-11.24 3.763-.308 0-.603-.02-.894-.048V19.5H24v-15H10.21zm0 9.756v1.068c-3.356-.616-4.287-4.21-4.287-4.21a7.173 7.173 0 014.287-2.138v1.172h-.005a3.182 3.182 0 00-2.502 1.178s.615 2.276 2.507 2.931m-5.961-3.3c1.436-1.935 3.604-3.148 5.961-3.336V6.523C5.81 6.887 2 10.723 2 10.723s2.158 6.427 8.21 7.015v-1.166C5.77 16 4.25 10.958 4.25 10.958h-.002z"],
  ollama: ["M7.905 1.09c.216.085.411.225.588.41.295.306.544.744.734 1.263.191.522.315 1.1.362 1.68a5.054 5.054 0 012.049-.636l.051-.004c.87-.07 1.73.087 2.48.474.101.053.2.11.297.17.05-.569.172-1.134.36-1.644.19-.52.439-.957.733-1.264a1.67 1.67 0 01.589-.41c.257-.1.53-.118.796-.042.401.114.745.368 1.016.737.248.337.434.769.561 1.287.23.934.27 2.163.115 3.645l.053.04.026.019c.757.576 1.284 1.397 1.563 2.35.435 1.487.216 3.155-.534 4.088l-.018.021.002.003c.417.762.67 1.567.724 2.4l.002.03c.064 1.065-.2 2.137-.814 3.19l-.007.01.01.024c.472 1.157.62 2.322.438 3.486l-.006.039a.651.651 0 01-.747.536.648.648 0 01-.54-.742c.167-1.033.01-2.069-.48-3.123a.643.643 0 01.04-.617l.004-.006c.604-.924.854-1.83.8-2.72-.046-.779-.325-1.544-.8-2.273a.644.644 0 01.18-.886l.009-.006c.243-.159.467-.565.58-1.12a4.229 4.229 0 00-.095-1.974c-.205-.7-.58-1.284-1.105-1.683-.595-.454-1.383-.673-2.38-.61a.653.653 0 01-.632-.371c-.314-.665-.772-1.141-1.343-1.436a3.288 3.288 0 00-1.772-.332c-1.245.099-2.343.801-2.67 1.686a.652.652 0 01-.61.425c-1.067.002-1.893.252-2.497.703-.522.39-.878.935-1.066 1.588a4.07 4.07 0 00-.068 1.886c.112.558.331 1.02.582 1.269l.008.007c.212.207.257.53.109.785-.36.622-.629 1.549-.673 2.44-.05 1.018.186 1.902.719 2.536l.016.019a.643.643 0 01.095.69c-.576 1.236-.753 2.252-.562 3.052a.652.652 0 01-1.269.298c-.243-1.018-.078-2.184.473-3.498l.014-.035-.008-.012a4.339 4.339 0 01-.598-1.309l-.005-.019a5.764 5.764 0 01-.177-1.785c.044-.91.278-1.842.622-2.59l.012-.026-.002-.002c-.293-.418-.51-.953-.63-1.545l-.005-.024a5.352 5.352 0 01.093-2.49c.262-.915.777-1.701 1.536-2.269.06-.045.123-.09.186-.132-.159-1.493-.119-2.73.112-3.67.127-.518.314-.95.562-1.287.27-.368.614-.622 1.015-.737.266-.076.54-.059.797.042zm4.116 9.09c.936 0 1.8.313 2.446.855.63.527 1.005 1.235 1.005 1.94 0 .888-.406 1.58-1.133 2.022-.62.375-1.451.557-2.403.557-1.009 0-1.871-.259-2.493-.734-.617-.47-.963-1.13-.963-1.845 0-.707.398-1.417 1.056-1.946.668-.537 1.55-.849 2.485-.849zm0 .896a3.07 3.07 0 00-1.916.65c-.461.37-.722.835-.722 1.25 0 .428.21.829.61 1.134.455.347 1.124.548 1.943.548.799 0 1.473-.147 1.932-.426.463-.28.7-.686.7-1.257 0-.423-.246-.89-.683-1.256-.484-.405-1.14-.643-1.864-.643zm.662 1.21l.004.004c.12.151.095.37-.056.49l-.292.23v.446a.375.375 0 01-.376.373.375.375 0 01-.376-.373v-.46l-.271-.218a.347.347 0 01-.052-.49.353.353 0 01.494-.051l.215.172.22-.174a.353.353 0 01.49.051zm-5.04-1.919c.478 0 .867.39.867.871a.87.87 0 01-.868.871.87.87 0 01-.867-.87.87.87 0 01.867-.872zm8.706 0c.48 0 .868.39.868.871a.87.87 0 01-.868.871.87.87 0 01-.867-.87.87.87 0 01.867-.872zM7.44 2.3l-.003.002a.659.659 0 00-.285.238l-.005.006c-.138.189-.258.467-.348.832-.17.692-.216 1.631-.124 2.782.43-.128.899-.208 1.404-.237l.01-.001.019-.034c.046-.082.095-.161.148-.239.123-.771.022-1.692-.253-2.444-.134-.364-.297-.65-.453-.813a.628.628 0 00-.107-.09L7.44 2.3zm9.174.04l-.002.001a.628.628 0 00-.107.09c-.156.163-.32.45-.453.814-.29.794-.387 1.776-.23 2.572l.058.097.008.014h.03a5.184 5.184 0 011.466.212c.086-1.124.038-2.043-.128-2.722-.09-.365-.21-.643-.349-.832l-.004-.006a.659.659 0 00-.285-.239h-.004z"],
  openai: ["M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"],
  opencode: ["M16 6H8v12h8V6zm4 16H4V2h16v20z"],
  openrouter: ["M18.654 3.87a5.087 5.087 0 110 10.174L23.7 19.09c.64.641.187 1.737-.72 1.737H8.48a8.479 8.479 0 010-16.958h10.175zM8.479 7.26a5.087 5.087 0 100 10.176 5.087 5.087 0 000-10.175z"],
  qwen: ["M12.604 1.34c.393.69.784 1.382 1.174 2.075a.18.18 0 00.157.091h5.552c.174 0 .322.11.446.327l1.454 2.57c.19.337.24.478.024.837-.26.43-.513.864-.76 1.3l-.367.658c-.106.196-.223.28-.04.512l2.652 4.637c.172.301.111.494-.043.77-.437.785-.882 1.564-1.335 2.34-.159.272-.352.375-.68.37-.777-.016-1.552-.01-2.327.016a.099.099 0 00-.081.05 575.097 575.097 0 01-2.705 4.74c-.169.293-.38.363-.725.364-.997.003-2.002.004-3.017.002a.537.537 0 01-.465-.271l-1.335-2.323a.09.09 0 00-.083-.049H4.982c-.285.03-.553-.001-.805-.092l-1.603-2.77a.543.543 0 01-.002-.54l1.207-2.12a.198.198 0 000-.197 550.951 550.951 0 01-1.875-3.272l-.79-1.395c-.16-.31-.173-.496.095-.965.465-.813.927-1.625 1.387-2.436.132-.234.304-.334.584-.335a338.3 338.3 0 012.589-.001.124.124 0 00.107-.063l2.806-4.895a.488.488 0 01.422-.246c.524-.001 1.053 0 1.583-.006L11.704 1c.341-.003.724.032.9.34zm-3.432.403a.06.06 0 00-.052.03L6.254 6.788a.157.157 0 01-.135.078H3.253c-.056 0-.07.025-.041.074l5.81 10.156c.025.042.013.062-.034.063l-2.795.015a.218.218 0 00-.2.116l-1.32 2.31c-.044.078-.021.118.068.118l5.716.008c.046 0 .08.02.104.061l1.403 2.454c.046.081.092.082.139 0l5.006-8.76.783-1.382a.055.055 0 01.096 0l1.424 2.53a.122.122 0 00.107.062l2.763-.02a.04.04 0 00.035-.02.041.041 0 000-.04l-2.9-5.086a.108.108 0 010-.113l.293-.507 1.12-1.977c.024-.041.012-.062-.035-.062H9.2c-.059 0-.073-.026-.043-.077l1.434-2.505a.107.107 0 000-.114L9.225 1.774a.06.06 0 00-.053-.031zm6.29 8.02c.046 0 .058.02.034.06l-.832 1.465-2.613 4.585a.056.056 0 01-.05.029.058.058 0 01-.05-.029L8.498 9.841c-.02-.034-.01-.052.028-.054l.216-.012 6.722-.012z"],
  stepfun: ["M12 0C5.372 0 0 5.372 0 12s5.372 12 12 12 12-5.372 12-12S18.628 0 12 0zM8.762 19.614H4.376v-4.386h4.386v4.386zm5.423 0H9.798v-4.386h4.387v4.386zm0-5.42H9.798V9.81h4.387v4.386zm0-5.418H9.798V4.39h4.387v4.386zm5.422-.004h-4.386V4.386h4.386v4.386z"],
  tencentcloud: ["M20.0483 17.1416C19.6945 17.4914 18.987 18.0161 17.7488 18.0161C17.2182 18.0161 16.5991 18.0161 16.3338 18.0161C15.98 18.0161 13.3268 18.0161 10.143 18.0161C12.4424 15.8298 14.3881 13.9932 14.565 13.8183C14.7419 13.6434 15.1841 13.2061 15.6263 12.8563C16.5107 12.0692 17.2182 11.9817 17.8373 11.9817C18.7217 11.9817 19.4292 12.3316 20.0483 12.8563C21.2864 13.9932 21.2864 16.0047 20.0483 17.1416ZM21.5518 11.457C20.6674 10.495 19.3408 9.88281 17.9257 9.88281C16.6875 9.88281 15.6263 10.3201 14.6534 11.0197C14.2997 11.3695 13.769 11.7194 13.3268 12.2441C12.9731 12.5939 5.36719 19.9401 5.36719 19.9401C5.80939 20.0276 6.34003 20.0276 6.78223 20.0276C7.22443 20.0276 16.0685 20.0276 16.4222 20.0276C17.1298 20.0276 17.6604 20.0276 18.191 19.9401C19.3408 19.8527 20.4905 19.4154 21.4633 18.5409C23.4975 16.6168 23.4975 13.381 21.5518 11.457Z","M9.1701 10.9323C8.19726 10.2326 7.22442 9.88281 6.07469 9.88281C4.65965 9.88281 3.33304 10.495 2.44864 11.457C0.502952 13.4685 0.502952 16.6168 2.53708 18.6283C3.42148 19.4154 4.30589 19.8527 5.36717 19.9401L7.4013 18.0161C7.04754 18.0161 6.60533 18.0161 6.25157 18.0161C5.10185 17.9287 4.39433 17.5789 3.95212 17.1416C2.71396 15.9172 2.71396 13.9932 3.86368 12.7688C4.48277 12.1566 5.19029 11.8943 6.07469 11.8943C6.60533 11.8943 7.4013 11.9817 8.19726 12.7688C8.55102 13.1186 9.52386 13.8183 9.87763 14.1681H9.96607L11.2927 12.8563V12.7688C10.6736 12.1566 9.70075 11.3695 9.1701 10.9323Z","M18.4564 8.74536C17.4836 6.12171 14.9188 4.28516 12.0003 4.28516C8.5511 4.28516 5.80945 6.82135 5.27881 9.96973C5.54413 9.96973 5.80945 9.88228 6.16321 9.88228C6.51697 9.88228 6.95917 9.96973 7.31294 9.96973C7.75514 7.78336 9.70082 6.20917 12.0003 6.20917C13.946 6.20917 15.6263 7.34608 16.4223 9.00773C16.4223 9.00773 16.5107 9.09518 16.5107 9.00773C17.1298 8.92027 17.8373 8.74536 18.4564 8.74536C18.4564 8.83282 18.4564 8.83282 18.4564 8.74536Z"],
  upstage: ["M19.763 0l-.373 1.297h2.594L22.354 0h-2.591z","M16.192 2.27l-.376 1.298h5.52l.37-1.298h-5.514z","M12.897 4.54l-.377 1.298h8.167l.37-1.297h-8.16z","M2.85 6.81l-.377 1.298h17.565l.37-1.297H2.85z","M3.884 9.081l-.376 1.297H19.39l.37-1.297H3.883z","M4.088 24l.376-1.297H1.866L1.5 24h2.588z","M7.662 21.73l.376-1.298H2.515L2.15 21.73h5.513z","M10.957 19.46l.377-1.298h-8.17l-.367 1.297h8.16z","M21.005 17.19l.376-1.298H3.812l-.366 1.297h17.559z","M19.967 14.919l.376-1.297H4.461l-.366 1.297h15.872z","M18.787 12.649l.376-1.298H4.26l-.366 1.298h14.893z"],
  vercel: ["M12 0l12 20.785H0L12 0z"],
  vertexai: ["M11.995 20.216a1.892 1.892 0 100 3.785 1.892 1.892 0 000-3.785zm0 2.806a.927.927 0 11.927-.914.914.914 0 01-.927.914z","M21.687 14.144c.237.038.452.16.605.344a.978.978 0 01-.18 1.3l-8.24 6.082a1.892 1.892 0 00-1.147-1.508l8.28-6.08a.991.991 0 01.682-.138z","M10.122 21.842l-8.217-6.066a.952.952 0 01-.206-1.287.978.978 0 011.287-.206l8.28 6.08a1.893 1.893 0 00-1.144 1.479z","M4.273 4.475a.978.978 0 01-.965-.965V1.09a.978.978 0 111.943 0v2.42a.978.978 0 01-.978.965zM4.247 13.034a.978.978 0 100-1.956.978.978 0 000 1.956zM4.247 10.19a.978.978 0 100-1.956.978.978 0 000 1.956zM4.247 7.332a.978.978 0 100-1.956.978.978 0 000 1.956z","M19.718 7.307a.978.978 0 01-.965-.979v-2.42a.965.965 0 011.93 0v2.42a.964.964 0 01-.965.979zM19.743 13.047a.978.978 0 100-1.956.978.978 0 000 1.956zM19.743 10.151a.978.978 0 100-1.956.978.978 0 000 1.956zM19.743 2.068a.978.978 0 100-1.956.978.978 0 000 1.956z","M11.995 15.917a.978.978 0 01-.965-.965v-2.459a.978.978 0 011.943 0v2.433a.976.976 0 01-.978.991zM11.995 18.762a.978.978 0 100-1.956.978.978 0 000 1.956zM11.995 10.64a.978.978 0 100-1.956.978.978 0 000 1.956zM11.995 7.783a.978.978 0 100-1.956.978.978 0 000 1.956z","M15.856 10.177a.978.978 0 01-.965-.965v-2.42a.977.977 0 011.702-.763.979.979 0 01.241.763v2.42a.978.978 0 01-.978.965zM15.869 4.913a.978.978 0 100-1.956.978.978 0 000 1.956zM15.869 15.853a.978.978 0 100-1.956.978.978 0 000 1.956zM15.869 12.996a.978.978 0 100-1.956.978.978 0 000 1.956z","M8.121 15.853a.978.978 0 100-1.956.978.978 0 000 1.956zM8.121 7.783a.978.978 0 100-1.956.978.978 0 000 1.956zM8.121 4.913a.978.978 0 100-1.957.978.978 0 000 1.957zM8.134 12.996a.978.978 0 01-.978-.94V9.611a.965.965 0 011.93 0v2.445a.966.966 0 01-.952.94z"],
  xai: ["M6.469 8.776L16.512 23h-4.464L2.005 8.776H6.47zm-.004 7.9l2.233 3.164L6.467 23H2l4.465-6.324zM22 2.582V23h-3.659V7.764L22 2.582zM22 1l-9.952 14.095-2.233-3.163L17.533 1H22z"],
  xiaomimimo: ["M.958 15.936a.459.459 0 01.459.44v2.729a.46.46 0 01-.918 0v-2.729a.459.459 0 01.459-.44zm4.814-2.035a.46.46 0 01.553.45v4.754a.458.458 0 11-.918 0V15.48L3.74 17.202a.462.462 0 01-.655.016.462.462 0 01-.065-.082L.628 14.67a.459.459 0 01.658-.637l2.124 2.187 2.127-2.188a.46.46 0 01.235-.13zm2.068.004a.46.46 0 01.458.445v4.755a.46.46 0 01-.458.458.459.459 0 01-.458-.458V14.35a.459.459 0 01.458-.445zm1.973 2.014a.46.46 0 01.46.457v2.729a.46.46 0 01-.784.324.46.46 0 01-.134-.324v-2.729a.46.46 0 01.458-.458zm.002-2.045a.458.458 0 01.328.157l2.127 2.19 2.125-2.19a.459.459 0 01.784.318v4.756a.46.46 0 01-.455.458.46.46 0 01-.458-.458V15.48l-1.667 1.723a.46.46 0 01-.65.008l-.005-.005c0-.002-.002-.002-.004-.003l-2.455-2.534a.46.46 0 01-.008-.667.461.461 0 01.338-.128zm6.797 1.206a.46.46 0 01.53.651A1.966 1.966 0 0019.81 18.4a.462.462 0 01.623.18.46.46 0 01-.181.624 2.863 2.863 0 01-1.38.353l-.142-.004a2.88 2.88 0 01-2.393-4.263.461.461 0 01.274-.21zm.864-.931a2.884 2.884 0 013.915 3.914.46.46 0 01-.402.24l-.057-.004a.458.458 0 01-.164-.055.46.46 0 01-.182-.622 1.967 1.967 0 00-2.669-2.67.459.459 0 11-.441-.803zM9.59 6.368c1.481 0 1.696 1.202 1.696 1.654v2.648h-.917v-.432c-.26.346-.792.535-1.36.535-.133 0-1.289-.03-1.384-1.136-.082-.932.675-1.61 2.053-1.61h.691c0-.563-.367-.886-.983-.886-.44.013-.864.174-1.2.458l-.36-.664c.484-.379 1.012-.567 1.764-.567zm4.427.1c1.263 0 2.082.97 2.083 2.15 0 1.181-.824 2.154-2.083 2.154-1.26 0-2.084-.972-2.084-2.152 0-1.18.82-2.153 2.084-2.153zm6.801.015c.68 0 1.202.465 1.197 1.548v2.642H21.1V8.29c0-.312-.002-.98-.63-.98s-.628.667-.628.838v2.524h-.89V8.148c0-.17-.001-.838-.63-.838-.628 0-.628.668-.628.98v2.383h-.917v-4.03h.917V7a1.22 1.22 0 01.947-.516c.398 0 .76.193.982.686a1.321 1.321 0 011.195-.686zm-18.093.872l1.457-1.772H5.32L3.311 8.07l2.14 2.602H4.24L2.725 8.796 1.21 10.672H0L2.138 8.07.13 5.583h1.138l1.458 1.772zm4.149 3.317h-.916V6.644h.916v4.028zm16.99 0h-.916V6.644h.916v4.028zM9.925 8.71c-1.055 0-1.359.412-1.326.742.032.329.324.537.757.537a1.013 1.013 0 001.014-.968l.002-.31h-.447zM14.018 7.3c-.663 0-1.184.487-1.184 1.32 0 .832.52 1.32 1.184 1.32.662 0 1.182-.49 1.182-1.32 0-.832-.52-1.32-1.182-1.32zM6.417 5.001a.568.568 0 01.587.582.588.588 0 01-1.175 0A.57.57 0 016.417 5zm16.991 0a.57.57 0 01.592.582.588.588 0 01-1.174 0 .57.57 0 01.357-.542.572.572 0 01.225-.04z"],
  zai: ["M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z"],
};
// Hermes provider ids and their registry aliases (hermes_cli.auth.PROVIDER_REGISTRY) mapped to a mark. Actual Computer, GMI Cloud,
// Ramp Router and Solstice have no published mark and show none.
const PROVIDER_MARKS = {"ai-gateway": 'vercel', alibaba: 'qwen', "alibaba-cloud-cn": 'alibabacloud', "alibaba-cn": 'alibabacloud', "alibaba-coding-cn": 'alibabacloud', "alibaba-coding-plan": 'alibabacloud', "alibaba-coding-plan-cn": 'alibabacloud', "alibaba-token-plan": 'alibabacloud', "alibaba-token-plan-cn": 'alibabacloud', "azure-foundry": 'azureai', "claude-subscription-directsdk-experimental": 'anthropic', "commandcode-anthropic": 'commandcode', "commandcode-chat": 'commandcode', "commandcode-claude": 'commandcode', copilot: 'githubcopilot', "copilot-acp": 'githubcopilot', "dashscope-cn": 'alibabacloud', "dashscope-coding-cn": 'alibabacloud', "dashscope-token-plan": 'alibabacloud', "dashscope-token-plan-cn": 'alibabacloud', "deep-infra": 'deepinfra', "deepinfra-ai": 'deepinfra', "fireworks-ai": 'fireworks', fw: 'fireworks', google: 'gemini', "kimi-coding": 'kimi', "kimi-coding-cn": 'kimi', "meta-ai": 'meta', "minimax-cn": 'minimax', "minimax-oauth": 'minimax', "model-api": 'meta', msl: 'meta', muse: 'meta', "muse-spark": 'meta', "nebius-tf": 'nebius', "nebius-token-factory": 'nebius', "nebius-tokenfactory": 'nebius', nous: 'nousresearch', "novita-ai": 'novita', novitaai: 'novita', "ollama-cloud": 'ollama', "openai-api": 'openai', "openai-codex": 'openai', "opencode-go": 'opencode', "opencode-zen": 'opencode', "qwen-oauth": 'qwen', solar: 'upstage', "tencent-tokenhub": 'tencentcloud', "tencent-tokenplan": 'tencentcloud', "token-factory": 'nebius', tokenfactory: 'nebius', vertex: 'vertexai', "xai-oauth": 'xai', xiaomi: 'xiaomimimo'};
function providerMark(provider) {
  const slug = typeof provider === 'string' ? provider.toLowerCase() : '';
  const own = (table, key) => Object.hasOwn(table, key) ? table[key] : undefined;
  const paths = own(LOBEHUB_PATHS, own(PROVIDER_MARKS, slug) || slug);
  if (!Array.isArray(paths)) return null;
  return h('svg', { viewBox: '0 0 24 24', fill: 'currentColor', fillRule: 'evenodd', 'aria-hidden': true, 'data-provider-mark': slug },
    ...paths.map((path, index) => Array.isArray(path) ? h('path', { key: index, d: path[0], fillOpacity: path[1] }) : h('path', { key: index, d: path })));
}
function projectMark(project) {
  const value = typeof project?.icon === 'string' ? project.icon.trim() : '';
  if (value && !/^[a-z][a-z0-9-]*$/.test(value)) return value;
  const name = value || (project?.is_home || project?.isNoProject ? 'home' : 'folder');
  return sdk.Codicon ? h(sdk.Codicon, { name, size: 13 }) : icon(name === 'home' ? 'House' : 'Folder', '◇');
}
// T3 Code's Lucide v1.59.0 status glyphs (ISC); the Desktop SDK icon set exports none of them. Circles are written as arcs.
const STATUS_ICONS = {
  // Lucide circle: the conversation's own turn is running. The dashed circle means only subagents or a background command are.
  agent: ['M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0'],
  // Compacting, drawn for this plugin: the same ring opened on the diagonal, with Lucide minimize-2's arrows pushing in through the gaps.
  compacting: ['M21.397 8.58A10 10 0 0 1 8.58 21.397', 'M2.603 15.42A10 10 0 0 1 15.42 2.603', 'm14 10 7-7', 'M18 10h-4V6', 'm3 21 7-7', 'M6 14h4v4'],
  working: ['M10.1 2.182a10 10 0 0 1 3.8 0', 'M13.9 21.818a10 10 0 0 1-3.8 0', 'M17.609 3.721a10 10 0 0 1 2.69 2.7', 'M2.182 13.9a10 10 0 0 1 0-3.8', 'M20.279 17.609a10 10 0 0 1-2.7 2.69', 'M21.818 10.1a10 10 0 0 1 0 3.8', 'M3.721 6.391a10 10 0 0 1 2.7-2.69', 'M6.391 20.279a10 10 0 0 1-2.69-2.7'],
  input: ['M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719', 'M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3', 'M12 17h.01'],
  done: ['M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0', 'm16 9-5.5 5.5L8 12'],
  woke: ['M4 13a8 8 0 1 0 16 0a8 8 0 1 0-16 0', 'M12 9v4l2 2', 'M5 3 2 6', 'm22 6-3-3', 'M6.38 18.7 4 21', 'M17.64 18.67 20 21'],
};
function statusIcon(status, glyph = status) {
  // Lucide's stroke 2 keeps Done's rim thicker than the native Codicon pass glyph.
  return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, 'data-status-icon': status },
    STATUS_ICONS[glyph].map(d => h('path', { key: d, d })));
}
// Tabler v3.44.0 (MIT), the Desktop SDK's own icon family; its export surface omits these alarm, calendar, clock-hour, folder, gauge, clock-x, alert-triangle, flag and ticket glyphs, plus one derived arrow and one derived ticket.
const BUNDLED_ICONS = {
  // Lucide v1.59.0 chart-no-axes-column (ISC), the status glyphs' family: three separate bars, where Tabler's chart-histogram overlaps its curve, bars and axis.
  ChartNoAxesColumn: ['M5 21v-6', 'M12 21V3', 'M19 21V9'],
  // Lucide v1.59.0 refresh-cw (ISC): point-symmetric about the box centre, so the Usage and Limits refresh icon spins in place whatever the SDK's own glyph draws.
  RefreshCw: ['M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8', 'M21 3v5h-5', 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16', 'M8 16H3v5'],
  Gauge: ['M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0', 'M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0', 'M13.41 10.59l2.59 -2.59', 'M7 12a5 5 0 0 1 5 -5'],
  ClockX: ['M20.926 13.15a9 9 0 1 0 -7.835 7.784', 'M12 7v5l2 2', 'M22 22l-5 -5', 'M17 22l5 -5'],
  // Derived from Tabler v3.44.0 arrow-bar-to-down (MIT) with the tip moved down to meet the bar's top edge, so the arrow visibly touches the floor.
  ArrowBarToDownTouching: ['M4 20h16', 'M12 4v14', 'M8 14l4 4l4 -4'],
  ArrowRight: ['M5 12l14 0', 'M13 18l6 -6', 'M13 6l6 6'],
  Ban: ['M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0', 'M5.7 5.7l12.6 12.6'],
  AlertTriangle: ['M12 9v4', 'M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0', 'M12 16h.01'],
  Flag: ['M5 5a5 5 0 0 1 7 0a5 5 0 0 0 7 0v9a5 5 0 0 1 -7 0a5 5 0 0 0 -7 0v-9', 'M5 21v-7'],
  // A banked reset is a ticket, not a circular arrow: the Limits page's refresh button already draws one.
  Ticket: ['M15 5l0 2', 'M15 11l0 2', 'M15 17l0 2', 'M5 5h14a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-3a2 2 0 0 0 0 -4v-3a2 2 0 0 1 2 -2'],
  // Derived: the ticket's outline cut open at its lower-right corner, which holds Tabler lock's body and shackle at about two thirds size, so a refused reset still reads as the same ticket.
  TicketLocked: ['M15 5l0 2', 'M11 19h-6a2 2 0 0 1 -2 -2v-3a2 2 0 0 0 0 -4v-3a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v2', 'M14 16h7a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-7a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1', 'M15 16v-2a2.5 2.5 0 0 1 5 0v2'],
  // Tabler v3.44.0 calendar: the snooze menu's day row, beside its preset time.
  Calendar: ['M4 7a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2v-12z', 'M16 3v4', 'M8 3v4', 'M4 11h16'],
  // Tabler v3.49.0 (MIT), the session menu's figures: hash before the session ID, coins before the token split, then working time, messages, model and tool calls; arrows-right marks subagents running side by side.
  Hash: ['M5 9l14 0', 'M5 15l14 0', 'M11 4l-4 16', 'M17 4l-4 16'],
  Coins: ['M9 14c0 1.657 2.686 3 6 3s6 -1.343 6 -3s-2.686 -3 -6 -3s-6 1.343 -6 3', 'M9 14v4c0 1.656 2.686 3 6 3s6 -1.344 6 -3v-4', 'M3 6c0 1.072 1.144 2.062 3 2.598s4.144 .536 6 0c1.856 -.536 3 -1.526 3 -2.598c0 -1.072 -1.144 -2.062 -3 -2.598s-4.144 -.536 -6 0c-1.856 .536 -3 1.526 -3 2.598', 'M3 6v10c0 .888 .772 1.45 2 2', 'M3 11c0 .888 .772 1.45 2 2'],
  Stopwatch: ['M5 13a7 7 0 1 0 14 0a7 7 0 0 0 -14 0', 'M14.5 10.5l-2.5 2.5', 'M17 8l1 -1', 'M14 3h-4'],
  Message: ['M8 9h8', 'M8 13h6', 'M18 4a3 3 0 0 1 3 3v8a3 3 0 0 1 -3 3h-5l-5 3v-3h-2a3 3 0 0 1 -3 -3v-8a3 3 0 0 1 3 -3h12'],
  Sparkles: ['M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6'],
  Tool: ['M7 10h3v-3l-3.5 -3.5a6 6 0 0 1 8 8l6 6a2 2 0 0 1 -3 3l-6 -6a6 6 0 0 1 -8 -8l3.5 3.5'],
  ArrowsRight: ['M21 17l-18 0', 'M18 4l3 3l-3 3', 'M18 20l3 -3l-3 -3', 'M21 7l-18 0'],
  // Tabler v3.44.0 pinned-off (MIT): the SDK exports Pin but not its crossed-out counterpart.
  PinOff: ['M3 3l18 18', 'M15 4.5l-3.249 3.249m-2.57 1.433l-2.181 .818l-1.5 1.5l7 7l1.5 -1.5l.82 -2.186m1.43 -2.563l3.25 -3.251', 'M9 15l-4.5 4.5', 'M14.5 4l5.5 5.5'],
  CalendarCog: ['M12 21h-6a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v5', 'M16 3v4', 'M8 3v4', 'M4 11h16', 'M17.001 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0', 'M19.001 15.5v1.5', 'M19.001 21v1.5', 'M22.032 17.25l-1.299 .75', 'M17.27 20l-1.3 .75', 'M15.97 17.25l1.3 .75', 'M20.733 20l1.3 .75'],
  FolderCog: ['M12.5 19h-7.5a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2h4l3 3h7a2 2 0 0 1 2 2v3', 'M17.001 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0', 'M19.001 15.5v1.5', 'M19.001 21v1.5', 'M22.032 17.25l-1.299 .75', 'M17.27 20l-1.3 .75', 'M15.97 17.25l1.3 .75', 'M20.733 20l1.3 .75'],
  FolderSymlink: ['M3 21v-4a3 3 0 0 1 3 -3h5', 'M8 17l3 -3l-3 -3', 'M3 11v-5a2 2 0 0 1 2 -2h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-8'],
  Alarm: ['M5 13a7 7 0 1 0 14 0a7 7 0 1 0 -14 0', 'M12 10l0 3l2 0', 'M7 4l-2.75 2', 'M17 4l2.75 2'],
  AlarmOff: ['M7.587 7.566a7 7 0 1 0 9.833 9.864m1.35 -2.645a7 7 0 0 0 -8.536 -8.56', 'M12 12v1h1', 'M5.261 5.265l-1.011 .735', 'M17 4l2.75 2', 'M3 3l18 18'],
  AlarmSnooze: ['M5 13a7 7 0 1 0 14 0a7 7 0 1 0 -14 0', 'M10 11h4l-4 4h4', 'M7 4l-2.75 2', 'M17 4l2.75 2'],
  // Lucide v1.59.0 unfold-horizontal (ISC) split into its two arrows, shafts lengthened and recentred, and its dashed crease, so the Limits chart's axis-range control reads as one unfold glyph across two buttons.
  UnfoldLeft: ['M19 12H7', 'm10 9-3 3 3 3'],
  UnfoldRight: ['M5 12h12', 'm14 15 3-3-3-3'],
  UnfoldCrease: ['M12 2v2', 'M12 8v2', 'M12 14v2', 'M12 20v2'],
  // pencil-ai first shipped in Tabler v3.48.0.
  PencilAi: ['M17.013 10.987l1.487 -1.487a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4h4l2 -2', 'M13.5 6.5l4 4', 'M14 21v-4a2 2 0 1 1 4 0v4', 'M14 19h4', 'M21 15v6'],
};
// T3 Code's elapsed format: 12s, then 4m, then 1h 5m.
export function formatWorkingDuration(elapsedMs) {
  const seconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
// One shared interval, running only while a Working timer is visible, re-renders only changed labels.
const secondTicker = (() => {
  const listeners = new Set(); let timer = null;
  return listener => {
    listeners.add(listener);
    if (!timer) { timer = setInterval(() => listeners.forEach(notify => notify()), 1000); timer.unref?.(); }
    return () => { listeners.delete(listener); if (!listeners.size) { clearInterval(timer); timer = null; } };
  };
})();
// Card metadata motion, only on a card that stays mounted where it is (typing in the open session, a Pinned card changing status); a card that mounts, moves shelves or scrolls into view shows its line at once. An item that appears first slides its neighbours aside, then fades in; one that leaves fades out first, then they slide back. A changed number drops its changed characters in from above while the old ones fall out below.
// Everything runs on Web Animations after React's commit, without re-rendering: a layout read happens only when an item or a value's width changes, never for a same-width tick such as 12s to 13s.
const META_SLIDE_MS = 200, META_FADE_IN_MS = 160, META_FADE_OUT_MS = 120, META_ROLL_MS = 200, META_ROLL_DELAY_MS = 100;
const META_EASE_IN_OUT = 'cubic-bezier(.42,0,.58,1)', META_EASE_OUT = 'cubic-bezier(0,0,.58,1)', META_EASE_IN = 'cubic-bezier(.42,0,1,1)';
// Below this width change a slide is too short to wait for: the new status fades in while the slot adjusts.
const META_SLIDE_WAIT_PX = 6;
// A card growing into its shelf or folding out of it changes its line at once: the change is part of the move. Moving slots are tracked here rather than asked for their animations, which would flush style on every Working tick.
const movingSlots = new WeakSet();
const cardMoving = node => movingSlots.has(node.closest?.('.sf-slot'));
const metaMotion = node => !!node && typeof node.animate === 'function' && !node.ownerDocument?.hidden && !reducedMotion() && !cardMoving(node);
// A send empties the composer before the server answers, so the pencil would leave in place just before the card moves to Working and fold out with it. Its pencil stays put until the card shows its new status, or at most until the periodic composer read would have dropped it anyway.
const SEND_HOLD_MS = DRAFT_FOCUS_MS;
const metaGap = node => { try { return parseFloat(node.ownerDocument.defaultView.getComputedStyle(node.parentNode).columnGap) || 0; } catch (_) { return 0; } };
const metaWidth = node => node.getBoundingClientRect().width;
// Motion is decoration: a failure inside it is reported outside React's commit, where it would otherwise unmount the whole list.
const metaSafely = run => { try { run(); } catch (error) { queueMicrotask(() => { throw error; }); } };
// A clone does not copy Web Animations, so metadata motion caught mid-flight is settled in it: number rolls (their overlay and hidden text), the old status of a swap and leaving items. A pencil held after a send stays.
function settleMeta(clone) {
  for (const done of clone.querySelectorAll('.sf-roll-fx,.sf-meta-ghost,.sf-meta-leaving:not([data-held])')) done.remove();
  for (const rolling of [clone, ...clone.querySelectorAll('[data-rolling]')]) rolling.removeAttribute('data-rolling');
}
// A leaving item's clone.
function metaGhost(node) {
  const ghost = exitGhost(node);
  // data-exiting names leaving cards; this is a part of a card that stays.
  delete ghost.dataset.exiting;
  ghost.removeAttribute('role'); ghost.removeAttribute('aria-label');
  return ghost;
}
// Opens an item's room from `from` pixels (0, or a leaving copy's current width), then fades the item in.
function metaEnter(node, from = 0) {
  if (!metaMotion(node)) return;
  const width = metaWidth(node), gap = metaGap(node);
  node.animate([{ width: `${from}px`, marginLeft: `${(Math.min(from, width) / (width || 1) - 1) * gap}px` }, { width: `${width}px`, marginLeft: '0px' }], { duration: META_SLIDE_MS, easing: META_EASE_IN_OUT, fill: 'backwards' });
  node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: META_FADE_IN_MS, delay: META_SLIDE_MS, easing: META_EASE_OUT, fill: 'backwards' });
}
// Puts a removed item's copy back where it stood, fades it out, then closes its room; returns the copy, removed once closed. A held copy stays as it is until its `release`.
function metaExit(node, parent, before, hold = false) {
  if (!node || !parent?.isConnected || !metaMotion(parent)) return null;
  const ghost = metaGhost(node);
  ghost.classList.add('sf-meta-leaving');
  parent.insertBefore(ghost, before?.parentNode === parent ? before : null);
  const leave = () => {
    const width = metaWidth(ghost), gap = metaGap(ghost);
    ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: META_FADE_OUT_MS, easing: META_EASE_IN, fill: 'forwards' });
    const close = ghost.animate([{ width: `${width}px`, marginLeft: '0px' }, { width: '0px', marginLeft: `${-gap}px` }], { duration: META_SLIDE_MS, delay: META_FADE_OUT_MS, easing: META_EASE_IN_OUT, fill: 'forwards' });
    close.finished.then(() => ghost.remove(), () => ghost.remove());
  };
  if (!hold) { leave(); return ghost; }
  ghost.dataset.held = '';
  ghost.release = () => {
    if (!('held' in ghost.dataset)) return;
    delete ghost.dataset.held;
    if (ghost.isConnected && metaMotion(ghost)) leave(); else ghost.remove();
  };
  return ghost;
}
// Replaces the time slot's content (age, Working, Input, Done, Woke): the old content's copy, laid over the slot's right edge, fades out, the slot slides to the new width, then the new content fades in.
function metaSwap(slot, old, fresh) {
  if (!slot || !old || !fresh || !metaMotion(slot)) return;
  for (const animation of slot.getAnimations()) animation.cancel();
  slot.querySelector(':scope>.sf-meta-ghost')?.remove();
  const ghost = metaGhost(old);
  ghost.classList.add('sf-meta-ghost');
  slot.append(ghost);
  const to = metaWidth(slot), from = metaWidth(ghost), change = Math.abs(to - from);
  ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: META_FADE_OUT_MS, easing: META_EASE_IN, fill: 'forwards' }).finished.then(() => ghost.remove(), () => ghost.remove());
  if (change > .5) slot.animate([{ width: `${from}px` }, { width: `${to}px` }], { duration: META_SLIDE_MS, delay: META_FADE_OUT_MS, easing: META_EASE_IN_OUT, fill: 'backwards' });
  fresh.animate([{ opacity: 0 }, { opacity: 1 }], { duration: META_FADE_IN_MS, delay: META_FADE_OUT_MS + (change > META_SLIDE_WAIT_PX ? META_SLIDE_MS : 0), easing: META_EASE_OUT, fill: 'backwards' });
}
// Same length with only digits changed keeps the width: the counts and times use tabular figures.
const sameMetaWidth = (a, b) => a.length === b.length && [...a].every((char, index) => char === b[index] || (/\d/.test(char) && /\d/.test(b[index])));
const metaRolls = new WeakMap();
// Rolls a [data-roll] element whose only content is React's text: the unchanged start and end stay, the changed middle falls in vertically at its final place while the old one falls out below. The text stays React's; an overlay draws the motion over it while it is transparent. A wider or narrower value slides its slot, the unchanged start moving with it, and the new middle starts falling once its room is opening.
function metaRoll(node, prev, next) {
  if (!node || prev === next || !metaMotion(node)) return;
  metaRolls.get(node)?.();
  let start = 0, end = 0;
  while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
  while (end < prev.length - start && end < next.length - start && prev[prev.length - 1 - end] === next[next.length - 1 - end]) end++;
  const doc = node.ownerDocument, part = (text, className) => { const span = doc.createElement('span'); span.className = className; span.textContent = text; return span; };
  const keep = part(next.slice(0, start), 'sf-roll-keep'), drop = part(next.slice(start, next.length - end), 'sf-roll-in');
  const out = part(prev.slice(start, prev.length - end), 'sf-roll-out'), was = doc.createElement('span');
  was.className = 'sf-roll-was';
  was.append(part(prev.slice(0, start), 'sf-roll-hold'), out, part(prev.slice(prev.length - end), 'sf-roll-hold'));
  const fx = doc.createElement('span');
  fx.className = 'sf-roll-fx'; fx.setAttribute('aria-hidden', 'true');
  fx.append(keep, drop, next.slice(next.length - end), was);
  node.append(fx); node.dataset.rolling = '';
  // Both widths are read before any animation exists, in one layout pass; a same-width change reads none.
  const width = sameMetaWidth(prev, next) ? 0 : metaWidth(node), shift = width && width - metaWidth(was), moves = Math.abs(shift) > .5, animations = [];
  if (moves) {
    animations.push(node.animate([{ width: `${width - shift}px` }, { width: `${width}px` }], { duration: META_SLIDE_MS, easing: META_EASE_IN_OUT, fill: 'backwards' }));
    animations.push(keep.animate([{ transform: `translateX(${shift}px)` }, { transform: 'none' }], { duration: META_SLIDE_MS, easing: META_EASE_IN_OUT }));
  }
  const fall = drop.animate([{ opacity: 0, transform: 'translateY(-.55em)' }, { opacity: 1, transform: 'none' }], { duration: META_ROLL_MS, delay: moves ? META_ROLL_DELAY_MS : 0, easing: META_EASE_IN_OUT, fill: 'backwards' });
  const leave = out.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(.55em)' }], { duration: META_ROLL_MS, easing: META_EASE_IN_OUT, fill: 'forwards' });
  const done = () => { if (metaRolls.get(node) !== stop) return; metaRolls.delete(node); fx.remove(); delete node.dataset.rolling; };
  const stop = () => { for (const animation of animations) animation.cancel(); done(); };
  metaRolls.set(node, stop);
  Promise.all([leave.finished, fall.finished].map(promise => promise.catch(() => {}))).then(done);
}
// Wires one card's metadata line: callback refs record the animated nodes (and the node React removes), and one layout effect compares each commit with the previous one. `sentAt` reads when this card's composer last sent, on the performance.now() clock (0 for never).
function useMetaMotion({ time, draft, running, tokens, age, hidden, sentAt }) {
  const [refs] = useState(() => {
    const nodes = {}, removed = {}, exits = {};
    const track = name => node => { if (node) nodes[name] = node; else { if (nodes[name]) removed[name] = nodes[name]; nodes[name] = null; } };
    const timeChild = track('timeChild'), ageNode = track('age');
    return { nodes, removed, exits, line: track('line'), time: track('time'), timeChild, age: ageNode, ageTime: node => { timeChild(node); ageNode(node); }, token: track('token'), draft: track('draft'), running: track('running') };
  });
  // statusSince: when the card last showed a new status, mounting included. holdTimer releases a held pencil whose card showed no new status in time; one still held when the card unmounts folds out with its card's copy.
  const last = useRef(null), armed = useRef(false), statusSince = useRef(0), holdTimer = useRef(0);
  // Changes before the card's first paint are part of its mounting, not motion.
  useEffect(() => { armed.current = true; return () => clearTimeout(holdTimer.current); }, []);
  useLayoutEffect(() => {
    const { nodes, removed, exits } = refs, prev = last.current, gone = { ...removed }, now = performance.now();
    for (const name in removed) delete removed[name];
    last.current = { time, draft, running, tokens, age, token: nodes.token, ageNode: nodes.age };
    const newStatus = !prev || prev.time !== time || prev.running !== running;
    if (newStatus) statusSince.current = now;
    if (!prev || hidden || !armed.current) return;
    metaSafely(() => {
      // A pencil held since the send leaves with the status the send brought.
      if (newStatus) { clearTimeout(holdTimer.current); exits.draft?.release?.(); }
      if (prev.time !== time) metaSwap(nodes.time, gone.timeChild, nodes.timeChild);
      else if (prev.age !== age && prev.ageNode === nodes.age) metaRoll(nodes.age, prev.age, age);
      if (prev.tokens !== tokens && prev.token === nodes.token) metaRoll(nodes.token, prev.tokens, tokens);
      const presence = (name, shown, before) => {
        const leaving = exits[name];
        if (shown) {
          exits[name] = null;
          // A held pencil never left: the new one takes its place as it is.
          if (leaving && 'held' in leaving.dataset) { clearTimeout(holdTimer.current); leaving.remove(); return; }
          // Typing again while the pencil leaves reopens its room from where the leaving copy is.
          const from = leaving?.isConnected ? metaWidth(leaving) : 0;
          leaving?.remove();
          metaEnter(nodes[name], from);
          return;
        }
        const sent = name === 'draft' ? sentAt() : 0, hold = sent > statusSince.current && now - sent < SEND_HOLD_MS;
        exits[name] = metaExit(gone[name], nodes.line, before, hold);
        if (hold && exits[name]) { const held = exits[name]; holdTimer.current = setTimeout(() => held.release(), SEND_HOLD_MS - (now - sent)); }
      };
      if (prev.draft !== draft) presence('draft', draft, null);
      if (prev.running !== running) presence('running', running, nodes.time);
    });
  }, [time, draft, running, tokens, age, hidden]);
  return refs;
}
function WorkingDuration({ startedAt, hidden = false }) {
  const [duration, setDuration] = useState(() => formatWorkingDuration(Date.now() - startedAt * 1000));
  const previous = useRef(duration), label = useRef(null), shown = useRef(duration), armed = useRef(false), refreshed = useRef(null);
  useEffect(() => { armed.current = true; }, []);
  // Only the shared ticker's changes roll; the refresh on reopening a shelf or starting a turn replaces the label at once.
  useLayoutEffect(() => {
    const prev = shown.current, instant = refreshed.current === duration;
    shown.current = duration; refreshed.current = null;
    if (armed.current && !hidden && !instant) metaSafely(() => metaRoll(label.current, prev, duration));
  }, [duration]);
  useLayoutEffect(() => {
    if (hidden) return;
    const update = () => {
      const next = formatWorkingDuration(Date.now() - startedAt * 1000);
      if (next === previous.current) return false;
      previous.current = next; setDuration(next);
      return true;
    };
    // Reopening or changing turns must refresh before paint, not on the next shared tick.
    if (update()) refreshed.current = previous.current;
    return secondTicker(update);
  }, [startedAt, hidden]);
  // Decorative: the label already announces Working, and a per-second change would be noisy.
  return h('span', { className: 'sf-working-duration', 'data-roll': true, ref: label, 'aria-hidden': true }, duration);
}
function icon(name, fallback) {
  if (BUNDLED_ICONS[name]) return h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, 'data-icon': name }, BUNDLED_ICONS[name].map(d => h('path', { key: d, d })));
  const local = { Archive: 'M3 3h18v4H3zM5 7v14h14V7M10 11h4', ArchiveRestore: 'M3 3h18v4H3zM5 7v14h14V7M12 17v-7M9 13l3-3 3 3', SquarePen: 'M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M10 14l1-4 9-9 3 3-9 9-4 1', ListFilter: 'M4 6h16M7 12h10M10 18h4' }[name];
  if (local) return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: local }));
  const Component = sdk.icons?.[name]; return Component ? h(Component, { size: 14, 'aria-hidden': true }) : h('span', { 'aria-hidden': true }, fallback);
}
// Tooltips use Desktop's own Tip (a Radix tooltip with the app's delay, styling and keyboard-only focus opening). Hosts without it keep the native title, and an element never carries both.
const multiline = label => typeof label === 'string' && label.includes('\n') ? tipLabel(label.split('\n')) : label;
// A node label (one block line per provider, say) passes its plain text for the native title.
function tipped(label, node, options, text = label) {
  if (!label) return node;
  return typeof sdk.Tip === 'function' ? h(sdk.Tip, { label: multiline(label), ...options }, node) : cloneElement(node, { title: typeof text === 'string' ? text : undefined });
}
// Session cards and their menus share one tooltip instead of a Tip each: every Tip mounts a Radix tooltip (root, anchor context, trigger) around its trigger, which a list of 1,000 memoised cards with several labelled parts would multiply on every mount. An element names itself in data-sf-tip, and SharedTips points Desktop's tooltip at whichever one is hovered or keyboard-focused.
const TIP_DELAY_MS = 200, ROW_TIP_DELAY_MS = 600, TIP_WARM_MS = 300;
const sharedTips = () => [sdk.Tooltip, sdk.TooltipTrigger, sdk.TooltipContent].every(part => typeof part === 'function');
// The Usage and Limits pages name their parts for their own shared tooltip in the same way, since their charts re-render every element on each change.
const pageTipped = (label, node) => label ? cloneElement(node, sharedTip(label, 'top')) : node;
function sharedTip(label, side = 'right', delay, folderLine) {
  if (!label) return null;
  return sharedTips() ? { 'data-sf-tip': label, 'data-sf-tip-side': side, 'data-sf-tip-delay': delay, 'data-sf-tip-card': folderLine } : { title: label };
}
// A card's tip leads with its title in bold and dims its folder line (folderLine is that line's index, 0 without a folder). Opacity rather than a theme grey: Desktop's tooltip inverts the theme, text colour as background, and the text greys are tuned for the normal background.
const cardTipLabel = (label, folderLine) => h('span', { style: { display: 'block', textAlign: 'left' } }, label.split('\n').map((line, index) => h('span', { key: index, style: { display: 'block', fontWeight: index ? undefined : 700, opacity: index && index === folderLine ? .6 : undefined } }, line)));
function IconButton({ label, name, glyph, children, title = label, tip, tipSide, ...props }) {
  const button = h(sdk.Button, { type: 'button', variant: 'ghost', size: 'icon-xs', ...props, className: `sf-icon ${props.className || ''}`, 'aria-label': label, ...(tip === 'card' ? sharedTip(title) : null) }, children ?? icon(name, glyph));
  return tip === 'card' ? button : tipped(title, button, tipSide ? { side: tipSide } : undefined);
}
function MenuAction({ name, codicon, className = '', destructive = false, children, ...props }) {
  return h(sdk.Button, { type: 'button', variant: 'ghost', size: 'sm', ...props, className: `sf-menu-action ${className}`.trim(), 'data-destructive': destructive || undefined },
    h('span', { className: 'sf-menu-icon', 'aria-hidden': true }, codicon ? h(sdk.Codicon, { name: codicon, size: 14 }) : icon(name)), h('span', { className: 'sf-menu-label' }, children));
}
// An icon-only menu button. A disabled button takes no pointer events, so its wrapper carries the tooltip, with the reason it is unavailable; the button keeps that reason as its description. trigger wraps the button itself, for a popover trigger.
function MenuIcon({ label, name, glyph, reason, className = '', destructive = false, tipSide = 'top', trigger = button => button, ...props }) {
  const button = h(sdk.Button, { type: 'button', variant: 'ghost', size: 'icon-xs', ...props, className: `sf-icon sf-menu-tool ${className}`.trim(), 'aria-label': label,
    'aria-description': props.disabled && reason || undefined, 'data-destructive': destructive || undefined }, icon(name, glyph));
  return h('span', { className: 'sf-tip-wrap sf-menu-tool-wrap', ...sharedTip(props.disabled && reason ? `${label}\n${reason}` : label, tipSide) }, trigger(button));
}
// Copy buttons answer with a check mark for a moment instead of closing the menu.
const COPIED_MS = 1500;
function useCopied() {
  const [copied, setCopied] = useState(null), timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const flash = useCallback(key => { clearTimeout(timer.current); setCopied(key); timer.current = setTimeout(() => setCopied(null), COPIED_MS); }, []);
  return [copied, flash];
}
function Note({ children, error = false }) { return h('div', { className: 'sf-note', role: error ? 'alert' : 'status' }, children); }
// One line for every problem instead of a stacked box each: the most important summary with a count of the others, Retry when a feed can be read again, and the complete messages behind a disclosure. Errors announce as an alert, neutral states (checking, read-only listing) as a status.
function StatusStrip({ problems, onRetry }) {
  const [open, setOpen] = useState(false), id = useId();
  const [first] = problems, error = problems.some(problem => problem.error), more = problems.length - 1;
  return h('div', { className: 'sf-strip', role: error ? 'alert' : 'status', 'data-error': error },
    h('div', { className: 'sf-strip-line' },
      h('button', { type: 'button', className: 'sf-strip-toggle', 'aria-expanded': open, 'aria-controls': id, onClick: () => setOpen(value => !value) },
        h('span', { className: 'sf-strip-icon', 'aria-hidden': true }, icon(error ? 'AlertTriangle' : 'Info', error ? '⚠' : 'ℹ')),
        h('span', { className: 'sf-strip-summary' }, first.summary),
        more ? h('span', { className: 'sf-strip-more', 'aria-hidden': true }, `+${more}`) : null,
        more ? h('span', { className: 'sf-sr' }, `, ${more} more`) : null,
        h('span', { className: 'sf-strip-chevron', 'aria-hidden': true }, icon(open ? 'ChevronUp' : 'ChevronDown', open ? '⌃' : '⌄'))),
      problems.some(problem => problem.retry) ? h(sdk.Button, { type: 'button', variant: 'ghost', size: 'xs', className: 'sf-strip-retry', onClick: onRetry }, 'Retry') : null),
    h('ul', { id, className: 'sf-strip-details', hidden: !open }, problems.map(problem => h('li', { key: problem.key, 'data-error': !!problem.error }, problem.detail))));
}
// First-load placeholders with the real card geometry, so the first cards replace them without moving anything; screen readers hear the same busy status as before.
function SkeletonCards() {
  return h('div', { className: 'sf-skeleton', role: 'status', 'aria-busy': true },
    h('span', { className: 'sf-sr' }, 'Loading sessions…'),
    [0, 1, 2].map(index => h('div', { key: index, className: 'sf-skeleton-card', 'aria-hidden': true }, h('span', { className: 'sf-skeleton-meta' }), h('span', { className: 'sf-skeleton-title' }))));
}
function Settings({ ctx, sound = null }) {
  const client = useQueryClient(), presetTime = useSnoozeTime(ctx), workingDetails = useWorkingDetails(ctx), pinnedLines = usePinnedLines(ctx), showTokens = useShowTokens(ctx), completionSound = useCompletionSound(ctx);
  const [error, setError] = useState(''), [detailsError, setDetailsError] = useState(''), [linesError, setLinesError] = useState(''), [tokensError, setTokensError] = useState(''), [soundError, setSoundError] = useState('');
  // Write, exact readback, then publication to the mounted sidebar; a failure is reported under its own setting.
  const savePreference = (storageKey, queryKey, value, message, setFailure) => {
    try {
      ctx.storage.set(storageKey, value);
      if (ctx.storage.get(storageKey) !== value) throw new Error(message);
      client.setQueryData(queryKey, value); setFailure('');
    } catch (err) { setFailure(err.message); }
  };
  const save = value => {
    if (!validSnoozeTime(value)) { setError('Choose a valid time.'); return; }
    savePreference('snooze-time', SNOOZE_TIME_KEY, value, 'The snooze preset time was not saved.', setError);
  };
  const saveDetails = on => savePreference('working-details', WORKING_DETAILS_KEY, on, 'The Working indicator setting was not saved.', setDetailsError);
  const saveLines = lines => savePreference('pinned-lines', PINNED_LINES_KEY, lines, 'The pinned session height setting was not saved.', setLinesError);
  const saveTokens = on => savePreference('show-tokens', SHOW_TOKENS_KEY, on, 'The token count setting was not saved.', setTokensError);
  // Like Desktop's picker, choosing a sound plays it.
  const saveSound = id => { if (!validCompletionSound(id)) return; savePreference('completion-sound', COMPLETION_SOUND_KEY, id, 'The completion sound setting was not saved.', setSoundError); void sound?.play(id); };
  const playing = useSyncExternalStore(sound?.subscribe ?? noSubscription, sound?.playing ?? notPlaying);
  // The host already supplies the page title and gutters; behavior notes live in docs/behavior.md.
  return h('div', null, h('style', null, SETTINGS_CSS), h(sdk.ListRow ?? SettingsRow, {
    title: 'Snooze preset time',
    description: '+1 day, Monday and +1 week wake at this local time. Existing snoozes keep their time.',
    action: h(sdk.Input, { type: 'time', step: 60, value: presetTime, className: 'sf-snooze-time', 'aria-label': 'Snooze preset time', 'aria-invalid': error ? true : undefined, onChange: event => save(event.target.value) }),
    below: error ? h('div', { role: 'alert', className: 'mt-1.5 text-xs text-destructive' }, error) : null
  }), h(sdk.ListRow ?? SettingsRow, {
    title: 'Working indicator',
    description: 'Detailed: solid circle while the agent itself works, dashed when only subagents or a background command run, and +N running subagents. Normal: the plain dashed circle.',
    action: h(Segmented, { label: 'Working indicator', showLabel: false, options: [{ id: false, label: 'Normal' }, { id: true, label: 'Detailed' }], value: workingDetails, onChange: saveDetails }),
    below: detailsError ? h('div', { role: 'alert', className: 'mt-1.5 text-xs text-destructive' }, detailsError) : null
  }), h(sdk.ListRow ?? SettingsRow, {
    title: 'Pinned sessions',
    description: 'Height of pinned session cards. One line drops the project name and provider and puts the title beside the tokens and status.',
    action: h(Segmented, { label: 'Pinned sessions', showLabel: false, options: [{ id: 1, label: '1 line' }, { id: 2, label: '2 lines' }], value: pinnedLines, onChange: saveLines }),
    below: linesError ? h('div', { role: 'alert', className: 'mt-1.5 text-xs text-destructive' }, linesError) : null
  }), h(sdk.ToggleRow ?? SettingsToggleRow, {
    label: 'Show token counts',
    description: 'Show total input and output tokens on session cards.',
    checked: showTokens, onChange: saveTokens,
    below: tokensError ? h('div', { role: 'alert', className: 'mt-1.5 text-xs text-destructive' }, tokensError) : null
  }), h(sdk.ListRow ?? SettingsRow, {
    title: 'Done/Input sound',
    description: 'Desktop’s Completion Sound plays at every turn end, including when the agent hands work to subagents or waits for a background command while the session is still Working. This one waits for Done or Input.',
    action: h(SoundPicker, { value: completionSound, onChange: saveSound, onPlay: sound ? id => void sound.play(id) : null, playing }),
    below: soundError ? h('div', { role: 'alert', className: 'mt-1.5 text-xs text-destructive' }, soundError) : null
  }), h(NativeSoundStatus, { off: completionSound === 'none' }));
}
const noSubscription = () => () => {}, notPlaying = () => false;
// Inside the open list a press must play without choosing the row or closing the list: the Select item chooses on pointer up (mouse) or click (touch), so the button's wrapper keeps those from reaching it, also when the disabled button lets them pass through. Keeping focus on the row leaves Enter choosing it, as in any other row.
const stopRowEvent = event => event.stopPropagation();
const ROW_PLAY_GUARD = { onPointerDown: stopRowEvent, onPointerUp: stopRowEvent, onClick: stopRowEvent, onMouseDown: event => { event.preventDefault(); event.stopPropagation(); } };
function PlayButton({ option, onPlay, playing, ...props }) {
  return h('button', { type: 'button', className: 'sf-sound-play', 'aria-label': `Play ${option.label}`, disabled: playing || !onPlay, onClick: () => onPlay?.(option.id), ...props }, icon('Play', '▶'));
}
// Desktop's preset Select with T3 Code's sound added and starred, each sound with its own play button, the chosen one's beside the value; a plain select and a Preview button on clients without the SDK Select.
function SoundPicker({ value, onChange, onPlay, playing }) {
  // A fixed icon column: a ban sign before None, a star before the sound the plugin adds, and an empty one before Desktop's presets, so every name starts at the same place. The Select's own styling marks the active choice.
  const mark = option => option.id === 'none' ? icon('Ban', '⊘') : option.plugin ? '★' : null;
  // The Select copies the chosen row's content into its trigger, where CSS hides that copy's button: the trigger's own sits over it instead, since a button cannot nest in another.
  const label = option => h('span', { className: 'sf-sound-option' }, h('span', { className: 'sf-sound-mark', 'aria-hidden': true }, mark(option)), h('span', { className: 'sf-sound-name' }, option.label),
    option.id !== 'none' && h('span', { className: 'sf-sound-play-slot', ...ROW_PLAY_GUARD }, h(PlayButton, { option, onPlay, playing, tabIndex: -1 })));
  const chosen = COMPLETION_SOUNDS.find(option => option.id === value);
  if ([sdk.Select, sdk.SelectTrigger, sdk.SelectValue, sdk.SelectContent, sdk.SelectItem].every(part => typeof part === 'function' || typeof part === 'object' && part)) {
    return h('div', { className: 'sf-sound' },
      h(sdk.Select, { value, onValueChange: onChange },
        h(sdk.SelectTrigger, { className: 'sf-sound-trigger min-w-56 text-xs', 'aria-label': 'Done/Input sound' }, h(sdk.SelectValue)),
        h(sdk.SelectContent, { className: 'sf-sound-list' }, COMPLETION_SOUNDS.map(option => h(sdk.SelectItem, { key: option.id, value: option.id, textValue: option.label }, label(option))))),
      chosen && chosen.id !== 'none' && h(PlayButton, { option: chosen, onPlay, playing, className: 'sf-sound-play sf-sound-play-chosen' }));
  }
  // A native select draws text only.
  return h('div', { className: 'sf-sound' },
    h('select', { className: 'sf-sound-select', 'aria-label': 'Done/Input sound', value, onChange: event => onChange(event.target.value) },
      COMPLETION_SOUNDS.map(option => h('option', { key: option.id, value: option.id }, option.plugin ? `★ ${option.label}` : option.label))),
    h(sdk.Button, { type: 'button', variant: 'outline', size: 'sm', className: 'gap-1.5', disabled: value === 'none' || playing || !onPlay, onClick: () => onPlay?.(value) }, icon('Play', '▶'), 'Preview'));
}
// Desktop's own sound, read again when another window changes it or this one comes back into view. Settings remounts this page on every return from Desktop's own row.
function useNativeSound() {
  const [native, setNative] = useState(readNativeSound);
  useEffect(() => {
    const update = () => setNative(readNativeSound()), target = globalThis.window;
    target?.addEventListener('storage', update); target?.addEventListener('focus', update);
    return () => { target?.removeEventListener('storage', update); target?.removeEventListener('focus', update); };
  }, []);
  return native;
}
// Desktop's sound also plays at every turn end unless it is None (or interface sounds are muted). A line under the row, across its full width (ListRow keeps `below` in the label column): the state on the left, green when Desktop's sound is off, orange while it still plays, neutral when it cannot be read or when this sound is off (then it says what plays instead); on the right the way to Desktop's setting.
function NativeSoundStatus({ off }) {
  const native = useNativeSound();
  const muted = native?.muted, silent = native && (muted || native.variant === 0), name = native && !silent ? HERMES_SOUNDS[native.variant].name : null;
  // With this sound off nothing conflicts: a neutral note on what plays instead.
  const state = off ? 'neutral' : !native ? 'unknown' : silent ? 'ok' : 'warn';
  const text = muted ? 'Interface sounds are muted: neither plays.'
    : off ? (!native ? 'Only Desktop’s own Completion Sound plays.' : silent ? 'No completion sound plays: Desktop’s is None too.' : `Only Desktop’s own Completion Sound plays (${name}).`)
    : !native ? 'Set Desktop sound to None, or both will play at the same time.'
    : silent ? 'Desktop sound is None: only this one plays.'
    : `Desktop sound is not None (${name}): both will play at the same time. Set it to None.`;
  return h('div', { className: 'sf-native-row' },
    h('span', { className: 'sf-native-hint', 'data-state': state }, text),
    h(sdk.Button, { type: 'button', variant: 'outline', size: 'sm', className: 'sf-native gap-1.5', onClick: () => host.navigate(NATIVE_SOUND_SETTING) }, 'Go to setting', icon('ArrowRight', '→')));
}
// The settings page renders without the sidebar's stylesheet. Masking the native picker button keeps its click-to-open picker while drawing the same alarm as the hover Snooze control instead of a plain clock.
const ALARM_MASK = `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'>${BUNDLED_ICONS.Alarm.map(d => `<path d='${d}'/>`).join('')}</svg>`)}")`;
// Button groups on clients without the SDK SegmentedControl; the usage pages and the settings page each load their own stylesheet.
const SEGMENTED_FALLBACK_CSS = `.su-seg{display:inline-flex;gap:2px;padding:2px;border-radius:5px;background:var(--ui-bg-quaternary)}
.su-seg button{border:0;border-radius:3px;padding:2px 10px;font-size:11px;font-weight:500;background:transparent;color:var(--ui-text-tertiary);cursor:pointer}
.su-seg button[aria-pressed=true]{background:var(--ui-bg-elevated,var(--ui-bg-tertiary));color:var(--ui-text-primary)}`;
const SETTINGS_CSS = `${SEGMENTED_FALLBACK_CSS}
.sf-snooze-time::-webkit-calendar-picker-indicator{background:currentColor;-webkit-mask:${ALARM_MASK} content-box center/contain no-repeat;mask:${ALARM_MASK} content-box center/contain no-repeat;cursor:pointer}
.sf-sound{position:relative;display:flex;align-items:center;gap:8px}
.sf-sound-option{display:flex;align-items:center;gap:6px;min-width:0}
/* In the list the row's text grows to the check column, so each play button lines up at the right. */
.sf-sound-list [data-slot=select-item]>span:last-child{flex:1;min-width:0}
.sf-sound-play-slot{display:inline-flex;margin-left:auto;padding-left:8px}
.sf-sound-play{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--ui-text-tertiary);cursor:pointer}
.sf-sound-play svg{width:12px;height:12px}
.sf-sound-play:hover:not(:disabled){background:var(--chrome-action-hover,var(--ui-bg-quaternary));color:var(--ui-text-primary)}
.sf-sound-play:disabled{opacity:.4;cursor:default}
/* The trigger shows a copy of the chosen row: its button gives way to the trigger's own, laid over the trigger left of the chevron. */
.sf-sound-trigger .sf-sound-play-slot{display:none}
.sf-sound-trigger>[data-slot=select-value]{margin-right:22px;overflow:hidden}
.sf-sound-play-chosen{position:absolute;right:30px;top:50%;transform:translateY(-50%)}
.sf-sound-mark{display:inline-flex;align-items:center;justify-content:center;width:14px;flex:none}
.sf-sound-mark svg{width:13px;height:13px}
.sf-sound-select{min-width:14rem;padding:4px 8px;border:1px solid var(--ui-stroke-secondary);border-radius:6px;background:transparent;color:inherit;font-size:12px}
/* Tucked under the row's own 12px bottom padding. */
.sf-native-row{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:-4px;padding-bottom:12px}
.sf-native-hint{font-size:12px;color:var(--ui-text-tertiary)}
.sf-native-hint[data-state=warn]{color:var(--ui-orange,#db704b)}
.sf-native-hint[data-state=ok]{color:var(--ui-green,#1f8a65)}
.sf-native{flex:none}
.sf-native svg{width:13px;height:13px;flex:none}`;
// Desktop clients older than the ListRow SDK export still get a usable row.
function SettingsRow({ title, description, action, below }) {
  return h('div', { style: { display: 'grid', gap: 6, padding: '12px 0' } }, h('div', null, title), h('div', { style: { color: 'var(--ui-text-tertiary)' } }, description), h('div', null, action), below);
}
function SettingsToggleRow({ label, description, checked, disabled, onChange, below }) {
  return h(sdk.ListRow ?? SettingsRow, { title: label, description, below,
    action: h('input', { type: 'checkbox', role: 'switch', checked, disabled, 'aria-label': label, onChange: event => onChange(event.target.checked) }) });
}
// Approved project metadata palette and Codicons; independent of chrome/theme colors.
export const PROJECT_ICON_GROUPS = [
  { label: 'Projects & workspaces', icons: ['folder-library', 'folder', 'folder-opened', 'repo', 'project', 'home', 'organization', 'briefcase'] },
  { label: 'Code & development', icons: ['code', 'terminal', 'file-code', 'git-branch', 'git-merge', 'extensions', 'bug', 'json'] },
  { label: 'Hardware & robotics', icons: ['circuit-board', 'chip', 'tools', 'wrench', 'settings-gear', 'device-desktop', 'device-mobile', 'robot'] },
  { label: 'Infra & networks', icons: ['server', 'server-process', 'cloud', 'database', 'globe', 'broadcast', 'remote', 'plug'] },
  { label: 'Research & analysis', icons: ['beaker', 'telescope', 'lightbulb', 'search', 'inspect', 'graph', 'pulse', 'symbol-ruler'] },
  { label: 'Documents & legal', icons: ['book', 'library', 'file-text', 'file-pdf', 'notebook', 'note', 'law', 'shield'] },
  { label: 'Planning & business', icons: ['calendar', 'checklist', 'target', 'milestone', 'dashboard', 'credit-card', 'key', 'package'] },
  { label: 'Personal & creative', icons: ['rocket', 'flame', 'star-full', 'heart', 'zap', 'gift', 'coffee', 'music'] },
];
export const PROJECT_PALETTE = [
  { name: 'Red', value: '#fc2b3b' },
  { name: 'Vermilion', value: '#f95812' },
  { name: 'Orange', value: '#e08614' },
  { name: 'Amber', value: '#e5b81b' },
  { name: 'Gold', value: '#e1e020' },
  { name: 'Citron', value: '#bbe51f' },
  { name: 'Lime', value: '#78c318' },
  { name: 'Grass', value: '#50ca18' },
  { name: 'Green', value: '#1bce26' },
  { name: 'Emerald', value: '#1ccc58' },
  { name: 'Mint', value: '#1cca7f' },
  { name: 'Turquoise', value: '#1cc6a2' },
  { name: 'Cyan', value: '#1cc2c3' },
  { name: 'Sky', value: '#16a1c8' },
  { name: 'Blue', value: '#1083df' },
  { name: 'Royal blue', value: '#345bfb' },
  { name: 'Indigo', value: '#5451fb' },
  { name: 'Iris', value: '#7b4afb' },
  { name: 'Violet', value: '#ab5bfc' },
  { name: 'Purple', value: '#ce39fc' },
  { name: 'Magenta', value: '#e819ea' },
  { name: 'Fuchsia', value: '#ef18c4' },
  { name: 'Rose', value: '#f51799' },
  { name: 'Crimson', value: '#fc186c' },
  { name: 'Dark red', value: '#af0d21' },
  { name: 'Dark vermilion', value: '#9f3507' },
  { name: 'Brown', value: '#864e08' },
  { name: 'Dark amber', value: '#725b08' },
  { name: 'Dark gold', value: '#626208' },
  { name: 'Dark citron', value: '#536708' },
  { name: 'Dark lime', value: '#406c08' },
  { name: 'Dark grass', value: '#297008' },
  { name: 'Dark green', value: '#0a7210' },
  { name: 'Dark emerald', value: '#0a712d' },
  { name: 'Dark mint', value: '#0a7044' },
  { name: 'Dark turquoise', value: '#0a6e59' },
  { name: 'Dark cyan', value: '#0a6b6b' },
  { name: 'Dark sky', value: '#0a6882' },
  { name: 'Dark blue', value: '#095fa5' },
  { name: 'Dark royal blue', value: '#212efa' },
  { name: 'Dark indigo', value: '#4617fa' },
  { name: 'Dark iris', value: '#6511e5' },
  { name: 'Dark violet', value: '#7d0fca' },
  { name: 'Dark purple', value: '#8d0db0' },
  { name: 'Dark magenta', value: '#970c99' },
  { name: 'Dark fuchsia', value: '#9f0c82' },
  { name: 'Dark rose', value: '#a60c66' },
  { name: 'Dark crimson', value: '#ac0c47' },
];
const PROJECT_MENU_STYLE = { padding: 0, width: 'max-content', maxWidth: 'calc(100vw - 16px)' };
// The folder the session list is filtered by ('*' for none), read by the open project menus alone so a filter change re-renders no card.
const ProjectFilter = createContext('*');
// A menu stays open while its card moves (pinned, snoozed, unsnoozed, reordered, started working). Radix puts the popover at its anchor's new place at once; this glides it there from where it was shown, with the translate property, which composes with Radix's placement and Desktop's enter animation. Positions are read only when the popover is placed again, never on a timer: Radix writes each placement on its wrapper, whose box the translate leaves alone; without a wrapper (the test SDK) the content's own style changes are watched, ignoring the translate this writes. A card changing shelf remounts its menu, which starts from the place the previous one left in menuPlaces. A menu taken away while still shown with no follower (its card moved into a folded shelf or left the list, or another card's menu replaced it) leaves an inert copy that fades out where it was. A closing menu never moves.
const MENU_GLIDE_MS = 75, MENU_FADE_MS = 150, menuPlaces = new Map();
const withoutTranslate = style => (style || '').replace(/(^|;)\s*translate:[^;]*;?/g, '$1').trim();
export function useMenuGlide(key) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const node = ref.current?.closest('[role=dialog]'), Observer = globalThis.MutationObserver;
    if (!node || typeof Observer !== 'function' || typeof globalThis.requestAnimationFrame !== 'function') return undefined;
    const wrapper = node.parentElement?.hasAttribute('data-radix-popper-content-wrapper') ? node.parentElement : null;
    let offset = { x: 0, y: 0 }, natural = null, frame = 0, last = 0, scrolled = -Infinity;
    const previous = menuPlaces.get(key);
    menuPlaces.delete(key);
    // A menu following its card is not opening again: it skips the enter animation, but keeps the fade out for when it closes.
    const following = previous && performance.now() - previous.at < 300;
    if (following) node.dataset.sfFollowing = '';
    const show = () => { node.style.translate = offset.x || offset.y ? `${offset.x}px ${offset.y}px` : ''; };
    const closing = () => node.dataset.state === 'closed';
    const step = now => {
      if (closing()) { frame = 0; last = 0; return; }
      const k = 1 - Math.exp(-(last ? Math.min(64, now - last) : 16) / MENU_GLIDE_MS);
      last = now;
      offset = { x: offset.x * (1 - k), y: offset.y * (1 - k) };
      if (Math.hypot(offset.x, offset.y) < 0.5) { offset = { x: 0, y: 0 }; frame = 0; last = 0; } else frame = requestAnimationFrame(step);
      show();
    };
    const glide = delta => {
      if (!delta.x && !delta.y || reducedMotion() && !closing()) return;
      offset = { x: offset.x + delta.x, y: offset.y + delta.y };
      show();
      if (!frame && !closing()) frame = requestAnimationFrame(step);
    };
    const placed = records => {
      if (records && !wrapper && records.every(record => withoutTranslate(record.oldValue) === withoutTranslate(node.getAttribute('style')))) return;
      // Radix parks content it has not measured yet at translate(0, -200%).
      if (/-200%/.test(wrapper?.style.transform || '')) return;
      const box = (wrapper || node).getBoundingClientRect(), now = wrapper ? { x: box.left, y: box.top } : { x: box.left - offset.x, y: box.top - offset.y };
      // Scrolling moves the menu with the list, rigidly.
      if (natural && performance.now() - scrolled > 100) glide({ x: natural.x - now.x, y: natural.y - now.y });
      else if (!natural && following) glide({ x: previous.x - now.x, y: previous.y - now.y });
      natural = now;
    };
    const onScroll = () => { scrolled = performance.now(); };
    const observer = new Observer(placed);
    observer.observe(wrapper || node, { attributes: true, attributeFilter: ['style'], attributeOldValue: true });
    node.ownerDocument.addEventListener('scroll', onScroll, true);
    placed();
    return () => {
      observer.disconnect(); node.ownerDocument.removeEventListener('scroll', onScroll, true);
      if (frame) cancelAnimationFrame(frame);
      const entry = natural ? { x: natural.x + offset.x, y: natural.y + offset.y, at: performance.now() } : null;
      if (entry) menuPlaces.set(key, entry);
      // Still in the page here: React removes the popover after this cleanup. A normal close ends at opacity 0, so it leaves no copy.
      const shown = wrapper || node, parent = shown.parentElement, read = Number.parseFloat(node.ownerDocument.defaultView?.getComputedStyle(node).opacity), opacity = Number.isNaN(read) ? 1 : read;
      const ghost = entry && parent && opacity > 0 && typeof shown.animate === 'function' ? shown.cloneNode(true) : null;
      node.style.translate = '';
      // A follower mounting in the same commit has taken the entry by the time this microtask runs.
      if (ghost) queueMicrotask(() => {
        if (menuPlaces.get(key) !== entry) return;
        const content = wrapper ? ghost.firstElementChild : ghost;
        ghost.classList.add('sf-menu-ghost'); ghost.setAttribute('aria-hidden', 'true'); ghost.inert = true; ghost.style.pointerEvents = 'none';
        for (const element of [ghost, ...ghost.querySelectorAll('[id], [role=dialog]')]) { element.removeAttribute('id'); if (element.getAttribute('role') === 'dialog') element.removeAttribute('role'); }
        if (content) content.style.animation = 'none';
        parent.append(ghost);
        ghost.animate([{ opacity }, { opacity: 0 }], { duration: MENU_FADE_MS * opacity, easing: 'ease-in', fill: 'forwards' }).finished.then(() => ghost.remove(), () => ghost.remove());
      });
    };
  }, [key]);
  return ref;
}
function projectMenuKeyDown(event, close) {
  const editing = ['INPUT', 'TEXTAREA'].includes(event.target.tagName) || event.target.isContentEditable;
  if (event.key === 'Escape' || event.key === 'ArrowLeft' && !editing) { event.preventDefault(); event.stopPropagation(); close(); }
}
// A project's folders from the native project tree, its menu's own folder first; until the tree answers, that folder alone.
function projectFolders(project, tree) {
  if (project?.is_home) return [null];
  const own = typeof project?.cwd === 'string' && project.cwd ? [project.cwd] : [];
  const listed = (tree?.projects || EMPTY_ROWS).filter(choice => !choice.isNoProject && choice.projectId === project?.id).map(choice => choice.path);
  return [...new Set([...own, ...listed])];
}
// Its actions keep it open: each one shows its result in place, and a choice already in effect undoes itself (the active folder's Filter becomes Clear filter, the current color or icon resets).
export function ProjectActions({ row, scope, controller, filterProject }) {
  const filtered = useContext(ProjectFilter), glide = useMenuGlide(`${row.key ?? `picker:${row.cwd}`}:project`);
  const [renaming, setRenaming] = useState(false), [name, setName] = useState(row.project?.name || ''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [copied, flashCopied] = useCopied();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const project = row.project, editable = !!(project?.id && project.cwd && !project.is_home && !row._limited);
  const tree = useQuery({ queryKey: [...scopeKey(scope), 'projects'], queryFn: () => controller.projects(scope), retry: false, staleTime: 0, enabled: !!project?.id && !project.is_home && !row._limited });
  const folders = row._limited ? [] : projectFolders(project, tree.data);
  const perform = async work => {
    if (busy) return;
    setBusy(true); setError('');
    try { controller.check(scope); await work(); controller.check(scope); return true; }
    catch (err) { if (alive.current && sameScope(scope, captureScope())) setError(err.message); return false; }
    finally { if (alive.current) setBusy(false); }
  };
  const copyPath = path => {
    setError('');
    Promise.resolve().then(() => controller.copyProjectPath(scope, { ...project, cwd: path }))
      .then(() => { if (alive.current) flashCopied(path); }, err => { if (alive.current && sameScope(scope, captureScope())) setError(err.message); });
  };
  const update = (patch, done) => void perform(() => controller.updateProject(scope, project, patch)).then(ok => { if (ok && alive.current) done?.(); });
  // A tall button left of the palette or of the icon grid, as tall as the choices it resets.
  const reset = (label, pressed, content, onClick) => h('button', { type: 'button', className: 'sf-project-reset', 'aria-label': label, 'aria-pressed': pressed, ...sharedTip(label, 'top'), onClick }, content);
  return h('div', { ref: glide, className: 'sf-menu sf-project-submenu', style: { '--sf-project-color': project?.color || 'var(--ui-text-tertiary)' } },
    // The glyph column holds the project mark on the name line, then a Filter button on each folder line.
    h('div', { className: 'sf-project-head' },
      h('span', { className: 'sf-project-head-mark', 'aria-hidden': true, style: { color: project?.color || undefined } }, projectMark(project)),
      renaming ? h('form', { className: 'sf-menu-edit', onSubmit: event => { event.preventDefault(); update({ name }, () => setRenaming(false)); } },
        h('input', { value: name, autoFocus: true, 'aria-label': 'Project name', disabled: busy, onChange: event => setName(event.target.value), onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); setRenaming(false); } } }),
        h(IconButton, { type: 'submit', label: 'Save project rename', name: 'Check', glyph: '✓', disabled: busy || !name.trim() }))
        : h('span', { className: 'sf-menu-heading' }, project?.name || 'Project unavailable'),
      renaming ? null : h(MenuIcon, { label: 'Rename project', name: 'Pencil', glyph: '✎', disabled: busy || !editable, reason: 'Project editing requires a named project with a known folder.',
        onClick: () => { setName(project?.name || ''); setRenaming(true); } }),
      ...folders.flatMap(path => {
        const target = path ?? row.cwd ?? '', active = filtered !== '*' && filtered === target;
        return [
        h(MenuIcon, { key: `filter:${path}`, label: active ? 'Clear filter' : path ? `Filter for ${path}` : 'Filter for Home', name: active ? 'X' : 'ListFilter', glyph: active ? '×' : '≡', disabled: busy,
          'aria-pressed': active, onClick: () => void perform(() => filterProject(active ? '*' : target)) }),
        h('span', { key: `path:${path}`, className: 'sf-menu-path', ...sharedTip(path, 'top') }, path ?? 'Home'),
        h(MenuIcon, { key: `copy:${path}`, label: copied === path ? 'Copied' : 'Copy path', name: copied === path ? 'Check' : 'Copy', glyph: copied === path ? '✓' : '⧉', className: copied === path ? 'sf-copied' : '',
          disabled: busy || !path, reason: 'Home has no project folder to copy.', onClick: () => copyPath(path) })];
      })),
    tree.isError ? h('p', null, `Other folders unavailable: ${tree.error.message}`) : null,
    !editable ? h('p', null, 'Project editing requires a named project with a known folder.') : null,
    h('div', { className: 'sf-menu-separator', role: 'separator' }),
    h('fieldset', { className: 'sf-project-choices', disabled: busy || !editable, 'aria-label': 'Project color' },
      reset('No color', !project?.color, h(sdk.Codicon, { name: 'circle-slash', size: 16 }), () => update({ color: null })),
      h('div', { className: 'sf-project-colors' }, ...PROJECT_PALETTE.map(color => h('button', { key: color.value, type: 'button', 'aria-label': `Project color: ${color.name}`, ...sharedTip(color.name, 'top'),
        'aria-pressed': project?.color?.toLowerCase() === color.value, style: { backgroundColor: color.value }, onClick: () => update({ color: project?.color?.toLowerCase() === color.value ? null : color.value }) })))),
    h('fieldset', { className: 'sf-project-choices', disabled: busy || !editable, 'aria-label': 'Project icon' },
      reset('Default icon', !project?.icon, projectMark({ is_home: project?.is_home }), () => update({ icon: null })),
      h('div', { className: 'sf-project-icon-categories' }, ...PROJECT_ICON_GROUPS.map(group => h('fieldset', { key: group.label, className: 'sf-project-icon-category' },
        h('legend', sharedTip(group.label, 'top'), group.label), h('div', { className: 'sf-project-icons' }, ...group.icons.map(icon => h('button', { key: icon, type: 'button', 'aria-label': `Project icon: ${icon}`, ...sharedTip(icon, 'top'),
          'aria-pressed': project?.icon === icon,
          onClick: () => update({ icon: project?.icon === icon ? null : icon }) }, projectMark({ icon })))))))),
    error ? h('div', { role: 'alert', className: 'sf-error' }, error) : null);
}
function MoveProjectActions({ row, scope, controller }) {
  const glide = useMenuGlide(`${row.key}:move`);
  const projects = useQuery({ queryKey: [...scopeKey(scope), 'projects'], queryFn: () => controller.projects(scope), retry: false, staleTime: 0 });
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const move = async project => {
    if (busy) return;
    setBusy(true); setError('');
    try { await controller.moveProject(scope, row, project); controller.check(scope); }
    catch (err) { if (alive.current && sameScope(scope, captureScope())) setError(err.message); }
    finally { if (alive.current) setBusy(false); }
  };
  const choices = (projects.data?.projects || EMPTY_ROWS).filter(project => !project.isNoProject);
  const folderCounts = new Map();
  for (const project of choices) folderCounts.set(project.projectId, (folderCounts.get(project.projectId) || 0) + 1);
  const folderLabel = project => `${project.name}${folderCounts.get(project.projectId) > 1 ? ` · ${project.path}` : ''}`;
  return h('div', { ref: glide, className: 'sf-menu' },
    h('div', { className: 'sf-menu-title' }, 'Move to project'),
    ...choices.map(project => h(sdk.Button, { key: project.id, variant: 'ghost', size: 'sm', disabled: busy || row.cwd === project.path,
      'aria-label': `Move to ${folderLabel(project)}`, onClick: () => void move(project) },
      h('span', { className: 'sf-menu-icon', 'aria-hidden': true, style: { color: project.color || undefined } }, projectMark(project)), folderLabel(project))),
    projects.isLoading ? h('p', null, 'Loading projects…') : !choices.length && !projects.isError ? h('p', null, 'No project folders available.') : null,
    projects.isError || error ? h('div', { role: 'alert', className: 'sf-error' }, error || projects.error.message) : null);
}
// The draft line of a session's action menu: the start of its text, read once when the menu opens, fading out at the edge.
function DraftLine({ row, scope, controller, disabled, onDiscard }) {
  const [text, setText] = useState(null);
  useEffect(() => {
    let live = true;
    controller.draftPreview(scope, row).then(value => { if (live) setText(value); }, () => {});
    return () => { live = false; };
  }, [controller, scope, row.key]);
  return h('div', { className: 'sf-menu-draft' },
    h('span', { className: 'sf-menu-draft-mark', role: 'img', 'aria-label': 'Unsent draft' }, icon('Pencil', '✎')),
    h('span', { className: 'sf-menu-draft-text' }, text || 'Unsent draft'),
    h(MenuIcon, { label: 'Discard draft', name: 'X', glyph: '×', destructive: true, disabled, onClick: onDiscard }));
}
function SnoozeActions({ row, mutate, disabled, presetTime, snoozeDetail, title }) {
  const glide = useMenuGlide(`${row.key}:snooze`);
  const [value, setValue] = useState(''), [error, setError] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const off = disabled || row.archived === true;
  // The menu stays open: the wake line then shows the new snooze, with Unsnooze to undo it.
  const run = payload => { void mutate(row, payload); };
  // An empty field is never valid; submitting validates again, so an invalid value can still be submitted to explain what is wrong.
  const customValid = !!value && (() => { try { parseLocalWake(value); return true; } catch (_) { return false; } })();
  const custom = event => {
    event.preventDefault();
    try { const wake_at = parseLocalWake(value); setError(''); run({ action: 'snooze', wake_at }); } catch (err) { setError(err.message); }
  };
  const presets = snoozePresets(Date.now(), presetTime), wake = new Date(row.meta.wake_at * 1000);
  const at = date => `${longDay.format(date)}, ${shortTime.format(date)}`;
  // Every preset is two lines: what was chosen, then where it lands in lighter text. The buttons have no tooltip, as both lines are already visible.
  const choice = (key, className, label, detail, name, date, wake_at, span = 1) => h(sdk.Button, { key, type: 'button', variant: 'ghost', size: 'sm', className: `sf-snooze-choice ${className}${span === 2 ? ' sf-snooze-span' : ''}`, disabled: off,
    'aria-label': name, 'aria-description': `Wakes ${at(date)}`, onClick: () => run({ action: 'snooze', wake_at }) },
    h('span', { className: 'sf-snooze-label' }, label), h('span', { className: 'sf-snooze-detail' }, detail));
  return h('div', { ref: glide, className: 'sf-menu sf-snooze-menu' }, title,
    h('form', { onSubmit: custom },
      // An existing snooze: its wake time and what is left on one line, then Unsnooze at the end of it.
      row.meta.state === 'snoozed' ? h('div', { className: 'sf-snooze-info' },
        h('span', { className: 'sf-snooze-info-mark', 'aria-hidden': true }, icon('AlarmSnooze', '◷')),
        h('span', { className: 'sf-snooze-date' }, `${shortDate.format(wake)} ${shortTime.format(wake)}`),
        h('span', { className: 'sf-snooze-remaining' }, snoozeDetail),
        h(MenuIcon, { label: 'Unsnooze', name: 'AlarmOff', glyph: '⏰', className: 'sf-unsnooze', disabled: off, onClick: () => run({ action: 'restore' }) })) : null,
      row.meta.state === 'snoozed' ? h('div', { className: 'sf-menu-separator', role: 'separator' }) : null,
      // Each row leads with its icon outside the buttons: hours from now with their wake time, then days at the preset time written under the calendar.
      h('div', { className: 'sf-snooze-grid' },
        h('span', { className: 'sf-snooze-lead', 'aria-hidden': true }, icon('Clock', '◷')),
        // The time alone, even when it falls tomorrow: an evening's +4h reads as the next morning without a weekday.
        ...presets.relative.map(preset => { const date = new Date(preset.wake_at * 1000); return choice(preset.label, 'sf-snooze-hour', preset.label, hourTime.format(date), preset.name, date, preset.wake_at); }),
        h('span', { className: 'sf-snooze-lead sf-snooze-lead-day' }, h('span', { 'aria-hidden': true }, icon('Calendar', '▦')), h('small', null, presets.labelTime)),
        ...presets.days.map(preset => choice(preset.label, 'sf-snooze-day', preset.label, dayLabel.format(preset.date), `${preset.name} at ${presets.labelTime}`, preset.date, preset.wake_at, preset.span))),
      // Custom time: a calendar with a gear (a date of your own) in the icon column, the field styled as the buttons above with the select chevron over its picker button, and its checkmark, green once the value is a valid future local time.
      h('label', { className: 'sf-snooze-custom sf-custom-time' }, h('span', { className: 'sf-snooze-lead', 'aria-hidden': true }, icon('CalendarCog')),
        h('span', { className: 'sf-snooze-field' },
          h('input', { type: 'datetime-local', value, disabled: off, 'aria-label': 'Custom snooze date and time', onChange: event => { setValue(event.target.value); setError(''); } }),
          // Desktop's own select chevron, drawn over the field's picker button, which stays clickable underneath.
          h('span', { className: 'sf-snooze-chevron', 'aria-hidden': true }, sdk.Codicon ? h(sdk.Codicon, { name: 'chevron-down', size: 16 }) : '⌄')),
        h(IconButton, { type: 'submit', label: 'Apply custom snooze', name: 'Check', glyph: '✓', disabled: off || !value, 'data-valid': customValid }))),
    error ? h('div', { role: 'alert', className: 'sf-error' }, error) : null);
}
// Explanations only: the figures themselves are the menu's, never more of them in a tooltip.
const STATS_TIPS = {
  tokens: 'Tokens used by the main agent, its subagents and Hermes. The card\'s total counts the main agent and subagents.',
  subagents: 'Tokens used by subagents, how many ran, and the most running at the same time',
  hermes: 'Tokens Hermes used for this session: titles, compression, memory and skill review',
  working: 'Total time the agent spent working on your messages',
  messages: 'Messages you sent',
  modelCalls: 'Requests sent to the model; one turn makes several',
  toolCalls: 'Actions the model ran: commands, file reads, searches…',
  compressions: 'Times the context was compressed to fit the model'
};
const countFormatter = Intl.NumberFormat('en');
const plural = (count, word) => `${word}${count === 1 ? '' : 's'}`;
// The session menu's figures, read while the menu is open (Query refetches them on the history events that change them). Unknown figures drop out; a failed read leaves the menu without them.
function SessionStats({ row, scope, controller }) {
  const stats = useQuery({ queryKey: [...scopeKey(scope), 'stats', durableId(row)], queryFn: () => controller.stats(scope, row), retry: false, staleTime: 0, refetchOnWindowFocus: false });
  if (stats.isPending) return h('div', { className: 'sf-stats', role: 'status', 'aria-busy': true, 'aria-label': 'Loading session statistics' },
    h('span', { className: 'sf-stats-bone', 'aria-hidden': true }), h('span', { className: 'sf-stats-bone', 'aria-hidden': true }));
  const value = stats.data;
  if (!value) return null;
  const { tokens, subagents } = value, ran = subagents.count > 0;
  const stat = (key, name, tip, ...content) => h('span', { key, className: 'sf-stat', ...sharedTip(tip, 'top') }, name ? icon(name) : null, ...content);
  const figure = number => h('b', null, number);
  const parts = [['main', tokens.main], ['subagents', ran ? tokens.subagents : 0], ['hermes', tokens.hermes]];
  const split = parts.every(([, amount]) => amount !== null) && parts.some(([, amount]) => amount > 0);
  const key = part => h('span', { className: 'sf-stat-key', 'data-part': part, 'aria-hidden': true });
  const tokenLine = [
    tokens.main === null ? null : stat('main', null, STATS_TIPS.tokens, key('main'), 'main ', figure(tokenCount(tokens.main))),
    ran ? stat('subagents', null, STATS_TIPS.subagents, key('subagents'), 'subagents ', figure(tokens.subagents === null ? '—' : tokenCount(tokens.subagents)),
      h('span', { className: 'sf-stat-aside' }, `(×${subagents.count}, `, icon('ArrowsRight'), h('span', { className: 'sf-sr' }, 'at most '), `${subagents.simultaneous}`, h('span', { className: 'sf-sr' }, ' at once'), ')')) : null,
    tokens.hermes === null ? null : stat('hermes', null, STATS_TIPS.hermes, key('hermes'), 'Hermes ', figure(tokenCount(tokens.hermes)))].filter(Boolean);
  const activity = [
    value.workingSeconds === null ? null : stat('working', 'Stopwatch', STATS_TIPS.working, figure(formatWorkingDuration(value.workingSeconds * 1000))),
    value.messages === null ? null : stat('messages', 'Message', STATS_TIPS.messages, figure(countFormatter.format(value.messages)), ` ${plural(value.messages, 'message')}`),
    value.modelCalls === null ? null : stat('model', 'Sparkles', STATS_TIPS.modelCalls, figure(countFormatter.format(value.modelCalls)), ` ${plural(value.modelCalls, 'model call')}`),
    value.toolCalls === null ? null : stat('tools', 'Tool', STATS_TIPS.toolCalls, figure(countFormatter.format(value.toolCalls)), ` ${plural(value.toolCalls, 'tool call')}`),
    value.compressions > 0 ? stat('compressions', null, STATS_TIPS.compressions, sdk.Codicon ? h(sdk.Codicon, { name: 'layers', size: 12, 'aria-hidden': true }) : null,
      figure(countFormatter.format(value.compressions)), ` ${plural(value.compressions, 'compression')}`) : null].filter(Boolean);
  if (!tokenLine.length && !activity.length) return null;
  return h('div', { className: 'sf-stats' },
    tokenLine.length ? h('div', { className: 'sf-stats-line' },
      h('span', { className: 'sf-stat sf-stat-mark', ...sharedTip(STATS_TIPS.tokens, 'top') }, icon('Coins')),
      // Proportions only: flex-grow takes the raw counts, so the bar needs no arithmetic of its own.
      split ? h('span', { className: 'sf-stats-bar', 'aria-hidden': true }, parts.filter(([, amount]) => amount > 0).map(([part, amount]) => h('span', { key: part, 'data-part': part, style: { flexGrow: amount } }))) : null,
      ...tokenLine) : null,
    activity.length ? h('div', { className: 'sf-stats-line', 'data-spread': true }, ...activity) : null);
}
function RowActions({ row, scope, controller, filterProject, deleteSession, mutate, disabled, close, snoozeOnly = false, presetTime, snoozeDetail, hasDraft = false }) {
  if (snoozeOnly) {
    // The same title line as the session menu's, on its 24px line though no button sits beside it.
    const title = h('div', { className: 'sf-menu-line sf-snooze-head' }, h('span', { className: 'sf-menu-heading' }, sessionTitle(row)));
    return h(SnoozeActions, { row, mutate, disabled, presetTime, snoozeDetail, title });
  }
  return h(SessionActions, { row, scope, controller, filterProject, deleteSession, mutate, disabled, close, hasDraft });
}
function SessionActions({ row, scope, controller, filterProject, deleteSession, mutate, disabled, close, hasDraft }) {
  const [error, setError] = useState(''), [renaming, setRenaming] = useState(false), [title, setTitle] = useState(row.title || ''), [busy, setBusy] = useState(false);
  const [projectOpen, setProjectOpen] = useState(false), [moveOpen, setMoveOpen] = useState(false);
  const [copied, flashCopied] = useCopied(), glide = useMenuGlide(`${row.key}:actions`);
  const autotitler = useQuery({ queryKey: [...scopeKey(scope), 'autotitler'], queryFn: () => controller.autotitlerAvailable(scope), retry: false, staleTime: 60_000 });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const autotitlerReason = autotitler.data === true ? null : autotitler.isLoading ? 'Checking for the AutoTitler plugin…' : 'The AutoTitler plugin is not available on this backend.';
  // Actions keep the menu open and show their result in it (Pin turns into Unpin, a rename into the new title); only Delete hands over to its confirmation.
  const run = payload => { void mutate(row, payload); };
  const perform = async (work, done) => {
    setBusy(true); setError('');
    try { controller.check(scope); await work(); controller.check(scope); if (alive.current) done?.(); }
    catch (err) { if (alive.current && sameScope(scope, captureScope())) setError(err.message); }
    finally { if (alive.current) setBusy(false); }
  };
  const copyId = () => {
    setError('');
    Promise.resolve().then(() => controller.copyId(scope, row))
      .then(() => { if (alive.current) flashCopied('id'); }, err => { if (alive.current && sameScope(scope, captureScope())) setError(err.message); });
  };
  const idle = row.status === 'idle' && !row._liveOnly;
  const notIdle = row._liveOnly ? 'Unsaved sessions must be closed through the native session controls.' : 'Available once the session is idle.';
  // ArrowRight opens a submenu from its toolbar button, as from the former menu rows.
  const submenu = (open, setOpen, label, name, props, content) => h(sdk.Popover, { open, onOpenChange: setOpen },
    h(MenuIcon, { label, name, ...props, 'aria-expanded': open, onKeyDown: event => { if (event.key === 'ArrowRight') { event.preventDefault(); setOpen(true); } },
      trigger: button => h(sdk.PopoverTrigger, { asChild: true }, button) }),
    h(sdk.PopoverContent, { side: 'right', align: 'start', className: 'sf-popover', style: PROJECT_MENU_STYLE, 'aria-label': label === 'Project' ? 'Project actions' : label,
      onKeyDown: event => projectMenuKeyDown(event, () => setOpen(false)) }, content()));
  return h('div', { ref: glide, className: 'sf-menu sf-session-menu' },
    h('div', { className: 'sf-menu-line' },
      // The field starts from the title current now, not when the menu opened; once editing, a poll never replaces the typed text.
      renaming ? h('form', { className: 'sf-menu-edit', onSubmit: event => { event.preventDefault(); void perform(() => controller.rename(scope, row, title), () => setRenaming(false)); } },
        h('input', { type: 'text', value: title, autoFocus: true, 'aria-label': 'Session title', disabled: busy, onChange: event => setTitle(event.target.value), onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); setRenaming(false); } } }),
        h(IconButton, { type: 'submit', label: 'Save rename', name: 'Check', glyph: '✓', disabled: busy || !title.trim() }))
        : h('span', { className: 'sf-menu-heading' }, sessionTitle(row)),
      renaming ? null : h(MenuIcon, { label: 'Rename', name: 'Pencil', glyph: '✎', disabled: busy || row._liveOnly, reason: 'This unsaved session cannot be renamed yet.',
        onClick: () => { setTitle(row.title || ''); setRenaming(true); } }),
      renaming ? null : h(MenuIcon, { label: 'Rename with AutoTitler', name: 'PencilAi', glyph: '✎', disabled: busy || row._liveOnly || autotitler.data !== true,
        reason: row._liveOnly ? 'This unsaved session has no stored history to title yet.' : autotitlerReason, onClick: () => void perform(() => controller.autotitlerRename(scope, row)) })),
    h('div', { className: 'sf-menu-line' },
      // Grey like the ID itself: a label, not a button.
      h('span', { className: 'sf-menu-id-mark', 'aria-hidden': true }, icon('Hash')),
      h('span', { className: 'sf-menu-id' }, durableId(row)),
      h(MenuIcon, { label: copied === 'id' ? 'Copied' : 'Copy session ID', name: copied === 'id' ? 'Check' : 'Copy', glyph: copied === 'id' ? '✓' : '⧉', className: copied === 'id' ? 'sf-copied' : '', disabled: busy, onClick: copyId })),
    hasDraft || row.drafted ? h(DraftLine, { row, scope, controller, disabled: busy, onDiscard: () => void perform(() => controller.discardDraft(scope, row)) }) : null,
    row._draftOnly ? h('p', null, 'Opening this draft starts a new session in its folder.')
      : row._liveOnly ? h('p', null, 'Unsaved sessions must be closed through the native session controls.') : null,
    // Only stored history has figures to read.
    row._draftOnly || row._liveOnly ? null : h(SessionStats, { row, scope, controller }),
    h('div', { className: 'sf-menu-separator', role: 'separator' }),
    // Pin, Delete and Move act on this session; Project, past the divider, opens its project's own menu.
    h('div', { className: 'sf-menu-toolbar', role: 'toolbar', 'aria-label': 'Session actions' },
      row.archived !== true ? h(MenuIcon, { label: row.meta.pinned ? 'Unpin' : 'Pin', name: row.meta.pinned ? 'PinOff' : 'Pin', glyph: '♧', disabled: disabled || busy, onClick: () => run({ action: row.meta.pinned ? 'unpin' : 'pin' }) }) : null,
      h(MenuIcon, { label: 'Delete session', name: 'Trash2', glyph: '🗑', destructive: true, disabled: disabled || busy || !idle || typeof sdk.ConfirmDialog !== 'function', reason: !idle ? notIdle : typeof sdk.ConfirmDialog !== 'function' ? 'Deletion is unavailable in this Desktop version.' : null,
        onClick: () => { controller.check(scope); deleteSession(row); close(); } }),
      submenu(moveOpen, setMoveOpen, 'Move to project', 'FolderSymlink', { glyph: '↪', disabled: disabled || busy || !idle, reason: idle ? null : notIdle }, () => h(MoveProjectActions, { row, scope, controller })),
      h('span', { className: 'sf-menu-toolbar-divider', 'aria-hidden': true }),
      submenu(projectOpen, setProjectOpen, 'Project', 'FolderCog', { glyph: '⚙', disabled: busy }, () => h(ProjectActions, { row, scope, controller, filterProject }))),
    error ? h('div', { role: 'alert', className: 'sf-error' }, error) : null);
}
export function cardStatus(row, active = false) {
  return row.status === 'waiting' ? 'input' : isWorking(row) ? 'working' : row.archived === true ? null : row.woke ? 'woke' : ((!active && row.completion?.done_token) || row.unread === true) ? 'done' : null;
}
// Working by the latest snapshot, including the last successful one after a failed poll (status unknown).
const isWorking = row => row.status === 'working' || row.working === true && row.status === 'unknown';
function useSessionDraft({ row, active, hidden, controller, scope }) {
  const draft = useQuery({
    queryKey: draftKey(scope, row),
    // Neutral boolean seed avoids a second card render for the common empty
    // draft result; mount still performs the same fresh, fenced composer read.
    queryFn: () => controller.hasDraft(scope, row), enabled: !hidden, retry: false, staleTime: 0, initialData: false,
    refetchOnMount: 'always', refetchOnWindowFocus: false, refetchOnReconnect: false, refetchInterval: active && !hidden ? 2000 : false
  });
  const previousDraftView = useRef({ active, hidden });
  useEffect(() => {
    const previous = previousDraftView.current;
    previousDraftView.current = { active, hidden };
    // Enabling a shelf refetches its stale query automatically; avoid a second read here.
    if (!hidden && !previous.hidden && previous.active !== active) void draft.refetch();
  }, [active, hidden, draft.refetch]);
  return draft;
}
// Tells the draft sync which composer is focused, and reconciles a session's composer when entering and leaving it (see controller.enterDraft).
function useDraftFocus({ controller, scope, rows, focusedId, focus, lastSend }) {
  const latest = useRef(rows);
  latest.current = rows;
  const targetFor = useCallback(id => {
    const row = latest.current.find(item => hasAlias(item, id));
    if (row?._draftOnly) return null;
    // A session not listed yet (a new chat before the next runtime poll) is addressed by its own id, without a folder.
    return row ? { key: durableId(row), ids: aliases(row), address: row.resolved_id || row.id, cwd: typeof row.cwd === 'string' && row.cwd ? row.cwd : null }
      : { key: id, ids: [id], address: id, cwd: null };
  }, []);
  focus.current = () => focusedId ? targetFor(focusedId) : null;
  // Local reads only, like the focused card's own draft poll; its data is a constant and it notifies nobody.
  useQuery({ queryKey: [...draftSyncKey(scope), 'focus', focusedId], enabled: !!focusedId, refetchInterval: DRAFT_FOCUS_MS, staleTime: 0, gcTime: 0, retry: false,
    refetchOnWindowFocus: false, refetchOnReconnect: false, notifyOnChangeProps: [],
    queryFn: async () => {
      const target = focus.current?.();
      if (target) await controller.noteDraft(scope, target).catch(() => {});
      return true;
    } });
  const previous = useRef(null);
  useEffect(() => {
    const before = previous.current;
    previous.current = focusedId;
    const left = before && before !== focusedId ? targetFor(before) : null, entered = focusedId ? targetFor(focusedId) : null;
    if (left) void controller.leaveDraft(scope, left).catch(() => {});
    if (entered) void controller.enterDraft(scope, entered).catch(() => {});
  }, [focusedId, controller, scope, targetFor]);
  // Desktop raises it on a send from the focused composer, once it has emptied that composer and before the server answers: rereading at once drops the sent prompt's pencil and pending change without waiting up to DRAFT_FOCUS_MS. Only a read: whatever the composer holds then decides, so a rise without a send (focusing a session already waiting) changes nothing.
  const awaiting = useValue(host.state.awaitingResponse ?? NO_FLAG), client = useQueryClient(), wasAwaiting = useRef(awaiting);
  useEffect(() => {
    const rose = awaiting && !wasAwaiting.current;
    wasAwaiting.current = awaiting;
    const target = rose && focusedId ? targetFor(focusedId) : null;
    if (!target) return;
    lastSend.current = { key: target.key, at: performance.now() };
    void client.refetchQueries({ queryKey: [...draftSyncKey(scope), 'focus', focusedId], type: 'active' }).catch(() => {});
    void client.refetchQueries({ queryKey: ['hermes-t3sidebar-drafts', scope.connectionId, scope.profile, scope.epoch, target.key], type: 'active' }).catch(() => {});
  }, [awaiting, focusedId, client, scope, targetFor]);
}
function EmptySessionDraft({ row, active, controller, scope, onPresence, refreshAt }) {
  // Keep observing even while its card is absent: otherwise typing into a
  // hidden empty session could never make it appear in the sidebar.
  const draft = useSessionDraft({ row, active, hidden: false, controller, scope });
  const id = draftIdentity(row), present = draft.data === true && !draft.isError;
  useEffect(() => { onPresence(id, present); }, [id, present, onPresence]);
  const previousRefresh = useRef(refreshAt);
  useEffect(() => {
    if (previousRefresh.current !== refreshAt && !active) void draft.refetch();
    previousRefresh.current = refreshAt;
  }, [refreshAt, active, draft.refetch]);
  return null;
}
function statusBadge(badge, row, hidden, details = false) {
  if (badge === 'working' && !details) {
    // Default badge: the dashed circle and elapsed time replace the visible Working word; screen readers still hear it.
    return h('span', { className: 'sf-status', 'data-status': badge }, statusIcon('working'), h('span', { className: 'sf-sr' }, 'Working'),
      row.runStartedAt ? h(WorkingDuration, { startedAt: row.runStartedAt, hidden }) : null);
  }
  if (badge === 'working') {
    // Without a known subagent count the solid/dashed distinction could mislead, so only the elapsed time remains. A compaction
    // is known on its own, so its pinched ring shows either way.
    const compacting = row.workingCompacting === true, known = Number.isInteger(row.workingSubagents), subagents = known && row.workingSubagents > 0 ? row.workingSubagents : 0;
    return h('span', { className: 'sf-status', 'data-status': badge, 'data-compacting': compacting || undefined, 'data-agent': known && !compacting ? String(row.workingMain === true) : undefined },
      compacting ? statusIcon('working', 'compacting') : known ? statusIcon('working', row.workingMain ? 'agent' : 'working') : null,
      subagents ? h('span', { className: 'sf-subagents', 'aria-hidden': true }, `+${subagents}`) : null,
      // The ring, count and elapsed time replace the visible Working word; screen readers still hear it with the details.
      h('span', { className: 'sf-sr' }, ['Working', workingDetail(row)].filter(Boolean).join(': ')),
      row.runStartedAt ? h(WorkingDuration, { startedAt: row.runStartedAt, hidden }) : null);
  }
  return h('span', { className: 'sf-status', 'data-status': badge },
    statusIcon(badge),
    { done: 'Done', woke: 'Woke', input: 'Input' }[badge]);
}
// Hovering a card scrolls a cut title to its end after a short dwell, so it reads whole without waiting for the tooltip; the dwell keeps a pointer crossing the list from scrolling every title it passes. Leaving glides it back to its start. data-reveal switches the edge fades, which transition over TITLE_FADE_MS (CSS): "moving" fades the left edge in as the text starts, "end" fades the right edge out once the remaining scroll takes no longer than that transition, so both finish together.
const TITLE_REVEAL_DELAY_MS = 350, TITLE_REVEAL_PX_PER_S = 120, TITLE_FADE_MS = 300;
function useTitleReveal() {
  const title = useRef(null), motion = useRef(null);
  const stop = useCallback(() => { const current = motion.current; motion.current = null; if (current) { clearTimeout(current.timer); cancelAnimationFrame(current.frame); } }, []);
  useEffect(() => stop, [stop]);
  // Moves scrollLeft from its current value to `to` over `duration`; the position is tracked here rather than read back, because the browser may round scrollLeft.
  const glide = useCallback((el, to, duration, ease, frame) => {
    const current = motion.current = { timer: 0, frame: 0 }, from = el.scrollLeft, start = performance.now();
    const step = now => {
      const t = duration > 0 ? Math.min(1, (now - start) / duration) : 1;
      el.scrollLeft = from + (to - from) * ease(t);
      frame?.(duration * (1 - t));
      if (t < 1 && motion.current === current) current.frame = requestAnimationFrame(step);
    };
    current.frame = requestAnimationFrame(step);
  }, []);
  const enter = useCallback(() => {
    stop();
    if (reducedMotion()) return;
    const current = motion.current = { timer: 0, frame: 0 };
    current.timer = setTimeout(() => {
      const el = title.current, end = el ? el.scrollWidth - el.clientWidth : 0;
      if (!(end > 0) || motion.current !== current) return;
      el.dataset.reveal = 'moving';
      glide(el, end, (end - el.scrollLeft) * 1000 / TITLE_REVEAL_PX_PER_S, t => t, remaining => { if (remaining <= TITLE_FADE_MS) el.dataset.reveal = 'end'; });
    }, TITLE_REVEAL_DELAY_MS);
  }, [stop, glide]);
  const leave = useCallback(() => {
    stop();
    const el = title.current;
    if (!el || (!el.dataset.reveal && !el.scrollLeft)) return;
    delete el.dataset.reveal;
    if (reducedMotion()) el.scrollLeft = 0;
    else glide(el, 0, TITLE_FADE_MS, t => 1 - (1 - t) ** 3);
  }, [stop, glide]);
  return { title, enter, leave };
}
// The sidebar has one menu, { key, kind: 'actions' | 'snooze', open }, held by the card that last opened it. Only that card mounts a popover around its trigger; every other card renders bare buttons, which keeps mounting a card cheap.
function SessionRow({ row, active, hidden, draftPresent, lastSend, controller, scope, mutate, filterProject, deleteSession, disabled, onFocus, onNavigate, rowRef, age, menu, setMenu, holdMenu, presetTime, snoozeDetail, workingDetails, showTokens }) {
  const menuOpen = menu?.kind === 'actions' && menu.open, snoozeOpen = menu?.kind === 'snooze' && menu.open;
  const reveal = useTitleReveal();
  const openMenu = kind => setMenu({ key: row.key, kind, open: true });
  const setOpen = kind => open => setMenu(current => current?.key === row.key && current.kind === kind ? { ...current, open } : current);
  // A card that leaves (scrolled out of a windowed list while closed, removed) drops its menu, as its own state did before. One that moves to another shelf (pinned, snoozed) keeps it: the copy mounting there holds it before the release lands.
  useEffect(() => holdMenu(row.key), [holdMenu, row.key]);
  const element = useRef(null);
  // Mounting with an open menu means the card just moved shelves with it: bring the card, the menu's anchor, into view, or close the menu when its new shelf is folded.
  useLayoutEffect(() => {
    if (!menu?.open) return;
    if (hidden) setOpen(menu.kind)(false);
    else element.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  useEffect(() => { if (hidden && menu?.open) setOpen(menu.kind)(false); }, [hidden]);
  // The held popover wraps the trigger, which then toggles it; a bare trigger opens it.
  // A card mounting hidden (moved into a folded shelf) never shows its menu, so nothing fades out where it cannot be seen.
  const withMenu = (kind, trigger, content) => menu?.kind !== kind ? trigger : h(sdk.Popover, { open: menu.open && !hidden, onOpenChange: setOpen(kind) },
    h(sdk.PopoverTrigger, { asChild: true }, trigger), h(sdk.PopoverContent, { align: 'start', side: 'right', className: 'sf-popover', style: PROJECT_MENU_STYLE, 'aria-label': kind === 'snooze' ? 'Snooze session' : 'Session actions' }, content()));
  const bare = kind => menu?.kind === kind ? {} : { onClick: () => openMenu(kind) };
  const ref = useCallback(element => rowRef(row.key, element), [rowRef, row.key]);
  const draft = useSessionDraft({ row, active, hidden: hidden || row.newSession, controller, scope });
  // The focused composer is read every 2 s, while its synced copy can lag one sync behind, so a focused card follows its composer alone.
  const hasDraft = (row.newSession ? draftPresent : draft.data === true && !draft.isError) || !active && row.drafted;
  const attention = row.status === 'waiting', snoozed = row.section === 'snoozed', badge = snoozed ? null : cardStatus(row, active);
  const tokens = showTokens ? compactTokens(row) : null, provider = providerMark(row.provider);
  // The time slot's content is keyed by kind, so a status change replaces its node and the motion can fade the old one out.
  const timeKind = badge || 'age', snoozeRunning = snoozed && isWorking(row);
  const motion = useMetaMotion({ time: timeKind, draft: hasDraft, running: snoozeRunning, tokens, age, hidden, sentAt: () => lastSend?.current?.key === row.key ? lastSend.current.at : 0 });
  const open = () => Promise.resolve().then(() => controller.open(scope, row)).catch(error => host.notify({ kind: 'error', message: error.message }));
  const keyDown = event => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); openMenu('actions'); }
    else if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); if (!disabled && (row.archived === true || row.status === 'idle')) void mutate(row, { action: row.archived === true ? 'unarchive' : 'archive', advance: row.archived !== true }); }
    else onNavigate(event, row.key);
  };
  const details = [row.cwd, row.git_branch, row.status === 'waiting' ? 'Waiting for approval or answer' : isWorking(row) ? workingDetails && workingDetail(row) || 'working' : row.status, hasDraft && 'Unsent draft'].filter(Boolean);
  return h('div', { ref: element, className: 'sf-row', 'data-menu-open': menuOpen || snoozeOpen, 'data-current': active, 'data-has-draft': hasDraft, 'data-working': isWorking(row), 'data-unread': row.archived !== true && (!!(!active && row.completion?.done_token) || row.unread === true || row.woke) || attention, 'data-dimmed': ['working', 'snoozed', 'archived'].includes(row.section), 'data-session-id': row.key,
    onPointerEnter: reveal.enter, onPointerLeave: reveal.leave,
    onContextMenu: event => { event.preventDefault(); openMenu('actions'); } },
    h('button', { type: 'button', className: 'sf-open', ref, 'aria-current': active ? 'page' : undefined,
      'aria-label': `${sessionTitle(row)}${attention ? ', waiting for approval or answer' : ''}${row.status === 'unknown' ? ', status unknown' : ''}`,
      // The tooltip no longer doubles as the accessible description, so the folder, branch and status stay announced.
      'aria-description': details.join(', ') || undefined,
      onClick: open, onFocus: () => onFocus(row.key), onBlur: () => onFocus(null), onKeyDown: keyDown,
      ...sharedTip([sessionTitle(row), ...details].join('\n'), 'right', ROW_TIP_DELAY_MS, row.cwd ? 1 : 0) },
      h('span', { className: 'sf-card-meta', ref: motion.line },
        h('span', { className: 'sf-project' },
          h('span', { className: 'sf-project-icon', 'aria-hidden': true, style: { color: row.project?.color || undefined } }, projectMark(row.project)),
          // Inside Pinned the group's single pin marks every card; elsewhere (a snoozed pinned card) the card keeps its own.
          row.archived !== true && row.meta.pinned && row.section !== 'pinned' ? h('span', { className: 'sf-pin', 'aria-label': 'Pinned' }, icon('Pin', '♧')) : null,
          row.project?.name || !row.newSession ? h('span', { className: 'sf-project-name' }, row.project?.name || 'Project unavailable') : null),
        row.status === 'unknown' ? h('span', { className: 'sf-wait', role: 'img', 'aria-label': 'Status unknown' }, '?') : null,
        provider ? h('span', { className: 'sf-provider', role: 'img', 'aria-label': `Provider: ${row.provider}`, ...sharedTip(row.provider) }, provider) : null,
        showTokens ? h('span', { className: 'sf-token', 'data-roll': true, ref: motion.token, 'aria-label': `Total tokens: ${tokens}`, ...sharedTip('Total input and output tokens, including subagents') }, tokens) : null,
        // A running snoozed card stays in Snoozed but still shows its Working status, between tokens and the countdown.
        snoozeRunning ? h('span', { className: 'sf-time sf-snooze-working', ref: motion.running }, statusBadge('working', row, hidden, workingDetails)) : null,
        h('span', { className: snoozed ? 'sf-time sf-snooze-time' : 'sf-time', ref: motion.time }, snoozed ? icon('AlarmSnooze', '◷') : null,
          badge ? cloneElement(statusBadge(badge, row, hidden, workingDetails), { key: badge, ref: motion.timeChild })
            : snoozed ? h('span', { className: 'sf-snooze-duration', 'data-roll': true, ref: motion.age }, age)
            : h('span', { key: 'age', className: 'sf-age', 'data-roll': true, ref: motion.ageTime }, age)),
        // The tint alone is colour-only (and absent on the viewed card); the pencil marks every card with a draft, the viewed one included, following its focused composer read. It closes the metadata line, right of the time and the status badge, where the hover actions cover it like the rest of that side: the card's own tip and description name the draft instead.
        hasDraft ? h('span', { className: 'sf-draft-mark', ref: motion.draft, role: 'img', 'aria-label': 'Unsent draft' }, icon('Pencil', '✎')) : null),
      h('span', { className: 'sf-row-title', ref: reveal.title }, sessionTitle(row))),
    // Hover-action tips point out of the card, past its right edge, so they cover neither the other action nor the neighbouring cards.
    h('div', { className: 'sf-hover', 'data-sf-tip-anchor': true },
      row.archived !== true ? withMenu('snooze', h(IconButton, { label: 'Snooze session', name: 'Alarm', glyph: '◷', disabled, 'aria-haspopup': 'dialog', 'aria-expanded': snoozeOpen, tip: 'card', ...bare('snooze') }),
        () => h(RowActions, { row, scope, controller, mutate, disabled, presetTime, snoozeDetail, snoozeOnly: true })) : null,
      h(sdk.Button, { type: 'button', variant: 'ghost', size: 'xs', className: 'sf-icon sf-archive', 'aria-label': row.archived === true ? 'Unarchive session' : 'Archive session', disabled: disabled || (row.archived !== true && row.status !== 'idle'),
        ...sharedTip(row.archived === true ? 'Unarchive session' : 'Archive session'),
        onClick: () => void mutate(row, { action: row.archived === true ? 'unarchive' : 'archive' }) }, icon(row.archived === true ? 'ArchiveRestore' : 'Archive', '▤'), row.archived === true ? 'Unarchive' : 'Archive')),
    // Visually hidden: it only carries the keyboard menu, so it needs no tooltip.
    withMenu('actions', h(IconButton, { className: 'sf-context-trigger', label: `Actions for ${sessionTitle(row)}`, title: null, name: 'Ellipsis', glyph: '…', 'aria-haspopup': 'dialog', 'aria-expanded': menuOpen, ...bare('actions') }),
      () => h(RowActions, { row, scope, controller, filterProject, deleteSession, mutate, disabled, hasDraft, close: () => setOpen('actions')(false) })));
}
// Query structural sharing preserves nested native/project/metadata values. The
// derived row and its lineage array can be new without changing a card. Compare
// every field (including handler inputs), not just its visible title/status.
function sameCard(a, b) {
  if (a === b) return true;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => key === '_lineage_ids'
    ? a[key]?.length === b[key]?.length && (a[key] || EMPTY_ROWS).every((id, index) => id === b[key][index])
    : Object.is(a[key], b[key]));
}
const MemoSessionRow = memo(SessionRow, (previous, next) => Object.keys(next).every(key =>
  key === 'row' ? sameCard(previous.row, next.row) : Object.is(previous[key], next[key])));
// Fixed-height windows keep shelves proportional to their viewport, not history.
// Small lists retain their original DOM; the card holding the open menu stays mounted.
// Pin each shelf body to the larger of its start and end height for the duration of the track transitions,
// so lists never resize mid-animation. Seeking the new transitions to their end measures the final layout.
function pinShelfBodies(shelves, run, current) {
  const sections = [...shelves.children].filter(element => element.classList.contains('sf-section'));
  // The pinned height is set on the body itself: an inherited custom property on the section would restyle every card.
  const release = () => { for (const section of sections) { section.querySelector(':scope > .sf-section-body')?.style.removeProperty('height'); delete section.dataset.pinned; } };
  release();
  const transitions = [shelves, ...sections].flatMap(element => element.getAnimations())
    .filter(animation => ['flex-grow', 'min-height', 'max-height'].includes(animation.transitionProperty));
  if (!transitions.length) return;
  const bodies = sections.map(section => section.querySelector(':scope > .sf-section-body'));
  const heights = () => bodies.map(body => body ? body.getBoundingClientRect().height : 0);
  const start = heights(), times = transitions.map(animation => animation.currentTime);
  for (const animation of transitions) animation.currentTime = animation.effect.getComputedTiming().endTime;
  const end = heights();
  transitions.forEach((animation, index) => { animation.currentTime = times[index]; });
  sections.forEach((section, index) => {
    const pin = Math.max(start[index], end[index]);
    if (pin > 0 && bodies[index]) { bodies[index].style.height = `${pin}px`; section.dataset.pinned = 'true'; }
  });
  // Cancelled transitions (a reversal) reject; the newer run owns the pins then.
  void Promise.all(transitions.map(animation => animation.finished.catch(() => {}))).then(() => { if (current() === run) release(); });
}
// Resolved card stride in pixels, from the CSS geometry variables; 56px when they are unavailable (non-CSS environments).
const DEFAULT_CARD_STRIDE = 54;
export function cardStride(element) {
  try {
    const style = getComputedStyle(element), value = (name, fallback) => { const parsed = parseFloat(style.getPropertyValue(name)); return Number.isFinite(parsed) ? parsed : fallback; };
    const stride = value('--sf-card-content', 40) + 2 * value('--sf-card-padding', 6) + 2 * value('--sf-card-margin', 1);
    return Number.isFinite(stride) && stride > 0 ? stride : DEFAULT_CARD_STRIDE;
  } catch (_) { return DEFAULT_CARD_STRIDE; }
}
// Cards animate in and out by clipping their slot's height while the card itself keeps its full size. Windowed lists, reduced
// motion and clients without Web Animations change instantly.
const CARD_MOTION = { duration: 220, easing: 'ease' };
const reducedMotion = () => { try { return !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches; } catch (_) { return false; } };
function animateSlot(slot, from, to) {
  slot.style.overflow = 'clip';
  const animation = slot.animate([{ height: `${from}px` }, { height: `${to}px` }], CARD_MOTION);
  movingSlots.add(slot);
  const settled = () => movingSlots.delete(slot);
  animation.finished.then(settled, settled);
  return animation;
}
// A leaving card is replaced by an inert, attribute-stripped clone of its last DOM, so it cannot be focused, found by
// session ID or receive events while it collapses; React never owns it. Its metadata line shows how its motion would end, without playing it.
function exitGhost(element) {
  const ghost = element.cloneNode(true);
  ghost.setAttribute('aria-hidden', 'true'); ghost.inert = true; ghost.dataset.exiting = 'true';
  for (const node of [ghost, ...ghost.querySelectorAll('[data-session-id],[id]')]) { node.removeAttribute('data-session-id'); node.removeAttribute('id'); }
  settleMeta(ghost);
  ghost.style.pointerEvents = 'none';
  return ghost;
}
function SessionWindow({ entries, section, renderRow, navigators, rowRefs, animate = false, menuKey = null, strideKey = null }) {
  const body = useRef(null), pending = useRef(null), viewportHeight = useRef(null), scrollHeight = useRef(0);
  const [stride, setStride] = useState(DEFAULT_CARD_STRIDE), strideRef = useRef(DEFAULT_CARD_STRIDE);
  // strideKey names a setting that changes this list's card height (Pinned's line count) without remounting it.
  useLayoutEffect(() => { const next = cardStride(body.current); strideRef.current = next; setStride(next); }, [strideKey]);
  const [viewport, setViewport] = useState({ top: 0, height: 560 });
  const [focusedKey, setFocusedKey] = useState(null);
  const windowed = entries.length > 80;
  const windowing = useRef(windowed);
  const positions = useMemo(() => new Map(entries.map((row, index) => [row.key, index])), [entries]);
  // Slots by key; the last element of a removed key is kept until its exit ghost is created.
  const slots = useRef(new Map()), previousKeys = useRef(null), slotRefs = useRef(new Map());
  const slotRef = key => {
    if (!slotRefs.current.has(key)) slotRefs.current.set(key, element => { if (element) slots.current.set(key, element); });
    return slotRefs.current.get(key);
  };
  useLayoutEffect(() => {
    const keys = windowed ? null : entries.map(row => row.key), before = previousKeys.current, container = body.current;
    previousKeys.current = keys;
    const motion = animate && keys && before && container && typeof container.animate === 'function' && !reducedMotion();
    if (motion) {
      const present = new Set(keys), previous = new Set(before), size = strideRef.current;
      before.forEach((key, index) => {
        const element = slots.current.get(key);
        if (present.has(key) || !element || element.isConnected) return;
        // Keep the ghost where the card was: before the next card that stayed, in the old order.
        const next = before.slice(index + 1).find(other => present.has(other)), anchor = next && slots.current.get(next);
        const ghost = exitGhost(element);
        container.insertBefore(ghost, anchor?.parentNode === container ? anchor : null);
        ghost.style.height = '0px';
        animateSlot(ghost, size, 0).finished.then(() => ghost.remove(), () => ghost.remove());
      });
      for (const key of keys) {
        const slot = slots.current.get(key);
        if (previous.has(key) || !slot) continue;
        animateSlot(slot, 0, size).finished.then(() => { slot.style.removeProperty('overflow'); }, () => {});
      }
    }
    for (const key of slots.current.keys()) if (!positions.has(key)) { slots.current.delete(key); slotRefs.current.delete(key); }
  }, [entries, windowed, animate, positions]);
  const update = useCallback(() => {
    const element = body.current?.parentElement;
    if (!element) return;
    // Observer-backed clients need no height measurement on the scroll path.
    const top = Math.floor(element.scrollTop / strideRef.current), height = viewportHeight.current ?? element.clientHeight;
    if (windowing.current) setViewport(previous => previous.top === top && (!height || previous.height === height) ? previous : { top, height: height || previous.height });
    // Cached scroll height: set directly on the scroller, so the fade never re-renders cards.
    const more = height > 0 && element.scrollTop + height < scrollHeight.current - 1;
    if (element.dataset.moreBelow !== String(more)) element.dataset.moreBelow = more;
  }, []);
  useLayoutEffect(() => {
    windowing.current = windowed;
    // Small lists cache sizes without rendering; restore the current window before paint on expansion.
    if (windowed) update();
  }, [windowed, update]);
  useEffect(() => {
    const element = body.current?.parentElement;
    if (typeof ResizeObserver === 'function') viewportHeight.current = element.clientHeight || 560;
    scrollHeight.current = element.scrollHeight;
    update();
    element.addEventListener('scroll', update, { passive: true });
    if (typeof ResizeObserver !== 'function') return () => element.removeEventListener('scroll', update);
    const observer = new ResizeObserver(entries => {
      const entry = entries.find(entry => entry.target === element);
      scrollHeight.current = element.scrollHeight;
      // Collapse must not erase the last usable height before reopening/navigation.
      if (entry?.contentRect.height > 0) viewportHeight.current = entry.contentRect.height;
      update();
    }); observer.observe(element); observer.observe(body.current);
    return () => { observer.disconnect(); element.removeEventListener('scroll', update); };
  }, [update]);
  useEffect(() => {
    const reveal = key => {
      const index = positions.get(key) ?? -1, element = body.current?.parentElement;
      if (index < 0 || !element) return;
      pending.current = key;
      const top = element.scrollTop, height = viewportHeight.current ?? element.clientHeight;
      const size = strideRef.current;
      if (index * size < top) element.scrollTop = index * size;
      else if ((index + 1) * size > top + height) element.scrollTop = (index + 1) * size - height;
      // Mounted targets need no commit; a no-op state update must not leave focus queued for a later blur.
      const target = rowRefs.current.get(key);
      if (target) { pending.current = null; target.focus({ preventScroll: true }); }
      setFocusedKey(key); update();
    };
    navigators.current.set(section, reveal);
    return () => navigators.current.delete(section);
  }, [positions, section, navigators, update]);
  useEffect(() => {
    if (!pending.current) return;
    const element = rowRefs.current.get(pending.current);
    if (element) { pending.current = null; element.focus({ preventScroll: true }); }
  });
  const start = Math.max(0, Math.min(viewport.top - 3, entries.length - 1));
  const end = Math.min(entries.length, viewport.top + Math.ceil(viewport.height / stride) + 3);
  const indexes = windowed ? [...new Set([
    ...Array.from({ length: Math.max(0, end - start) }, (_, offset) => start + offset),
    ...[menuKey, focusedKey].map(key => positions.get(key)).filter(index => index !== undefined)
  ])].sort((a, b) => a - b) : entries.map((_, index) => index);
  return h('div', { ref: body, className: 'sf-window', onScroll: update,
    onFocusCapture: event => { const row = event.target.closest('[data-session-id]'); if (row) setFocusedKey(row.dataset.sessionId); },
    onBlurCapture: event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusedKey(null); },
    style: { position: 'relative', height: windowed ? entries.length * stride : undefined } },
    ...indexes.map(index => h('div', { key: entries[index].key, ref: windowed ? undefined : slotRef(entries[index].key), className: 'sf-slot',
      style: windowed ? { position: 'absolute', top: index * stride, left: 0, right: 0 } : undefined }, renderRow(entries[index]))));
}
// The cards' shared tooltip: an inert proxy laid over the hovered or keyboard-focused part, relative to the sidebar root, anchors Desktop's own controlled tooltip, so only this layer renders as the pointer moves. Row tips wait longer than control tips (a pointer crossing the list must not pop a trail of titles) and, as in Desktop, a tip opened shortly before makes the next one instant.
// Memoized: its props are refs, so sidebar renders never reach it.
const SharedTips = memo(function SharedTips({ api, root }) {
  const [tip, setTip] = useState(null);
  useEffect(() => {
    let timer = 0, current = null, shown = false, warmUntil = 0;
    const cancel = () => { clearTimeout(timer); timer = 0; };
    const show = target => {
      const element = root.current, label = target.getAttribute('data-sf-tip');
      if (!element || !label || !target.isConnected) return;
      // A trigger whose menu is open shows no tip: it would cover that menu and take its first Escape. Checked when the delay ends, since a click opens the menu after the pointer arms the tip.
      if (target.matches('[aria-expanded=true]') || target.querySelector('[aria-expanded=true]')) return;
      // A card's own tip points from the whole card, so it starts past the card's edge rather than inside its padding.
      const anchor = target.closest('[data-sf-tip-anchor]') || (target.matches('.sf-open') ? target.closest('.sf-row') : target), box = anchor.getBoundingClientRect(), base = element.getBoundingClientRect();
      const side = target.getAttribute('data-sf-tip-side') || 'right', card = target.getAttribute('data-sf-tip-card');
      shown = true;
      setTip({ label, card: card === null ? null : Number(card), side, box: { left: box.left - base.left, top: box.top - base.top, width: box.width, height: box.height } });
    };
    const hide = () => { cancel(); if (shown) { warmUntil = Date.now() + TIP_WARM_MS; shown = false; setTip(null); } };
    const close = () => { hide(); current = null; };
    const arm = (target, delay) => {
      const warm = shown || Date.now() < warmUntil;
      hide(); current = target;
      if (!delay || warm) show(target); else timer = setTimeout(() => show(target), delay);
    };
    api.current = {
      over(event) {
        const target = event.target.closest?.('[data-sf-tip]') || null;
        if (target === current) return;
        if (!target) close(); else arm(target, Number(target.getAttribute('data-sf-tip-delay')) || TIP_DELAY_MS);
      },
      out(event) { if (!event.currentTarget.contains(event.relatedTarget)) close(); },
      // Keyboard focus only, as Desktop's Tip: a click's focus must not open a tip over what was just clicked.
      focus(event) {
        const target = event.target.closest?.('[data-sf-tip]');
        let keyboard = false;
        try { keyboard = event.target.matches(':focus-visible'); } catch (_) { /* Selector unsupported: no focus tips. */ }
        if (target && keyboard) arm(target, 0);
      },
      close
    };
    return () => { cancel(); api.current = null; };
  }, [api, root]);
  if (!tip) return null;
  return h(sdk.Tooltip, { open: true, onOpenChange: open => { if (!open) api.current?.close(); } },
    h('span', { className: 'sf-tip-layer', 'aria-hidden': true }, h(sdk.TooltipTrigger, { asChild: true }, h('span', { className: 'sf-tip-anchor', style: { left: tip.box.left, top: tip.box.top, width: tip.box.width, height: tip.box.height } }))),
    h(sdk.TooltipContent, { side: tip.side, placement: 'row', hideWhenDetached: false }, tip.card === null ? multiline(tip.label) : cardTipLabel(tip.label, tip.card)));
});
export function HermesT3Sidebar({ ctx, controller, onAttention }) {
  const scope = useScope();
  return h(ScopedSidebar, { key: JSON.stringify(scopeKey(scope)), scope, controller, ctx, onAttention });
}
export function projectDisplayPath(path, home) {
  if (typeof path !== 'string') return '';
  if (typeof home !== 'string' || !home) return path;
  const root = home.replace(/[/\\]+$/, '');
  if (!root) return path;
  const windows = /^[A-Za-z]:[/\\]/.test(root) || root.startsWith('\\\\');
  const normalize = value => windows ? value.replaceAll('\\', '/').toLowerCase() : value;
  const value = normalize(path), prefix = normalize(root);
  return value === prefix ? '~' : value.startsWith(`${prefix}/`) ? `~${path.slice(root.length)}` : path;
}
function prepareProjectGroups(entries, home) {
  const groups = new Map(), seen = new Map(), paths = new Map(), text = new Map();
  for (const choice of entries) {
    if (choice.isNoProject || choice.id === '__no_project__' || typeof choice.path !== 'string' || !choice.path) continue;
    const id = choice.projectId || choice.id;
    if (!groups.has(id)) { groups.set(id, { id, name: choice.name, choices: [] }); seen.set(id, new Set()); }
    // The first choice for a folder wins; a per-group set avoids rescanning the choices kept so far.
    if (!seen.get(id).has(choice.path)) { seen.get(id).add(choice.path); groups.get(id).choices.push(choice); }
  }
  const ordered = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).map(group => ({
    ...group, multiple: group.choices.length > 1,
    choices: group.choices.sort((a, b) => a.path.localeCompare(b.path))
  }));
  for (const group of ordered) for (const choice of group.choices) {
    const path = projectDisplayPath(choice.path, home);
    paths.set(choice, path);
    text.set(choice, [group.name, choice.path, path].map(value => value.toLowerCase()));
  }
  return { groups: ordered, paths, text };
}
function filterProjectGroups(prepared, query) {
  const needle = query.trim().toLowerCase();
  return prepared.groups.map(group => ({ ...group,
    choices: group.choices.filter(choice => prepared.text.get(choice).some(value => value.includes(needle)))
  })).filter(group => group.choices.length);
}
export function projectChoiceGroups(entries, query = '', home) {
  return filterProjectGroups(prepareProjectGroups(entries, home), query);
}
const NEW_PROJECT_MS = 24 * 3600 * 1000;
// Created on the server within the last day and holding no session with messages yet: the native tree counts only those, so clicking the project without sending anything keeps the label. Projects discovered from repositories have no creation time and are never new.
export const isNewProject = (choice, now = Date.now()) => Number.isFinite(choice?.createdAt) && choice.sessionCount === 0 && now - choice.createdAt * 1000 < NEW_PROJECT_MS;
export function ProjectPicker({ controller, scope, close, mode = 'new', selected = '*', filterProject }) {
  const [query, setQuery] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const alive = useRef(true), creationKeys = useRef(new Map());
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const projects = useQuery({ queryKey: [...scopeKey(scope), 'projects'], queryFn: () => controller.projects(scope), retry: false });
  const home = useQuery({ queryKey: [...scopeKey(scope), 'project-home'], queryFn: () => controller.projectHome(scope), retry: false, staleTime: Infinity });
  const filtering = mode === 'filter';
  const select = async project => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      controller.check(scope);
      if (filtering) filterProject(project.path);
      else await controller.newChat(scope, project, creationKeys.current.get(project.id) || (() => { const key = `hermes-t3sidebar:${globalThis.crypto.randomUUID()}`; creationKeys.current.set(project.id, key); return key; })());
      controller.check(scope); if (alive.current) close();
    }
    catch (err) { if (alive.current && sameScope(scope, captureScope())) setError(err.message); }
    finally { if (alive.current) setBusy(false); }
  };
  const entries = projects.data?.projects || EMPTY_ROWS;
  const prepared = useMemo(() => prepareProjectGroups(entries, home.data), [entries, home.data]);
  const groups = useMemo(() => filterProjectGroups(prepared, query), [prepared, query]);
  // The picker has one project editor, { key, open }, held by the choice that last opened it, as the sidebar holds one card menu: only that choice wraps its trigger in a popover, so a long catalog mounts no closed popovers. A choice that leaves the list (a search no longer matching it) drops it.
  const [editor, setEditor] = useState(null);
  const release = useCallback(key => setEditor(current => current?.key === key ? null : current), []);
  // Stable, so typing re-renders only the choices whose own props change; it calls the current select.
  const latestSelect = useRef(select);
  latestSelect.current = select;
  const choose = useCallback(choice => void latestSelect.current(choice), []);
  const choiceProps = { scope, controller, filterProject, busy, setEditor, release, onSelect: choose };
  const owned = key => editor?.key === key ? editor : null;
  const renderChoice = (choice, pathOnly = false) => h(ProjectChoice, { ...choiceProps, key: choice.id, owner: `choice:${choice.id}`, choice, pathOnly, editor: owned(`choice:${choice.id}`),
    selected: filtering && selected === choice.path, label: `${filtering ? 'Filter by' : 'New session in'} ${choice.name}${pathOnly ? `: ${prepared.paths.get(choice)}` : ''}`,
    displayPath: prepared.paths.get(choice) });
  return h('div', { className: 'sf-menu sf-project-picker', 'aria-label': filtering ? 'Choose project filter' : 'Choose project for new session' },
    h('strong', null, filtering ? 'Filter by project' : 'New session in…'),
    h('input', { type: 'search', 'aria-label': 'Search projects', placeholder: 'Search projects', value: query, onChange: event => setQuery(event.target.value) }),
    h('div', { className: 'sf-project-options' },
      filtering ? h(sdk.Button, { type: 'button', variant: 'ghost', className: 'sf-project-choice', 'aria-label': 'All projects', 'aria-pressed': selected === '*', disabled: busy,
        onClick: () => { controller.check(scope); filterProject('*'); close(); } }, h('span', { className: 'sf-project-icon', 'aria-hidden': true }, icon('ListFilter', '≡')), h('span', { className: 'sf-project-details' }, h('span', { className: 'sf-project-name' }, 'All projects'))) : null,
      ...groups.map(group => group.multiple ? h('div', { key: group.id, className: 'sf-project-group', role: 'group', 'aria-label': group.name },
        // A heading owns its editor as the native project, not as its first matching folder, which a search changes while the heading stays.
        h(ProjectChoice, { ...choiceProps, owner: `heading:${group.id}`, choice: group.choices[0], heading: true, label: `Project ${group.name}`, editor: owned(`heading:${group.id}`) }),
        ...group.choices.map(choice => renderChoice(choice, true))) : renderChoice(group.choices[0]))),
    projects.isLoading ? h('div', { role: 'status' }, 'Loading projects…') : null,
    projects.isError ? h('div', { role: 'alert' }, projects.error.message, h(sdk.Button, { onClick: () => projects.refetch() }, 'Retry projects')) : null,
    projects.data && !groups.length ? h('div', { role: 'status' }, prepared.groups.length ? 'No matching projects' : 'No projects available') : null,
    busy ? h('div', { role: 'status' }, 'Creating session…') : null,
    error ? h('div', { role: 'alert' }, error) : null);
}
// Memoized: a search that keeps a choice re-renders it only when its own label, path or selection changes.
const ProjectChoice = memo(function ProjectChoice({ owner: key, choice, selected, scope, controller, filterProject, busy, label, displayPath, onSelect, editor, setEditor, release, heading = false, pathOnly = false }) {
  // A heading and its project's first folder are separate choices with separate editors.
  useEffect(() => () => release(key), [release, key]);
  const setOpen = useCallback(open => setEditor(current => current?.key === key ? { ...current, open } : current), [setEditor, key]);
  const fresh = !pathOnly && isNewProject(choice);
  const openMenu = event => { event.preventDefault(); event.stopPropagation(); if (busy) return; controller.check(scope); setEditor({ key, open: true }); };
  const button = h(sdk.Button, { type: 'button', variant: 'ghost', className: `sf-project-choice${heading ? ' sf-project-heading' : pathOnly ? ' sf-project-folder' : ''}`, disabled: busy, 'aria-disabled': heading || undefined, 'aria-label': label, 'aria-description': fresh ? 'New project' : undefined, 'aria-pressed': heading ? undefined : selected, ...(heading ? null : sharedTip(choice.path)),
    // Prevent the held trigger's normal toggle: left click selects; right click edits.
    onClick: event => { event.preventDefault(); if (!heading) onSelect(choice); }, onContextMenu: openMenu,
    onKeyDown: event => { if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') openMenu(event); } },
    !pathOnly ? h('span', { className: 'sf-project-icon', 'aria-hidden': true, style: { color: choice.color || undefined } }, projectMark(choice)) : null,
    h('span', { className: 'sf-project-details' }, !pathOnly ? h('span', { className: 'sf-project-name' }, choice.name) : null,
      fresh ? h('span', { className: 'sf-project-new', 'aria-hidden': true }, 'New') : null,
      !heading ? h('span', { className: 'sf-project-path' }, displayPath) : null));
  // Declare ownership before Hermes's window-capture fallback intercepts the gesture: every choice keeps the public context-menu trigger, the held one also its popover trigger.
  const owned = trigger => h(sdk.ContextMenu, null, h(sdk.ContextMenuTrigger, { asChild: true }, trigger));
  if (!editor) return owned(button);
  return h(sdk.Popover, { open: editor.open, onOpenChange: setOpen },
    owned(h(sdk.PopoverTrigger, { asChild: true }, button)),
    h(sdk.PopoverContent, { side: 'right', align: 'start', className: 'sf-popover', style: PROJECT_MENU_STYLE, 'aria-label': 'Project actions',
      onKeyDown: event => projectMenuKeyDown(event, () => setOpen(false)) }, h(ProjectActions, { row: { project: { ...choice, id: choice.projectId, cwd: choice.path }, cwd: choice.path, _multiplePaths: heading }, scope, controller, filterProject })));
});
function ScopedSidebar({ ctx, controller, scope, onAttention }) {
  const presetTime = useSnoozeTime(ctx), workingDetails = useWorkingDetails(ctx), pinnedLines = usePinnedLines(ctx), showTokens = useShowTokens(ctx);
  // No session counts as viewed while a plugin page is shown, so the previous chat neither stays highlighted nor gets its Done/Woke markers acknowledged.
  const focusedId = useValue(host.state.focusedStoredSessionId), activeOwner = useValue(host.state.focusedSessionOwner), shownPage = useShownPage(), activeId = shownPage ? null : focusedId;
  // What the workspace showed before a plugin page covered it (a session, or the new-session draft when none), so re-clicking the page's footer button can bring it back. Switching between pages keeps the first value.
  const beforePage = useRef(null);
  if (!shownPage) beforePage.current = { id: focusedId, owner: activeOwner };
  const client = useQueryClient();
  const [query, setQuery] = useState(''), [project, setProject] = useState('*'), [filterOpen, setFilterOpen] = useState(false), [pickerOpen, setPickerOpen] = useState(false), [deleteTarget, setDeleteTarget] = useState(null);
  const [collapsed, setCollapsed] = useState(() => readFolds(ctx, scope)), [limit, setLimit] = useState(0), [archiveLimit, setArchiveLimit] = useState(0), [actionError, setActionError] = useState('');
  const [emptyDrafts, setEmptyDrafts] = useState(() => new Set()), [menu, setMenu] = useState(null);
  // Mounted cards per key. A card moving to another shelf unmounts and mounts again in one commit, so its menu is dropped only if no copy holds it once that commit's effects have run.
  const menuHolders = useRef(new Map());
  const holdMenu = useCallback(key => {
    const holders = menuHolders.current;
    holders.set(key, (holders.get(key) || 0) + 1);
    return () => {
      const left = holders.get(key) - 1;
      if (left) { holders.set(key, left); return; }
      holders.delete(key);
      queueMicrotask(() => { if (!holders.has(key)) setMenu(current => current?.key === key ? null : current); });
    };
  }, []);
  const onDraftPresence = useCallback((id, present) => setEmptyDrafts(previous => {
    if (previous.has(id) === present) return previous;
    const next = new Set(previous); if (present) next.add(id); else next.delete(id); return next;
  }), []);
  const preferenceKey = foldStorageKey(scope);
  useEffect(() => {
    try { ctx.storage.set(preferenceKey, collapsed); } catch (_) { /* Folding still works when persistence is unavailable. */ }
  }, [ctx, preferenceKey, collapsed]);
  const root = useRef(null), paneTips = useRef(null);
  const search = useRef(null), rowRefs = useRef(new Map()), navigators = useRef(new Map()), focused = useRef(null), latest = useRef(null), readMarkers = useRef(new Set()), markerNotice = useRef(null);
  const key = scopeKey(scope);
  const mutation = useMutation({ mutationFn: async ({ id, payload }) => controller.mutate(scope, id, payload) });
  const opts = { refetchInterval: 5000, staleTime: 2000, retry: retrySuperseded, retryDelay: retrySupersededDelay };
  const sessions = useQuery({ ...opts, queryKey: [...key, 'sessions'], queryFn: () => controller.list(scope) });
  // Observe picker data lazily so projects without loaded sessions retain their native filter name/icon.
  const projectCatalog = useQuery({ queryKey: [...key, 'projects'], queryFn: () => controller.projects(scope), enabled: false, retry: false });
  const runtime = useQuery({ ...opts, queryKey: [...key, 'runtime'], queryFn: () => controller.runtime(scope) });
  const metadata = useQuery({ ...opts, queryKey: [...key, 'metadata'], queryFn: () => controller.metadata(scope), enabled: !mutation.isPending });
  const expanded = useQuery({ ...opts, staleTime: Infinity, refetchInterval: false, queryKey: [...key, 'expanded'], enabled: limit > 0, queryFn: () => controller.expanded(scope, limit) });
  const archives = useQuery({ ...opts, queryKey: [...key, 'archives'], queryFn: () => controller.archives(scope, archiveLimit) });
  // Cards animate in and out only once every feed has answered, so the first load and the first runtime/metadata pass
  // (which moves cards between categories) render instantly.
  const loaded = [sessions, runtime, metadata, archives].every(query => query.data !== undefined || query.isError);
  const [settled, setSettled] = useState(false);
  const draftFocus = useRef(null);
  // The last send from a focused composer, { key, at }: read by that card's metadata motion, so it renders no card.
  const lastSend = useRef(null);
  // Its own root, so list refreshes never trigger a sync; the data is the drafts to show, without text. It starts once the lists have loaded,
  // so the focused session's folder is known.
  const drafts = useQuery({ queryKey: draftSyncKey(scope), queryFn: () => controller.syncDrafts(scope, () => draftFocus.current?.()), placeholderData: () => controller.localDrafts(scope),
    enabled: loaded, refetchInterval: DRAFT_SYNC_MS, staleTime: DRAFT_SYNC_MS, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false });
  useEffect(() => { if (loaded) setSettled(true); }, [loaded]);
  const previousLimits = useRef({ limit, archiveLimit });
  useEffect(() => {
    // One aggregate per feed avoids retaining a separate overlapping prefix after every expansion. Only its requested page depth changes.
    if (limit > previousLimits.current.limit && previousLimits.current.limit > 0) void expanded.refetch();
    if (archiveLimit > previousLimits.current.archiveLimit) void archives.refetch();
    previousLimits.current = { limit, archiveLimit };
  }, [limit, archiveLimit, expanded.refetch, archives.refetch]);
  // A failed poll keeps the last successful snapshot (Query retains data on error) instead of emptying the feed, which
  // would drop Working/Snoozed/Archived placement into Ready until the next success. Notes still report the failure.
  const live = runtime.data?.sessions || EMPTY_ROWS;
  // Last known subagent counts bridge runtimes whose count is momentarily unreadable; reset when the scope changes.
  const subagentMemory = useRef({ scope: null, counts: new Map() }), scopeId = JSON.stringify(key);
  const liveCounts = useMemo(() => rememberSubagents(live, subagentMemory.current, scopeId), [live, scopeId]);
  const rich = sessions.data?.sessions || EMPTY_ROWS, extra = sessions.data?.capped ? EMPTY_ROWS : expanded.data?.sessions || EMPTY_ROWS;
  const archivedRows = archives.data?.sessions || EMPTY_ROWS;
  const serverDrafts = drafts.data || EMPTY_ROWS;
  // Draft-view changes (every focused composer check) reuse the merged history; only its own inputs merge it again.
  // A runtime poll overlays the stored merge, which only history, older pages and archives rebuild.
  const stored = useMemo(() => mergeStored(rich, extra, true, archivedRows), [rich, extra, archivedRows]);
  const merged = useMemo(() => overlayLive(stored, live), [stored, live]);
  const rows = useMemo(() => withDraftRows(merged, serverDrafts), [merged, serverDrafts]);
  const draftIds = useMemo(() => new Set(serverDrafts.map(draft => draft.session_id)), [serverDrafts]);
  const runtimeKnown = !!runtime.data, runtimeStale = runtimeKnown && runtime.isError;
  // Successful polls still advance ages and due snoozes when Query structural
  // sharing keeps data references unchanged. Use existing polls, no extra timer.
  const now = useMemo(() => Date.now() / 1000, [sessions.dataUpdatedAt, runtime.dataUpdatedAt, metadata.dataUpdatedAt, archives.dataUpdatedAt]);
  const snoozeDeadlines = useMemo(() => Object.values(metadata.data?.sessions || EMPTY_STATE.sessions)
    .filter(meta => meta.state === 'snoozed').map(meta => meta.wake_at).sort((a, b) => a - b), [metadata.data]);
  // Only crossing a deadline changes classification. Keep ages/countdowns on the live poll clock,
  // while a binary search also handles clock reversals and jumps across multiple deadlines.
  const classificationNow = useMemo(() => {
    let low = 0, high = snoozeDeadlines.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (snoozeDeadlines[middle] <= now) low = middle + 1; else high = middle;
    }
    return low ? snoozeDeadlines[low - 1] : 0;
  }, [snoozeDeadlines, now]);
  const classified = useMemo(() => buildSections(rows, metadata.data || EMPTY_STATE, liveCounts, { runtimeKnown, runtimeStale, now: classificationNow, draftIds }), [rows, metadata.data, liveCounts, runtimeKnown, runtimeStale, classificationNow, draftIds]);
  // Badges are only read once both feeds answered, and not from a failed poll's leftover snapshot, whose statuses are unknown.
  const attention = useRef({ seen: null, input: null, keys: null }), attentionReady = !!metadata.data && runtimeKnown && !runtimeStale;
  useEffect(() => { if (!attentionReady) return; const cues = attentionCue(attention.current, classified, metadata.data.completions); if (cues) onAttention?.(cues); }, [classified, attentionReady]);
  const emptyCandidates = useMemo(() => SECTIONS.flatMap(section => classified[section]).filter(row => row.newSession && !row._draftOnly), [classified]);
  // Search keystrokes and toolbar state do not touch these observers, which cover hidden empty sessions too.
  const draftObservers = useMemo(() => emptyCandidates.map(row => h(EmptySessionDraft, { key: draftIdentity(row), row, scope, controller, onPresence: onDraftPresence, refreshAt: runtime.dataUpdatedAt,
    active: ownsScope(activeOwner, scope) && hasAlias(row, activeId) })), [emptyCandidates, scope, controller, onDraftPresence, runtime.dataUpdatedAt, activeOwner, activeId]);
  // An observer only reports while mounted: forget the presence of a session that gained history, left the list or changed identity.
  useEffect(() => setEmptyDrafts(previous => {
    if (!previous.size) return previous;
    const ids = new Set(emptyCandidates.map(draftIdentity));
    return [...previous].every(id => ids.has(id)) ? previous : new Set([...previous].filter(id => ids.has(id)));
  }), [emptyCandidates]);
  const ownsActive = ownsScope(activeOwner, scope);
  useDraftFocus({ controller, scope, rows, focusedId: ownsActive ? activeId : null, focus: draftFocus, lastSend });
  const tokens = useMemo(() => searchTokens(query), [query]);
  // Populate text only for rows actually searched; replacing the classified snapshot also replaces its search index.
  const searchIndex = useMemo(() => new WeakMap(), [classified]);
  const sections = useMemo(() => Object.fromEntries(SECTIONS.map(section => [section,
    classified[section].filter(row => (!row.newSession || row.drafted || emptyDrafts.has(draftIdentity(row)) || ['waiting', 'working'].includes(row.status)) && matchesFilters(row, tokens, project, searchIndex))])), [classified, emptyDrafts, tokens, project, searchIndex]);
  const searching = !!query.trim();
  const isClosed = section => !!collapsed[section] && !(searching && section === 'working');
  const filtering = searching || project !== '*';
  const hasMatches = SECTIONS.some(section => sections[section].length > 0);
  const visible = useMemo(() => SECTIONS.flatMap(section => !!collapsed[section] && !(searching && section === 'working')
    && !(section === 'active' && sections.active.some(row => row.status === 'waiting' || row.status === 'unknown')) ? [] : sections[section]), [sections, collapsed, searching]);
  // Only a filtered toolbar names its project; a card with the native project name is preferred over a bare folder.
  const selectedProject = project === '*' ? null : projectCatalog.data?.projects.find(choice => choice.path === project) || projectFromRows(rows, project);
  // Pickers close themselves after a choice; a project menu filtering the list stays open to show its Clear filter.
  const selectProject = useCallback(cwd => { controller.check(scope); setProject(cwd); }, [controller, scope]);
  latest.current = { rows, sections, visible, metadata: metadata.data, disabled: !metadata.data || metadata.isError || sessions.data?.capped || !archives.data || archives.isError || mutation.isPending };
  // A background acknowledgment notice describes one thread's marker; it is stale once a later acknowledgment succeeds or another thread is shown, and must not hide an unrelated action error.
  const shownThread = useRef(activeId);
  shownThread.current = activeId;
  const clearMarkerNotice = useCallback(() => {
    const message = markerNotice.current;
    markerNotice.current = null;
    if (message) setActionError(current => current === message ? '' : current);
  }, []);
  useEffect(clearMarkerNotice, [activeId, clearMarkerNotice]);
  useEffect(() => {
    // Remember an acknowledged marker only while the metadata still carries it: an in-flight one is still there, and one that returns is acknowledged again.
    if (metadata.data) for (const key of readMarkers.current) {
      const [id, label, token] = JSON.parse(key);
      if ((label === 'Woke' ? metadata.data.sessions[id]?.woke_at : metadata.data.completions?.[id]?.done_token) !== token) readMarkers.current.delete(key);
    }
    if (!metadata.data || metadata.isError || mutation.isPending || !activeId || !ownsScope(activeOwner, scope)) return;
    const row = rows.find(item => hasAlias(item, activeId));
    const meta = row && metadata.data.sessions[durableId(row)];
    const completion = row && metadata.data.completions?.[durableId(row)];
    if (!row) return;
    const markers = [
      meta?.woke_at > 0 && { label: 'Woke', token: meta.woke_at, ack: () => controller.ackWake(scope, { ...row, meta }) },
      completion?.done_token && { label: 'Done', token: completion.done_token, ack: () => controller.ackDone(scope, { ...row, completion }) }
    ].filter(Boolean);
    // Both acknowledgments use the same writer; serialize them and retry failures on the next poll.
    void (async () => {
      for (const marker of markers) {
        const key = JSON.stringify([durableId(row), marker.label, marker.token]);
        if (readMarkers.current.has(key)) continue;
        readMarkers.current.add(key);
        try { await marker.ack(); clearMarkerNotice(); }
        catch (error) {
          readMarkers.current.delete(key);
          // Another write finishing republishes metadata, which reruns this effect and retries silently.
          if (error instanceof WriterBusy) return;
          if (!sameScope(scope, captureScope())) return;
          // By now another thread may be shown, or a foreground action error queued or shown: neither is replaced by this background notice.
          if (shownThread.current !== activeId) return;
          const message = `Thread opened, but its ${marker.label} marker could not be acknowledged: ${error.message}`;
          const previous = markerNotice.current;
          markerNotice.current = message;
          setActionError(current => !current || current === previous ? message : current);
        }
      }
    })();
  }, [activeId, activeOwner, metadata.data, metadata.dataUpdatedAt, metadata.isError, mutation.isPending, rows, controller, scope]);
  const refresh = () => { try { controller.check(scope); void client.invalidateQueries({ queryKey: key }); } catch (_) { /* old pane */ } };
  // Re-clicking the shown page's footer button closes it: the session it covered reopens through the public SDK, or the new-session draft returns when that is what was shown. A session that no longer lists (deleted, another source or profile) or fails to open falls back to a new chat; hosts without these doors keep the page.
  const closePage = useCallback(() => {
    const previous = beforePage.current, owner = previous?.owner;
    const owned = ownsScope(owner, scope);
    const row = previous?.id && owned ? latest.current.rows.find(item => hasAlias(item, previous.id)) : null;
    const fallback = () => Promise.resolve().then(() => controller.newChat(scope)).catch(() => { /* The page stays open; nothing else to undo. */ });
    if (row) void Promise.resolve().then(() => controller.open(scope, row)).catch(fallback);
    else if (!previous?.id) openRoute('/');
    else void fallback();
  }, [controller, scope]);
  const mutate = useCallback(async (row, input) => {
    try {
      controller.check(scope);
      if (latest.current.disabled) throw new Error('hermes-t3sidebar backend unavailable or another change is saving.');
      const { advance, ...payload } = input;
      if (payload.action === 'archive' && row.status !== 'idle') throw new Error('Archive requires confirmed idle status.');
      if (row._liveOnly) throw new Error('This session has no confirmed stored history yet.');
      setActionError('');
      await mutation.mutateAsync({ id: row.key, payload }); controller.check(scope);
      if (advance) {
        const next = [...latest.current.sections.active, ...latest.current.sections.pinned].find(item => item.key !== row.key && latest.current.visible.some(visible => visible.key === item.key));
        if (next) await controller.open(scope, next); else await controller.newChat(scope);
      }
      return true;
    } catch (error) { if (sameScope(scope, captureScope())) setActionError(error.message); return false; }
  }, [controller, scope, mutation.mutateAsync]);
  const navigate = useCallback((event, id) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const visible = latest.current.visible, index = event.key === 'ArrowDown' || event.key === 'ArrowUp' ? visible.findIndex(row => row.key === id) : -1;
    const target = event.key === 'Home' ? visible[0] : event.key === 'End' ? visible.at(-1)
      : visible[event.key === 'ArrowDown' ? Math.min(visible.length - 1, index + 1) : Math.max(0, index - 1)];
    if (target) { event.preventDefault(); navigators.current.get(target.section)?.(target.key); }
  }, []);
  useEffect(() => {
    // Only recover a card's own focus; blur relinquishes ownership to search, menus or the composer.
    if (focused.current && !visible.some(row => row.key === focused.current)) {
      const target = visible[0]; focused.current = target?.key;
      if (target) navigators.current.get(target.section)?.(target.key);
    }
  }, [visible]);
  const focusRow = useCallback(id => { focused.current = id; }, []);
  const rowRef = useCallback((id, element) => { if (element) rowRefs.current.set(id, element); else rowRefs.current.delete(id); }, []);
  const disabled = latest.current.disabled;
  const renderRow = row => {
    const active = ownsScope(activeOwner, scope) && hasAlias(row, activeId);
    const owned = menu?.key === row.key ? menu : null;
    // Clock-driven props reach only the cards that show them, so a poll that merely moves the clock re-renders no other card. The age is shown where no status badge takes its place (a Snoozed card always shows its countdown); the precise countdown only in the Snooze menu its card holds, open or fading out. Both are computed from the current poll when the badge leaves or the menu opens.
    const age = row.section === 'snoozed' ? snoozeRemaining(row.meta.wake_at, now) : cardStatus(row, active) ? null : relative(row.activity, now);
    const snoozeDetail = owned?.kind === 'snooze' && row.meta.state === 'snoozed' ? snoozePreciseRemaining(row.meta.wake_at, now) : null;
    return h(MemoSessionRow, { key: row.key, row, menu: owned, setMenu, holdMenu, scope, controller, mutate, hidden: isClosed(row.section), filterProject: selectProject, deleteSession: setDeleteTarget, disabled: disabled || row._liveOnly,
      draftPresent: row.newSession && emptyDrafts.has(draftIdentity(row)), lastSend,
      presetTime, workingDetails, showTokens, snoozeDetail, active, onFocus: focusRow, onNavigate: navigate, rowRef, age });
  };
  const renderSection = section => {
    const entries = sections[section], closed = isClosed(section);
    const items = h(SessionWindow, { entries, section, renderRow, navigators, rowRefs, animate: settled, menuKey: menu?.open ? menu.key : null, strideKey: section === 'pinned' ? pinnedLines : null });
    const headerless = section === 'active' || section === 'pinned';
    // Ready yields its 40% to the other shelves' one-card floors: one per open shelf holding a card (a non-inherited property, so no card restyles).
    const floors = section === 'active' ? { '--sf-floor-cards': ['working', 'snoozed', 'archived'].filter(other => !isClosed(other) && sections[other].length > 0).length } : null;
    return h('section', { key: section, className: 'sf-section', 'aria-label': LABELS[section], 'data-section': section, 'data-populated': entries.length > 0, 'data-closed': closed, style: { '--sf-count': entries.length, ...floors } },
      !headerless ? h('button', { type: 'button', className: 'sf-section-toggle', 'aria-expanded': !closed, 'aria-label': `${LABELS[section]} (${entries.length})`,
        onClick: () => setCollapsed(previous => ({ ...previous, [section]: !previous[section] })) },
        h('span', { className: 'sf-section-label' }, LABELS[section]), h('span', { className: 'sf-count' }, entries.length),
        h('span', { className: 'sf-section-line', 'aria-hidden': true }),
        h('span', { className: 'sf-section-chevron', 'aria-hidden': true }, icon(closed ? 'ChevronRight' : 'ChevronUp', closed ? '›' : '⌃'))) : null,
      section === 'pinned' && entries.length ? h('span', { className: 'sf-pinned-mark', 'aria-hidden': true }, icon('Pin', '♧')) : null,
      h('div', { className: 'sf-section-body', 'aria-label': `${section === 'active' ? 'Ready' : LABELS[section]} sessions`, 'aria-hidden': closed || undefined, inert: closed || undefined, tabIndex: -1 },
        section === 'archived' && archives.isError ? h('div', { className: 'sf-empty', role: 'alert' }, `Archives unavailable: ${archives.error.message}`) : null,
        section === 'archived' && archives.isError && !archives.data ? null : items,
        section === 'archived' && !entries.length && !archives.isError && archives.isLoading ? h('div', { className: 'sf-empty' }, 'Loading archives…') : null,
        section === 'archived' && !archives.isError && archives.data?.has_more ? h(sdk.Button, { variant: 'ghost', size: 'xs', disabled: archives.isFetching, onClick: () => setArchiveLimit(previous => previous + 1) }, 'Browse older archives') : null));

  };
  // Toolbar/popover/error state is not a list input: retain its element tree,
  // not only the cards, so these interactions never walk thousands of rows.
  const renderedSections = useMemo(() => SECTIONS.map(renderSection), [sections, collapsed, searching, filtering, settled, activeId, activeOwner,
    scope, controller, mutate, selectProject, disabled, focusRow, navigate, rowRef, now, presetTime, workingDetails, pinnedLines, showTokens, emptyDrafts, menu,
    archives.isError, archives.error, !archives.data, archives.isLoading, archives.isFetching, archives.data?.has_more]);
  // CSS flex owns every shelf height (see the stylesheet). A pure JavaScript allocator was also built and profiled: pixel heights
  // computed from card counts, exact Ready-first priority even in short panes, and Working/Snoozed capped at 40%. Once fold
  // pinning stopped restyling every card, both cost about the same per frame; flex is far less code and follows real content,
  // so it ships first and the allocator stays the fallback if flex's approximations (short panes) prove insufficient.
  // Only folds pin the scrolling bodies: card enter/exit motion may resize them.
  const shelvesRef = useRef(null), motionRun = useRef(0), foldKey = useRef(null), folds = SECTIONS.map(isClosed).join();
  useLayoutEffect(() => {
    const previous = foldKey.current; foldKey.current = folds;
    const shelves = shelvesRef.current;
    // Initial layout is not a fold; old clients without Web Animations keep plain resizing.
    if (previous === null || previous === folds || typeof shelves?.getAnimations !== 'function') return;
    const run = ++motionRun.current;
    pinShelfBodies(shelves, run, () => motionRun.current);
  }, [folds]);
  useEffect(() => () => { motionRun.current++; }, []);
  const total = sessions.data?.total;
  const knownTotal = typeof total === 'number' && Number.isFinite(total) && total >= 0;
  const fallbackCount = knownTotal && total > 500 ? ` is capped at 500 of ${total}`
    : `: ${sessions.data?.sessions.length || 0} loaded${knownTotal ? ` of ${total} available` : ''}`;
  // Until the expansion has answered (a failed first request included), the first page's has_more keeps the button, which is then the retry.
  const canExpand = !sessions.data?.capped && (limit === 0 || !expanded.data ? sessions.data?.has_more : expanded.data.has_more);
  const browseOlder = () => setLimit(previous => previous + 1);
  // Problems share one status strip, most important first: what the user just did, then the feeds the list depends on, then neutral states. Each keeps its complete message for the details.
  const runtimeUnknown = !runtimeKnown || runtimeStale;
  const problems = [
    actionError && { key: 'action', error: true, summary: actionError, detail: actionError },
    sessions.isError && { key: 'sessions', error: true, retry: true, summary: 'Session list failed', detail: `Session list failed: ${sessions.error.message}` },
    metadata.isError && { key: 'backend', error: true, retry: true, summary: 'Backend unavailable, read-only browsing', detail: `hermes-t3sidebar backend unavailable: ${metadata.error.message}. Read-only browsing; no local metadata fallback.` },
    runtimeUnknown && (runtime.isError ? { key: 'runtime', error: true, retry: true, summary: 'Runtime status unavailable',
      detail: runtimeStale ? `Runtime status unavailable: ${runtime.error.message}. Showing last known shelves; status-dependent actions wait for the next successful refresh.`
        : `Runtime status unavailable: ${runtime.error.message}. Native archives remain Archived; other sessions stay accessible in Ready.` }
      : { key: 'runtime', summary: 'Checking runtime status…', detail: 'Checking runtime status…' }),
    expanded.isError && { key: 'older', error: true, retry: true, summary: 'Older sessions could not load', detail: `Older sessions could not load: ${expanded.error.message}` },
    sessions.data?.capped && { key: 'capped', summary: 'Read-only SDK browsing', detail: `Companion session listing unavailable. Read-only SDK browsing${fallbackCount}; older organized sessions cannot be recovered until the companion returns.` }
  ].filter(Boolean).sort((a, b) => !!b.error - !!a.error);
  const noMatch = !hasMatches && filtering && !sessions.isLoading;
  const clearSearch = () => { setQuery(''); search.current?.focus(); };
  // React events also bubble here from the sidebar's popovers (card menus, project pickers), so their shared tips follow the same layer.
  return h(ProjectFilter.Provider, { value: project }, h('aside', { ref: root, className: 'sf', 'aria-label': 'hermes-t3sidebar', onKeyDown: event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); search.current?.focus(); }
    if (event.key === 'Escape' && event.target === search.current) { setQuery(''); search.current?.blur(); }
  }, onPointerOver: event => paneTips.current?.over(event), onPointerOut: event => paneTips.current?.out(event), onPointerDownCapture: () => paneTips.current?.close(),
    onFocus: event => paneTips.current?.focus(event), onBlur: () => paneTips.current?.close(), onScrollCapture: () => paneTips.current?.close() }, ...draftObservers, h('style', null, CSS),
    h('header', { className: 'sf-header' },
      h('div', { className: 'sf-search', 'data-active': query !== '' }, icon('Search', '⌕'), h('input', { ref: search, type: 'search', placeholder: 'Search', 'aria-label': 'Search sessions', value: query, onChange: event => setQuery(event.target.value) }),
        query ? h(IconButton, { label: 'Clear search', name: 'X', glyph: '×', className: 'sf-clear', tipSide: 'bottom', onClick: clearSearch }) : null),
      h(sdk.Popover, { open: filterOpen, onOpenChange: setFilterOpen },
        h(sdk.PopoverTrigger, { asChild: true }, h(IconButton, { label: 'Filter sessions', name: 'ListFilter', glyph: '≡', 'data-filtered': project !== '*', tipSide: 'bottom', title: project === '*' ? 'Filter sessions' : `Filter sessions: ${selectedProject.name}` },
          project !== '*' ? h('span', { className: 'sf-project-icon', 'aria-hidden': true, style: { color: selectedProject.color || undefined } }, projectMark(selectedProject)) : null)),
        // Radix mounts popover content only while open or fading out, so the pickers keep their content during the fade.
        h(sdk.PopoverContent, { align: 'end', className: 'sf-popover', style: PROJECT_MENU_STYLE, 'aria-label': 'Session filters' }, h(ProjectPicker, { mode: 'filter', selected: project, controller, scope, filterProject: selectProject, close: () => setFilterOpen(false) }))),

      h(sdk.Popover, { open: pickerOpen, onOpenChange: setPickerOpen },
        h(sdk.PopoverTrigger, { asChild: true }, h(IconButton, { label: 'New session', name: 'SquarePen', glyph: '+', tipSide: 'bottom' })),
        h(sdk.PopoverContent, { align: 'end', className: 'sf-popover', style: PROJECT_MENU_STYLE, 'aria-label': 'New session project' }, h(ProjectPicker, { controller, scope, filterProject: selectProject, close: () => setPickerOpen(false) })))),
    problems.length ? h(StatusStrip, { problems, onRetry: refresh }) : null,
    // While the whole list's runtime status is unknown, the strip says so once and the cards drop their visible "?" (their labels still say it).
    h('div', { className: 'sf-scroll', 'data-pinned-lines': pinnedLines, 'data-runtime-unknown': runtimeUnknown },
      sessions.isLoading ? h(SkeletonCards) : null,
      // Directly under the search field rather than under the empty shelves; it waits for leaving cards to collapse like other empty states.
      noMatch ? h('div', { className: 'sf-empty sf-no-match' },
        h('div', null, 'No matching sessions'),
        canExpand ? h('div', { className: 'sf-no-match-hint' }, 'Search covers loaded sessions only.') : null,
        // The search field's own clear cross already clears the query, so the only action here loads more history to search.
        canExpand ? h('div', { className: 'sf-no-match-actions' }, h(sdk.Button, { variant: 'ghost', size: 'xs', disabled: expanded.isFetching, onClick: browseOlder }, 'Browse older sessions')) : null) : null,
      renderedSections[0],
      h('div', { ref: shelvesRef, className: 'sf-shelves' }, ...renderedSections.slice(1))),
    canExpand && !noMatch ? h(Note, null, h(sdk.Button, { variant: 'ghost', size: 'xs', disabled: expanded.isFetching, onClick: browseOlder }, 'Browse older sessions')) : null,
    sharedTips() ? h(SharedTips, { api: paneTips, root }) : null,
    h(UsageFooter, { ctx, scope, companion: !!sessions.data && !sessions.data.capped, onClosePage: closePage }),
    typeof sdk.ConfirmDialog === 'function' ? h(sdk.ConfirmDialog, { open: !!deleteTarget, onClose: () => setDeleteTarget(null),
      title: 'Delete session?', description: `Delete “${deleteTarget ? sessionTitle(deleteTarget) : ''}”? Stored history will be permanently removed. This cannot be undone.`,
      confirmLabel: 'Delete', busyLabel: 'Deleting…', doneLabel: 'Session deleted', destructive: true,
      onConfirm: async () => { controller.check(scope); await controller.delete(scope, deleteTarget); controller.check(scope); } }) : null));
}
// ───────────────────────────── Usage page ───────────────────────────── Everything from here to the default export belongs to the /t3sidebar-usage and /t3sidebar-limits pages and the sidebar footer buttons that open them. The backend contract (GET /usage/history and /usage/limits) is frozen in the plugin's usage design notes.
export const USAGE_ROUTE = '/t3sidebar-usage';
export const LIMITS_ROUTE = '/t3sidebar-limits';
const USAGE_ROOT = 'hermes-t3sidebar-usage';
const USAGE_PREFERENCES_KEY = 'usage-preferences';
const HOUR_S = 3600, DAY_S = 86400;
// Lookback stops (hours) for the projection's drain average; the slider moves between these discrete stops.
export const LOOKBACK_STOPS = Object.freeze([1, 2, 5, 12, 24, 48, 72, 168, 360, 720]);
export const lookbackLabel = hours => hours % 24 === 0 ? `${hours / 24}d` : `${hours}h`;
// How far the Limits chart reaches before Now (past) and after it (future), in hours, chosen per window group from these stops: the session (five-hour) window resets several times a day, so its stops are shorter than the weekly ones.
export const LIMITS_RANGE_STOPS = Object.freeze({ weekly: Object.freeze([24, 168, 720]), session: Object.freeze([5, 24, 168]) });
const LIMITS_RANGE_DEFAULTS = Object.freeze({ weekly: Object.freeze({ past: 168, future: 168 }), session: Object.freeze({ past: 5, future: 24 }) });
// Five-hour windows (model-scoped ones included) use the session ranges; every other window is at least a week long and uses the weekly ones.
export const rangeGroup = windowKey => String(windowKey ?? '').split(':')[0] === 'five_hour' ? 'session' : 'weekly';
export function validLimitsRange(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const result = {};
  for (const [group, stops] of Object.entries(LIMITS_RANGE_STOPS)) {
    const saved = source[group] && typeof source[group] === 'object' ? source[group] : {};
    result[group] = Object.fromEntries(['past', 'future'].map(side => [side, stops.includes(saved[side]) ? saved[side] : LIMITS_RANGE_DEFAULTS[group][side]]));
  }
  return result;
}
// The Limits history must cover the longest past either window group shows (at least a week) and the drain lookback, within the backend's 840-hour cap. Both groups count so switching the window never waits for a refetch.
export function limitsHistoryHours(lookback, range = LIMITS_RANGE_DEFAULTS) {
  const valid = validLimitsRange(range), past = Math.max(...Object.values(valid).map(item => item.past));
  return Math.min(840, Math.max(168, past, Number.isFinite(lookback) ? lookback : 0));
}
export const USAGE_DEFAULTS = Object.freeze({ days: 7, split: 'provider', mode: 'stacked', lookback: 12, window: 'weekly', range: LIMITS_RANGE_DEFAULTS, accounts: Object.freeze({}) });
// Unknown keys (the former Usage|Limits `tab`, the provider picked by the retired Limits tabs, the retired 7d | 30d `horizon`) are dropped.
const USAGE_CHOICES = { days: [1, 7, 30, 90], split: ['provider', 'model'], mode: ['stacked', 'independent'], lookback: LOOKBACK_STOPS };
export function validUsagePreferences(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const result = { ...USAGE_DEFAULTS };
  for (const [key, choices] of Object.entries(USAGE_CHOICES)) if (choices.includes(source[key])) result[key] = source[key];
  result.range = validLimitsRange(source.range);
  // Window keys come from the backend, so only their shape is checked; the page falls back when one disappears.
  const chosen = source.window;
  if (typeof chosen === 'string' && chosen.length > 0 && chosen.length <= 200) result.window = chosen;
  // Whether each provider's account list is unfolded on the Limits page: only booleans under provider-shaped keys survive, so anything else reads as folded.
  const accounts = {};
  if (source.accounts && typeof source.accounts === 'object' && !Array.isArray(source.accounts)) {
    for (const [key, open] of Object.entries(source.accounts).slice(0, 100)) if (key.length > 0 && key.length <= 200 && typeof open === 'boolean') accounts[key] = open;
  }
  result.accounts = accounts;
  return result;
}
export function readUsagePreferences(storage) {
  try { return validUsagePreferences(storage.get(USAGE_PREFERENCES_KEY, null)); } catch (_) { return { ...USAGE_DEFAULTS }; }
}
export function writeUsagePreferences(storage, value) {
  try { storage.set(USAGE_PREFERENCES_KEY, validUsagePreferences(value)); return true; } catch (_) { return false; }
}
// T3 Code's SidebarUtilityItem: icon-only ghost buttons with a tooltip, in one fixed-height footer row below the shelves, so the flex shelf allocation only sees a shorter list.
const USAGE_LINK = { route: USAGE_ROUTE, label: 'Usage', tip: 'Token usage', icon: 'ChartNoAxesColumn', glyph: '▥' };
const openRoute = route => { try { host.navigate(route); } catch (_) { /* Older hosts without navigation keep the sidebar usable. */ } };
// A footer page button toggles its page: shown, it closes the page (the sidebar brings back what the page covered); otherwise it opens it, also switching from the other page. Without a sidebar to restore the workspace, closing returns to the chat route.
const leavePage = () => openRoute('/');
const togglePage = (route, current, onClose = leavePage) => current ? onClose() : openRoute(route);
function UtilityLink({ link, onClose }) {
  const current = useShownPage() === link.route;
  const button = h(sdk.Button, { type: 'button', variant: 'ghost', size: 'icon-sm', className: 'sf-utility', 'aria-label': current ? `Close ${link.label}` : link.label, 'data-route': link.route, 'aria-current': current ? 'page' : undefined, onClick: () => togglePage(link.route, current, onClose) }, icon(link.icon, link.glyph));
  return tipped(current ? `Close ${link.label}` : link.tip, button, { side: 'top' });
}
// Memoized: toolbar, search and fold changes re-render the sidebar, and the footer's limits verdict would otherwise be re-formatted with each one.
const UsageFooter = memo(function UsageFooter({ ctx, scope, companion = false, onClosePage }) {
  // Providers sit on the left and the Usage stats button on the right; DOM order matches so keyboard focus follows the visual order.
  return h('footer', { className: 'sf-footer' },
    ctx && scope ? h(LimitsFooterStatus, { ctx, scope, enabled: companion, onClose: onClosePage }) : h(LimitsFooterButton, { items: [], now: 0, onClose: onClosePage }),
    h('span', { className: 'sf-footer-end' }, h(UtilityLink, { link: USAGE_LINK, onClose: onClosePage })));
});
// The Limits entry point is one button whatever the data: every provider's mark, pooled units and a verdict glyph (when the week runs short or wastes quota, coloured by severity, or a muted warning when the verdict cannot be computed), or the gauge alone while there is nothing to show (loading, failure, no companion, no provider with limits), so the page stays reachable and no placeholder or error ever appears in the row.
function LimitsFooterStatus({ ctx, scope, enabled, onClose }) {
  const prefs = useUsagePreferences(ctx);
  // Same key as the Limits page with the same preferences, so both read one cache entry.
  const limits = useQuery({ ...limitsQueryOptions(ctx, scope, limitsHistoryHours(prefs.lookback, prefs.range)), enabled });
  const now = useMemo(() => Date.now() / 1000, [limits.dataUpdatedAt]);
  const items = useMemo(() => limitsProviderOrder(limits.data?.providers || []).filter(item => item.auth !== 'logged_out')
    .map(item => ({ provider: item, verdict: limitsVerdict(item, prefs, now) })).filter(item => item.verdict.capacity > 0), [limits.data, prefs.lookback, prefs.window, now]);
  return h(LimitsFooterButton, { items, now, onClose });
}
// One tooltip line per provider, also used (joined) as the button's accessible name: facts only, no advice.
export const limitsFooterLine = (provider, verdict, now) => `${provider.label || provider.provider}: ${unitsText(verdict.remaining)} / ${unitsText(verdict.capacity)} units · ${verdictText(verdict, now)}`;
function LimitsFooterButton({ items, now, onClose }) {
  const current = useShownPage() === LIMITS_ROUTE;
  const lines = items.map(({ provider, verdict }) => limitsFooterLine(provider, verdict, now));
  // One provider per tooltip line; on the shown page the tooltip and name also say that the button closes it.
  const tipLines = lines.length ? [...lines, ...(current ? ['Close Limits'] : [])] : [current ? 'Close Limits' : 'Subscription limits'];
  const name = current ? 'Close Limits' : 'Limits';
  const button = h(sdk.Button, { type: 'button', variant: 'ghost', size: 'sm', className: 'sf-limits', 'data-route': LIMITS_ROUTE, 'data-empty': !lines.length, 'aria-current': current ? 'page' : undefined,
    'aria-label': lines.length ? `${name}. ${lines.join('. ')}.` : name, onClick: () => togglePage(LIMITS_ROUTE, current, onClose) },
    lines.length ? h('span', { className: 'sf-limits-items' }, items.map(({ provider, verdict }) => h('span', { key: provider.provider, className: 'sf-limit', 'data-provider': provider.provider, 'data-status': verdict.status, 'data-severity': verdict.severity ?? undefined },
      providerMark(provider.provider) || h('span', { className: 'sf-limit-name' }, provider.label || provider.provider),
      h('span', { className: 'sf-limit-value' }, unitsText(verdict.remaining)),
      verdictIcon(verdict))))
      : icon('Gauge', '◔'));
  return tipped(lines.length ? tipLabel(tipLines) : tipLines[0], button, { side: 'top' }, tipLines.join('\n'));
}
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const finiteOrNull = value => Number.isFinite(value) ? value : null;
const compactNumber = Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const integerNumber = Intl.NumberFormat('en', { maximumFractionDigits: 0 });
const usdNumber = Intl.NumberFormat('en', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Significant rather than fraction digits: a period mean of a few short turns is a small fraction that two decimals would round to 0.
const agentNumber = Intl.NumberFormat('en', { maximumSignificantDigits: 2 });
// A mean metric plots each bucket's average rather than its amount, so its headline and legend give the mean over the period instead of a sum.
export const USAGE_METRICS = [
  { key: 'tokens', title: 'Tokens', unit: 'tokens', format: value => compactNumber.format(value), integer: true },
  { key: 'cost_usd', title: 'Cost', subtitle: 'API-equivalent', unit: '$', format: value => usdNumber.format(value), integer: false },
  { key: 'user_messages', title: 'User messages', unit: 'messages', format: value => integerNumber.format(value), integer: true },
  { key: 'agents', title: 'Parallel agents', subtitle: 'subagents included', unit: 'agents', format: value => agentNumber.format(value), integer: false, mean: true }
];
export function validUsageHistory(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.buckets) || !value.buckets.every(Number.isFinite)) throw new Error('Unsupported usage history response.');
  for (const field of ['by_provider', 'by_model']) if (value[field] != null && !Array.isArray(value[field])) throw new Error('Unsupported usage history response.');
  return { ...value, by_provider: value.by_provider || [], by_model: value.by_model || [], pricing_missing: Array.isArray(value.pricing_missing) ? value.pricing_missing.filter(item => typeof item === 'string') : [] };
}
// The backend sends each account window's history as parallel arrays ({ account, window, t, remaining_percent, resets_at }) holding only the samples where the value or reset changes, the one just before each change and both ends. The charts read them as per-sample rows in time order.
export function limitHistoryRows(history) {
  const rows = [];
  for (const item of Array.isArray(history) ? history : []) {
    if (!item || typeof item.account !== 'string' || typeof item.window !== 'string' || !Array.isArray(item.t)) continue;
    const values = Array.isArray(item.remaining_percent) ? item.remaining_percent : [], resets = Array.isArray(item.resets_at) ? item.resets_at : [];
    item.t.forEach((t, index) => rows.push({ t, account: item.account, window: item.window, remaining_percent: values[index] ?? null, resets_at: resets[index] ?? null }));
  }
  return rows.sort((a, b) => a.t - b.t || a.account.localeCompare(b.account) || (a.window < b.window ? -1 : a.window > b.window ? 1 : 0));
}
export function validUsageLimits(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.providers)) throw new Error('Unsupported usage limits response.');
  const providers = value.providers.filter(item => item && typeof item.provider === 'string').map(item => ({
    // Only an explicit logged_out marks a provider without a usable credential; anything else keeps the normal view.
    ...item, auth: item.auth === 'logged_out' ? 'logged_out' : 'ok', auth_reason: typeof item.auth_reason === 'string' && item.auth_reason ? item.auth_reason : null, accounts: Array.isArray(item.accounts) ? item.accounts.filter(account => account && typeof account.id === 'string').map(account => ({ ...account, windows: Array.isArray(account.windows) ? account.windows.filter(win => win && typeof win.key === 'string') : [], banked_credits: validBankedCredits(account.banked_credits), reset_grants: validResetGrants(account.reset_grants) })) : [],
    history: limitHistoryRows(item.history)
  }));
  return { ...value, providers, sampler: value.sampler && typeof value.sampler === 'object' ? value.sampler : null };
}
// Anthropic limit resets: null when never read (or the reading went stale), else the well-formed ones by expiry. A kind outside Claude Code's four is dropped rather than shown under a guessed name.
export const RESET_KIND_LABELS = { session: '5-hour reset', weekly: 'Weekly reset', fable: 'Fable reset', full: 'Full reset' };
export function validResetGrants(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const grants = (Array.isArray(value.grants) ? value.grants : []).flatMap(grant => {
    if (!grant || typeof grant !== 'object' || typeof grant.id !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(grant.id) || !Object.hasOwn(RESET_KIND_LABELS, grant.kind)) return [];
    const ends = optionalTime(grant.ends_at);
    if (ends === undefined || !Number.isInteger(grant.resets_left) || grant.resets_left < 1) return [];
    return [{ id: grant.id, kind: grant.kind, resets_left: grant.resets_left, ends_at: ends, usable: grant.usable === true, reason: typeof grant.reason === 'string' ? grant.reason : null,
      clears: Array.isArray(grant.clears) ? grant.clears.filter(item => typeof item === 'string') : [] }];
  }).sort((a, b) => (a.ends_at === null) - (b.ends_at === null) || (a.ends_at ?? 0) - (b.ends_at ?? 0));
  const share = finiteOrNull(value.weekly_share_used);
  return { fetched_at: finiteOrNull(value.fetched_at), weekly_share_used: share === null ? null : clamp(share, 0, 100), grants };
}
// Banked reset credits: null when never read, else the well-formed available credits by expiry (no expiry last). Malformed entries are dropped rather than shown, and an applicable count that is not a whole number reads as unknown.
const optionalTime = value => value == null ? null : Number.isFinite(value) ? value : undefined;
export function validBankedCredits(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const credits = (Array.isArray(value.credits) ? value.credits : []).flatMap(credit => {
    if (!credit || typeof credit !== 'object' || credit.status !== 'available') return [];
    const expires = optionalTime(credit.expires_at), granted = optionalTime(credit.granted_at);
    return expires === undefined || granted === undefined ? [] : [{ status: 'available', expires_at: expires, granted_at: granted }];
  }).sort((a, b) => (a.expires_at === null) - (b.expires_at === null) || (a.expires_at ?? 0) - (b.expires_at ?? 0));
  return { fetched_at: finiteOrNull(value.fetched_at), applicable_count: Number.isInteger(value.applicable_count) && value.applicable_count >= 0 ? value.applicable_count : null, credits };
}
// One series per backend entry for the chosen split (the model split is by model alone, whichever providers served it); series with nothing to draw for this metric are left out of its chart and legend.
export function usageSeries(history, split, metric) {
  const count = history?.buckets?.length || 0;
  const list = history?.[split === 'model' ? 'by_model' : 'by_provider'];
  return (Array.isArray(list) ? list : []).map(item => {
    const values = Array.from({ length: count }, (_, index) => { const value = Number(item?.[metric]?.[index]); return Number.isFinite(value) && value > 0 ? value : 0; });
    return { key: String(item?.key ?? ''), label: String(item?.label || item?.key || 'Unknown'), provider: item?.provider ?? null, model: item?.model ?? null, values, total: values.reduce((sum, value) => sum + value, 0) };
  }).filter(series => series.key && series.total > 0);
}
// Slopes (value per bucket) of a smooth curve through every value: a cubic Hermite curve whose slope at a point is Catmull-Rom's (the slope between its two neighbours), limited so no segment rises above or dips below its two end points. A peak, a trough, the edge of a flat run and both ends get slope 0, and no slope exceeds three times either adjacent segment's (Fritsch–Carlson's monotone bound), so a curve of non-negative values never dips below zero.
export function curveSlopes(values) {
  const count = values.length;
  return values.map((value, index) => {
    if (index === 0 || index === count - 1) return 0;
    const before = value - values[index - 1], after = values[index + 1] - value;
    if (before * after <= 0) return 0;
    const centred = (values[index + 1] - values[index - 1]) / 2;
    return Math.sign(centred) * Math.min(Math.abs(centred), 3 * Math.abs(before), 3 * Math.abs(after));
  });
}
// Stacked: each band sits on the running total of the bands before it. Independent: every series starts from zero. Each boundary carries its curve slopes: a stacked boundary is the sum of the curves below it (Hermite curves on shared points add up slope by slope), so every band is exactly its own series' curve and never crosses the one below.
export function chartLayers(series, mode) {
  const count = series[0]?.values.length || 0, running = new Array(count).fill(0), runningSlope = new Array(count).fill(0);
  let max = 0;
  const layers = series.map(item => {
    const stacked = mode === 'stacked', slopes = curveSlopes(item.values);
    const lower = stacked ? running.slice() : new Array(count).fill(0), lowerSlope = stacked ? runningSlope.slice() : new Array(count).fill(0);
    const upper = item.values.map((value, index) => lower[index] + value), upperSlope = slopes.map((slope, index) => lowerSlope[index] + slope);
    if (stacked) { upper.forEach((value, index) => { running[index] = value; }); upperSlope.forEach((slope, index) => { runningSlope[index] = slope; }); }
    for (const value of upper) if (value > max) max = value;
    return { key: item.key, lower, upper, lowerSlope, upperSlope };
  });
  return { layers, max };
}
export function niceScale(peak, count = 4, integer = false) {
  if (!(peak > 0)) return { max: 1, ticks: [0, 1] };
  const raw = peak / count, magnitude = 10 ** Math.floor(Math.log10(raw)), normalized = raw / magnitude;
  let step = (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) * magnitude;
  if (integer) step = Math.max(1, Math.round(step));
  const steps = Math.max(1, Math.ceil(peak / step - 1e-9));
  return { max: steps * step, ticks: Array.from({ length: steps + 1 }, (_, index) => index * step) };
}
// Stable hues per series key. Known providers keep a recognizable hue: model creators take the OKLCH hue of their colour on Artificial Analysis (artificialanalysis.ai creator pages, e.g. xAI #736cd3 -> 284), whatever hues end up close; hosts and routers it does not colour (Copilot, OpenRouter, Nous) keep their own; other keys hash into the palette, probing past hues close to ones already taken. Mixing with the theme's primary text darkens the swatch in light themes and lightens it in dark ones.
const PROVIDER_HUES = { anthropic: 39, 'claude-subscription-directsdk-experimental': 39, gemini: 148, google: 148, vertex: 148, deepseek: 266, alibaba: 45, 'alibaba-cloud-cn': 45, 'alibaba-cn': 45, 'alibaba-coding-cn': 45, 'alibaba-coding-plan': 45, 'alibaba-coding-plan-cn': 45, 'alibaba-token-plan': 45, 'alibaba-token-plan-cn': 45, 'dashscope-cn': 45, 'dashscope-coding-cn': 45, 'dashscope-token-plan': 45, 'dashscope-token-plan-cn': 45, 'qwen-oauth': 45, minimax: 10, 'minimax-cn': 10, 'minimax-oauth': 10, nvidia: 131, meta: 252, 'meta-ai': 252, msl: 252, muse: 252, 'muse-spark': 252, kimi: 257, 'kimi-coding': 257, 'kimi-coding-cn': 257, zai: 257, xiaomi: 44, stepfun: 187, upstage: 288, solar: 288, 'tencent-tokenhub': 244, 'tencent-tokenplan': 244, xai: 284, 'xai-oauth': 284, copilot: 285, 'copilot-acp': 285, openrouter: 330, nous: 200 };
const SERIES_HUES = [255, 45, 160, 330, 95, 200, 290, 15, 130, 230, 65, 350];
// OpenAI's own brand is black and white, so its providers draw in a light grey rather than a hue; it takes no hue from the palette.
const NEUTRAL_PROVIDERS = new Set(['openai-codex', 'openai', 'openai-api']);
const NEUTRAL_COLOR = 'color-mix(in oklab, oklch(0.8 0 0) 85%, var(--ui-text-primary))';
const providerHueColor = key => NEUTRAL_PROVIDERS.has(key) ? NEUTRAL_COLOR : usageHueColor(Object.hasOwn(PROVIDER_HUES, key) ? PROVIDER_HUES[key] : SERIES_HUES[hashKey(key) % SERIES_HUES.length]);
// Yellows and greens need more lightness than blues and purples to read as distinct hues rather than olive at equal chroma.
const hueLightness = hue => hue >= 70 && hue <= 135 ? 0.8 : hue >= 220 && hue <= 300 ? 0.67 : 0.72;
export const usageHueColor = hue => `color-mix(in oklab, oklch(${hueLightness(hue)} 0.15 ${hue}) 85%, var(--ui-text-primary))`;
function hashKey(key) { let value = 2166136261; for (const char of key) { value ^= char.codePointAt(0); value = Math.imul(value, 16777619) >>> 0; } return value; }
export function seriesColors(series, split) {
  const providerHue = key => split === 'provider' && Object.hasOwn(PROVIDER_HUES, key.toLowerCase()) ? PROVIDER_HUES[key.toLowerCase()] : null;
  const neutral = key => split === 'provider' && NEUTRAL_PROVIDERS.has(key.toLowerCase());
  const known = key => providerHue(key) !== null || neutral(key);
  const keys = [...new Set(series.map(item => item.key))].sort((a, b) => known(b) - known(a) || a.localeCompare(b));
  const used = new Set(), colors = new Map();
  for (const key of keys) {
    if (neutral(key)) { colors.set(key, NEUTRAL_COLOR); continue; }
    let hue = providerHue(key);
    if (hue === null) {
      // Start at the key's hashed hue and take the first one well away from every hue in use, relaxing the gap only when the palette runs out.
      const start = hashKey(key) % SERIES_HUES.length, gap = candidate => Math.min(360, ...[...used].map(other => { const d = Math.abs(candidate - other) % 360; return Math.min(d, 360 - d); }));
      for (const minimum of [45, 25, 1]) {
        const found = SERIES_HUES.map((_, probe) => SERIES_HUES[(start + probe) % SERIES_HUES.length]).find(candidate => gap(candidate) >= minimum);
        if (found !== undefined) { hue = found; break; }
      }
      hue ??= SERIES_HUES[start];
    }
    used.add(hue); colors.set(key, usageHueColor(hue));
  }
  return colors;
}
// Each bucket's real length in seconds, up to the next start or the window end: a DST change stretches or shrinks one bucket by an hour.
export function bucketLengths(buckets, windowEnd, bucketMinutes) {
  return buckets.map((start, index) => {
    const end = index + 1 < buckets.length ? buckets[index + 1] : windowEnd;
    return Number.isFinite(end) && end > start ? end - start : bucketMinutes * 60;
  });
}
// Nominal bucket minutes; backends that predate bucket_minutes only sent hour or day buckets.
const historyBucketMinutes = history => Number.isInteger(history.bucket_minutes) && history.bucket_minutes > 0 ? history.bucket_minutes : history.resolution === 'hour' ? 60 : 1440;
// "3 min", "1.5 h", "4 h": bucket lengths in tooltips and labels.
const bucketDuration = seconds => seconds < HOUR_S ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / HOUR_S * 10) / 10} h`;
// What each plotted point counts: "day", "6 h", "h", "10 min".
export const bucketUnit = minutes => minutes >= 1440 && minutes % 1440 === 0 ? (minutes === 1440 ? 'day' : `${minutes / 1440} days`) : minutes === 60 ? 'h' : bucketDuration(minutes * 60);
// The curve passes through every bucket's value; between two buckets it is the cubic Hermite segment with their curve slopes, converted from value per bucket to plot units. Walked backwards it is the same curve, so a stacked band's lower edge matches the band below exactly.
function usagePath(values, slopes, max, backwards = false) {
  const count = values.length, y = value => VIEW_H - value / max * VIEW_H;
  const xs = count === 1 ? [0, VIEW_W] : Array.from({ length: count }, (_, index) => bucketX(index, count));
  const step = count > 1 ? VIEW_W / (count - 1) : VIEW_W;
  const order = count === 1 ? [0, 1] : Array.from({ length: count }, (_, index) => index), points = count === 1 ? [values[0], values[0]] : values, turn = count === 1 ? [0, 0] : slopes;
  if (backwards) order.reverse();
  const at = index => `${xs[index].toFixed(2)},${y(points[index]).toFixed(2)}`, slope = index => -turn[index] / max * VIEW_H / step;
  return `${backwards ? 'L' : 'M'}${at(order[0])}` + order.slice(1).map((index, position) => {
    const from = order[position], third = (xs[index] - xs[from]) / 3;
    return ` C${(xs[from] + third).toFixed(2)},${(y(points[from]) + slope(from) * third).toFixed(2)} ${(xs[index] - third).toFixed(2)},${(y(points[index]) - slope(index) * third).toFixed(2)} ${at(index)}`;
  }).join('');
}
export function buildUsageCharts(history, split, mode) {
  const bucketMinutes = historyBucketMinutes(history), tz = typeof history.tz === 'string' && history.tz ? history.tz : undefined;
  const lengths = bucketLengths(history.buckets, history.window_end, bucketMinutes);
  // Hour labels only fit a window of about a day; longer windows are labelled by local day whatever their bucket size.
  const span = history.buckets.length ? history.buckets.at(-1) + lengths.at(-1) - history.buckets[0] : 0;
  const axis = bucketMinutes < 1440 && span <= 1.5 * DAY_S ? 'hour' : 'day';
  // A bucket's mean covers its whole length, so the bucket in progress holds only what has happened so far; the period mean divides by the time elapsed up to the payload instead, or a fresh bucket would dilute it.
  const generated = Number(history.generated_at), elapsed = Number.isFinite(generated) && generated > history.buckets[0] ? Math.min(span, generated - history.buckets[0]) : span;
  const periodMean = values => elapsed > 0 ? values.reduce((sum, value, index) => sum + value * lengths[index], 0) / elapsed : 0;
  // Largest total first, per chart: the legend and tooltip read biggest first, and the stack is drawn the other way round so the largest band sits on top and gives the stack's upper edge its colour (a negligible series stacked last would otherwise outline the whole chart).
  const all = USAGE_METRICS.map(metric => ({ metric, series: usageSeries(history, split, metric.key).map(item => metric.mean ? { ...item, total: periodMean(item.values) } : item).sort((a, b) => b.total - a.total || a.key.localeCompare(b.key)) }));
  // One color map across the three charts, so a series keeps its color even where it is absent from one metric.
  const colors = seriesColors(all.flatMap(chart => chart.series), split);
  // Each point is the real amount in its bucket; the bucket size, chosen per period, is the chart's unit.
  return { buckets: history.buckets, days: history.days, bucketMinutes, unit: bucketUnit(bucketMinutes), lengths, tz, colors, ...usageAxis(history.buckets, axis, tz), charts: all.map(({ metric, series }) => {
    const { layers, max } = chartLayers([...series].reverse(), mode), scale = niceScale(max, 4, metric.integer);
    // The SVG paths depend only on the model, so they are drawn here once rather than on every hover render. The area closes along the band below it (stacked) or the zero line (independent), walked backwards.
    const drawn = layers.map(layer => { const line = usagePath(layer.upper, layer.upperSlope, scale.max); return { ...layer, line, area: `${line} ${usagePath(layer.lower, layer.lowerSlope, scale.max, true)} Z` }; });
    return { metric, series, layers: drawn, scale, total: series.reduce((sum, item) => sum + item.total, 0) };
  }) };
}
const formatterCache = new Map();
function dateFormat(options, timeZone, locale) {
  const key = JSON.stringify([options, timeZone || null, locale || null]);
  let formatter = formatterCache.get(key);
  if (!formatter) {
    try { formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone: timeZone || undefined }); }
    catch (_) { formatter = new Intl.DateTimeFormat(locale, options); }
    formatterCache.set(key, formatter);
  }
  return formatter;
}
const formatAt = (seconds, options, timeZone) => dateFormat(options, timeZone).format(new Date(seconds * 1000));
// Numeric wall-clock fields in a zone; a fixed locale and h23 keep them parseable whatever the user's locale.
const PARTS_FORMAT = { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' };
function zonedParts(seconds, timeZone) {
  const parts = {};
  for (const part of dateFormat(PARTS_FORMAT, timeZone, 'en-US').formatToParts(new Date(seconds * 1000))) if (part.type !== 'literal') parts[part.type] = Number(part.value);
  return parts;
}
const dayKey = parts => parts.year * 10000 + parts.month * 100 + parts.day;
// Local midnight of the day containing seconds. Subtracting the wall-clock time since midnight can miss by the DST shift of that day, so the result is rechecked and nudged until it reads 00:00:00 on the same date.
export function startOfLocalDay(seconds, timeZone) {
  let t = Math.floor(seconds), parts = zonedParts(t, timeZone);
  const key = dayKey(parts);
  for (let guard = 0; guard < 4; guard++, parts = zonedParts(t, timeZone)) {
    const since = parts.hour * 3600 + parts.minute * 60 + parts.second;
    if (dayKey(parts) === key) { if (!since) break; t -= since; } else t += DAY_S - since;
  }
  return t;
}
// Every local midnight in [start, end]; stepping 30 hours past a midnight always lands in the next day, even on 23- or 25-hour days.
export function localMidnights(start, end, timeZone) {
  const result = [];
  for (let t = startOfLocalDay(start, timeZone), guard = 0; t <= end && guard < 1000; t = startOfLocalDay(t + 30 * HOUR_S, timeZone), guard++) if (t >= start) result.push(t);
  return result;
}
// Axis labels name the month only on the first label and where it changes ("Oct 30, 31, Nov 1, 2"). Hourly labels give the hour, with the date on the first label and in place of the hour at midnight.
export function axisLabels(times, timeZone, resolution) {
  let previous = null;
  return times.map((t, index) => {
    const parts = zonedParts(t, timeZone), month = parts.year * 12 + parts.month;
    let label;
    if (resolution === 'hour') {
      const midnight = parts.hour === 0 && parts.minute === 0;
      label = formatAt(t, midnight ? { month: 'short', day: 'numeric' } : index === 0 ? { month: 'short', day: 'numeric', hour: 'numeric' } : { hour: 'numeric' }, timeZone);
    } else label = formatAt(t, index === 0 || month !== previous ? { month: 'short', day: 'numeric' } : { day: 'numeric' }, timeZone);
    previous = month;
    return label;
  });
}
// Usage charts: a day line sits on every bucket that starts at a local midnight (every daily bucket, the first of each day's sub-day buckets). Hourly labels sit on every third local hour, which always includes midnight; day labels sit on day lines.
export function usageAxis(buckets, resolution, timeZone) {
  const parts = buckets.map(t => zonedParts(t, timeZone));
  const dayLines = parts.flatMap((item, index) => item.hour === 0 && item.minute === 0 ? [index] : []);
  if (resolution === 'hour') {
    const labelIndexes = parts.flatMap((item, index) => item.minute === 0 && item.hour % 3 === 0 ? [index] : []);
    return { dayLines, labelIndexes, labels: axisLabels(labelIndexes.map(index => buckets[index]), timeZone, 'hour') };
  }
  // Every labelStep-th day line plus the last one, dropping a regular label that would crowd the last label.
  const count = dayLines.length, labelStep = Math.max(1, Math.ceil(count / 8));
  const labelIndexes = dayLines.filter((_, position) => position === count - 1 || !(position % labelStep || count - 1 - position < labelStep / 2));
  return { dayLines, labelIndexes, labels: axisLabels(labelIndexes.map(index => buckets[index]), timeZone, 'day') };
}
// Limits axis: one label per local midnight (thinned to at most maxLabels) for multi-day spans, otherwise every few local hours.
export function timeAxisTicks(start, end, timeZone, maxLabels = 10, midnights = null) {
  if (end - start > 2.5 * DAY_S) {
    const days = midnights ?? localMidnights(start, end, timeZone), step = Math.max(1, Math.ceil(days.length / maxLabels));
    return { resolution: 'day', times: days.filter((_, index) => index % step === 0) };
  }
  // Quarter-hour candidates also catch whole local hours in zones with half-hour offsets.
  const candidates = [];
  for (let t = Math.ceil(start / 900) * 900; t <= end; t += 900) { const parts = zonedParts(t, timeZone); if (parts.minute === 0) candidates.push({ t, hour: parts.hour }); }
  for (const stepH of [1, 2, 3, 6, 12]) { const times = candidates.filter(item => item.hour % stepH === 0).map(item => item.t); if (times.length <= maxLabels || stepH === 12) return { resolution: 'hour', times }; }
  return { resolution: 'hour', times: [] };
}
export function formatDurationShort(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  const value = Math.max(0, seconds), days = Math.floor(value / DAY_S), hours = Math.floor(value % DAY_S / HOUR_S), minutes = Math.floor(value % HOUR_S / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return minutes > 0 ? `${minutes}m` : '<1m';
}
// Plan capacity ─ pools are measured in units, where 20 is one base $20 plan's allowance (ChatGPT Plus, Claude Pro). Units measure capacity relative to that plan, not price, so accounts on different plans add up to what the pool can actually spend.
export const BASE_PLAN_UNITS = 20;
export const PLAN_UNITS_NOTE = `${BASE_PLAN_UNITS} units = one $20 plan's allowance (ChatGPT Plus, Claude Pro); units measure capacity, not price.`;
// Source: observed plan capacities, not published figures. Codex capacity is linear in price and the same in every window; Anthropic is not linear in its marketing multipliers and differs per window: Max 20x gets 2x Max 5x in the weekly window but 4x in the five-hour window, and the Anthropic Team/Enterprise seats are assumed by analogy (Standard seat = Pro, Premium seat = Max 5x), not verified figures. A window missing from a row (and any window other than five_hour) uses the weekly weight.
const PLAN_UNITS = {
  'openai-codex': {
    plus: { label: 'Plus', weekly: 20 },
    team: { label: 'Business', weekly: 20 }, business: { label: 'Business', weekly: 20 }, self_serve_business_usage_based: { label: 'Business', weekly: 20 },
    self_serve_business_prolite: { label: 'Business Premium', weekly: 100 },
    prolite: { label: 'Pro 100', weekly: 100 }, pro: { label: 'Pro 200', weekly: 200 }, promax: { label: 'Pro 500', weekly: 500 }
  },
  anthropic: {
    pro: { label: 'Pro', weekly: 20, five_hour: 20 },
    max_5x: { label: 'Max 5x', weekly: 100, five_hour: 100 },
    max_20x: { label: 'Max 20x', weekly: 200, five_hour: 400 },
    standard_seat: { label: 'Standard seat', weekly: 20, five_hour: 20 },
    premium_seat: { label: 'Premium seat', weekly: 100, five_hour: 100 }
  },
  // xAI publishes its pools only as multiples of Plus (Plus 1x, Premium 4x, Super 15x, Ultra 50x, x.ai/pricing); the $200 Ultra is pinned at 200 like the other $200 plans, so Plus is 4. Older plans, which have no published multiple, take the new plan that replaces them: SuperGrok Lite and X Premium = Plus, SuperGrok and X Premium+ = Premium, SuperGrok Plus = Super, SuperGrok Heavy = Ultra. Free and X Basic include no paid pool, so they add nothing.
  'xai-oauth': {
    free: { label: 'Free', weekly: 0 }, x_basic: { label: 'X Basic', weekly: 0 },
    plus: { label: 'Plus', weekly: 4 }, x_premium: { label: 'X Premium', weekly: 4 }, supergrok_lite: { label: 'SuperGrok Lite', weekly: 4 },
    premium: { label: 'Premium', weekly: 16 }, x_premium_plus: { label: 'X Premium+', weekly: 16 }, supergrok: { label: 'SuperGrok', weekly: 16 },
    super: { label: 'Super', weekly: 60 }, supergrok_plus: { label: 'SuperGrok Plus', weekly: 60 },
    ultra: { label: 'Ultra', weekly: 200 }, supergrok_heavy: { label: 'SuperGrok Heavy', weekly: 200 }
  }
};
// Codex plans with no known capacity: T3 Code's codexPlanLabel names them, and the pool leaves them out (flagged).
const CODEX_PLAN_LABELS = { free: 'Free', go: 'Go', ent26: 'Enterprise', enterprise: 'Enterprise', enterprise_cbp_automation: 'Enterprise', enterprise_cbp_usage_based: 'Enterprise', edu: 'Edu', edu_plus: 'Edu', edu_pro: 'Edu' };
// Older samples hold Hermes's title-cased plan ("Prolite", "Self Serve Business Usage Based"); folding case and separators recovers the enum.
const planSlug = plan => typeof plan === 'string' ? plan.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') : '';
const planFamily = provider => {
  const id = typeof provider === 'string' ? provider.toLowerCase() : '';
  return id === 'openai-codex' || id === 'codex' ? 'openai-codex' : id.startsWith('anthropic') || id.startsWith('claude') ? 'anthropic' : id === 'xai-oauth' ? 'xai-oauth' : null;
};
// Anthropic plan strings vary by source (subscriptionType "max", rateLimitTier "default_claude_max_20x", seat tiers), so they are matched by pattern. A bare "max" says nothing about 5x or 20x and stays unknown.
function anthropicPlanKey(slug) {
  if (/max/.test(slug) && /(^|_)20_?x($|_)|max_?20($|_)/.test(slug)) return 'max_20x';
  if (/max/.test(slug) && /(^|_)5_?x($|_)|max_?5($|_)/.test(slug)) return 'max_5x';
  if (/premium/.test(slug)) return 'premium_seat';
  if (/standard/.test(slug)) return 'standard_seat';
  if (/(^|_)pro($|_)/.test(slug)) return 'pro';
  return null;
}
function planEntry(provider, plan) {
  // xAI names its plans for display ("X Premium+", "SuperGrok Heavy"); the plus sign is spelled out, or X Premium+ would fold onto X Premium.
  const family = planFamily(provider), slug = planSlug(family === 'xai-oauth' && typeof plan === 'string' ? plan.replace(/\+/g, ' plus') : plan);
  if (!slug || !family) return null;
  // Codex and xAI plans are exact names: "premium" alone must never pick up a Codex row, and "X Premium" never the $30 Premium.
  const key = family === 'anthropic' ? anthropicPlanKey(slug) : slug;
  return key && Object.hasOwn(PLAN_UNITS[family], key) ? PLAN_UNITS[family][key] : null;
}
// A plan whose capacity is not in the table adds nothing to the pool: guessing a size would make the pool's units and verdict wrong without saying so, so it is left out and named in the footnotes.
export function planWeight(provider, plan, windowKey = 'weekly') {
  const entry = planEntry(provider, plan);
  if (!entry) return 0;
  const base = String(windowKey ?? '').split(':')[0];
  return Number.isFinite(entry[base]) ? entry[base] : entry.weekly;
}
// True when the plan's capacity is not in the table, so the pool leaves the account out.
export const planUnknown = (provider, plan) => planEntry(provider, plan) === null;
export function planLabel(provider, plan) {
  const entry = planEntry(provider, plan);
  if (entry) return entry.label;
  const slug = planSlug(plan);
  if (planFamily(provider) === 'openai-codex' && Object.hasOwn(CODEX_PLAN_LABELS, slug)) return CODEX_PLAN_LABELS[slug];
  return typeof plan === 'string' && plan.trim() ? plan.trim() : null;
}
const unitsDecimal = Intl.NumberFormat('en', { maximumFractionDigits: 1 });
// Whole units are precise enough from 10 up; below that one decimal keeps a small pool from reading 0 while it still has quota.
export const unitsText = value => !Number.isFinite(value) ? '—' : Math.abs(value) >= 10 ? String(Math.round(value)) : unitsDecimal.format(Math.round(value * 10) / 10);
// Vertical ticks in units: round steps below the capacity plus the capacity itself as the top line, dropping a round step that would crowd it (120 gives 0, 25, 50, 75, 100, 120).
export function unitTicks(capacity) {
  const top = capacity > 0 ? capacity : BASE_PLAN_UNITS;
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000].find(item => top / item <= 5) ?? Math.ceil(top / 5);
  const ticks = [];
  for (let value = 0; value < top - step / 2 - 1e-9; value += step) ticks.push(value);
  return [...ticks, top];
}
// Limits ─ samples are { t, account, value, units, resets_at }: value is the remaining percent, units its share of the account's plan capacity in this window; unknown readings never become samples.
export function limitSamples(accounts, history, windowKey, provider = null) {
  // An account's plan, and so its weight, is the same for every one of its samples.
  const weights = new Map();
  for (const account of accounts || []) if (account && typeof account.id === 'string') weights.set(account.id, planWeight(provider, account.plan, windowKey));
  const samples = [], latest = new Map();
  const add = (t, account, remaining, resetsAt) => {
    const value = clamp(remaining, 0, 100);
    samples.push({ t, account, value, units: value * (weights.get(account) ?? planWeight(provider, undefined, windowKey)) / 100, resets_at: finiteOrNull(resetsAt) });
    latest.set(account, Math.max(latest.get(account) ?? -Infinity, t));
  };
  for (const item of history || []) {
    if (item?.window !== windowKey || typeof item.account !== 'string' || !Number.isFinite(item.t) || !Number.isFinite(item.remaining_percent)) continue;
    add(item.t, item.account, item.remaining_percent, item.resets_at);
  }
  // The latest snapshot can be newer than the sampler's last history row.
  for (const account of accounts || []) {
    const win = account?.windows?.find(entry => entry?.key === windowKey);
    if (!win || !Number.isFinite(win.remaining_percent) || !Number.isFinite(account.fetched_at)) continue;
    if (account.fetched_at > (latest.get(account.id) ?? -Infinity)) add(account.fetched_at, account.id, win.remaining_percent, win.resets_at);
  }
  return samples.sort((a, b) => a.t - b.t);
}
// Samples built by hand (tests, older callers) may lack units; their percent then stands in for them.
const sampleUnits = sample => Number.isFinite(sample.units) ? sample.units : sample.value;
// Pooled remaining over time: each account carries its last reading forward, and the pool sums the accounts seen so far.
export function pooledHistory(samples) {
  const last = new Map(), points = [], sorted = [...samples].sort((a, b) => a.t - b.t);
  // Summed once per distinct time, after its last reading (the point a same-time reading replaced anyway); a running total would drift from this sum in floating point.
  sorted.forEach((sample, index) => {
    last.set(sample.account, sampleUnits(sample));
    if (sorted[index + 1]?.t === sample.t) return;
    let value = 0;
    for (const item of last.values()) value += item;
    points.push({ t: sample.t, value, count: last.size });
  });
  return points;
}
// Pooled consumption over the lookback: the sum over accounts of every drop between consecutive readings, divided by the time those readings cover. With less history than the lookback the covered time is shorter, and the caller says so. The rate is in units per hour (a drop on a 100-unit plan weighs five times a drop of the same percent on a 20-unit one), or null when no account has two readings at different times reaching into the lookback (the last one before it pairs with the first one inside), however close together they are.
// Readings at 0% remaining are left out: Hermes scales Anthropic's 1% used to 100% (anything at or below 1 is taken for a fraction), so a fresh window reads 100 → 0 → 98 remaining, and that drop to zero would count as a whole window consumed while the climb back looks like a reset. Only deltas matter here, so skipping zeros loses at most the last drop into a window that genuinely ran dry.
export function drainStats(samples, now, lookbackS = 12 * HOUR_S) {
  const from = now - lookbackS, groups = new Map(), before = new Map();
  for (const sample of samples) {
    if (!(sample.value > 0)) continue;
    if (sample.t < from) { if (!(before.get(sample.account)?.t > sample.t)) before.set(sample.account, sample); continue; }
    if (sample.t <= now) { if (!groups.has(sample.account)) groups.set(sample.account, []); groups.get(sample.account).push(sample); }
  }
  let consumed = 0, first = Infinity, last = -Infinity, pairs = 0;
  // A rise, or a later reset time, means the window restarted in between. That interval's consumption is unknown, so it counts as none rather than as negative drain (resets_at jitter of under a minute is not a restart).
  const restarted = (earlier, later) => later.value > earlier.value || later.resets_at !== null && earlier.resets_at !== null && later.resets_at > earlier.resets_at + 60;
  for (const [account, list] of groups) {
    list.sort((a, b) => a.t - b.t);
    // The pair straddling the lookback start counts from that start, with the share of its drop after it. Compacted history keeps an unchanged stretch only at its ends, so without this a lookback starting inside one would begin its coverage at the stretch's later end.
    const held = before.get(account);
    if (held && list[0].t > from) {
      first = Math.min(first, from); last = Math.max(last, list[0].t); pairs++;
      if (!restarted(held, list[0])) consumed += (sampleUnits(held) - sampleUnits(list[0])) * (list[0].t - from) / (list[0].t - held.t);
    }
    for (let index = 1; index < list.length; index++) {
      const earlier = list[index - 1], later = list[index];
      if (later.t <= earlier.t) continue;
      first = Math.min(first, earlier.t); last = Math.max(last, later.t); pairs++;
      if (!restarted(earlier, later)) consumed += sampleUnits(earlier) - sampleUnits(later);
    }
  }
  const coveredS = pairs ? last - first : 0;
  // Whatever history exists is used, however short, because a rough rate is more useful than none; only fewer than two readings of an account leave the rate unknown.
  return { rate: coveredS > 0 ? consumed / (coveredS / HOUR_S) : null, coveredS, consumed, lookbackS,
    // Sampling gaps at either edge are normal; only a real shortfall (over a quarter of the lookback, capped at 30 minutes) is partial.
    partial: coveredS < lookbackS - Math.min(30 * 60, lookbackS / 4) };
}
export const drainRate = (samples, now, lookbackS) => drainStats(samples, now, lookbackS).rate;
// First time the projected pool reaches zero, interpolated along its piecewise-linear points, or null if it never empties. Only the first crossing matters: a later reset that refills the pool does not move it.
export function firstEmpty(points) {
  const empty = value => value <= 1e-6;
  if (!points?.length) return null;
  if (empty(points[0].value)) return points[0].t;
  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1], b = points[index];
    if (empty(b.value)) return b.t === a.t ? b.t : a.t + a.value / (a.value - b.value) * (b.t - a.t);
  }
  return null;
}
// Stretches where the projected pool sits at zero: { start, end }, end being the refill (null when none comes within the horizon). A pool that touches zero exactly at a reset has a zero-length stretch, which callers ignore.
export function emptySpans(points) {
  const spans = [], empty = value => value <= 1e-6;
  for (let index = 0; index < (points?.length || 0); index++) {
    if (!empty(points[index].value)) continue;
    const previous = points[index - 1];
    const start = !previous || empty(previous.value) ? points[index].t : previous.t + previous.value / (previous.value - points[index].value) * (points[index].t - previous.t);
    let next = index;
    while (next + 1 < points.length && empty(points[next + 1].value)) next++;
    // The pool only rises by stepping up at a reset, so the refill happens at the last zero point's time.
    const end = next + 1 < points.length ? points[next].t : null;
    if (!previous || !empty(previous.value)) spans.push({ start, end });
    index = next;
  }
  return spans;
}
export function coverageText(seconds) {
  const hours = seconds / HOUR_S;
  return hours < 1 ? `${Math.max(1, Math.round(seconds / 60))}m` : hours < 48 ? `${Math.round(hours)}h` : `${Math.round(hours / 24)}d`;
}
// Projects the pooled remaining quota, in units, from now to now + horizonS. Each account holds weight · remaining% / 100 units of its plan's capacity (weight from planWeight for this window). The measured drain is consumed from accounts in pool priority order (lowest number first, the next once one is empty), and each account returns to its full weight at its resets_at, its next reset following one window_seconds later. Whatever an account still holds when it resets expires unused (`lost`). Without drain data the projection stays flat apart from those resets.
export function projectPool(accounts, history, windowKey, now, horizonS, options = {}) {
  const provider = options.provider ?? null;
  // A chart that already holds the window's samples passes them rather than having them rebuilt.
  const samples = options.samples ?? limitSamples(accounts, history, windowKey, provider);
  const latest = new Map();
  for (const sample of samples) if (sample.t <= now) latest.set(sample.account, sample);
  const state = [], unknownAccounts = [];
  for (const account of accounts || []) {
    const win = account?.windows?.find(entry => entry?.key === windowKey), sample = latest.get(account?.id);
    if (!win && !sample) continue;
    if (!sample) { unknownAccounts.push(account.id); continue; }
    const period = Number.isFinite(win?.window_seconds) && win.window_seconds > 0 ? win.window_seconds : null;
    let remaining = sample.value, resetAt = finiteOrNull(win?.resets_at) ?? sample.resets_at;
    if (resetAt !== null && resetAt <= now) {
      // A reset after the reading means the account is full again; one before it is already reflected in the reading.
      if (resetAt > sample.t) remaining = 100;
      resetAt = period ? resetAt + (Math.floor((now - resetAt) / period) + 1) * period : null;
    }
    const weight = planWeight(provider, account.plan, windowKey);
    state.push({ id: account.id, label: account.label || account.id, plan: account.plan ?? null, planLabel: planLabel(provider, account.plan), unknown: planUnknown(provider, account.plan),
      priority: Number.isFinite(account.priority) ? account.priority : Infinity, weight, units: weight * remaining / 100, resetAt, period });
  }
  state.sort((a, b) => a.priority - b.priority || String(a.id).localeCompare(String(b.id)));
  const members = state.map(item => ({ id: item.id, label: item.label, plan: item.plan, plan_label: item.planLabel, weight: item.weight, unknown: item.unknown }));
  const stats = Object.hasOwn(options, 'rate') ? { rate: options.rate, coveredS: null, partial: false } : drainStats(samples, now, options.lookbackS), measured = stats.rate;
  const rate = Number.isFinite(measured) && measured >= 0 ? measured : null, drain = rate ?? 0;
  const pool = () => state.reduce((sum, item) => sum + item.units, 0);
  const capacity = state.reduce((sum, item) => sum + item.weight, 0);
  const current = pool(), end = now + Math.max(0, horizonS);
  const firstReset = Math.min(...state.map(item => item.resetAt ?? Infinity));
  const points = [{ t: now, value: current }], resets = [];
  let t = now;
  for (let guard = 0; t < end && guard < 10000; guard++) {
    const active = drain > 0 ? state.find(item => item.units > 1e-9) : undefined;
    const depletion = active ? t + active.units / drain * HOUR_S : Infinity;
    const next = Math.min(end, depletion, ...state.map(item => item.resetAt ?? Infinity));
    if (active) active.units = next === depletion ? 0 : Math.max(0, active.units - drain * (next - t) / HOUR_S);
    t = next;
    points.push({ t, value: pool() });
    if (t >= end) break;
    const before = pool();
    let stepped = false;
    for (const item of state) if (item.resetAt !== null && item.resetAt <= t) {
      resets.push({ t, account: item.id, label: item.label, plan_label: item.planLabel, weight: item.weight, gain: item.weight - item.units, lost: item.units, before });
      item.units = item.weight; item.resetAt = item.period ? item.resetAt + item.period : null; stepped = true;
    }
    if (stepped) points.push({ t, value: pool() });
  }
  const nextReset = resets.length ? { t: resets[0].t, gain: resets.filter(item => item.t === resets[0].t).reduce((sum, item) => sum + item.gain, 0) }
    : Number.isFinite(firstReset) ? { t: firstReset, gain: null } : null;
  return { rate, unknown: rate === null, coveredS: stats.coveredS, partial: rate !== null && stats.partial, capacity, current, points, resets, nextReset, members,
    accounts: state.map(item => ({ id: item.id, remaining: item.units / item.weight * 100, units: item.units })), unknownAccounts };
}
// Projected resets that discard quota, one mark per group of resets within the tolerance (accounts resetting together are summed, drawn from the level before the group's first reset). Losses under minShare of the pool's capacity are left out: a sliver of a percent is noise.
export function wasteMarks(projection, minShare = 0.01) {
  const marks = resetGroups((projection?.resets || []).filter(item => item.lost > 1e-9)).map(group => ({ t: group.t, before: group.items[0].before, lost: group.items.reduce((sum, item) => sum + item.lost, 0),
    accounts: group.items.map(item => ({ id: item.account, label: item.label, plan_label: item.plan_label, lost: item.lost })) }));
  const floor = (projection?.capacity || 0) * minShare;
  return marks.filter(mark => mark.lost >= floor);
}
// Resets less than this apart share one x on the chart: their markers stack on one vertical line instead of overlapping side by side.
export const RESET_TOLERANCE_S = 15 * 60;
// Groups time-stamped items (resets, credit expiries) that fall within the tolerance of a group's first item; the stable sort keeps pool priority order among equal times.
export function resetGroups(items, tolerance = RESET_TOLERANCE_S) {
  const groups = [];
  for (const item of [...(items || [])].sort((a, b) => a.t - b.t)) {
    const last = groups.at(-1);
    if (last && item.t - last.t <= tolerance) last.items.push(item); else groups.push({ t: item.t, items: [item] });
  }
  return groups;
}
// Reset markers inside (from, to): one per account and projected reset. Accounts resetting together share the group's x and stack in pool priority order, each from the level before its own reset (plus what earlier accounts at the same instant restored) up by the units it restores, so every dot sits on the projected step. Restores under minShare of capacity get no marker.
export function resetMarkers(projection, from, to, minShare = 0.01) {
  const floor = (projection?.capacity || 0) * minShare;
  return resetGroups((projection?.resets || []).filter(item => item.t > from && item.t < to)).map(group => {
    const restored = new Map();
    const accounts = group.items.map(item => {
      const base = item.before + (restored.get(item.t) || 0);
      restored.set(item.t, (restored.get(item.t) || 0) + item.gain);
      return { id: item.account, label: item.label, plan_label: item.plan_label, t: item.t, base, top: base + item.gain, weight: item.weight, gain: item.gain, lost: item.lost };
    }).filter(item => item.gain >= floor && item.gain > 1e-9);
    return { t: group.t, accounts };
  }).filter(group => group.accounts.length);
}
// Past step-ups inside (from, to]: an account's reading rising, or its reset time moving later, means it reset between two readings, and the pooled past line steps up at the later reading. Accounts stepping up at the same reading stack in pool priority order below the pooled level after the step. A chart that already holds the pooled series of these samples passes it rather than having it rebuilt.
export function pastResetMarkers(accounts, samples, from, to, provider = null, pooled = pooledHistory(samples || [])) {
  const info = new Map((accounts || []).map((account, index) => [account.id, { label: account.label || account.id, plan_label: planLabel(provider, account.plan), priority: Number.isFinite(account.priority) ? account.priority : Infinity, index }]));
  const previous = new Map(), steps = [];
  for (const sample of [...(samples || [])].sort((a, b) => a.t - b.t)) {
    const before = previous.get(sample.account);
    previous.set(sample.account, sample);
    if (!before || sample.t <= from || sample.t > to) continue;
    const restarted = sample.value > before.value || sample.resets_at !== null && before.resets_at !== null && sample.resets_at > before.resets_at + 60;
    const gain = sampleUnits(sample) - sampleUnits(before);
    if (restarted && gain > 1e-9) steps.push({ t: sample.t, account: sample.account, gain, reset_at: before.resets_at !== null && before.resets_at <= sample.t ? before.resets_at : sample.t });
  }
  // The groups come in time order, so one cursor walks the pooled series once.
  let cursor = 0, level = 0;
  const levelAt = t => { while (cursor < pooled.length && !(pooled[cursor].t > t)) level = pooled[cursor++].value; return level; };
  const rank = id => info.get(id) ?? { priority: Infinity, index: Infinity };
  return resetGroups(steps, 0).map(group => {
    const ordered = [...group.items].sort((a, b) => rank(a.account).priority - rank(b.account).priority || rank(a.account).index - rank(b.account).index);
    let top = levelAt(group.t) - ordered.reduce((sum, item) => sum + item.gain, 0);
    return { t: group.t, accounts: ordered.map(item => { const base = top; top += item.gain; return { id: item.account, label: info.get(item.account)?.label ?? item.account, plan_label: info.get(item.account)?.plan_label ?? null, reset_at: item.reset_at, base, top, gain: item.gain }; }) };
  });
}
// Banked reset credits expiring inside (from, to), one flag per group within the tolerance, so credits expiring together read as one flag with a count.
export function bankedFlags(accounts, from, to) {
  const items = [];
  for (const account of accounts || []) for (const credit of account?.banked_credits?.credits || []) {
    if (Number.isFinite(credit.expires_at) && credit.expires_at > from && credit.expires_at < to) items.push({ t: credit.expires_at, account: account.id, label: account.label || account.id });
  }
  // One flag per expiry time, placed exactly: only credits expiring in the same minute share a flag (with a ×N count); merely close ones keep their own flags, lifted onto separate rows at layout time (placeFlagRows).
  const flags = new Map();
  for (const item of items.sort((a, b) => a.t - b.t || String(a.label).localeCompare(String(b.label)))) {
    const minute = Math.floor(item.t / 60);
    if (flags.has(minute)) flags.get(minute).credits.push(item); else flags.set(minute, { t: item.t, credits: [item] });
  }
  return [...flags.values()];
}
// The Limits decision in one value: will the pool run short or throw quota away at resets within the next week? Judged on the weekly window (a week ahead of a five-hour window says little, and the 5h merge is postponed), falling back to the saved window choice when a provider has no weekly one; uses the saved lookback and the pooled unit projection.
export const VERDICT_DAYS = 7;
// Severity bands, most severe first; below the last band an event is not meaningful and draws no glyph. Severities map to colours: high red, medium orange, caution yellow, low muted.
// Blocked: the time the pool sits empty within the 7 days, every hour counted (the averaging window already smooths nights and weekends), because a person feels hours without quota whatever the plan size.
export const BLOCKED_BANDS = [[24 * HOUR_S, 'high'], [6 * HOUR_S, 'medium'], [2 * HOUR_S, 'caution'], [15 * 60, 'low']];
// Lost: the units expiring unused at resets against the pool's capacity (the sum of every account's weekly weight), in percent.
export const LOST_BANDS = [[50, 'high'], [30, 'medium'], [15, 'caution'], [5, 'low']];
export function blockedSeverity(seconds) {
  if (!Number.isFinite(seconds)) return null;
  return BLOCKED_BANDS.find(([floor]) => seconds >= floor)?.[1] ?? null;
}
// Multiplying instead of dividing keeps the exact percentages exact.
export function lostSeverity(lost, capacity) {
  if (!(capacity > 0) || !Number.isFinite(lost)) return null;
  return LOST_BANDS.find(([floor]) => lost * 100 >= capacity * floor)?.[1] ?? null;
}
export function limitsVerdict(provider, prefs, now) {
  const result = { status: 'unknown', severity: null, window: null, remaining: null, capacity: null, remaining_pct: null, lost: 0, lost_pct: 0, missing: 0, blocked_s: 0, empty_at: null, next_reset_at: null, last_loss_at: null };
  if (!provider || provider.auth === 'logged_out') return result;
  const windows = windowCatalog(provider);
  const selected = windows.find(item => item.key === 'weekly') || windows.find(item => item.key === prefs?.window) || windows[0];
  if (!selected) return result;
  const lookback = LOOKBACK_STOPS.includes(prefs?.lookback) ? prefs.lookback : USAGE_DEFAULTS.lookback;
  const projection = projectPool(provider.accounts, provider.history, selected.key, now, VERDICT_DAYS * DAY_S, { lookbackS: lookback * HOUR_S, provider: provider.provider });
  Object.assign(result, { window: selected.key, next_reset_at: projection.nextReset?.t ?? null });
  if (!projection.capacity) return result;
  Object.assign(result, { remaining: projection.current, capacity: projection.capacity, remaining_pct: projection.current / projection.capacity * 100 });
  // Without a measured drain, or when every reading is past the cache freshness limit, a verdict would be a guess.
  const read = (provider.accounts || []).filter(account => Number.isFinite(account.fetched_at));
  if (projection.rate === null || read.length && read.every(account => account.stale)) return result;
  const losses = projection.resets.filter(item => item.lost > 1e-9);
  const lost = losses.reduce((sum, item) => sum + item.lost, 0);
  Object.assign(result, { lost, lost_pct: lost / projection.capacity * 100, last_loss_at: losses.length ? losses.at(-1).t : null });
  const end = now + VERDICT_DAYS * DAY_S, spans = emptySpans(projection.points).filter(span => (span.end ?? Infinity) - span.start > 60);
  // Every stretch the pool sits empty within the week, and what the projected demand cannot get over them at the drain rate.
  const blockedS = spans.reduce((sum, span) => sum + Math.max(0, Math.min(span.end ?? end, end) - span.start), 0);
  const blocked = blockedSeverity(blockedS);
  if (blocked) {
    const short = { ...result, status: 'short', empty_at: spans[0].start, next_reset_at: spans[0].end, missing: projection.rate * blockedS / HOUR_S, blocked_s: blockedS, severity: blocked };
    // The glyph signals what to do now, so the next meaningful event decides: units a reset discards before the pool runs dry are only saved by spending them, whatever happens after that reset. A loss below the lost bands is not an event, so the run-out decides.
    const early = losses.filter(item => item.t < spans[0].start), earlyLost = early.reduce((sum, item) => sum + item.lost, 0), earlySeverity = lostSeverity(earlyLost, projection.capacity);
    if (!earlySeverity) return short;
    return { ...short, status: 'waste', lost: earlyLost, lost_pct: earlyLost / projection.capacity * 100, last_loss_at: early.at(-1).t, severity: earlySeverity };
  }
  const severity = lostSeverity(lost, projection.capacity);
  return { ...result, status: severity ? 'waste' : 'ok', severity };
}
// One factual sentence for the verdict, shared by the Limits page and the sidebar footer: what happens, when and how much, never what to do about it (the user draws the conclusion).
export function verdictText(verdict, now) {
  const shortText = () => {
    const at = verdict.empty_at - now < 60 ? 'Out of quota now' : `Runs out ${resetTime(verdict.empty_at, now)}`;
    // next_reset_at is the first reset after the pool empties; earlier resets can still appear on the chart, so the text must not claim there is none.
    const gap = verdict.next_reset_at === null ? `still empty at the end of the ${VERDICT_DAYS} days` : `${formatDurationShort(verdict.next_reset_at - verdict.empty_at)} before the next reset`;
    return `${at}, ${gap} · missing ~${unitsText(verdict.missing)} units`;
  };
  if (verdict?.status === 'short') return shortText();
  if (verdict?.status === 'waste') {
    const waste = `${unitsText(verdict.lost)} units will expire unused by ${formatAt(verdict.last_loss_at, { weekday: 'short' })}`;
    // A pool that wastes first and runs dry later keeps both facts, in the order they happen.
    return verdict.empty_at === null ? waste : `${waste}, then ${shortText().replace(/^Runs/, 'runs')}`;
  }
  if (verdict?.status === 'ok') return `On track for the next ${VERDICT_DAYS} days: nothing runs out and little expires unused`;
  return `Not enough recent readings to judge the next ${VERDICT_DAYS} days`;
}
export function windowCatalog(provider) {
  const found = new Map();
  for (const account of provider?.accounts || []) for (const win of account.windows || []) if (!found.has(win.key)) found.set(win.key, { key: win.key, label: win.label || win.key, seconds: finiteOrNull(win.window_seconds) });
  for (const item of provider?.history || []) if (typeof item?.window === 'string' && !found.has(item.window)) found.set(item.window, { key: item.window, label: item.window, seconds: null });
  return [...found.values()].sort((a, b) => windowRank(a.key) - windowRank(b.key) || (a.seconds ?? 0) - (b.seconds ?? 0) || a.key.localeCompare(b.key));
}
function windowRank(key) { const base = key.split(':')[0]; return (key.includes(':') ? 10 : 0) + (base === 'five_hour' ? 0 : base === 'weekly' ? 1 : 2); }
// Providers with accounts first and logged-out ones last, otherwise in the backend's order, so the overview sections and footer items never reshuffle between polls.
export function limitsProviderOrder(providers) {
  const rank = item => item?.auth === 'logged_out' ? 2 : item?.accounts?.length ? 0 : 1;
  return (providers || []).map((item, index) => ({ item, index })).sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index).map(entry => entry.item);
}
// The one window selector of the overview offers every window any logged-in provider reports. `catalogs`, when given, holds each provider's windowCatalog already prepared for this snapshot.
export function sharedWindowCatalog(providers, catalogs = null) {
  const found = new Map();
  for (const provider of providers || []) if (provider?.auth !== 'logged_out') for (const item of catalogs?.get(provider) ?? windowCatalog(provider)) if (!found.has(item.key)) found.set(item.key, item);
  return [...found.values()].sort((a, b) => windowRank(a.key) - windowRank(b.key) || (a.seconds ?? 0) - (b.seconds ?? 0) || a.key.localeCompare(b.key));
}
// The Window selector's buttons: model-scoped windows (keys `<period>:<model>`) are numbered in catalog order rather than named, so the bar stays short; the account bars still name each model.
export function windowOptions(windows) {
  let model = 0;
  return windows.map(item => ({ id: item.key, label: item.key.includes(':') ? `Model limit #${++model}` : item.label }));
}
// A provider without the chosen window charts its weekly one, else its first.
export const chartWindow = (windows, key) => windows.find(item => item.key === key) || windows.find(item => item.key === 'weekly') || windows[0] || null;
// T3's pace mark: share of the window still to run, which is where an even spend would leave the remaining bar.
export function paceRemainingPercent(win, now) {
  if (!Number.isFinite(win?.resets_at) || !Number.isFinite(win?.window_seconds) || win.window_seconds <= 0) return null;
  return clamp((win.resets_at - now) / win.window_seconds * 100, 0, 100);
}
const usageScopeKey = scope => [USAGE_ROOT, scope.connectionId, scope.profile, scope.epoch];
async function readUsage(ctx, scope, path, validate) {
  if (!sameScope(scope, captureScope())) throw new Error('Source/profile changed; refresh to load usage.');
  const value = await ctx.rest(path);
  if (!sameScope(scope, captureScope())) throw new Error('Source/profile changed; refresh to load usage.');
  return validate(value);
}
// Orders limits reads, unknown banked-reset outcomes and reset confirmations by when each began. Numbers rather than times, so two events within one millisecond still compare.
let usageOrder = 0;
const nextUsageOrder = () => ++usageOrder;
// This client's monotonic clock, in milliseconds: the cooldown counts elapsed time since a payload arrived, which a change of the wall clock must not shift.
const monotonicNow = () => globalThis.performance.now();
// The Limits page and the sidebar footer build the limits query the same way, so with equal preferences they share one cache entry and one five-minute poll instead of fetching the same history twice.
// Each result carries, as `readNumber`, the number its read took before its request left, because the time the cache received a result says nothing about when the backend answered it. The number lives in the cache entry of its own Source/profile, activation and lookback and goes with it; being different for every read, it also keeps structural sharing from folding an equal answer into the previous object, which would carry the older number.
// Each result also carries `receivedAt`, this client's monotonic time (monotonicNow) when it arrived, from which the Refresh button counts the backend's cooldown down.
const limitsQueryOptions = (ctx, scope, hours) => ({ queryKey: [...usageScopeKey(scope), 'limits', hours], staleTime: 60_000, refetchInterval: 300_000, retry: false,
  queryFn: () => { const readNumber = nextUsageOrder(); return readUsage(ctx, scope, `/usage/limits?hours=${hours}`, value => ({ ...validUsageLimits(value), readNumber, receivedAt: monotonicNow() })); } });
// Usage preferences live in plugin storage; this query mirrors them in memory so the footer follows a lookback or provider chosen on an open Limits page (storage itself has no change events).
const USAGE_PREFERENCES_QUERY = ['hermes-t3sidebar-preferences', 'usage'];
function useUsagePreferences(ctx) {
  return useQuery({ queryKey: USAGE_PREFERENCES_QUERY, queryFn: () => readUsagePreferences(ctx.storage), initialData: () => readUsagePreferences(ctx.storage), staleTime: Infinity }).data;
}
// Two pages can be open at once, so a change is merged into what is stored now rather than into one page's copy, which would overwrite the other page's later choices. A function patch derives nested values (the per-provider account folds) from whichever copy it is merged into.
const resolvePatch = (patch, base) => typeof patch === 'function' ? patch(base) : patch;
function updateUsagePreferences(ctx, client, patch) {
  // One base for the write and the in-memory copy, so the two never diverge. When storage cannot be read, the copy on screen stands in for it rather than the defaults, which would reset unrelated choices.
  let base;
  try { base = validUsagePreferences(ctx.storage.get(USAGE_PREFERENCES_KEY, null)); } catch (_) { base = validUsagePreferences(client.getQueryData(USAGE_PREFERENCES_QUERY)); }
  const next = validUsagePreferences({ ...base, ...resolvePatch(patch, base) });
  // A change that could not be stored is not published either, so every page keeps showing what storage holds; the caller learns it from the null.
  if (!writeUsagePreferences(ctx.storage, next)) return null;
  client.setQueryData(USAGE_PREFERENCES_QUERY, next);
  return next;
}
// One component for both route pages; `view` picks the content and the only endpoint that page fetches.
export function UsagePage({ ctx, view = 'usage' }) {
  useShowPage(view === 'limits' ? LIMITS_ROUTE : USAGE_ROUTE);
  const scope = useScope();
  return h(ScopedUsagePage, { key: JSON.stringify(usageScopeKey(scope)), ctx, scope, view: view === 'limits' ? 'limits' : 'usage' });
}
function Segmented({ label, options, value, onChange, showLabel = true, sizing, className = '' }) {
  const items = options.map(option => ({ id: String(option.id), label: option.label }));
  const pick = id => { const option = options.find(item => String(item.id) === id); if (option) onChange(option.id); };
  const control = typeof sdk.SegmentedControl === 'function'
    ? h(sdk.SegmentedControl, { options: items, value: String(value), onChange: pick, sizing })
    : h('div', { className: 'su-seg' }, items.map(item => h('button', { key: item.id, type: 'button', 'aria-pressed': item.id === String(value), onClick: () => pick(item.id) }, item.label)));
  return h('div', { className: `su-control ${className}`.trim(), role: 'group', 'aria-label': label }, showLabel ? h('span', { className: 'su-control-label', 'aria-hidden': true }, label) : null, control);
}
// Banked-reset redemptions by Source/profile and account. Each request mints a new upstream idempotency key, so a second request is a second spend: a confirmation while one is in flight joins it, and after an outcome that neither confirms nor refuses the reset the account waits for a limits read started after that outcome, whose number its mark holds.
const redeemsInFlight = new Map(), unsettledRedeems = new Map();
// The Limits page's Refresh asks the backend to read every provider now (POST /usage/limits/collect), then reads the limits again; a click while one is under way joins it. The backend alone decides when the next may start, for all its clients, and says so in every limits payload (`sampler.next_collect_at`), which the button follows.
const limitsCollects = new Map();
function collectLimits(ctx, client, scope) {
  const id = JSON.stringify([scope.connectionId, scope.profile]);
  if (limitsCollects.has(id)) return limitsCollects.get(id);
  const run = (async () => {
    if (!sameScope(scope, captureScope())) return;
    try { await ctx.rest('/usage/limits/collect', { method: 'POST' }); }
    catch (_) { /* A backend without the route or without a sampler still has its stored readings, read again below. */ }
    // Every limits read of this Source/profile, in any activation (a page reconnected meanwhile reads under a new one), is started again once the collection has ended: reads under way are cancelled first, since invalidation alone would join a first read that left before the collection ended. Never rejects: every button that follows this collection only needs to know it ended.
    const reads = { queryKey: [USAGE_ROOT, scope.connectionId, scope.profile], predicate: query => query.queryKey[4] === 'limits' };
    try { await client.cancelQueries(reads); await client.invalidateQueries(reads); } catch (_) { /* the limits query shows its own error */ }
  })().finally(() => limitsCollects.delete(id));
  limitsCollects.set(id, run);
  return run;
}
// When a limits payload says the next collection may start, on monotonicNow's clock: the backend's wait, counted from when the payload arrived, so a client clock set wrong or changed meanwhile does not shift it. 0 when it may start now or the backend does not say.
export function collectAllowedAt(data) {
  const wait = data?.sampler?.next_collect_at - data?.generated_at;
  // Whole milliseconds: epoch-sized floats leave a residue (30.000000004 s) that would show one second too many.
  return Number.isFinite(wait) && wait > 0 && Number.isFinite(data?.receivedAt) ? data.receivedAt + Math.round(wait * 1000) : 0;
}
// Its own component, so the cooldown's countdown renders only the button.
function UsageRefresh({ ctx, scope, query, collect }) {
  const client = useQueryClient(), id = JSON.stringify([scope.connectionId, scope.profile]);
  const [collecting, setCollecting] = useState(() => collect && limitsCollects.has(id));
  // A collection started from this page or one closed meanwhile: the button follows it until it ends, whichever component started it.
  useEffect(() => {
    if (!collecting) return undefined;
    const flight = limitsCollects.get(id);
    if (!flight) { setCollecting(false); return undefined; }
    let mounted = true;
    void flight.finally(() => { if (mounted) setCollecting(false); });
    return () => { mounted = false; };
  }, [collecting, id]);
  // Read at render, so the countdown is current whenever anything renders the button; the tick only schedules the next whole second.
  const [tick, setTick] = useState(0), now = monotonicNow();
  // Whole milliseconds first: performance.now() is fractional, so the sum and difference leave a residue that would show one second too many.
  const until = collect ? collectAllowedAt(query.data) : 0, left = Math.ceil(Math.round(until - now) / 1000);
  useEffect(() => {
    if (left <= 0) return undefined;
    const timer = setTimeout(() => setTick(value => value + 1), (until - monotonicNow()) % 1000 || 1000);
    return () => clearTimeout(timer);
  }, [until, tick, left]);
  const busy = collecting || query.isFetching, cooling = !busy && left > 0;
  const onClick = () => {
    if (cooling) return;
    if (!collect) { void query.refetch(); return; }
    void collectLimits(ctx, client, scope);
    setCollecting(true);
  };
  const label = busy ? 'Updating…' : cooling ? `Refresh available in ${left} s` : 'Refresh';
  // A refetch behind data already on screen spins the refresh icon instead of adding text; screen readers hear the busy state. The cooldown only marks the button disabled, so hovering it still shows when it comes back.
  return pageTipped(label, h('button', { type: 'button', className: 'su-icon su-refresh', 'aria-label': busy ? 'Updating' : label, 'aria-busy': busy, 'aria-disabled': cooling || undefined, 'data-spinning': !!(busy && query.data), disabled: busy, onClick }, icon('RefreshCw', '↻')));
}
function ScopedUsagePage({ ctx, scope, view }) {
  const client = useQueryClient(), shared = useUsagePreferences(ctx), tipRoot = useRef(null), pageTips = useRef(null);
  // Local state applies a change in the same render as the input event: the query cache notifies a tick later, and a controlled range input would snap back in between (two quick arrow presses moved one stop). The shared copy still brings in changes made on the other page.
  const [prefs, setPrefs] = useState(shared);
  // The shared copy echoes every local change a tick later as an equal but new object; keeping the current one then spares the charts a redundant render, which would otherwise land in the middle of a range glide.
  useEffect(() => { setPrefs(previous => JSON.stringify(previous) === JSON.stringify(shared) ? previous : shared); }, [shared]);
  const update = useCallback(patch => {
    // The page shows the snapshot that was stored and published, and keeps its current choices when the write failed.
    const saved = updateUsagePreferences(ctx, client, patch);
    if (saved) setPrefs(saved);
  }, [ctx, client]);
  const setDays = useCallback(days => update({ days }), [update]);
  const tz = useMemo(() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (_) { return 'UTC'; } }, []);
  const key = usageScopeKey(scope);
  const history = useQuery({ queryKey: [...key, 'history', prefs.days, tz], enabled: view === 'usage', staleTime: 60_000, refetchInterval: 300_000, retry: false,
    // Keep the previous period on screen while another one loads.
    placeholderData: previous => previous,
    queryFn: () => readUsage(ctx, scope, `/usage/history?days=${prefs.days}&tz=${encodeURIComponent(tz)}`, validUsageHistory) });
  const limitsHours = limitsHistoryHours(prefs.lookback, prefs.range);
  // A longer lookback or past range refetches more history; the shorter one stays drawn meanwhile.
  const limits = useQuery({ ...limitsQueryOptions(ctx, scope, limitsHours), enabled: view === 'limits', placeholderData: previous => previous });
  const active = view === 'limits' ? limits : history;
  const redeemScope = JSON.stringify([scope.connectionId, scope.profile]), limitsRead = limits.data?.readNumber ?? 0, limitsReadRef = useRef(0);
  limitsReadRef.current = limitsRead;
  // Derived from the marks on every render, so any page of this Source/profile, one opened again meanwhile included, shows the account waiting once a render follows the outcome: the limits read the outcome starts renders every page that observes it. The set keeps its identity while the waiting accounts stay the same, sparing the memoised provider sections.
  const waiting = JSON.stringify([...(unsettledRedeems.get(redeemScope) || [])].filter(([, mark]) => !(limitsRead > mark)).map(([id]) => id));
  const unsettled = useMemo(() => new Set(JSON.parse(waiting)), [waiting]);
  // Spends one banked reset on one account, then reloads the limits so the page shows the restored allowance; any outcome that did not reset throws, which keeps the confirmation open with the reason. `opened` is the number the confirmation took when it was opened: after an unknown outcome only one opened later, once a limits read started later has arrived, may spend.
  const redeem = useCallback((provider, account, opened = 0, grant = null) => {
    const id = JSON.stringify([provider, account]), flight = JSON.stringify([redeemScope, id]);
    if (redeemsInFlight.has(flight)) return redeemsInFlight.get(flight);
    const marks = unsettledRedeems.get(redeemScope) ?? new Map(), mark = marks.get(id);
    if (mark !== undefined) {
      if (!(limitsReadRef.current > mark && opened > mark)) return Promise.reject(new Error(UNCONFIRMED_REDEEM));
      marks.delete(id);
    }
    // Recorded under the Source/profile rather than this page, so a page opened again or reached through another activation still waits for a newer read.
    // The map is looked up again here: another account's attempt may have recorded its own uncertainty under this Source/profile meanwhile, and replacing the map would forget it.
    // Every limits read of this Source/profile, in any activation and with or without a page, is started again so the account is released promptly. Invalidation alone would join a first read still under way rather than start one, so reads under way are cancelled first; a read that cancellation cannot stop any more still carries its older number.
    const unsettle = () => {
      if (!unsettledRedeems.has(redeemScope)) unsettledRedeems.set(redeemScope, new Map());
      unsettledRedeems.get(redeemScope).set(id, nextUsageOrder());
      const reads = { queryKey: [USAGE_ROOT, scope.connectionId, scope.profile], predicate: query => query.queryKey[4] === 'limits' };
      void client.cancelQueries(reads).then(() => client.invalidateQueries(reads));
    };
    const reload = () => client.invalidateQueries({ queryKey: [...usageScopeKey(scope), 'limits'] });
    // An answer for a Source/profile no longer shown is never reported as a success here: it may have spent a credit there.
    const moved = 'Source/profile changed before the reset was confirmed. Refresh to check whether it was spent.';
    const run = (async () => {
      if (!sameScope(scope, captureScope())) throw new Error('Source/profile changed; refresh before using a reset.');
      let result;
      try { result = await ctx.rest('/usage/limits/redeem', { method: 'POST', body: grant === null ? { provider, account } : { provider, account, grant } }); }
      catch (error) { unsettle(); throw new Error(`The reset could not be used: ${error?.message || 'request failed'}. Refresh to check whether it was spent.`); }
      if (!sameScope(scope, captureScope())) { unsettle(); throw new Error(moved); }
      const failure = redeemFailure(result, provider);
      if (failure === UNCONFIRMED_REDEEM || failure === UNCONFIRMED_ANTHROPIC) unsettle();
      if (failure) throw new Error(failure);
      await reload();
      if (!sameScope(scope, captureScope())) throw new Error(moved);
    })().finally(() => redeemsInFlight.delete(flight));
    redeemsInFlight.set(flight, run);
    return run;
  }, [ctx, scope, client, redeemScope]);
  const toolbar = h(Fragment, null,
    h('span', { className: 'su-spacer' }),
    h(UsageRefresh, { ctx, scope, query: active, collect: view === 'limits' }));
  return h('div', { ref: tipRoot, className: 'su', 'data-view': view, onPointerOver: event => pageTips.current?.over(event), onPointerOut: event => pageTips.current?.out(event), onPointerDownCapture: () => pageTips.current?.close(),
    onFocus: event => pageTips.current?.focus(event), onBlur: () => pageTips.current?.close(), onScrollCapture: () => pageTips.current?.close() }, h('style', null, USAGE_CSS),
    sharedTips() ? h(SharedTips, { api: pageTips, root: tipRoot }) : null,
    view === 'usage' ? h(Fragment, null,
      h('div', { className: 'su-top' }, h('header', { className: 'su-header' },
        h(Segmented, { label: 'Split', options: [{ id: 'provider', label: 'Provider' }, { id: 'model', label: 'Model' }], value: prefs.split, onChange: split => update({ split }) }),
        h(Segmented, { label: 'Mode', options: [{ id: 'stacked', label: 'Stacked' }, { id: 'independent', label: 'Independent' }], value: prefs.mode, onChange: mode => update({ mode }) }),
        toolbar)),
      h('div', { className: 'su-scroll' }, h('div', { className: 'su-body' }, h(UsageHistoryView, { query: history, prefs, setDays }))))
      // The shared projection controls head the Limits page, so its refresh control sits at the end of that row.
      : h(LimitsView, { query: limits, prefs, update, toolbar, redeem, unsettled }));
}
function UsageState({ error = false, children }) { return h('div', { className: 'su-state', role: error ? 'alert' : 'status' }, children); }
function QueryProblem({ query, what }) {
  return h(UsageState, { error: true }, `${what} unavailable: ${query.error?.message || 'unknown error'} `, h('button', { type: 'button', className: 'su-link', onClick: () => void query.refetch() }, 'Retry'));
}
// Usage periods are the history endpoint's days, offered through the same unfold control as the Limits past range.
export const USAGE_RANGE_STOPS = Object.freeze([24, 168, 720, 2160]);
// The time a usage payload draws: its first and last bucket starts sit on the plot's two edges.
const usageSpan = data => data?.buckets?.length > 1 ? { start: data.buckets[0], end: data.buckets.at(-1) } : null;
const canGlide = () => typeof globalThis.requestAnimationFrame === 'function' && !reducedMotion();
// Every usage chart glides through its own plot at once; the handle reports the first one's window and settles them all, and a held glide asks for the redraw only once.
function glideCharts(root, from, to, drawn, onEnd) {
  let ended = false;
  const end = onEnd && (() => { if (!ended) { ended = true; onEnd(); } });
  const runs = [...root.querySelectorAll('.su-chart[data-metric]')].map(chart => glideRange(chart, from, to, drawn, end)).filter(Boolean);
  return runs.length ? { shown: () => runs[0].shown(), cancel: () => runs.forEach(run => run.cancel()) } : null;
}
function UsageHistoryView({ query, prefs, setDays }) {
  const data = query.data;
  const charts = useRef(null), glide = useRef({ last: null, run: null }), latest = useRef(data);
  latest.current = data;
  // The payload the charts are drawn from. A longer period needs its own payload, so it is drawn when it arrives and the glide widens onto it from the old span. A shorter one keeps the longer drawing while the glide zooms in on the new span, and is drawn once at the end, like a shrinking Limits range.
  const [drawn, setDrawn] = useState(data);
  let view = drawn;
  if (data !== drawn && !(data && drawn && data.days < drawn.days && usageSpan(data) && usageSpan(drawn) && canGlide())) { view = data; setDrawn(data); }
  const [hover, setHover] = useState(null);
  const model = useMemo(() => view ? buildUsageCharts(view, prefs.split, prefs.mode) : null, [view, prefs.split, prefs.mode]);
  const target = usageSpan(data), shown = usageSpan(view), held = view !== data;
  const targetKey = target ? `${data.days}|${target.start}|${target.end}` : '', shownKey = shown ? `${shown.start}|${shown.end}` : '';
  // Only a period change glides; a poll, which shifts the span by a bucket, redraws at once. An interrupted glide restarts from the window it was showing.
  useLayoutEffect(() => {
    const record = glide.current, last = record.last, running = record.run;
    const from = running ? running.shown() : last;
    if (running) { running.cancel(); record.run = null; }
    record.last = target && { ...target, days: data.days };
    if (charts.current && from && target && shown && last && last.days !== data.days && canGlide()) record.run = glideCharts(charts.current, from, target, shown, held ? () => setDrawn(latest.current) : null);
    // A held drawing with no glide left to show it gives way to the new period at once.
    if (!record.run && held) setDrawn(data);
  }, [targetKey, shownKey]);
  useEffect(() => () => glide.current.run?.cancel(), []);
  // Stable while the period is, so an inspection or a fetch-state change leaves the memoized charts alone.
  const range = useMemo(() => ({ hours: prefs.days * 24, onChange: hours => setDays(hours / 24) }), [prefs.days, setDays]);
  if (!view) return query.isError ? h(QueryProblem, { query, what: 'Usage history' }) : h(UsageState, null, 'Loading usage…');
  const empty = !model.charts.some(chart => chart.series.length);
  return h(Fragment, null,
    query.isError ? h(QueryProblem, { query, what: 'Latest usage' }) : null,
    empty ? h(Fragment, null, h(UsageState, null, 'No usage recorded in this period.'), h('div', { className: 'su-axis-row' }, h(AxisRangeControl, { side: 'past', stops: USAGE_RANGE_STOPS, ...range })))
      : h('div', { className: 'su-charts', ref: charts }, model.charts.map(chart => h(UsageChart, { key: chart.metric.key, chart, model, mode: prefs.mode, hover, setHover, range }))),
    h('p', { className: 'su-footnote' }, 'Per-call timing is reconstructed from message timestamps, so placement within a bucket is approximate. Cost is the API-equivalent price of the same usage, not what a subscription bills. Parallel agents count subagents, not a parent waiting for them or for your answer.',
      view.pricing_missing.length ? ` No price available for: ${view.pricing_missing.join(', ')} (counted as $0).` : ''));
}
const VIEW_W = 1000, VIEW_H = 100;
// Bucket centers span the full plot width; a single bucket becomes a flat segment across it.
const bucketX = (index, count) => count > 1 ? index / (count - 1) * VIEW_W : VIEW_W / 2;
function bucketLabel(model, index) {
  const start = model.buckets[index];
  if (model.bucketMinutes >= 1440) return formatAt(start, { weekday: 'short', month: 'short', day: 'numeric' }, model.tz);
  return `${formatAt(start, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }, model.tz)} – ${formatAt(start + model.lengths[index], { hour: 'numeric', minute: '2-digit' }, model.tz)}`;
}
// The keys move from the bucket under inspection when it is one of this chart's, so the update reads the current one rather than the one this render saw.
function plotKeys(event, count, setHover) {
  const moves = { ArrowLeft: -1, ArrowRight: 1 };
  if (event.key in moves) { event.preventDefault(); setHover(hover => clamp(((hover !== null && hover < count ? hover : null) ?? (moves[event.key] > 0 ? -1 : count)) + moves[event.key], 0, count - 1)); }
  if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); setHover(event.key === 'Home' ? 0 : count - 1); }
  if (event.key === 'Escape') setHover(null);
}
// The total names the period it covers ("/ 7 days"); a payload without a known period falls back to "total".
export const periodTotalLabel = days => days === 1 ? '/ day' : Number.isInteger(days) && days > 1 ? `/ ${days} days` : 'total';
export const periodMeanLabel = days => days === 1 ? 'mean over 24 h' : Number.isInteger(days) && days > 1 ? `mean over ${days} days` : 'mean';
// Memoized, so a page render for anything else (a fetch in flight) skips the charts.
const UsageChart = memo(function UsageChart({ chart, model, mode, hover, setHover, range }) {
  const { metric, series, layers, scale } = chart, count = model.buckets.length;
  const hovered = hover !== null && hover < count ? hover : null;
  const pct = hovered === null ? null : bucketX(hovered, count) / VIEW_W * 100;
  const move = event => {
    const box = event.currentTarget.getBoundingClientRect();
    if (!(box.width > 0) || !count) return;
    setHover(clamp(Math.round((event.clientX - box.left) / box.width * (count - 1)), 0, count - 1));
  };
  // Everything but the inspection overlay depends only on the chart's data, the drawing mode and the period control, so it is built once per change of those. Inspecting a bucket then hands React the same elements, and it skips the legend, totals, axes, gridlines and paths entirely; only the crosshair, dots and tooltip follow the bucket.
  const parts = useMemo(() => {
    const y = value => VIEW_H - value / scale.max * VIEW_H;
    return {
      head: h('div', { className: 'su-chart-head' }, h('h3', null, metric.title), metric.subtitle ? h('span', { className: 'su-sub' }, metric.subtitle) : null,
      // The space before the period is in the total's own font: inside the smaller label it read narrower than the space after the slash.
      h('span', { className: 'su-total' }, `${metric.format(chart.total)} `, h('span', { className: 'su-total-label' }, metric.mean ? periodMeanLabel(model.days) : periodTotalLabel(model.days)))),
      // The unit (amount per bucket) opens the line under the title and the legend fills it from the right.
      sub: h('div', { className: 'su-chart-sub' }, h('span', { className: 'su-yunit' }, metric.mean ? `${metric.unit}, mean per ${model.unit}` : `${metric.unit} / ${model.unit}`),
      h('div', { className: 'su-legend' }, series.length ? series.map(item => pageTipped(`${item.label}: ${metric.format(item.total)} ${metric.mean ? 'on average' : 'total'} in this period`, h('span', { key: item.key, className: 'su-legend-item', 'data-series': item.key },
        h('span', { className: 'su-swatch', style: { background: model.colors.get(item.key) } }), h('span', { className: 'su-legend-label' }, item.label), h('b', null, metric.format(item.total)))))
        : h('span', { className: 'su-muted' }, 'Nothing in this period'))),
      // No 0 label, as on the Limits charts: the range control sits under it, and the 0 gridline stays.
      yaxis: h('div', { className: 'su-yaxis', 'aria-hidden': true }, scale.ticks.filter(tick => tick > 0).map(tick => h('span', { key: tick, style: { bottom: `${tick / scale.max * 100}%` } }, metric.format(tick)))),
      svg: h('svg', { viewBox: `0 0 ${VIEW_W} ${VIEW_H}`, preserveAspectRatio: 'none', 'aria-hidden': true },
          model.dayLines.map(index => h('line', { key: `d${index}`, className: 'su-day-grid', x1: bucketX(index, count), x2: bucketX(index, count), y1: 0, y2: VIEW_H })),
          scale.ticks.map(tick => h('line', { key: tick, className: 'su-grid', x1: 0, x2: VIEW_W, y1: y(tick), y2: y(tick) })),
          layers.map(layer => {
            const color = model.colors.get(layer.key);
            return h('g', { key: layer.key, 'data-series': layer.key },
              h('path', { className: 'su-area', d: layer.area, style: { fill: color, fillOpacity: mode === 'stacked' ? 0.3 : 0.06 } }),
              h('path', { className: 'su-line', d: layer.line, style: { stroke: color } }));
          })),
      // Every chart has its own x axis and period control, as on the Limits page; the period is one page-wide preference.
      axis: h('div', { className: 'su-axis-row' }, h(AxisRangeControl, { side: 'past', stops: USAGE_RANGE_STOPS, ...range }),
      h('div', { className: 'su-xaxis', 'aria-hidden': true }, model.labelIndexes.map((index, position) => h('span', { key: index, 'data-edge': index === 0 ? 'start' : index === count - 1 ? 'end' : undefined,
        style: { left: `${bucketX(index, count) / VIEW_W * 100}%` } }, model.labels[position]))))
    };
  }, [chart, model, mode, range]);
  return h('section', { className: 'su-chart', 'data-metric': metric.key, 'aria-label': `${metric.title} chart` },
    parts.head, parts.sub,
    h('div', { className: 'su-plot-row' }, parts.yaxis,
      h('div', { className: 'su-plot', tabIndex: 0, 'aria-label': `${metric.title} per ${model.unit}; use arrow keys to inspect buckets`,
        onPointerMove: move, onPointerLeave: () => setHover(null), onBlur: () => setHover(null), onKeyDown: event => plotKeys(event, count, setHover) },
        parts.svg,
        hovered === null ? null : h(Fragment, null,
          h('div', { className: 'su-cross', style: { left: `${pct}%` } }),
          layers.map(layer => h('span', { key: layer.key, className: 'su-dot', style: { left: `${pct}%`, bottom: `${layer.upper[hovered] / scale.max * 100}%`, background: model.colors.get(layer.key) } })),
          h('div', { className: 'su-tip', 'data-side': pct > 60 ? 'left' : 'right', style: pct > 60 ? { right: `calc(${100 - pct}% + 10px)` } : { left: `calc(${pct}% + 10px)` } },
            h('div', { className: 'su-tip-head' }, bucketLabel(model, hovered)),
            series.map(item => h('div', { key: item.key, className: 'su-tip-row' }, h('span', { className: 'su-swatch', style: { background: model.colors.get(item.key) } }), h('span', null, item.label), h('b', null, metric.format(item.values[hovered])))),
            h('div', { className: 'su-tip-row su-tip-total' }, h('span'), h('span', null, 'Total'), h('b', null, metric.format(series.reduce((sum, item) => sum + item.values[hovered], 0)))))))),
    parts.axis);
});
const rateNumber = rate => rate < 10 ? rate.toFixed(1) : String(Math.round(rate));
function resetTime(seconds, now) {
  return formatAt(seconds, seconds - now < 6 * DAY_S ? { weekday: 'short', hour: 'numeric', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
// Overview of every provider on one scrollable page: one controls bar applies the lookback and window to all charts, then one section per provider, logged-out ones last as a compact row, and the shared footnotes once at the bottom. The past and future ranges are set beside each chart's x axis but are page-wide too: a change applies to every chart of the same window group.
function LimitsView({ query, prefs, update, toolbar, redeem, unsettled }) {
  const data = query.data;
  // Countdowns and the Now line follow successful polls rather than a separate timer.
  const now = useMemo(() => Date.now() / 1000, [query.dataUpdatedAt]);
  const providers = useMemo(() => limitsProviderOrder(data?.providers || []), [data]);
  const active = useMemo(() => providers.filter(item => item.auth !== 'logged_out'), [providers]);
  // Each provider's windows are gathered from its accounts and whole history once per data snapshot, then serve both the shared selector and the provider's own fallback on every render.
  const catalogs = useMemo(() => new Map(active.map(provider => [provider, windowCatalog(provider)])), [active]);
  const windows = useMemo(() => sharedWindowCatalog(active, catalogs), [active, catalogs]);
  const selected = chartWindow(windows, prefs.window);
  // Stable per provider id, so a section's toggle callback survives polls.
  const setExpanded = useCallback((id, open) => update(previous => ({ accounts: { ...previous.accounts, [id]: open } })), [update]);
  // Merged into the stored ranges, so a change on one chart never resets another group or side chosen elsewhere.
  const setRange = useCallback((group, side, hours) => update(previous => ({ range: { ...previous.range, [group]: { ...previous.range[group], [side]: hours } } })), [update]);
  // The controls stay put above the scrolling sections, so they remain reachable however far down the page is read.
  // The lookback is edited from each chart's averaging label rather than this bar; it is still one shared preference.
  const setLookback = useCallback(lookback => update({ lookback }), [update]);
  const controls = h('div', { className: 'su-top' }, h('header', { className: 'su-header su-limits-controls' },
    windows.length > 1 ? h(Segmented, { label: 'Window', sizing: 'content', options: windowOptions(windows), value: selected.key, onChange: value => update({ window: value }) }) : null,
    toolbar));
  if (!data) return h(Fragment, null, controls, h('div', { className: 'su-scroll' }, h('div', { className: 'su-body' }, query.isError ? h(QueryProblem, { query, what: 'Limits' }) : h(UsageState, null, 'Loading limits…'))));
  return h(Fragment, null, controls, h('div', { className: 'su-scroll' },
    h('div', { className: 'su-body su-overview' },
      query.isError ? h(QueryProblem, { query, what: 'Latest limits' }) : null,
      providers.length ? null : h(UsageState, null, 'No subscription limits recorded yet.'),
      providers.map(provider => {
        if (provider.auth === 'logged_out') return h(LoggedOutProvider, { key: provider.provider, provider });
        // Each section gets only the preference values it draws, so unfolding one provider's accounts does not re-render every other provider's chart.
        const windowKey = chartWindow(catalogs.get(provider), selected?.key)?.key ?? null, range = windowKey ? prefs.range[rangeGroup(windowKey)] : null;
        return h(ProviderLimits, { key: provider.provider, provider, windowKey, lookback: prefs.lookback, verdictWindow: prefs.window, past: range?.past, future: range?.future, now, expanded: prefs.accounts[provider.provider] === true, setExpanded, setRange, setLookback, redeem, unsettled });
      }),
      h(LimitsFootnotes, { providers: active, sampler: data.sampler, now }))));
}
// Hermes knows the provider but has no usable credential, so there is nothing to sample or project: one muted row instead of a chart.
function LoggedOutProvider({ provider }) {
  return h('section', { className: 'su-provider-limits su-logged-out', 'data-provider': provider.provider, 'data-auth': 'logged_out' },
    h('div', { className: 'su-logged-out-row', role: 'status' }, providerMark(provider.provider),
      h('span', { className: 'su-logged-out-text' }, `${provider.label || provider.provider} · logged out in Hermes — sign in to track limits`),
      provider.auth_reason ? h('span', { className: 'su-muted su-logged-out-reason' }, provider.auth_reason) : null));
}
// Memoized: its props only change with the data, the clock, the preferences it draws, its own fold or the window, so a page render for anything else (the toolbar's fetching state, the preference echo, another provider's fold) skips the charts.
const ProviderLimits = memo(function ProviderLimits({ provider, windowKey, lookback, verdictWindow, past, future, now, expanded, setExpanded, setRange, setLookback, redeem, unsettled }) {
  const name = provider.label || provider.provider;
  // The verdict always looks a week ahead whatever range the chart shows, so it reads the same as the sidebar footer.
  const verdict = useMemo(() => limitsVerdict(provider, { lookback, window: verdictWindow }, now), [provider, lookback, verdictWindow, now]);
  return h('section', { className: 'su-provider-limits', 'data-provider': provider.provider, style: { '--su-color': providerHueColor(provider.provider) } },
    h('h2', { className: 'su-provider-head' }, providerMark(provider.provider), h('span', null, name)),
    windowKey ? h(PooledLimitChart, { provider, windowKey, now, verdict, range: { past, future }, lookback, setLookback, onRange: (side, hours) => setRange(rangeGroup(windowKey), side, hours) })
      : h(UsageState, null, 'No limit windows reported for this provider.'),
    h(AccountsDisclosure, { provider, windowKey, now, open: expanded, onToggle: open => setExpanded(provider.provider, open), redeem, unsettled }));
});
// Per-account rows (plan, priority, banked resets, window bars) are detail under each chart, folded until asked for; the fold is remembered per provider.
// The fold is a card whose whole header row is the toggle and which holds the account cards once open: a bare text toggle was easy to miss under the chart.
function AccountsDisclosure({ provider, windowKey, now, open, onToggle, redeem, unsettled }) {
  const id = `su-accounts-${provider.provider.replace(/[^A-Za-z0-9_-]/g, '_')}`, count = provider.accounts.length;
  // While folded, the account names preview what the card holds; once open, the cards themselves name them.
  const names = open ? '' : provider.accounts.map(account => account.label || account.id).join(' · ');
  return h('div', { className: 'su-accounts-group', 'data-open': open },
    h('button', { type: 'button', className: 'su-disclosure', 'aria-expanded': open, 'aria-controls': open ? id : undefined, 'aria-label': `Accounts (${count})`, onClick: () => onToggle(!open) },
      h('span', { className: 'su-disclosure-chevron', 'aria-hidden': true }, icon('ChevronRight', '›')),
      h('span', { className: 'su-disclosure-label' }, 'Accounts'), h('span', { className: 'su-disclosure-count' }, count),
      names ? pageTipped(names, h('span', { className: 'su-disclosure-names' }, names)) : null),
    open ? h('div', { className: 'su-accounts', id },
      count ? provider.accounts.map(account => h(LimitAccount, { key: account.id, provider: provider.provider, account, selected: windowKey, now, redeem, unsettled }))
        : h(UsageState, null, 'No accounts in this provider pool.')) : null);
}
// Shared notes once under every section: how the samples and projections work, what a unit is, and which capacities are guessed.
function LimitsFootnotes({ providers, sampler, now }) {
  const unknown = providers.flatMap(provider => provider.accounts.filter(account => planUnknown(provider.provider, account.plan)).map(account => `${account.label || account.id} (${planLabel(provider.provider, account.plan) || 'no plan reported'})`));
  return h('div', { className: 'su-footnotes' }, h(SamplerInfo, { sampler, now }),
    unknown.length ? h('p', { className: 'su-footnote su-assumption' }, `* Capacity unknown for ${unknown.join(', ')}: not counted in the pool.`) : null);
}
// Longest lookback on the left: moving left reaches further into the past. The native value is the visual position (0 = 30d), so arrow keys follow the visual direction (Right = shorter); the preference itself stores hours, never the position.
export const lookbackPosition = hours => { const index = LOOKBACK_STOPS.indexOf(hours); return LOOKBACK_STOPS.length - 1 - (index < 0 ? LOOKBACK_STOPS.indexOf(USAGE_DEFAULTS.lookback) : index); };
export const lookbackAtPosition = position => LOOKBACK_STOPS[LOOKBACK_STOPS.length - 1 - clamp(Math.round(Number(position)) || 0, 0, LOOKBACK_STOPS.length - 1)];
function LookbackSlider({ hours, onChange }) {
  const last = LOOKBACK_STOPS.length - 1, position = lookbackPosition(hours);
  // The chosen period sits left of the track: the "Average over …" label above names the period actually averaged, which is shorter when there is less history than chosen, so the label alone made the slider look stuck.
  return h('div', { className: 'su-lookback' },
    h('output', { className: 'su-lookback-value', 'aria-hidden': true }, lookbackLabel(hours)),
    h('input', { type: 'range', className: 'su-range', min: 0, max: last, step: 1, value: position, 'aria-label': 'Averaging period', 'aria-valuetext': lookbackLabel(hours),
      // The track is filled from the thumb to the right end (the averaged period reaching back from now); Chromium has no themeable progress pseudo-element, so the gradient stop is computed from the thumb position.
      style: { '--su-share': position / last },
      onChange: event => onChange(lookbackAtPosition(event.target.value)) }));
}
// The lookback slider pops up under the averaging arrow so the arrow and its label stay visible while they follow the thumb. The popover is anchored at the arrow's Now end, which does not move with the lookback (the label re-centres on every change), and the pencil after the label only toggles it.
// Radix's end alignment puts the content's outer right edge on the anchor; shifting it right by the padding and border puts the track's right end there instead.
const LOOKBACK_POPOVER_PAD_PX = 12, LOOKBACK_POPOVER_BORDER_PX = 1;
function AverageLookback({ toPct, hours, onChange, children }) {
  const [open, setOpen] = useState(false), pencil = useRef(null), escaped = useRef(false);
  // Desktop's soft-fill secondary button, restated in the plugin CSS at a size that fits the label row (icon-xs alone is 24px).
  const edit = pageTipped('Edit averaging period', h(sdk.Button, { ref: pencil, type: 'button', variant: 'secondary', size: 'icon-xs', className: 'su-lookback-edit', 'aria-label': 'Edit averaging period', 'aria-haspopup': 'dialog', 'aria-expanded': open,
    onClick: () => setOpen(value => !value) }, sdk.icons?.Pencil ? h(sdk.icons.Pencil, { size: 12, 'aria-hidden': true }) : h('span', { 'aria-hidden': true }, '✎')));
  return h(sdk.Popover, { open, onOpenChange: setOpen },
    children(edit),
    h(sdk.PopoverTrigger, { asChild: true }, h('span', { className: 'su-lookback-anchor', 'aria-hidden': true, tabIndex: -1, style: { left: `${toPct}%` } })),
    // Portalled outside the page and its sections, so the content sets the slider colour itself (the accent, as in the old controls bar); inline style also beats the SDK's default popover width and padding.
    h(sdk.PopoverContent, { side: 'bottom', align: 'end', sideOffset: 2, alignOffset: -(LOOKBACK_POPOVER_PAD_PX + LOOKBACK_POPOVER_BORDER_PX), className: 'su-lookback-popover', 'aria-label': 'Averaging period',
      style: { '--su-color': 'var(--ui-accent)', width: 'auto', padding: `6px ${LOOKBACK_POPOVER_PAD_PX}px` },
      // The pencil sits outside the content: a press on it must toggle rather than dismiss and immediately reopen.
      onInteractOutside: event => { if (pencil.current?.contains(event.target)) event.preventDefault(); },
      onEscapeKeyDown: () => { escaped.current = true; },
      // The anchor is not focusable, so focus returns to the pencil after Escape; an outside click keeps focus where it landed.
      onCloseAutoFocus: event => { event.preventDefault(); if (escaped.current) pencil.current?.focus(); escaped.current = false; } },
      h(LookbackSlider, { hours, onChange })));
}
// One dimension line under the plot, with arrowheads and end ticks drawn at fixed pixel size. A capped end (`startCap`/`endCap` false) has neither: the line simply runs out at the plot edge.
function MeasureSpan({ fromPct, toPct, startCap = true, endCap = true }) {
  return h('div', { className: 'su-measure-span', 'aria-hidden': true, 'data-start-cap': startCap, style: { left: `${fromPct}%`, width: `${toPct - fromPct}%` } },
    h('span', { className: 'su-measure-line' }),
    startCap ? h(Fragment, null, h('span', { className: 'su-measure-tick', 'data-end': 'start' }), h('svg', { className: 'su-arrow', 'data-end': 'start', viewBox: '0 0 6 8' }, h('path', { d: 'M6,0.5 L0,4 L6,7.5 Z' }))) : null,
    endCap ? h(Fragment, null, h('span', { className: 'su-measure-tick', 'data-end': 'end' }), h('svg', { className: 'su-arrow', 'data-end': 'end', viewBox: '0 0 6 8' }, h('path', { d: 'M0,0.5 L6,4 L0,7.5 Z' }))) : null);
}
// Text labels are centered on their span but clamped to their side of Now (with a gap), so the averaging label left of Now and the time-to-empty label right of it can never overlap or leave the plot. Clamping needs the rendered text width, so it runs as a layout effect; before that (and in DOM-less tests) the label is simply centered.
const MEASURE_GAP_PX = 12;
// A span shorter than its two arrowheads draws them outside, pointing in (the usual dimensioning convention for tight spans).
const TIGHT_SPAN_PX = 16;
function placeMeasureLabels(row) {
  const width = row.getBoundingClientRect().width;
  if (!(width > 0)) return;
  // Every measurement is read before the writes that depend on it, so the browser lays out once per phase rather than once per element.
  setTight([...row.querySelectorAll('.su-measure-span')], box => box.width);
  const labels = [...row.querySelectorAll('.su-measure-label')].map(label => {
    // An end-aligned label (the averaging one, whose edit button ends on the arrow's Now end) sits flush against Now instead of keeping the gap; the label on the other side still keeps its own.
    const end = label.dataset.align === 'end';
    const low = Number(label.dataset.low) / 100 * width + (label.dataset.side === 'right' ? MEASURE_GAP_PX : 0);
    const high = Number(label.dataset.high) / 100 * width - (label.dataset.side === 'left' && !end ? MEASURE_GAP_PX : 0);
    label.style.maxWidth = `${Math.max(0, high - low)}px`;
    return { label, end, low, high, center: Number(label.dataset.center) / 100 * width };
  });
  for (const item of labels) item.own = item.label.getBoundingClientRect().width;
  for (const { label, end, low, high, center, own } of labels) {
    label.style.left = `${end ? Math.max(low, high - own) : clamp(center - own / 2, low, Math.max(low, high - own))}px`;
    label.style.transform = 'none';
  }
}
// A span or mark too small for its caps or text is flagged tight; all sizes are read before any flag is written.
function setTight(nodes, size) {
  const tight = nodes.map(node => size(node.getBoundingClientRect()) < TIGHT_SPAN_PX);
  nodes.forEach((node, index) => { node.dataset.tight = String(tight[index]); });
}
function MeasureRow({ nowPct, average, empty, lookback, setLookback }) {
  const row = useRef(null);
  useLayoutEffect(() => {
    const node = row.current;
    if (!node) return undefined;
    placeMeasureLabels(node);
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(() => placeMeasureLabels(node));
    observer.observe(node);
    return () => observer.disconnect();
  }, [nowPct, average?.fromPct, average?.text, empty?.toPct, empty?.text]);
  // The label box is what gets positioned and clamped; only its text ellipsizes, so a trailing control stays whole.
  const label = (item, side, low, high, control = null) => h('span', { className: 'su-measure-label', 'data-side': side, 'data-low': low, 'data-high': high, 'data-center': (item.fromPct + item.toPct) / 2, 'data-align': control ? 'end' : undefined, style: { left: `${(item.fromPct + item.toPct) / 2}%` } },
    // The title restores the full text when a narrow plot ellipsizes it.
    pageTipped(item.title || item.text, h('span', { className: 'su-measure-text' }, item.text)), control);
  const averaged = edit => h('div', { className: 'su-measure', 'data-kind': 'average', 'data-seconds': Math.round(average.seconds), role: 'note', 'aria-label': average.title || average.text },
    h(MeasureSpan, { fromPct: average.fromPct, toPct: average.toPct, startCap: !average.clipped }), label(average, 'left', 0, nowPct, edit));
  return h('div', { className: 'su-measures', ref: row },
    !average ? null : setLookback ? h(AverageLookback, { toPct: average.toPct, hours: lookback, onChange: setLookback }, averaged) : averaged(null),
    empty ? h('div', { className: 'su-measure', 'data-kind': 'empty', role: 'note', 'aria-label': empty.text },
      h(MeasureSpan, { fromPct: empty.fromPct, toPct: empty.toPct }), label(empty, 'right', nowPct, 100)) : null);
}
const rateShort = rate => rate === null ? 'no drain data' : `~${rateNumber(rate)} units / h`;
// Verdict glyphs, shared by the Limits page and the sidebar footer: an arrow hitting the floor for a pool that runs dry within the week, Tabler clock-x for quota that expires unused, and a muted Tabler alert-triangle when the verdict cannot be computed (no drain data or only stale readings), so a missing glyph always means on track.
const VERDICT_ICONS = { short: ['ArrowBarToDownTouching', '⤓'], waste: ['ClockX', '⌛'], unknown: ['AlertTriangle', '⚠'] };
// The glyph carries the severity colour (muted, yellow, orange or red); the verdict text stays neutral.
const verdictIcon = verdict => Object.hasOwn(VERDICT_ICONS, verdict?.status) ? h('span', { className: 'su-verdict-icon', 'aria-hidden': true, 'data-verdict-icon': verdict.status, 'data-severity': verdict.severity ?? undefined }, icon(...VERDICT_ICONS[verdict.status])) : null;
function VerdictLine({ verdict, now, windowKey }) {
  // The verdict always judges the weekly pool; over another window's chart it says so.
  const prefix = verdict.window && verdict.window !== windowKey ? 'Weekly: ' : '';
  return h('p', { className: 'su-verdict', 'data-status': verdict.status, 'data-severity': verdict.severity ?? undefined, 'data-window': verdict.window ?? undefined, role: 'status' }, verdictIcon(verdict), h('span', null, prefix + verdictText(verdict, now)));
}
// Tooltips over chart marks list one fact per line; without the SDK tooltip the same lines become a native title.
const tipLabel = lines => h('span', { style: { display: 'block', textAlign: 'left' } }, lines.map((line, index) => h('span', { key: index, style: { display: 'block' } }, line)));
const withTip = (lines, node) => typeof sdk.Tip === 'function' ? h(sdk.Tip, { label: tipLabel(lines), side: 'top' }, node) : node;
const accountName = item => `${item.label}${item.plan_label ? ` · ${item.plan_label}` : ''}`;
export const resetMarkLines = (item, now) => [accountName(item), `Resets ${resetTime(item.t, now)}`, `+${unitsText(item.gain)} units restored`, ...(item.lost >= 0.05 ? [`${unitsText(item.lost)} units lost at this reset`] : [])];
const pastResetLines = (item, now) => [accountName(item), `Reset ${resetTime(item.reset_at, now)}`, `+${unitsText(item.gain)} units restored`];
export const bankedFlagLines = (flag, now) => flag.credits.map(credit => `${credit.label} · banked reset expires ${resetTime(credit.t, now)}`);
// Labels next to chart marks go right of their mark, or left when that collides or leaves the plot; one that fits nowhere is hidden while its mark and tooltip stay. Dots and flags are obstacles too, so no label covers another account's marker.
const MARK_LABEL_GAP_PX = 4;
const boxesOverlap = (box, other, gap) => !(box.right + gap <= other.left || box.left >= other.right + gap || box.bottom <= other.top || box.top >= other.bottom);
// Flags whose icons would overlap go on rows above each other, each keeping its pole on its own expiry; rows depend on pixel width, so this runs with the label placement on every resize.
const FLAG_ROW_GAP_PX = 2;
function placeFlagRows(layer) {
  const flags = [...layer.querySelectorAll('.su-flag')].sort((a, b) => Number(a.dataset.t) - Number(b.dataset.t));
  // A row only lifts a flag, so every flag is measured on the base row in one layout before rows are assigned.
  for (const flag of flags) flag.style.setProperty('--su-flag-row', '0');
  const boxes = flags.map(flag => flag.getBoundingClientRect()), rows = [];
  flags.forEach((flag, index) => {
    const box = boxes[index];
    let row = rows.findIndex(right => right + FLAG_ROW_GAP_PX <= box.left);
    if (row < 0) { row = rows.length; rows.push(0); }
    rows[row] = box.right;
    flag.style.setProperty('--su-flag-row', String(row));
    flag.dataset.row = String(row);
  });
}
function placeMarkLabels(layer) {
  const bounds = layer.getBoundingClientRect();
  if (!(bounds.width > 0)) return;
  placeFlagRows(layer);
  setTight([...layer.querySelectorAll('.su-waste')], box => box.height);
  const obstacles = [...layer.querySelectorAll('.su-reset-dot, .su-flag')].map(node => node.getBoundingClientRect()), placed = [];
  // Waste labels are placed first: what expires matters more than what a reset restores, so it keeps the better spot.
  const labels = [...layer.querySelectorAll('.su-waste-text'), ...layer.querySelectorAll('.su-reset-text')];
  // Labels are positioned absolutely, so one label's side never moves another: every label is measured on its right, then every label on its left, two layouts in all rather than two per label.
  for (const label of labels) { label.dataset.hidden = 'false'; label.dataset.side = 'right'; }
  const rights = labels.map(label => label.getBoundingClientRect());
  for (const label of labels) label.dataset.side = 'left';
  const lefts = labels.map(label => label.getBoundingClientRect());
  // The same greedy choice as one label at a time: right first, then left, against the labels placed before it.
  const sides = labels.map((label, index) => {
    for (const [side, box] of [['right', rights[index]], ['left', lefts[index]]]) {
      const inside = box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5;
      if (inside && placed.every(other => !boxesOverlap(box, other, MARK_LABEL_GAP_PX)) && obstacles.every(other => !boxesOverlap(box, other, 0))) { placed.push(box); return side; }
    }
    return null;
  });
  labels.forEach((label, index) => { label.dataset.side = sides[index] ?? 'right'; label.dataset.hidden = String(sides[index] === null); });
}
// Mark the level each account restores with a disc; only the curve connects resets. Past step-ups are quieter: a hollow dot, no label. The label reads ⟳weight +gain: the account's full plan units it returns to, then what that adds to the pool.
export const resetMarkText = item => `⟳${unitsText(item.weight)} +${unitsText(item.gain)}`;
function ResetMark({ item, kind, yPct, lines }) {
  const dot = h('span', { className: 'su-reset-dot', role: 'img', 'aria-label': lines.join('. '), title: typeof sdk.Tip === 'function' ? undefined : lines.join('\n') });
  return h('span', { className: 'su-reset-mark', 'data-kind': kind, 'data-account': item.id, 'data-base': item.base, 'data-top': item.top, 'data-weight': item.weight, 'data-gain': item.gain, style: { bottom: `${yPct(item.top)}%` } },
    withTip(lines, dot),
    kind === 'projected' ? h('span', { className: 'su-reset-text', 'data-side': 'right', 'aria-hidden': true }, resetMarkText(item)) : null);
}
// Banked reset credits expiring at one time: a flag above the plot with its pole on the expiry, and ×N when several expire together.
function BankedFlag({ flag, xPct, now }) {
  const lines = bankedFlagLines(flag, now), count = flag.credits.length;
  return withTip(lines, h('span', { className: 'su-flag', role: 'img', 'aria-label': lines.join('. '), title: typeof sdk.Tip === 'function' ? undefined : lines.join('\n'), 'data-t': Math.round(flag.t), 'data-account': flag.credits.map(item => item.account).join(), 'data-count': count, style: { left: `${xPct(flag.t)}%` } },
    icon('Flag', '⚑'), count > 1 ? h('span', { className: 'su-flag-count', 'aria-hidden': true }, `×${count}`) : null));
}
// Everything drawn at a time x over the plot, as HTML so dots, arrowheads and labels keep their pixel size over the stretched SVG: waste measurements (vertical dimension lines from the level before a reset down by the units that expire, in the Now line's neutral colour), reset markers and banked-credit flags.
function ChartMarks({ waste, resets, past, flags, xPct, start, end, cap, now }) {
  const layer = useRef(null);
  // Placement depends on where the marks sit and on their label texts (a reset's weight and gain, a waste's loss): the displayed range moves marks without changing them, so it is a dependency of its own (the x mapping callback is new on every render and would place them each time).
  const signature = JSON.stringify([waste.map(mark => [mark.t, mark.before, mark.lost]), [...past, ...resets].map(group => [group.t, group.accounts.map(item => [item.id, item.base, item.gain, item.weight])]), flags.map(flag => [flag.t, flag.credits.map(item => item.account).join()]), cap]);
  useLayoutEffect(() => {
    const node = layer.current;
    if (!node) return undefined;
    placeMarkLabels(node);
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(() => placeMarkLabels(node));
    observer.observe(node);
    return () => observer.disconnect();
  }, [signature, start, end]);
  if (!waste.length && !resets.length && !past.length && !flags.length) return null;
  const yPct = value => clamp(value / cap * 100, 0, 100);
  const group = (kind, item, lines) => h('div', { key: `${kind}${item.t}`, className: 'su-reset', 'data-kind': kind, 'data-t': Math.round(item.t), style: { left: `${xPct(item.t)}%` } },
    item.accounts.map(account => h(ResetMark, { key: account.id, item: account, kind, yPct, lines: lines(account, now) })));
  return h('div', { className: 'su-marks', ref: layer },
    past.map(item => group('past', item, pastResetLines)),
    resets.map(item => group('projected', item, resetMarkLines)),
    waste.map(mark => {
      const when = resetTime(mark.t, now);
      const title = mark.accounts.map(item => `${accountName(item)} · ${unitsText(item.lost)} units unused at reset ${when}`).join('\n');
      return pageTipped(title, h('div', { key: mark.t, className: 'su-waste', role: 'img', 'aria-label': title, 'data-t': Math.round(mark.t), 'data-before': mark.before, 'data-lost': mark.lost,
        style: { left: `${xPct(mark.t)}%`, top: `${(1 - mark.before / cap) * 100}%`, height: `${mark.lost / cap * 100}%` } },
        h('span', { className: 'su-waste-line' }),
        h('span', { className: 'su-waste-tick', 'data-end': 'top' }), h('span', { className: 'su-waste-tick', 'data-end': 'bottom' }),
        h('svg', { className: 'su-waste-arrow', 'data-end': 'top', viewBox: '0 0 8 6', 'aria-hidden': true }, h('path', { d: 'M0.5,6 L4,0 L7.5,6 Z' })),
        h('svg', { className: 'su-waste-arrow', 'data-end': 'bottom', viewBox: '0 0 8 6', 'aria-hidden': true }, h('path', { d: 'M0.5,0 L4,6 L7.5,0 Z' })),
        h('span', { className: 'su-waste-text', 'data-side': 'right', 'aria-hidden': true }, `${unitsText(mark.lost)} lost`)));
    }),
    flags.map(flag => h(BankedFlag, { key: Math.floor(flag.t / 60), flag, xPct, now })));
}
// One end of the x axis: an arrow button either side of a dashed crease, together reading as an unfold glyph. Each arrow moves that end of the axis its own way, so on the past side ← reaches further back and on the future side → projects further ahead; the arrow past the last stop is disabled.
function AxisRangeControl({ side, hours, stops, onChange }) {
  const index = Math.max(0, stops.indexOf(hours)), past = side === 'past';
  const step = delta => stops[index + delta] ?? null;
  const label = target => target === null ? null : past ? `Show ${lookbackLabel(target)} before Now` : `Project ${lookbackLabel(target)} ahead`;
  const arrow = (direction, delta, fallback) => {
    const target = step(delta), text = label(target) || fallback;
    return pageTipped(text, h('button', { type: 'button', className: 'su-axis-step', 'data-direction': direction, 'aria-label': text, disabled: target === null, onClick: () => { if (target !== null) onChange(target); } }, icon(direction === 'left' ? 'UnfoldLeft' : 'UnfoldRight', direction === 'left' ? '←' : '→')));
  };
  return h('div', { className: 'su-axis-range', 'data-side': side, 'data-hours': hours, role: 'group', 'aria-label': past ? `Past shown: ${lookbackLabel(hours)}` : `Projection: ${lookbackLabel(hours)}` },
    past ? arrow('left', 1, 'Longest past shown') : arrow('left', -1, 'Shortest projection shown'),
    h('span', { className: 'su-axis-crease', 'aria-hidden': true }, icon('UnfoldCrease', '┆')),
    past ? arrow('right', -1, 'Shortest past shown') : arrow('right', 1, 'Longest projection shown'));
}
// A range change glides instead of jumping: one animation-frame loop moves the visible time window from the old range to the new one. The SVG follows through its viewBox, because a CSS scale would thicken its non-scaling strokes (measured: a 2px vertical line drew 6px at scale 3), and every HTML mark, the Now line and the axis labels slide with `translate`, which costs no layout. The measurement row's arrows and labels follow the same mapping. Each frame only sets one attribute and a few dozen translates; nothing re-renders.
const RANGE_MOTION_MS = 220;
const easeOutCubic = progress => 1 - (1 - progress) ** 3;
// `drawn` is the time range React drew the chart for: the new range when it grows (drawn on the click), or the wider range still on screen when it shrinks, so the glide zooms in on real content; `onEnd` then asks React to draw the new range, and the next layout effect cancels the glide, which settles it.
function glideRange(grid, from, to, drawn, onEnd) {
  const frame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
  const plot = grid.querySelector('.su-plot'), svg = plot?.querySelector(':scope > svg'), span = drawn.end - drawn.start;
  if (!svg || typeof frame !== 'function' || !(span > 0) || !(from.end > from.start) || !(to.end > to.start)) return null;
  const width = plot.getBoundingClientRect().width;
  // Every glider is positioned by a left percentage of the plot width, so its time follows from it.
  const gliders = [...grid.querySelectorAll('.su-plot > .su-now, .su-plot > .su-empty-dot, .su-marks > *, .su-xaxis > span, .su-measures > .su-lookback-anchor')]
    .map(node => ({ node, share: parseFloat(node.style.left) / 100 })).filter(item => Number.isFinite(item.share));
  // Screen share of the plot where a share of the drawn range lands in the window being shown.
  const at = (share, start, end) => (drawn.start + share * span - start) / (end - start);
  // The measurement row glides too: each span's ends follow the time mapping, which also changes its width, so span boxes are set per frame (a handful of small boxes); each label keeps placeMeasureLabels' rule, centred on its span and clamped to its side of Now, with its full text width measured once. Bounds at 0 or 100% are the plot's edges, not times.
  const row = grid.querySelector('.su-measures');
  const spans = row ? [...row.querySelectorAll('.su-measure-span')].map(node => ({ node, left: node.style.left, size: node.style.width, tight: node.dataset.tight, from: parseFloat(node.style.left) / 100, to: (parseFloat(node.style.left) + parseFloat(node.style.width)) / 100 })) : [];
  // The label wrapper is what placeMeasureLabels positions (its text ellipsizes inside, a trailing edit button stays whole); its unclamped width is the text's full width plus the rest of the wrapper.
  const labels = row ? [...row.querySelectorAll('.su-measure-label')].map(node => {
    const text = node.querySelector('.su-measure-text'), box = node.getBoundingClientRect().width;
    return { node, side: node.dataset.side, end: node.dataset.align === 'end', low: Number(node.dataset.low) / 100, high: Number(node.dataset.high) / 100, center: Number(node.dataset.center) / 100, full: box + (text ? Math.max(0, text.scrollWidth - text.clientWidth) : 0) };
  }) : [];
  // Should the window ever show past the drawn range's ends, the horizontal gridlines, which hold no data, still stretch over it.
  const gridlines = [...svg.querySelectorAll(':scope > line.su-grid')];
  let shown = { ...from }, handle = 0, started = null, done = false;
  const show = (start, end) => {
    shown = { start, end };
    const left = (start - drawn.start) / span * VIEW_W, visible = (end - start) / span * VIEW_W;
    svg.setAttribute('viewBox', `${left.toFixed(3)} 0 ${visible.toFixed(3)} ${VIEW_H}`);
    for (const line of gridlines) { line.setAttribute('x1', Math.min(0, left).toFixed(3)); line.setAttribute('x2', Math.max(VIEW_W, left + visible).toFixed(3)); }
    for (const { node, share } of gliders) node.style.translate = `${(at(share, start, end) - share) * width}px 0`;
    for (const item of spans) {
      const a = at(item.from, start, end), b = at(item.to, start, end);
      item.node.style.left = `${a * 100}%`; item.node.style.width = `${(b - a) * 100}%`; item.node.dataset.tight = String((b - a) * width < TIGHT_SPAN_PX);
    }
    const bound = share => clamp(share <= 0 || share >= 1 ? share : at(share, start, end), 0, 1) * width;
    for (const item of labels) {
      const low = bound(item.low) + (item.side === 'right' ? MEASURE_GAP_PX : 0), high = bound(item.high) - (item.side === 'left' && !item.end ? MEASURE_GAP_PX : 0);
      const room = Math.max(0, high - low), own = Math.min(item.full, room), center = at(item.center, start, end) * width;
      item.node.style.maxWidth = `${room}px`; item.node.style.left = `${item.end ? Math.max(low, high - own) : clamp(center - own / 2, low, Math.max(low, high - own))}px`;
    }
  };
  // Runs once, after React has drawn the new range when it was not drawn yet. The measurement row remounts whenever the drawn range changes, so a span still in the page has the props it had when captured and gets them back (React only writes styles whose props change); both label layers are then placed again for the final geometry.
  const settle = () => {
    if (done) return;
    done = true; handle = 0; shown = { ...to };
    svg.setAttribute('viewBox', `0 0 ${VIEW_W} ${VIEW_H}`);
    for (const line of gridlines) { line.setAttribute('x1', '0'); line.setAttribute('x2', String(VIEW_W)); }
    for (const { node } of gliders) node.style.translate = '';
    for (const item of spans) if (item.node.isConnected) { item.node.style.left = item.left; item.node.style.width = item.size; }
    if (row?.isConnected) placeMeasureLabels(row);
    const marks = grid.querySelector('.su-marks'); if (marks) placeMarkLabels(marks);
    delete grid.dataset.gliding;
  };
  const step = time => {
    started ??= time;
    const progress = Math.min(1, (time - started) / RANGE_MOTION_MS);
    // At the end the window is exactly the new range: settle now if it is what React drew, else hold this frame until React draws it.
    if (progress >= 1) { if (onEnd) { show(to.start, to.end); handle = 0; onEnd(); } else settle(); return; }
    const eased = easeOutCubic(progress);
    show(from.start + (to.start - from.start) * eased, from.end + (to.end - from.end) * eased);
    handle = frame(step);
  };
  // Content entering from beyond the old range is clipped to the plot; marks above it (flags, the Now label) stay visible.
  grid.dataset.gliding = 'true';
  show(from.start, from.end);
  handle = frame(step);
  return { shown: () => shown, cancel: () => { if (handle) cancelFrame?.(handle); settle(); } };
}
// Hover lookups binary-search the chart's points, which are already in time order, instead of scanning them on every pointer move.
// A step series' value at t: the last point at or before t, null before the first.
function stepValueAt(points, t) {
  let low = 0, high = points.length;
  while (low < high) { const mid = (low + high) >> 1; if (points[mid].t > t) high = mid; else low = mid + 1; }
  return low ? points[low - 1].value : null;
}
// A piecewise-linear series' value at t, null outside it. The segment is the first one ending at or after t, as a forward scan finds it: at a reset's repeated time that is the segment arriving at the reset, before its step up.
function linearValueAt(points, t) {
  let low = 1, high = points.length;
  while (low < high) { const mid = (low + high) >> 1; if (points[mid].t < t) low = mid + 1; else high = mid; }
  if (low >= points.length || !(t >= points[low - 1].t)) return null;
  const a = points[low - 1], b = points[low];
  return b.t === a.t ? b.value : a.value + (b.value - a.value) * (t - a.t) / (b.t - a.t);
}
// The pooled chart's plot holds the inspection state, so a pointer move or arrow key redraws only the crosshair and its tooltip; the chart drawn inside it comes in as children that keep their identity until the chart itself changes.
function LimitPlot({ start, end, now, nowPct, cap, pastAt, projectedAt, children }) {
  const [hover, setHover] = useState(null);
  const hoverT = hover === null ? null : start + hover * (end - start);
  const hoverValue = hoverT === null ? null : hoverT <= now ? pastAt(hoverT) : projectedAt(hoverT);
  // Over a mark its own tooltip speaks, so the crosshair and its inline tooltip step aside.
  const move = event => {
    if (event.target?.closest?.('.su-reset-dot, .su-flag, .su-waste')) { setHover(null); return; }
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width > 0) setHover(clamp((event.clientX - box.left) / box.width, 0, 1));
  };
  return h('div', { className: 'su-plot su-plot-tall', tabIndex: 0, 'aria-label': 'Pooled remaining quota in units over time; use arrow keys to inspect', 'data-start': Math.round(start), 'data-end': Math.round(end), 'data-cap': cap,
    onPointerMove: move, onPointerLeave: () => setHover(null), onBlur: () => setHover(null),
    onKeyDown: event => { const step = { ArrowLeft: -0.02, ArrowRight: 0.02 }[event.key]; if (step) { event.preventDefault(); setHover(clamp((hover ?? nowPct / 100) + step, 0, 1)); } if (event.key === 'Escape') setHover(null); } },
    ...children,
    hoverValue === null ? null : h(Fragment, null,
      h('div', { className: 'su-cross', style: { left: `${hover * 100}%` } }),
      h('div', { className: 'su-tip su-tip-inline', style: hover > 0.6 ? { right: `calc(${100 - hover * 100}% + 10px)` } : { left: `calc(${hover * 100}% + 10px)` } },
        `${formatAt(hoverT, { weekday: 'short', hour: 'numeric', minute: '2-digit' })} · ${unitsText(hoverValue)} units left${hoverT > now ? ' (projected)' : ''}`)));
}
// "Business: 20, Pro 100: 100": what each account adds to the pool's capacity, an asterisk marking a guessed one.
function PooledLimitChart({ provider, windowKey, now, verdict, range, lookback, setLookback, onRange }) {
  const lookbackS = lookback * HOUR_S, providerId = provider.provider, stops = LIMITS_RANGE_STOPS[rangeGroup(windowKey)];
  const target = { past: range.past * HOUR_S, future: range.future * HOUR_S }, targetKey = `${windowKey}|${range.past}|${range.future}`;
  const grid = useRef(null), glide = useRef({ last: null, run: null });
  // What the chart is drawn for, in seconds before and after Now. A grown range is drawn on the click. A shrunk one keeps the wider range on screen drawn while the glide zooms in, and is drawn once at its end. The change is derived while rendering (React's adjust-state-during-render pattern), so the click still renders once.
  const [drawn, setDrawn] = useState(() => ({ key: targetKey, windowKey, ...target }));
  let view = drawn;
  if (drawn.key !== targetKey) {
    const shown = glide.current.run?.shown(), canGlide = drawn.windowKey === windowKey && typeof globalThis.requestAnimationFrame === 'function' && !reducedMotion();
    const visible = shown ? { past: now - shown.start, future: shown.end - now } : drawn;
    view = { key: targetKey, windowKey, past: canGlide ? Math.max(target.past, visible.past) : target.past, future: canGlide ? Math.max(target.future, visible.future) : target.future };
    setDrawn(view);
  }
  const held = view.past !== target.past || view.future !== target.future;
  const horizonS = view.future;
  const samples = useMemo(() => limitSamples(provider.accounts, provider.history, windowKey, providerId), [provider, windowKey, providerId]);
  const past = useMemo(() => pooledHistory(samples), [samples]);
  const projection = useMemo(() => projectPool(provider.accounts, provider.history, windowKey, now, horizonS, { lookbackS, provider: providerId, samples }), [provider, windowKey, now, horizonS, lookbackS, providerId, samples]);
  const start = now - view.past, end = now + view.future, targetStart = now - target.past, targetEnd = now + target.future;
  // Only a past or future change of the same window glides; a poll moving Now, a window switch or reduced motion redraw at once. An interrupted glide restarts from the window it was showing.
  useLayoutEffect(() => {
    const record = glide.current, last = record.last, running = record.run, node = grid.current;
    const from = running ? running.shown() : last && { start: last.start, end: last.end };
    if (running) { running.cancel(); record.run = null; }
    record.last = { start: targetStart, end: targetEnd, windowKey, key: targetKey };
    if (node && last && last.windowKey === windowKey && last.key !== targetKey && !reducedMotion()) {
      const key = targetKey, final = { key, windowKey, ...target };
      record.run = glideRange(node, from, { start: targetStart, end: targetEnd }, { start, end }, held ? () => setDrawn(current => current.key === key ? final : current) : null);
    }
    // A wider drawing with no glide left to show it (a poll or a cancelled glide) gives way to the range at once.
    if (!record.run && held) setDrawn({ key: targetKey, windowKey, ...target });
  }, [start, end, targetStart, targetEnd, windowKey, targetKey]);
  useEffect(() => () => glide.current.run?.cancel(), []);
  const waste = useMemo(() => wasteMarks(projection).filter(mark => mark.t > now && mark.t < end), [projection, now, end]);
  const resets = useMemo(() => resetMarkers(projection, now, end), [projection, now, end]);
  const pastResets = useMemo(() => pastResetMarkers(provider.accounts, samples, start, now, providerId, past), [provider, samples, start, now, providerId, past]);
  const flags = useMemo(() => bankedFlags(provider.accounts, now, end), [provider, now, end]);
  // The axis tops out at the pool's capacity in units (or above it if an older reading held more, e.g. before a plan change).
  const cap = Math.max(projection.capacity || BASE_PLAN_UNITS, ...past.map(point => point.value));
  const ticks = unitTicks(cap);
  const axis = useMemo(() => { const midnights = localMidnights(start, end), times = timeAxisTicks(start, end, undefined, 10, midnights); return { ...times, labels: axisLabels(times.times, undefined, times.resolution), midnights }; }, [start, end]);
  const x = t => (t - start) / (end - start) * VIEW_W, y = value => VIEW_H - value / cap * VIEW_H;
  const pastAt = t => stepValueAt(past, t);
  const projectedAt = t => linearValueAt(projection.points, t);
  // The past is a step series (each reading holds until the next) from the axis start, or the first reading after it, to Now.
  const initial = pastAt(start), inside = past.filter(point => point.t > start && point.t <= now);
  const sequence = initial !== null ? [{ t: start, value: initial }, ...inside] : inside;
  let pastLine = null, pastArea = null;
  if (sequence.length) {
    pastLine = `M${x(sequence[0].t).toFixed(2)},${y(sequence[0].value).toFixed(2)}` + sequence.slice(1).map(point => ` H${x(point.t).toFixed(2)} V${y(point.value).toFixed(2)}`).join('') + ` H${x(now).toFixed(2)}`;
    pastArea = `${pastLine} V${VIEW_H} H${x(sequence[0].t).toFixed(2)} Z`;
  }
  const projectedLine = projection.points.map((point, index) => `${index ? 'L' : 'M'}${x(point.t).toFixed(2)},${y(point.value).toFixed(2)}`).join(' ');
  const projectedArea = `${projectedLine} V${VIEW_H} H${x(now).toFixed(2)} Z`;
  const nowPct = x(now) / VIEW_W * 100;
  // A pool with no readings is unknown rather than empty, so only a measured pool gets a time to empty.
  const emptyAt = projection.capacity > 0 ? firstEmpty(projection.points) : null;
  const emptyPct = emptyAt === null ? null : x(emptyAt) / VIEW_W * 100;
  const emptyText = emptyAt === null ? null : emptyAt - now < 60 ? 'Empty now' : `Empty in ${formatDurationShort(emptyAt - now)} · ${resetTime(emptyAt, now)}`;
  const emptyMeasured = emptyPct !== null && emptyPct - nowPct > 0.05;
  // The averaged period spans the time the rate is actually based on: the requested lookback, or only the covered time when the history holds less (the arrow must not claim 7d for a rate measured over 16 minutes). When it reaches back past the plot it is cut at the plot edge without a left arrowhead, since its true start is not on the chart.
  const averageS = projection.partial ? projection.coveredS : lookbackS;
  const averageClipped = now - averageS < start, averagePct = averageClipped ? 0 : x(now - averageS) / VIEW_W * 100;
  const averageText = `Average over ${projection.partial ? coverageText(averageS) : lookbackLabel(lookback)} · ${rateShort(projection.rate)}`;
  const average = nowPct - averagePct > 0.05 ? { fromPct: averagePct, toPct: nowPct, clipped: averageClipped, text: averageText, seconds: averageS,
    title: projection.partial ? `${averageText} (all the data in the last ${lookbackLabel(lookback)})` : averageText } : null;
  // The averaged drain drawn backwards: from the units left at Now, rising at the average rate over the averaged period, so the slope the label quotes can be read against the past curve. Cut at the plot edge and at the axis bounds.
  let trendLine = null;
  if (average && projection.capacity > 0 && Number.isFinite(projection.rate)) {
    const perS = projection.rate / HOUR_S, valueAt = t => projection.current + perS * (now - t);
    let from = Math.max(start, now - averageS);
    const bound = perS > 0 ? cap : perS < 0 ? 0 : null;
    if (bound !== null && (valueAt(from) - bound) * Math.sign(perS) > 0) from = now - (bound - projection.current) / perS;
    if (from < now) trendLine = `M${x(from).toFixed(2)},${y(valueAt(from)).toFixed(2)} L${x(now).toFixed(2)},${y(projection.current).toFixed(2)}`;
  }
  // Reset times now show as markers in the chart; the notes keep only what the chart cannot show.
  const notes = [
    projection.nextReset ? null : h('span', { key: 'none' }, 'No reset time reported'),
    emptyText && !emptyMeasured ? h('span', { key: 'empty', className: 'su-empty-note' }, emptyText) : null,
    projection.unknownAccounts.length ? h('span', { key: 'unknown' }, `${projection.unknownAccounts.length} account${projection.unknownAccounts.length === 1 ? '' : 's'} without a reading left out of the pool`) : null].filter(Boolean);
  return h('div', { className: 'su-chart su-pooled', 'data-window': windowKey, 'data-past': range.past, 'data-future': range.future, 'data-capacity': projection.capacity, role: 'group', 'aria-label': `${provider.label || providerId} pooled remaining quota` },
    h('div', { className: 'su-headline' },
      // Without any account reading, or with only accounts whose plan capacity is unknown, the pool is unknown, not empty.
      h('span', { className: 'su-pool' }, projection.capacity ? unitsText(projection.current) : '—'),
      pageTipped(PLAN_UNITS_NOTE, h('span', { className: 'su-capacity' }, projection.capacity ? `/ ${unitsText(projection.capacity)} units` : projection.members.length ? 'capacity unknown' : 'no account readings yet'))),
    verdict ? h(VerdictLine, { verdict, now, windowKey }) : null,
    h('div', { className: 'su-limits-grid', ref: grid },
      // No unit caption (the headline already says units) and no 0 label, which would sit on the past range control under it; the 0 gridline stays.
      h('div', { className: 'su-yaxis su-yaxis-tall', 'aria-hidden': true }, ticks.filter(tick => tick > 0).map(tick => h('span', { key: tick, style: { bottom: `${tick / cap * 100}%` } }, unitsText(tick)))),
      h(LimitPlot, { start, end, now, nowPct, cap, pastAt, projectedAt },
        h('svg', { viewBox: `0 0 ${VIEW_W} ${VIEW_H}`, preserveAspectRatio: 'none', 'aria-hidden': true },
          axis.midnights.map(t => h('line', { key: `d${t}`, className: 'su-day-grid', x1: x(t), x2: x(t), y1: 0, y2: VIEW_H })),
          ticks.map(tick => h('line', { key: tick, className: 'su-grid', x1: 0, x2: VIEW_W, y1: y(tick), y2: y(tick) })),
          pastArea ? h('path', { className: 'su-area su-past', d: pastArea }) : null,
          pastLine ? h('path', { className: 'su-line su-past', d: pastLine }) : null,
          trendLine ? h('path', { className: 'su-trend', d: trendLine }) : null,
          h('path', { className: 'su-area su-projected', d: projectedArea }),
          h('path', { className: 'su-line su-projected', d: projectedLine })),
        h('div', { className: 'su-now', style: { left: `${nowPct}%` } }, h('span', null, 'Now')),
        h(ChartMarks, { waste, resets, past: pastResets, flags, xPct: t => x(t) / VIEW_W * 100, start, end, cap, now }),
        emptyPct === null ? null : pageTipped(emptyText, h('span', { className: 'su-empty-dot', style: { left: `${emptyPct}%` } }))),
      h(AxisRangeControl, { side: 'past', hours: range.past, stops, onChange: hours => onRange('past', hours) }),
      h('div', { className: 'su-xaxis' }, axis.times.map((t, index) => {
        const share = x(t) / VIEW_W * 100;
        return h('span', { key: t, 'data-edge': share < 3 ? 'start' : share > 97 ? 'end' : undefined, style: { left: `${share}%` } }, axis.labels[index]);
      })),
      h(AxisRangeControl, { side: 'future', hours: range.future, stops, onChange: hours => onRange('future', hours) }),
      // Keyed by the drawn range, so a redraw at the end of a glide gets fresh nodes rather than ones the glide restyled.
      h(MeasureRow, { key: `${view.past}|${view.future}`, nowPct, average, empty: emptyMeasured ? { fromPct: nowPct, toPct: emptyPct, text: emptyText } : null, lookback, setLookback })),
    notes.length ? h('div', { className: 'su-chart-foot' }, h('div', { className: 'su-chart-notes' }, notes)) : null);
}
function Badge({ tone, title, children }) { return pageTipped(title, h('span', { className: 'su-badge', 'data-tone': tone }, children)); }
// One pill split in two: the subject keeps the plain badge look and the detail half carries the colour.
function SplitBadge({ kind, tone, title, subject, detail }) {
  return pageTipped(title, h('span', { className: 'su-badge su-badge-split', 'data-badge': kind }, h('span', null, subject), h('span', { className: 'su-badge-half', 'data-tone': tone }, detail)));
}
function LimitAccount({ provider, account, selected, now, redeem, unsettled }) {
  // While a reset button is hovered or focused, the bars it would refill show what it gives back, hatched in the bar's own colour: `preview` maps a window to the percentage that reset would add.
  const [preview, setPreview] = useState(null);
  const setPreviewing = useCallback(on => setPreview(on ? () => codexResetGain : null), []);
  const windows = [...account.windows].sort((a, b) => windowRank(a.key) - windowRank(b.key) || a.key.localeCompare(b.key));
  // The plan label and the capacity this account adds to the pool in the selected window; T3 Code's names, not the raw enum.
  const label = planLabel(provider, account.plan), units = planWeight(provider, account.plan, selected || 'weekly'), unknown = planUnknown(provider, account.plan);
  return h('div', { className: 'su-account', 'data-account': account.id },
    h('div', { className: 'su-account-head' },
      h('strong', null, account.label || account.id),
      Number.isFinite(account.priority) ? h(SplitBadge, { kind: 'priority', title: 'Pool priority: the lowest number is used first.', tone: 'primary', subject: 'priority', detail: String(account.priority) }) : null,
      h(SplitBadge, { kind: 'plan', title: PLAN_UNITS_NOTE, tone: 'primary', subject: label || 'Unknown plan', detail: unknown ? 'unknown' : `${unitsText(units)} units` }),
      unknown ? h('span', { className: 'su-muted su-assumed' }, 'capacity unknown, not counted*') : null,
      account.stale ? h(Badge, { tone: 'warn', title: 'The latest reading is older than the cache freshness limit.' }, 'Stale') : null,
      account.error ? h(Badge, { tone: 'error', title: String(account.error) }, 'Error') : null,
      h('span', { className: 'su-spacer' }),
      h('span', { className: 'su-muted' }, Number.isFinite(account.fetched_at) ? `read ${formatDurationShort(now - account.fetched_at)} ago` : 'never read')),
    account.error ? h('div', { className: 'su-account-error', role: 'alert' }, String(account.error)) : null,
    windows.length ? h('div', { className: 'su-windows' }, windows.map(win => h(LimitWindowRow, { key: win.key, win, now, selected: win.key === selected, gain: preview ? preview(win) : 0 })))
      : h('div', { className: 'su-muted' }, 'No limit windows reported.'),
    h(BankedResets, { provider, account, windows, now, redeem, unsettled: unsettled?.has(JSON.stringify([provider, account.id])) === true, setPreviewing }),
    h(LimitResets, { provider, account, windows, now, redeem, unsettled: unsettled?.has(JSON.stringify([provider, account.id])) === true, setPreview }));
}
// OpenAI lets a banked reset be redeemed manually once any allowance it covers has less than 80% left (help.openai.com/en/articles/20001498). The account-wide windows shown are exactly the covered ones (weekly on Pro, 5-hour and weekly on Plus/Business), so the rule applies to the whole account. Codex's own applicable_available_count follows the assistant's stricter 10% rule and would call a manually redeemable reset unusable.
const BANKED_REDEEM_BELOW_PERCENT = 80;
export function bankedRedeemable(windows) {
  // One known allowance below the threshold is enough; claiming every one is at or above it needs every account-wide reading.
  const account = windows.filter(win => win.scope !== 'model');
  if (account.some(win => Number.isFinite(win.remaining_percent) && win.remaining_percent < BANKED_REDEEM_BELOW_PERCENT)) return true;
  return account.length && account.every(win => Number.isFinite(win.remaining_percent)) ? false : null;
}
// The window a redeemed reset is judged by: weekly, because once it is empty what is left of the 5-hour window has no value; plans without one fall back to their longest account-wide window instead.
export function redeemWindow(windows) {
  const account = (windows || []).filter(win => win.scope !== 'model');
  return account.find(win => win.key === 'weekly') || [...account].sort((a, b) => (b.window_seconds ?? 0) - (a.window_seconds ?? 0))[0] || null;
}
// What one redeemed reset loses: the share of that window still left now, which expires unused like at a normal reset, and the units it stands for on this plan.
export function redeemLoss(provider, account, windows, win = redeemWindow(windows)) {
  if (!win || !Number.isFinite(win.remaining_percent)) return win ? { win, percent: null, units: null } : null;
  const percent = clamp(Math.round(win.remaining_percent), 0, 100);
  return { win, percent, units: planWeight(provider, account.plan, win.key) * percent / 100 };
}
// Statuses from the backend's redeem route (Hermes's own outcome codes): the reasons a confirmed reset did not happen, or null when it did.
const UNCONFIRMED_REDEEM = 'Codex could not confirm the reset. Refresh to check whether it was spent.';
const UNCONFIRMED_ANTHROPIC = 'Anthropic could not confirm the reset. Refresh to check whether it was used.';
// Anthropic's claim outcomes (and the backend's own reasons for sending nothing): the reason a confirmed reset did not happen, or null when it did.
const ANTHROPIC_FAILURES = {
  not_limited: 'Anthropic refused: this reset only works once you reach a limit it refills. It was not used.',
  cooldown: 'Anthropic asks to wait before using another reset. It was not used; try again in a minute.',
  rate_limited: 'Anthropic is limiting reset requests. It was not used; try again soon.',
  ineligible: 'Anthropic refused this reset for this account. It was not used.',
  signed_out: 'The account\'s Claude login is missing or expired, so the reset was not used. Sign in to Claude Code again.',
  unavailable: 'Using a reset needs the Claude Code CLI installed on the Hermes host. Nothing was sent.'
};
export function redeemFailure(result, provider = 'openai-codex') {
  const status = result?.status;
  if (provider === 'anthropic') return status === 'reset' || status === 'already_used' ? null : ANTHROPIC_FAILURES[status] ?? UNCONFIRMED_ANTHROPIC;
  if (status === 'reset' || status === 'already_redeemed') return null;
  if (status === 'nothing_to_reset' || status === 'not_exhausted') return 'Codex refused: no allowance is below 80% left yet. The banked reset was not spent.';
  if (status === 'no_credit' || status === 'no_credits_banked') return 'Codex reports no banked reset on this account.';
  return UNCONFIRMED_REDEEM;
}
// One line per banked reset credit under the account's bars, soonest expiry first (a credit expiring within a day turns orange, its countdown grey like the bars' reset times), and on their right one button spanning the list: Codex picks the credit, so the action belongs to the account, not to a line.
const bankedCreditLine = (credit, index, now) => h('li', { key: `${credit.expires_at}:${index}`, className: 'su-banked-credit', 'data-soon': credit.expires_at !== null && credit.expires_at - now < DAY_S },
  credit.expires_at === null ? 'Banked reset · no expiry reported' : [`Banked reset · expires ${resetTime(credit.expires_at, now)} `, h('span', { key: 'in', className: 'su-banked-in' }, `in ${formatDurationShort(credit.expires_at - now)}`)]);
function BankedResets({ provider, account, windows, now, redeem, unsettled = false, setPreviewing }) {
  const [confirming, setConfirming] = useState(false), opened = useRef(0);
  const credits = (account.banked_credits?.credits || []).filter(credit => credit.expires_at === null || credit.expires_at > now);
  const count = credits.length || (Number.isInteger(account.banked_resets) && account.banked_resets > 0 ? account.banked_resets : 0);
  if (!count) return null;
  const lines = credits.length ? credits.map((credit, index) => bankedCreditLine(credit, index, now))
    : [h('li', { key: 'count', className: 'su-banked-credit' }, `${count} banked reset${count === 1 ? '' : 's'}`)];
  const canRedeem = provider === 'openai-codex' && typeof redeem === 'function' && typeof sdk.ConfirmDialog === 'function';
  const label = account.label || account.id, loss = canRedeem ? redeemLoss(provider, account, windows) : null;
  return h('div', { className: 'su-banked-row' },
    h('ul', { className: 'su-banked', 'aria-label': 'Banked resets' }, lines),
    canRedeem ? h(RedeemButton, { usable: bankedRedeemable(windows), unsettled, onClick: () => { opened.current = nextUsageOrder(); setConfirming(true); }, setPreviewing }) : null,
    canRedeem ? h(sdk.ConfirmDialog, { open: confirming, onClose: () => setConfirming(false), title: `Use one banked reset on ${label}?`,
      confirmLabel: 'Use reset', busyLabel: 'Using reset…', doneLabel: 'Reset used', destructive: !!loss?.percent,
      onConfirm: () => redeem(provider, account.id, opened.current) }, h(RedeemLoss, { loss })) : null);
}
// Usable: an outline in the success green. Refused: still names the reset, but dashed and padlocked so it reads as unavailable rather than dangerous, with the scope of the refusal (every bar) on a second line.
function RedeemButton({ usable, unsettled, onClick, setPreviewing }) {
  // While an earlier attempt's outcome is unknown the reset is unavailable for another reason than the 80% rule, so the lock keeps the attempt's own message instead of that rule.
  if (unsettled) return pageTipped(UNCONFIRMED_REDEEM, h('button', { type: 'button', className: 'su-redeem-use', 'data-state': 'locked', 'aria-disabled': true },
    h('span', { className: 'su-redeem-use-row' }, icon('TicketLocked', '⊘'), 'Use one')));
  if (usable === false) return pageTipped(`Codex only accepts a banked reset once an allowance has less than ${BANKED_REDEEM_BELOW_PERCENT}% left; every one here has ${BANKED_REDEEM_BELOW_PERCENT}% or more.`,
    h('button', { type: 'button', className: 'su-redeem-use', 'data-state': 'locked', 'aria-disabled': true },
      h('span', { className: 'su-redeem-use-row' }, icon('TicketLocked', '⊘'), 'Use one'), h('small', null, `all ≥${BANKED_REDEEM_BELOW_PERCENT}% left`)));
  return pageTipped('Use one banked reset now. Codex picks which credit is spent.', h('button', { type: 'button', className: 'su-redeem-use', 'data-state': usable ? 'usable' : 'unknown', 'aria-haspopup': 'dialog', onClick,
    // A Codex reset refills every account-wide window; a locked one (above) gives nothing back, so it previews nothing.
    onPointerEnter: () => setPreviewing?.(true), onPointerLeave: () => setPreviewing?.(false), onFocus: () => setPreviewing?.(true), onBlur: () => setPreviewing?.(false) },
    h('span', { className: 'su-redeem-use-row' }, icon('Ticket', '◇'), 'Use one')));
}
// The confirmation's only content: how much of the weekly allowance the reset throws away, as a figure and as a bar whose hatched part is lost and whose plain part is restored.
// What a Codex reset gives back: every account-wide window refills.
export const codexResetGain = win => win.scope === 'model' || !Number.isFinite(win.remaining_percent) ? 0 : 100 - clamp(win.remaining_percent, 0, 100);
// What one Anthropic reset gives back on one window, as Claude Code reads a grant: the limits it clears refill, and a Fable reset refills Fable's own window and gives back only what Fable took of the weekly one.
const RESET_KIND_CLEARS = { session: ['five_hour'], weekly: ['seven_day'], full: ['five_hour', 'seven_day'], fable: [] };
export function anthropicResetGain(grant, win, weeklyShare = null) {
  if (!grant || !Number.isFinite(win?.remaining_percent)) return 0;
  const missing = 100 - clamp(win.remaining_percent, 0, 100), base = win.key.split(':')[0];
  const period = base === 'five_hour' ? 'five_hour' : base === 'weekly' ? 'seven_day' : null;
  const claim = period && (win.scope === 'model' ? (win.model ? `${period}_${win.model}` : null) : period);
  if (grant.kind === 'fable') {
    if (win.scope === 'model' && win.model === 'fable') return missing;
    if (win.scope !== 'model' && claim === 'seven_day') return Number.isFinite(weeklyShare) ? Math.min(missing, weeklyShare) : 0;
  }
  const clears = grant.clears.length ? grant.clears : RESET_KIND_CLEARS[grant.kind] || [];
  return claim !== null && clears.includes(claim) ? missing : 0;
}
// The window a confirmation weighs an Anthropic reset by: Fable's own window for a Fable reset, the 5-hour one for a 5-hour reset, else the weekly one.
export function resetWindow(grant, windows) {
  const find = test => (windows || []).find(test) || null;
  if (grant.kind === 'fable') return find(win => win.scope === 'model' && win.model === 'fable') || find(win => win.key === 'weekly');
  if (grant.kind === 'session') return find(win => win.key === 'five_hour');
  return find(win => win.key === 'weekly');
}
// Why Anthropic would refuse a reset now, as Claude Code words it: the short line under the padlocked button, like Codex's `all ≥80% left`, and the tip's sentence.
const RESET_UNUSABLE = {
  needs_limit: ['at a limit only', 'Anthropic accepts this reset only once you reach a limit it refills.'],
  cooldown: ['wait a minute', 'Anthropic asks to wait a moment before using another reset.'],
  blocked_five_hour: ['5-hour limit hit', 'Anthropic does not accept this reset while your 5-hour limit is reached.'],
  blocked_seven_day: ['weekly limit hit', 'Anthropic does not accept this reset while your weekly limit is reached.'],
  cannot_clear: ['does not refill yours', 'This reset does not refill the limit you have reached.']
};
const RESET_UNUSABLE_DEFAULT = ['not accepted now', 'Anthropic does not accept this reset right now.'];
// One line per Anthropic limit reset under the account's bars, formatted like Codex's banked resets, each with its own Use button the height of its line: unlike Codex, Anthropic spends the reset named.
function LimitResets({ provider, account, windows, now, redeem, unsettled = false, setPreview }) {
  const grants = (account.reset_grants?.grants || []).filter(grant => grant.ends_at === null || grant.ends_at > now);
  if (provider !== 'anthropic' || !grants.length) return null;
  return h('ul', { className: 'su-banked su-resets', 'aria-label': 'Limit resets' },
    grants.map(grant => h(LimitResetLine, { key: grant.id, provider, account, grant, windows, now, redeem, unsettled, setPreview, weeklyShare: account.reset_grants.weekly_share_used })));
}
function LimitResetLine({ provider, account, grant, windows, now, redeem, unsettled, setPreview, weeklyShare }) {
  const [confirming, setConfirming] = useState(false), opened = useRef(0);
  const name = RESET_KIND_LABELS[grant.kind], count = grant.resets_left > 1 ? ` ×${grant.resets_left}` : '';
  const canRedeem = typeof redeem === 'function' && typeof sdk.ConfirmDialog === 'function';
  const loss = canRedeem ? redeemLoss(provider, account, windows, resetWindow(grant, windows)) : null;
  const locked = unsettled || !grant.usable;
  const preview = on => setPreview?.(on && !locked ? () => win => anthropicResetGain(grant, win, weeklyShare) : null);
  const [short, why] = RESET_UNUSABLE[grant.reason] ?? RESET_UNUSABLE_DEFAULT;
  // Locked exactly as Codex's button is: padlocked and dashed, the reason on a second line; while an earlier attempt's outcome is unknown, that attempt's message instead.
  const button = unsettled
    ? pageTipped(UNCONFIRMED_ANTHROPIC, h('button', { type: 'button', className: 'su-redeem-use', 'data-state': 'locked', 'aria-disabled': true }, h('span', { className: 'su-redeem-use-row' }, icon('TicketLocked', '⊘'), 'Use one')))
    : locked ? pageTipped(why, h('button', { type: 'button', className: 'su-redeem-use', 'data-state': 'locked', 'aria-disabled': true },
      h('span', { className: 'su-redeem-use-row' }, icon('TicketLocked', '⊘'), 'Use one'), h('small', null, short)))
    : pageTipped(`Use this ${name.toLowerCase()} now.`, h('button', { type: 'button', className: 'su-redeem-use', 'data-size': 'line', 'data-state': 'usable', 'aria-haspopup': 'dialog',
      onClick: () => { opened.current = nextUsageOrder(); setConfirming(true); },
      onPointerEnter: () => preview(true), onPointerLeave: () => preview(false), onFocus: () => preview(true), onBlur: () => preview(false) },
      h('span', { className: 'su-redeem-use-row' }, icon('Ticket', '◇'), 'Use one')));
  return h('li', { className: 'su-reset-line', 'data-reset': grant.kind, 'data-soon': grant.ends_at !== null && grant.ends_at - now < DAY_S },
    h('span', { className: 'su-reset-label' }, grant.ends_at === null ? `${name}${count} · no expiry reported`
      : [`${name}${count} · expires ${resetTime(grant.ends_at, now)} `, h('span', { key: 'in', className: 'su-banked-in' }, `in ${formatDurationShort(grant.ends_at - now)}`)]),
    canRedeem ? button : null,
    canRedeem ? h(sdk.ConfirmDialog, { open: confirming, onClose: () => setConfirming(false), title: `Use one ${name.toLowerCase()} on ${account.label || account.id}?`,
      confirmLabel: 'Use reset', busyLabel: 'Using reset…', doneLabel: 'Reset used', destructive: !!loss?.percent,
      onConfirm: () => redeem(provider, account.id, opened.current, grant.id) }, h(RedeemLoss, { loss })) : null);
}
function RedeemLoss({ loss }) {
  if (!loss) return null;
  const name = (loss.win.label || loss.win.key).toLowerCase();
  if (loss.percent === null) return h('p', { className: 'su-redeem-lost' }, h('span', null, `The ${name} allowance left now is unknown.`));
  const restored = 100 - loss.percent;
  return h('div', { className: 'su-redeem' },
    h('p', { className: 'su-redeem-lost' }, h('b', { 'data-zero': loss.percent === 0 }, `${loss.percent}%`),
      h('span', null, `of the ${name} allowance lost${loss.percent ? ` · ${unitsText(loss.units)} units` : ''}`)),
    h('div', { className: 'su-redeem-bar', role: 'img', 'aria-label': `${loss.percent}% lost, ${restored}% restored` },
      h('span', { className: 'su-redeem-lose', style: { width: `${loss.percent}%` } }),
      restored ? h('span', { className: 'su-redeem-gain' }, `+${restored}%`) : null));
}
function LimitWindowRow({ win, now, selected, gain = 0 }) {
  const remaining = Number.isFinite(win.remaining_percent) ? clamp(win.remaining_percent, 0, 100) : null;
  const pace = paceRemainingPercent(win, now);
  const resets = Number.isFinite(win.resets_at) ? win.resets_at > now ? `resets in ${formatDurationShort(win.resets_at - now)}` : 'reset due' : '—';
  const summary = `${win.label || win.key}: ${remaining === null ? 'unknown' : `${Math.round(remaining)}% left`}${pace === null ? '' : `, ${Math.round(pace)}% of the window left`}`;
  return h('div', { className: 'su-window', 'data-window': win.key, 'data-selected': selected },
    pageTipped(win.label || win.key, h('span', { className: 'su-window-label' }, win.label || win.key)),
    pageTipped(pace === null ? summary : `${summary}. The tick marks where an even spend would be.`, h('div', { className: 'su-bar', role: 'img', 'aria-label': summary },
      h('span', { className: 'su-bar-track' }),
      // Under the fill, so the fill's rounded end sits on the green rather than leaving a notch.
      gain > 0 && remaining !== null && remaining < 100 ? h('span', { className: 'su-bar-gain', 'data-gain': Math.round(Math.min(gain, 100 - remaining)), style: { left: 0, width: `${Math.min(100, remaining + gain)}%` } }) : null,
      remaining ? h('span', { className: 'su-bar-fill', style: { width: `${remaining}%` } }) : null,
      pace === null ? null : h('span', { className: 'su-pace', style: { left: `clamp(1px, ${pace}%, calc(100% - 1px))` } }))),
    h('span', { className: 'su-window-value' }, remaining === null ? '—' : `${Math.round(remaining)}% left`),
    pageTipped(Number.isFinite(win.resets_at) ? resetTime(win.resets_at, now) : null, h('span', { className: 'su-window-reset' }, resets)));
}
function SamplerInfo({ sampler, now }) {
  if (!sampler) return h('p', { className: 'su-footnote' }, 'The limits sampler has not reported yet.');
  const parts = [Number.isFinite(sampler.interval_s) ? `Sampled every ${formatDurationShort(sampler.interval_s)}` : 'Sampler running',
    Number.isFinite(sampler.last_run_at) ? `last sample ${formatAt(sampler.last_run_at, { weekday: 'short', hour: 'numeric', minute: '2-digit' })} (${formatDurationShort(now - sampler.last_run_at)} ago)` : 'no sample yet'];
  return h('p', { className: 'su-footnote' }, `${parts.join(' · ')}. Projections assume the pooled drain averaged over the selected period continues and accounts are used in pool priority order. ${PLAN_UNITS_NOTE}`,
    sampler.last_error ? h('span', { className: 'su-error', role: 'alert' }, ` Last sampler error: ${sampler.last_error}`) : null);
}
// The page renders in the workspace pane, outside the sidebar stylesheet, so it carries its own theme-variable styles.
const USAGE_CSS = `
.su{position:relative;isolation:isolate;box-sizing:border-box;display:flex;flex-direction:column;height:100%;overflow:hidden;font:12px/1.45 var(--font-sans,inherit);color:var(--ui-text-primary)}
/* The top bar sits outside the scrolling pane. Both reserve the same scrollbar gutter, so the centred bar and sections share their edges whether or not the page overflows. */
.su-top{flex:none;padding:14px 24px 0;overflow:hidden;scrollbar-gutter:stable}
.su-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;padding:16px 24px 28px;scrollbar-gutter:stable}
.su *{box-sizing:border-box}.su button{font:inherit}
.su-header,.su-body{max-width:1100px;margin:0 auto}
.su-header{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;padding-bottom:10px;border-bottom:1px solid var(--ui-stroke-secondary)}
.su-body{display:flex;flex-direction:column;gap:20px}
.su-control{display:inline-flex;align-items:center;gap:6px}.su-control-label{font-size:11px;color:var(--ui-text-tertiary)}
${SEGMENTED_FALLBACK_CSS}
.su-spacer{flex:1}.su-muted{color:var(--ui-text-tertiary);font-size:11px}
.su-icon{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--ui-text-tertiary);cursor:pointer}
.su-icon:hover:not(:disabled):not([aria-disabled=true]){background:var(--chrome-action-hover,var(--ui-bg-quaternary));color:var(--ui-text-primary)}.su-icon:disabled,.su-icon[aria-disabled=true]{opacity:.5;cursor:default}
/* A spinning icon already says busy, so it keeps full opacity rather than the disabled dimming. */
.su-refresh[data-spinning=true]:disabled{opacity:1}.su-refresh[data-spinning=true]>*{animation:su-spin .8s linear infinite}
@keyframes su-spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.su-refresh[data-spinning=true]>*{animation-duration:2.4s}}
.su button:focus-visible,.su-plot:focus-visible{outline:2px solid var(--ui-accent);outline-offset:1px}
.su-state{padding:18px;border:1px dashed var(--ui-stroke-secondary);border-radius:6px;color:var(--ui-text-secondary);text-align:center}.su-state[role=alert]{color:var(--ui-red,var(--ui-text-primary))}
.su-link{padding:0;border:0;background:transparent;color:var(--ui-accent);text-decoration:underline;cursor:pointer}
.su-chart{display:flex;flex-direction:column;gap:6px;min-width:0}
.su-chart-head{display:flex;align-items:baseline;gap:8px}.su-chart-head h3{margin:0;font-size:16px;font-weight:600}
/* The usage charts sit in a display:contents wrapper (the glide's root), so the body's gap still spaces them; each title gets extra room above it to separate it from the plot of the chart before. */
.su-charts{display:contents}.su-chart[data-metric]+.su-chart[data-metric]{margin-top:14px}
/* Unit on the left, legend packed to the right, on one line under the title. */
.su-chart-sub{display:flex;align-items:baseline;gap:4px 16px}.su-chart-sub .su-yunit{flex:none;font-size:11px;color:var(--ui-text-tertiary);white-space:nowrap}.su-chart-sub .su-legend{flex:1 1 auto;justify-content:flex-end}
.su-sub{font-size:11px;color:var(--ui-text-tertiary)}.su-total{margin-left:auto;font-size:16px;font-weight:500;font-variant-numeric:tabular-nums}
.su-legend{display:flex;flex-wrap:wrap;align-items:center;gap:4px 14px;min-height:18px;font-size:11px;color:var(--ui-text-secondary)}
.su-legend-item{display:inline-flex;align-items:center;gap:5px;min-width:0}.su-legend-item b{font-weight:500;color:var(--ui-text-primary);font-variant-numeric:tabular-nums}
.su-swatch{display:inline-block;width:8px;height:8px;border-radius:2px;flex-shrink:0}
.su-plot-row{display:grid;grid-template-columns:56px minmax(0,1fr);margin-top:6px}
.su-yaxis,.su-plot{position:relative;height:128px}.su-yaxis-tall,.su-plot-tall{height:200px}
.su-yaxis span{position:absolute;right:8px;transform:translateY(50%);font-size:10px;line-height:1;color:var(--ui-text-quaternary);font-variant-numeric:tabular-nums;white-space:nowrap}
.su-plot{min-width:0;touch-action:pan-y;cursor:crosshair}.su-plot>svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.su-grid{stroke:var(--ui-stroke-secondary);stroke-width:1;vector-effect:non-scaling-stroke}
.su-line{fill:none;stroke-width:1.5;stroke-linejoin:round;vector-effect:non-scaling-stroke}
.su-past.su-area{fill:var(--su-color);fill-opacity:.22}.su-past.su-line{stroke:var(--su-color)}
.su-projected.su-area{fill:var(--su-color);fill-opacity:.06}.su-projected.su-line{stroke:var(--su-color);stroke-dasharray:5 4}
/* The averaging trendline takes the measurement arrow's neutral colour, which ties it to the "Average over" label, and a finer dash than the projection so the two never read as one curve. */
.su-trend{fill:none;stroke:var(--ui-text-secondary);stroke-width:1;stroke-dasharray:3 3;vector-effect:non-scaling-stroke}
.su-cross{position:absolute;top:0;bottom:0;width:0;border-left:1px dashed var(--ui-text-tertiary);pointer-events:none}
.su-now{position:absolute;top:-2px;bottom:0;width:0;border-left:1px dashed var(--ui-text-secondary);pointer-events:none}.su-now span{position:absolute;top:0;left:4px;font-size:10px;color:var(--ui-text-tertiary)}
.su-dot{position:absolute;width:7px;height:7px;margin:0 0 -3.5px -3.5px;border-radius:50%;box-shadow:0 0 0 1.5px var(--ui-bg-elevated,var(--ui-bg-quaternary));pointer-events:none}
.su-tip{position:absolute;top:4px;z-index:2;min-width:160px;max-width:360px;padding:6px 8px;border:1px solid var(--ui-stroke-secondary);border-radius:6px;background:var(--ui-bg-elevated,var(--ui-bg-quaternary));color:var(--ui-text-primary);font-size:11px;pointer-events:none}
.su-tip-inline{min-width:0;white-space:nowrap}
.su-tip-head{margin-bottom:3px;color:var(--ui-text-secondary)}
.su-tip-row{display:grid;grid-template-columns:8px minmax(0,1fr) auto;align-items:center;gap:6px}.su-tip-row>span:nth-child(2){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.su-tip-row b{font-weight:500;font-variant-numeric:tabular-nums}
.su-tip-total{margin-top:3px;padding-top:3px;border-top:1px solid var(--ui-stroke-secondary)}
.su-day-grid{stroke:var(--ui-stroke-secondary);stroke-opacity:.6;stroke-width:1;stroke-dasharray:2 3;vector-effect:non-scaling-stroke}
.su-total-label{font-size:12px;font-weight:400;color:var(--ui-text-tertiary)}
.su-xaxis{position:relative;height:16px;margin-left:56px;font-size:10px;color:var(--ui-text-quaternary)}
.su-xaxis span{position:absolute;top:2px;transform:translateX(-50%);white-space:nowrap}.su-xaxis span[data-edge=start]{transform:none}.su-xaxis span[data-edge=end]{transform:translateX(-100%)}
/* Each usage chart's x axis with the period control in the y-axis column, as on the Limits charts. */
.su-axis-row{display:grid;grid-template-columns:56px minmax(0,1fr);grid-template-rows:16px}.su-axis-row>.su-axis-range{grid-area:1/1;justify-self:end}.su-axis-row>.su-xaxis{grid-area:1/2;margin:0}
.su-chart[data-gliding] .su-plot,.su-chart[data-gliding] .su-xaxis{overflow-x:clip;overflow-y:visible}
.su-footnote{margin:0;font-size:11px;line-height:1.5;color:var(--ui-text-tertiary)}.su-error{color:var(--ui-red,var(--ui-text-primary))}
.su-limits-controls{--su-color:var(--ui-accent)}
/* Overview: one section per provider, divided by a hairline; the shared footnotes close the page. */
.su-overview{gap:28px}
.su-provider-limits{display:flex;flex-direction:column;gap:14px;min-width:0}
.su-provider-limits+.su-provider-limits,.su-overview>.su-footnotes{padding-top:20px;border-top:1px solid var(--ui-stroke-secondary)}
.su-provider-head{display:flex;align-items:center;gap:8px;margin:0;font-size:14px;font-weight:600;color:var(--ui-text-primary)}
.su-provider-head svg[data-provider-mark],.su-logged-out-row svg[data-provider-mark]{width:16px;height:16px;flex-shrink:0}
.su-provider-limits.su-logged-out{gap:0}
.su-logged-out-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;color:var(--ui-text-tertiary)}
.su-logged-out-row svg[data-provider-mark]{opacity:.7}
.su-accounts-group{display:flex;flex-direction:column;border:1px solid var(--ui-stroke-secondary);border-radius:8px;background:color-mix(in srgb,var(--ui-text-primary) 3%,transparent)}
.su-disclosure{display:flex;align-items:center;gap:6px;width:100%;min-width:0;padding:8px 12px 8px 8px;border:0;border-radius:7px;background:transparent;color:var(--ui-text-primary);font-size:12px;font-weight:500;text-align:left;cursor:pointer}
.su-disclosure:hover{background:var(--chrome-action-hover,var(--ui-bg-quaternary))}
.su-accounts-group[data-open=true]>.su-disclosure{border-radius:7px 7px 0 0}
.su-disclosure-count{font-weight:400;color:var(--ui-text-tertiary);font-variant-numeric:tabular-nums}
.su-disclosure-names{flex:1 1 0;min-width:0;margin-left:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:400;color:var(--ui-text-tertiary);text-align:right}
/* Its rotation paints last, like the sidebar's rolling characters (.sf-roll-fx). */.su-disclosure-chevron{position:relative;z-index:1;display:inline-flex;transition:transform .12s ease}.su-disclosure-chevron svg{width:14px;height:14px}.su-disclosure[aria-expanded=true] .su-disclosure-chevron{transform:rotate(90deg)}
@media(prefers-reduced-motion:reduce){.su-disclosure-chevron{transition:none}}
.su-footnotes{display:flex;flex-direction:column;gap:4px}
.su-headline{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px}.su-pool{font-size:24px;font-weight:600;color:var(--su-color);font-variant-numeric:tabular-nums}
.su-capacity{font-size:13px;color:var(--ui-text-secondary)}
.su-lookback{display:flex;align-items:center;gap:8px}
/* A fixed width keeps the track from shifting as the value changes; right-aligned so it reads against the track. */
.su-lookback-value{min-width:2.4em;text-align:right;font-size:11px;color:var(--ui-text-primary);font-variant-numeric:tabular-nums;white-space:nowrap}
.su-range{-webkit-appearance:none;appearance:none;width:132px;height:16px;margin:0;padding:0;background:transparent;cursor:pointer}
.su-range{--su-thumb:12px;--su-stop:calc(var(--su-thumb) / 2 + (100% - var(--su-thumb)) * var(--su-share,0));--su-track:linear-gradient(to right,color-mix(in srgb,var(--ui-text-primary) 14%,transparent) var(--su-stop),var(--su-color) var(--su-stop))}
.su-range::-webkit-slider-runnable-track{height:4px;border-radius:2px;background:var(--su-track)}
.su-range::-moz-range-track{height:4px;border-radius:2px;background:var(--su-track)}
.su-range::-webkit-slider-thumb{-webkit-appearance:none;width:var(--su-thumb);height:var(--su-thumb);margin-top:-4px;border:2px solid var(--ui-bg-elevated,var(--ui-bg-quaternary));border-radius:50%;background:var(--su-color);box-shadow:0 0 0 1px var(--su-color)}
.su-range::-moz-range-thumb{width:10px;height:10px;border:2px solid var(--ui-bg-elevated,var(--ui-bg-quaternary));border-radius:50%;background:var(--su-color)}
.su-range:focus-visible{outline:2px solid var(--ui-accent);outline-offset:2px;border-radius:4px}
.su-empty-dot{position:absolute;bottom:0;width:9px;height:9px;margin:0 0 -4.5px -4.5px;border:2px solid var(--ui-red,var(--su-color));border-radius:50%;background:var(--ui-bg-elevated,var(--ui-bg-quaternary));pointer-events:none}
/* Pooled chart grid: y-axis | plot | a column as wide as the y-axis, then the x-axis between its two range controls and the measurement row under the plot column. */
.su-limits-grid{display:grid;grid-template-columns:56px minmax(0,1fr) 56px;grid-template-rows:auto 16px 30px;margin-top:22px}
.su-limits-grid>.su-yaxis{grid-area:1/1}.su-limits-grid>.su-plot{grid-area:1/2}.su-limits-grid>.su-xaxis{grid-area:2/2;margin:0}
/* Each range control sits against its end of the x axis, vertically centred on the axis labels. */
.su-axis-range{display:inline-flex;align-items:center;margin-top:-1px;height:18px}
.su-limits-grid>.su-axis-range[data-side=past]{grid-area:2/1;justify-self:end}.su-limits-grid>.su-axis-range[data-side=future]{grid-area:2/3;justify-self:start}
.su-axis-step{display:inline-flex;align-items:center;justify-content:center;padding:1px;border:0;border-radius:4px;background:transparent;color:var(--ui-text-tertiary);cursor:pointer;transition:color 100ms,background-color 100ms}
.su-axis-step:hover:not(:disabled),.su-axis-step:focus-visible{color:var(--ui-text-primary);background:color-mix(in srgb,var(--ui-text-primary) 10%,transparent)}
.su-axis-step:focus-visible{outline:2px solid var(--ui-accent);outline-offset:0}
.su-axis-step:disabled{opacity:.35;cursor:default}
.su-axis-step svg,.su-axis-crease svg{width:16px;height:16px}
.su-axis-crease{display:inline-flex;margin:0 -3px;color:var(--ui-text-quaternary)}
/* While a range change glides, what slides in from beyond the old range is clipped at the plot's sides only, so flags and the Now label above it stay visible. */
.su-limits-grid[data-gliding] .su-plot,.su-limits-grid[data-gliding] .su-xaxis{overflow-x:clip;overflow-y:visible}
.su-measures{grid-area:3/2;position:relative;color:var(--ui-text-secondary)}
.su-measure-span{position:absolute;top:22px;height:0}
.su-measure-line{position:absolute;left:0;right:0;top:-0.5px;border-top:1px solid currentColor}
.su-measure-tick{position:absolute;top:-5px;height:10px;width:0;border-left:1px solid currentColor}.su-measure-tick[data-end=start]{left:0}.su-measure-tick[data-end=end]{left:100%;margin-left:-1px}
.su-arrow{position:absolute;top:-4px;width:6px;height:8px;fill:currentColor;overflow:visible}.su-arrow[data-end=start]{left:0}.su-arrow[data-end=end]{right:0}
.su-measure-span[data-tight=true] .su-arrow{transform:scaleX(-1)}.su-measure-span[data-tight=true] .su-arrow[data-end=start]{left:-6px}.su-measure-span[data-tight=true] .su-arrow[data-end=end]{right:-6px}
.su-measure-span[data-tight=true] .su-measure-line{left:-10px;right:-10px}
.su-measure-label{position:absolute;top:1px;transform:translateX(-50%);display:flex;align-items:center;gap:4px;font-size:11px;line-height:14px;white-space:nowrap;font-variant-numeric:tabular-nums}
.su-measure-text{min-width:0;overflow:hidden;text-overflow:ellipsis}
/* Zero-size popover anchor under the arrowheads and end ticks at the averaging arrow's Now end. */
.su-lookback-anchor{position:absolute;top:27px;width:0;height:0;pointer-events:none}
/* Two classes so the compact size wins over the SDK button's size utilities. A 16px box (the label row's 14px line plus 1px each way, hence top:1px above) stays clear of the arrowheads at 18px. The fill and hairline ring make it read as a button, matching Desktop's secondary variant in the harness too. Inter's capitals sit about 1px above the middle of their 14px line, so the box is raised 1px to centre on them rather than on the line box. */
.su-measure-label .su-lookback-edit{flex:none;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:16px;height:16px;min-width:16px;position:relative;top:-1px;margin:0;padding:0;border:0;border-radius:4px;background:var(--ui-bg-quaternary);box-shadow:inset 0 0 0 1px var(--ui-stroke-secondary);color:var(--ui-text-secondary);cursor:pointer}
.su-measure-label .su-lookback-edit svg{width:12px;height:12px}
.su-measure-label .su-lookback-edit:hover,.su-measure-label .su-lookback-edit[aria-expanded=true]{background:var(--chrome-action-hover,color-mix(in srgb,var(--ui-text-primary) 12%,var(--ui-bg-quaternary)));color:var(--ui-text-primary)}
.su-empty-note{color:var(--ui-text-tertiary)}
.su-chart-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px 24px;font-size:11px;color:var(--ui-text-tertiary)}
.su-chart-notes{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:4px 16px}
.su-accounts{display:flex;flex-direction:column;gap:8px;padding:2px 8px 8px}
.su-account{padding:10px 12px;border:1px solid var(--ui-stroke-secondary);border-radius:6px;background:var(--ui-bg-elevated,var(--ui-bg-quaternary))}
.su-account-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin-bottom:8px}.su-account-head strong{font-weight:600}
.su-badge{padding:1px 6px;border-radius:8px;background:var(--ui-bg-quaternary);font-size:10px;color:var(--ui-text-secondary)}
.su-badge-split{display:inline-flex;padding:0;overflow:hidden}.su-badge-split>span{padding:1px 6px}
/* The theme's primary (--ui-accent-secondary, #0053fd by default) mixed toward the base text as the sidebar's --sf-blue: the raw blue is about 3.3:1 on dark backgrounds. */
.su{--su-primary:color-mix(in srgb,var(--ui-accent-secondary,#0053fd) 66%,var(--ui-base,var(--ui-text-primary)));--su-primary:oklch(from color-mix(in oklab,var(--ui-accent-secondary,#0053fd) 62%,var(--ui-base,var(--ui-text-primary))) l calc(c * 1.6) h)}
.su-badge-half[data-tone=primary]{background:color-mix(in srgb,var(--su-primary) 14%,transparent);color:var(--su-primary)}
.su-badge[data-tone=warn]{background:color-mix(in srgb,var(--ui-orange,#db704b) 16%,transparent);color:var(--ui-orange,#db704b)}
.su-badge[data-tone=error]{background:color-mix(in srgb,var(--ui-red,#e5534b) 16%,transparent);color:var(--ui-red,#e5534b)}
.su-account-error{margin-bottom:6px;font-size:11px;color:var(--ui-red,var(--ui-text-primary))}
.su-windows{display:flex;flex-direction:column;gap:4px}
.su-window{display:grid;grid-template-columns:minmax(80px,11rem) minmax(60px,1fr) 4.5rem 8rem;align-items:center;gap:12px;font-size:11px}
.su-window-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ui-text-secondary)}.su-window[data-selected=true] .su-window-label{color:var(--ui-text-primary);font-weight:500}
.su-window-value{text-align:right;font-variant-numeric:tabular-nums}.su-window-reset{color:var(--ui-text-tertiary);white-space:nowrap;font-variant-numeric:tabular-nums}
/* Weekly bars (and model-scoped weekly windows) are thick and the 5-hour bars thin, so the window the pool is judged on stands out; the pace tick overhangs each bar by 4px on both sides. */
.su-bar{--su-bar:10px;position:relative;height:18px}.su-window[data-window^=five_hour] .su-bar{--su-bar:3px;height:16px}
.su-bar-track,.su-bar-fill,.su-bar-gain{position:absolute;left:0;top:calc(50% - var(--su-bar) / 2);height:var(--su-bar);border-radius:3px}
.su-bar-track{right:0;background:color-mix(in srgb,var(--ui-text-primary) 12%,transparent)}.su-bar-fill{background:var(--su-color)}
.su-bar-gain{background:repeating-linear-gradient(135deg,var(--su-color) 0 2px,transparent 2px 5px)}
.su-pace{position:absolute;top:calc(50% - var(--su-bar) / 2 - 4px);width:2px;height:calc(var(--su-bar) + 8px);margin-left:-1px;border-radius:1px;background:var(--ui-text-primary)}
/* Unit headline, verdict and the marks over the plot. */
.su-verdict{display:flex;align-items:center;gap:6px;margin:-6px 0 0;font-size:12px;color:var(--ui-text-tertiary)}
/* The text of a short or waste verdict stays neutral; only its glyph carries the severity colour, as in the sidebar footer. */
.su-verdict[data-status=short],.su-verdict[data-status=waste]{color:var(--ui-text-secondary)}
.su-verdict-icon{display:inline-flex;flex-shrink:0;color:var(--ui-text-tertiary)}.su-verdict .su-verdict-icon svg{width:15px;height:15px}
.su-verdict-icon[data-severity=caution]{color:var(--ui-yellow,#c08532)}.su-verdict-icon[data-severity=medium]{color:var(--ui-orange,#db704b)}.su-verdict-icon[data-severity=high]{color:var(--dt-destructive,#cf2d56)}
.su-assumed{font-style:italic}
.su-marks{position:absolute;inset:0;pointer-events:none}
/* Same neutral as the Now line: the provider colour already fills the chart, and orange would read as a severity. */
.su-waste{position:absolute;width:0;color:var(--ui-text-secondary);pointer-events:auto}
/* A transparent strip wider than the 1px line gives the tooltip a usable hover target. */
.su-waste::before{content:'';position:absolute;top:0;bottom:0;left:-5px;width:10px}
.su-waste-line{position:absolute;top:0;bottom:0;left:-0.5px;border-left:1px solid currentColor}
.su-waste-tick{position:absolute;left:-5px;width:10px;height:0;border-top:1px solid currentColor}.su-waste-tick[data-end=top]{top:0}.su-waste-tick[data-end=bottom]{bottom:0;margin-bottom:-1px}
.su-waste-arrow{position:absolute;left:-4px;width:8px;height:6px;fill:currentColor;overflow:visible}.su-waste-arrow[data-end=top]{top:0}.su-waste-arrow[data-end=bottom]{bottom:0}
.su-waste[data-tight=true] .su-waste-arrow{transform:scaleY(-1)}.su-waste[data-tight=true] .su-waste-arrow[data-end=top]{top:-6px}.su-waste[data-tight=true] .su-waste-arrow[data-end=bottom]{bottom:-6px}
.su-waste[data-tight=true] .su-waste-line{top:-10px;bottom:-10px}
.su-waste-text,.su-reset-text{position:absolute;top:50%;transform:translateY(-50%);padding:0 3px;border-radius:3px;background:color-mix(in srgb,var(--ui-bg-elevated,var(--ui-bg-quaternary)) 80%,transparent);font-size:11px;line-height:14px;white-space:nowrap;font-variant-numeric:tabular-nums}
.su-waste-text[data-side=right]{left:6px}.su-waste-text[data-side=left]{right:6px}.su-waste-text[data-hidden=true],.su-reset-text[data-hidden=true]{visibility:hidden}
/* Reset discs sit at each account's cumulative level; the curve alone connects them. */
.su-reset{position:absolute;top:0;bottom:0;width:0}
.su-reset-mark{position:absolute;left:0;width:0}
.su-reset-dot{position:absolute;left:0;top:0;width:7px;height:7px;margin:-3.5px 0 0 -3.5px;border-radius:50%;background:var(--su-color);box-shadow:0 0 0 1.5px var(--ui-bg-elevated,var(--ui-bg-quaternary));pointer-events:auto}
/* A transparent ring around the dot gives the tooltip a usable hover target. */
.su-reset-dot::before{content:'';position:absolute;inset:-4px;border-radius:50%}
.su-reset-text{top:0;color:var(--su-color)}.su-reset-text[data-side=right]{left:7px}.su-reset-text[data-side=left]{right:7px}
/* Past step-ups are quieter: a hollow dot, no label. */
.su-reset-mark[data-kind=past] .su-reset-dot{width:6px;height:6px;margin:-3px 0 0 -3px;border:1.5px solid var(--su-color);background:var(--ui-bg-elevated,var(--ui-bg-quaternary))}
/* Banked-credit flags sit above the plot, the pole on the expiry time (the Tabler flag's pole is at x = 5 of 24). */
.su-flag{position:absolute;bottom:calc(100% + var(--su-flag-row, 0) * 16px);display:inline-flex;align-items:flex-start;gap:1px;margin:0 0 3px calc(-14px * 5 / 24);color:var(--ui-text-secondary);font-size:10px;line-height:12px;font-variant-numeric:tabular-nums;pointer-events:auto}
.su-flag svg{width:14px;height:14px;flex-shrink:0}
/* Banked reset credits listed under an account's bars. */
.su-banked-row{display:flex;align-items:stretch;gap:10px;margin-top:8px}
.su-banked{display:flex;flex:1;flex-direction:column;justify-content:center;gap:2px;min-width:0;margin:0;padding:0;list-style:none;font-size:11px;color:var(--ui-text-secondary)}
.su-banked-credit[data-soon=true]{color:var(--ui-orange,#db704b)}.su-banked-in{color:var(--ui-text-tertiary);white-space:nowrap;font-variant-numeric:tabular-nums}
/* The redeem button spans the credit list's height; a refused reset keeps the button's shape but dashed, padlocked and in the destructive red. */
.su-redeem-use{--su-redeem:var(--ui-green,#1f8a65);display:inline-flex;flex:none;flex-direction:column;align-items:center;justify-content:center;gap:1px;min-width:96px;padding:3px 12px;border:1px solid color-mix(in srgb,var(--su-redeem) 55%,transparent);border-radius:6px;background:transparent;color:var(--su-redeem);font:inherit;font-size:11px;line-height:1.3;white-space:nowrap;cursor:pointer}
.su-redeem-use:hover:not([aria-disabled=true]){background:color-mix(in srgb,var(--su-redeem) 14%,transparent)}
.su-redeem-use[data-state=unknown]{--su-redeem:var(--ui-text-secondary)}
.su-redeem-use[aria-disabled=true]{--su-redeem:var(--dt-destructive,#cf2d56);border-style:dashed;cursor:not-allowed}
.su-redeem-use-row{display:inline-flex;align-items:center;gap:6px}
.su-resets{margin-top:8px;gap:4px}
.su-reset-line{display:flex;align-items:center;gap:10px;min-height:20px}.su-reset-line[data-soon=true]{color:var(--ui-orange,#db704b)}
.su-reset-label{flex:1;min-width:0}
.su-redeem-use[data-size=line]{flex-direction:row;min-width:0;padding:1px 10px}.su-redeem-use svg{width:13px;height:13px;flex:none}.su-redeem-use small{font-size:10px;opacity:.85}
/* The confirmation renders in a portal outside .su, so these rules use theme tokens directly. */
.su-redeem-lost{display:flex;align-items:baseline;gap:8px;margin:0 0 8px;font-size:12px;color:var(--ui-text-secondary)}
.su-redeem-lost b{font-size:22px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--ui-orange,#db704b)}.su-redeem-lost b[data-zero=true]{color:var(--ui-green,#1f8a65)}
.su-redeem-bar{position:relative;height:14px;overflow:hidden;border-radius:3px;background:color-mix(in srgb,var(--ui-green,#1f8a65) 24%,transparent)}
.su-redeem-lose{position:absolute;top:0;bottom:0;left:0;background:repeating-linear-gradient(135deg,var(--ui-orange,#db704b) 0 4px,color-mix(in srgb,var(--ui-orange,#db704b) 45%,transparent) 4px 8px)}
.su-redeem-gain{position:absolute;top:0;right:0;bottom:0;display:flex;align-items:center;padding-right:5px;font-size:10px;font-variant-numeric:tabular-nums;color:var(--ui-green,#1f8a65)}
@media(max-width:640px){.su{padding:12px}.su-window{grid-template-columns:minmax(60px,7rem) minmax(40px,1fr) 4rem;}.su-window-reset{display:none}}
/* Last, so it overrides the ellipsis each rule above keeps for older clients. */
${shortFade(':is(.su-tip-row>span:nth-child(2),.su-disclosure-names,.su-measure-text,.su-window-label)')}
`;
export default {
  id: 'hermes-t3sidebar', name: 'hermes-t3sidebar', defaultEnabled: true,
  register(ctx) {
    let disposed = false, pending = null;
    const sound = createSoundPlayer();
    const controller = createController(ctx);
    // Desktop's Mute interface sounds silences automatic cues; this is one.
    const attention = cues => { const choice = readCompletionSound(ctx); if (choice !== 'none' && !readNativeSound()?.muted) for (let cue = 0; cue < cues; cue++) void sound.queue(choice); };
    ctx.register({ id: 'sidebar', area: 'panes', title: 't3sidebar', order: 0,
      data: { placement: 'left', width: '290px' }, render: () => h(HermesT3Sidebar, { ctx, controller, onAttention: attention }) });
    ctx.registerSettingsPage({ id: 'settings', title: 'T3 sidebar', icon: 'layout-sidebar-left', render: () => h(Settings, { ctx, sound }) });
    ctx.register({ id: 'usage', area: sdk.ROUTES_AREA ?? 'routes', title: 'Usage', data: { path: USAGE_ROUTE }, render: () => h(UsagePage, { ctx, view: 'usage' }) });
    ctx.register({ id: 'limits', area: sdk.ROUTES_AREA ?? 'routes', title: 'Limits', data: { path: LIMITS_ROUTE }, render: () => h(UsagePage, { ctx, view: 'limits' }) });
    // Browsers start audio suspended until a gesture; Desktop clients without tracked listeners just rely on Electron's autoplay.
    if (typeof ctx.addEventListener === 'function' && typeof window !== 'undefined') for (const type of ['pointerdown', 'keydown']) {
      ctx.addEventListener(window, type, () => { if (readCompletionSound(ctx) !== 'none') sound.unlock(); }, { capture: true, passive: true });
    }
    const disposeEvent = ctx.onEvent('*', event => {
      if (disposed) return;
      activationEpoch.set(gatewayActivationEpoch());
      const scope = captureScope();
      if (event.connectionId != null && event.connectionId !== (scope.connectionId ?? 'local')
        || event.profile != null && event.profile !== scope.profile) return;
      const type = event.type || '';
      // Streaming and usage ticks never invalidate history, runtime or drafts.
      if (/\.(delta|text|thinking|usage)$/.test(type)) return;
      const history = /^(message\.complete|gateway\.(ready|connected|reconnected)|sessions\.changed|session\.(title|created|deleted|archived|unarchived|stored|saved|compressed|reset|imported))$/.test(type)
        || type === 'session.updated' && !!event.payload?.operation;
      const runtime = history || /^(session\.|approval\.|question\.|server_request\.)/.test(type)
        || /^(message\.start|subagent\.(start|complete))$/.test(type)
        // A manual compaction marks the session busy without a turn; the backend times it from its first observation.
        || type === 'status.update' && ['compressing', 'compacting'].includes(event.payload?.kind);
      if (!runtime) return;
      if (pending && sameScope(pending.scope, scope)) { pending.history ||= history; return; }
      const work = pending = { scope, history };
      // Coalesce a turn's lifecycle burst without a timer. Query dedupes a
      // still-running read instead of cancelling/restarting it on the next burst.
      void Promise.resolve().then(() => {
        if (disposed || pending !== work) return;
        pending = null;
        if (!sameScope(scope, captureScope())) return;
        const resources = work.history ? ['sessions', 'expanded', 'page', 'archives', 'archive-page', 'metadata', 'runtime', 'stats'] : ['runtime'];
        return queryClient.invalidateQueries({ queryKey: scopeKey(scope), predicate: query => resources.includes(query.queryKey[4]), refetchType: 'active' }, { cancelRefetch: false });
      }).catch(() => { /* Query retains errors for the pane's normal recovery UI. */ });
    });
    ctx.onDispose(() => { disposed = true; pending = null; sound.dispose(); controller.dispose(); disposeEvent(); for (const root of ['hermes-t3sidebar', 'hermes-t3sidebar-drafts', 'hermes-t3sidebar-draft-sync', 'hermes-t3sidebar-preferences', 'hermes-t3sidebar-settings', USAGE_ROOT]) { void queryClient.cancelQueries({ queryKey: [root] }); queryClient.removeQueries({ queryKey: [root] }); } });
  }
};
