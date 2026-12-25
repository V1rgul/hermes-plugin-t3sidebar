"""Hermes keeps only the latest quota snapshots in memory and fetches them on demand, so the sampler builds history even when Desktop is closed."""

from collections import defaultdict
from contextlib import closing, contextmanager
import contextvars
import hashlib
from itertools import groupby
import json
import logging
import math
from operator import itemgetter
import os
from pathlib import Path
import re
import sqlite3
import threading
import time
from urllib.parse import urlsplit


LOG = logging.getLogger(__name__)

DEFAULT_INTERVAL_S = 300
FIRST_TICK_DELAY_S = 5.0
JOIN_TIMEOUT_S = 30.0
# Refresh polls every account, so throttle repeated clicks across clients.
COLLECT_COOLDOWN_S = 30.0
# Match Hermes's SNAPSHOT_STALE_AFTER_S so the model picker and Limits page agree on freshness.
STALE_AFTER_S = 15 * 60.0
RETENTION_S = 35 * 86400.0
MAX_HOURS = 840
# Codex credit grants are infrequent and expire after about a month, so hourly reads suffice.
CREDITS_INTERVAL_S = 3600.0
CREDITS_TIMEOUT_S = 10.0
MAX_CREDITS = 50

# Do not add providers without checking request count and side effects: Hermes can invoke arbitrary plugin hooks, and OpenRouter makes two GETs.
VETTED_PROVIDERS = ("openai-codex", "anthropic", "xai-oauth")
PROVIDER_LABELS = {"openai-codex": "OpenAI Codex", "anthropic": "Anthropic", "xai-oauth": "xAI Grok"}

# Use a closed vocabulary for account and provider errors; exception text can expose URLs or credentials.
ERROR_CLASSES = frozenset({
	"unavailable", "pool_unreadable", "credential_dead", "no_credential", "no_data",
	"refresh_failed", "timeout", "internal_error", "logged_out", "token_expired",
})
# Besides the classes, an account error can name the HTTP status of a failed usage read or why Hermes retired a credential, each with the provider's own code when it has one (`http_401:token_expired`, `credential_dead:invalid_grant`); provider codes are lowercase snake case, which keeps out keys, JWTs and mixed-case tokens.
_DETAILED_ERROR = re.compile(r"^(http_[1-5][0-9]{2}|credential_dead)(:[a-z][a-z0-9_]{0,47})?$")
_CODE_PATTERN = re.compile(r"^[a-z][a-z0-9_]{0,47}$")
CLAUDE_CODE_ACCOUNT_ID = "claude-code"
TIMEOUT = object()
TOKEN_EXPIRED = object()

_SECONDS_KEYS = {18000: "five_hour", 604800: "weekly"}
_LABEL_KEYS = {
	"session": "five_hour", "current session": "five_hour", "5h": "five_hour", "5 hour": "five_hour", "five hour": "five_hour",
	"weekly": "weekly", "week": "weekly", "current week": "weekly", "7d": "weekly", "7 day": "weekly", "seven day": "weekly",
}
_PERIOD_WORDS = {"current", "session", "week", "weekly", "5h", "7d", "limit", "window", "usage"}
_CODEX_LABEL_BY_SECONDS = {18000: "Session", 604800: "Weekly"}
# Anthropic encodes window durations in names such as five_hour and seven_day, not numeric fields.
_ANTHROPIC_SECONDS_BY_KEY = {key: seconds for seconds, key in _SECONDS_KEYS.items()}
ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
# cedar_ember asks for Claude Code limit resets; skip_spend omits unused billing data.
ANTHROPIC_RESETS_URL = ANTHROPIC_USAGE_URL + "?cedar_ember=1&skip_spend=1"
ANTHROPIC_HEADERS = {"Accept": "application/json", "anthropic-beta": "oauth-2025-04-20"}
# Match the User-Agent of Hermes's Anthropic usage fetch unless the endpoint requires the installed CLI identity.
HERMES_ANTHROPIC_USER_AGENT = "claude-code/2.1.0"
CLAUDE_VERSION_TTL_S = 6 * 3600.0
_CLAUDE_VERSION = {"checked": float("-inf"), "version": None}
_CLAUDE_VERSION_LOCK = threading.Lock()
RESET_KINDS = ("session", "weekly", "fable", "full")
GRANT_ID_PATTERN = re.compile(r"^[a-z0-9_-]{1,40}$")
_SLUG_PATTERN = re.compile(r"^[a-z0-9_]{1,40}$")
MAX_GRANTS = 16
# Keep Hermes's labels so derived keys match samples already stored from native snapshots.
ANTHROPIC_FIXED_WINDOWS = (("five_hour", "Current session", "account"), ("seven_day", "Current week", "account"), ("seven_day_opus", "Opus week", "model"), ("seven_day_sonnet", "Sonnet week", "model"))
# Plans change rarely; hourly reads avoid polling the profile on every usage sample.
PLAN_INTERVAL_S = 3600.0
PLAN_RETRY_S = 900.0
_PLAN_LOCK = threading.Lock()
_PLAN_READ = {}
_PLAN_INFLIGHT = set()
_BLOCKED_REASONS = {"five_hour": "blocked_five_hour", "seven_day": "blocked_seven_day", "seven_day_opus": "blocked_opus", "seven_day_sonnet": "blocked_sonnet"}
_ANTHROPIC_GROUP_PERIODS = {"weekly": "week", "session": "session"}
MAX_SCOPED_LIMITS = 16
# The unofficial Grok CLI billing endpoint returns metered API data without format=credits, all zeros for a subscription.
XAI_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits"
XAI_SETTINGS_URL = "https://cli-chat-proxy.grok.com/v1/settings"
# The billing surface requires the Grok CLI token kind.
XAI_CLI_HEADERS = {"Accept": "application/json", "x-xai-token-auth": "xai-grok-cli"}
XAI_INFERENCE_HOSTS = ("api.x.ai", "cli-chat-proxy.grok.com")
_XAI_TOKEN_PATTERN = re.compile(r"^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$")
_XAI_PLAN_PATTERN = re.compile(r"^[A-Za-z0-9 +._-]{1,64}$")
XAI_EXPIRY_MARGIN_S = 60
XAI_REFRESH_RETRY_S = 900.0
PLAN_DEADLINE_S = 10.0
_ACCOUNT_ID_PATTERN = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_EXCEPTION_NAME_PATTERN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")


def _finite(value):
	if isinstance(value, bool) or not isinstance(value, (int, float)):
		return None
	value = float(value)
	return value if math.isfinite(value) else None


def _positive_int(value):
	number = _finite(value)
	if number is None or number <= 0 or number != int(number):
		return None
	return int(number)


def _slug(text):
	return re.sub(r"[^a-z0-9]+", "_", str(text or "").lower()).strip("_")[:48]


def _safe_error(value):
	return value if value in ERROR_CLASSES or (isinstance(value, str) and _DETAILED_ERROR.fullmatch(value)) else ("internal_error" if value else None)


def _provider_code(body):
	"""The provider's machine code from an error body: OpenAI nests it in `error.code`, OAuth puts it in `error`, others in `detail.code`."""
	if not isinstance(body, dict):
		return None
	for key in ("error", "detail"):
		value = body.get(key)
		code = value.get("code") if isinstance(value, dict) else value if key == "error" else None
		if isinstance(code, str) and _CODE_PATTERN.fullmatch(code):
			return code
	return None


def _http_error(response):
	"""Name an HTTP failure by its status and code only; the rest of the body is provider text."""
	status = getattr(response, "status_code", None)
	if not isinstance(status, int) or isinstance(status, bool) or not 100 <= status <= 599:
		return None
	try:
		code = _provider_code(response.json())
	except Exception:
		code = None
	return f"http_{status}:{code}" if code else f"http_{status}"


def _dead_error(entry):
	reason = getattr(entry, "last_error_reason", None)
	return f"credential_dead:{reason}" if isinstance(reason, str) and _CODE_PATTERN.fullmatch(reason) else "credential_dead"


def _safe_label(label, account_id):
	# A Hermes pool label can default to the token's email claim; keep it off disk and the wire.
	text = str(label or "").strip()
	if not text or "@" in text or len(text) > 64:
		return f"account {account_id}"
	return text


def window_key(label, window_seconds=None, scope="account"):
	seconds = _positive_int(window_seconds)
	words = " ".join(re.findall(r"[a-z0-9]+", str(label or "").lower()))
	if seconds is not None:
		base = _SECONDS_KEYS.get(seconds, f"w{seconds}")
	elif words in _LABEL_KEYS:
		base = _LABEL_KEYS[words]
	elif scope == "model":
		tokens = set(words.split())
		base = "weekly" if tokens & {"week", "weekly", "7d"} else "five_hour" if tokens & {"session", "5h"} else "window"
	else:
		base = _slug(label) or "window"
	if scope != "model":
		return base, None
	model = _slug(" ".join(word for word in words.split() if word not in _PERIOD_WORDS)) or None
	return (f"{base}:{model}", model) if model else (base, None)


def window_seconds(provider, key, seconds):
	seconds = _positive_int(seconds)
	if seconds is None and provider == "anthropic" and isinstance(key, str):
		return _ANTHROPIC_SECONDS_BY_KEY.get(key.split(":", 1)[0])
	return seconds


def _codex_window_seconds(raw, windows):
	"""Hermes omits Codex durations from normalized windows; pair them with the raw API windows in Hermes's primary/secondary order, excluding entries without used_percent."""
	rate_limit = raw.get("rate_limit") if isinstance(raw, dict) else None
	if not isinstance(rate_limit, dict):
		return [None] * len(windows)
	seconds = []
	for key in ("primary_window", "secondary_window"):
		window = rate_limit.get(key)
		if not isinstance(window, dict) or window.get("used_percent") is None:
			continue
		seconds.append(_positive_int(window.get("limit_window_seconds")))
	if len(seconds) != len(windows):
		return [None] * len(windows)
	for value, window in zip(seconds, windows):
		expected = _CODEX_LABEL_BY_SECONDS.get(value)
		if expected is not None and getattr(window, "label", None) != expected:
			return [None] * len(windows)
	return seconds


def _banked_resets(provider, raw):
	if provider != "openai-codex" or not isinstance(raw, dict) or "rate_limit_reset_credits" not in raw:
		return None
	block = raw.get("rate_limit_reset_credits")
	value = block.get("available_count") if isinstance(block, dict) else None
	if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or not 0 <= value <= 1000:
		return 0
	return int(value)


def _banked_applicable(provider, raw):
	if provider != "openai-codex" or not isinstance(raw, dict):
		return None
	block = raw.get("rate_limit_reset_credits")
	value = block.get("applicable_available_count") if isinstance(block, dict) else None
	# Codex can report zero applicable credits even when a manual reset is allowed.
	return value if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 1000 else None


def _iso_epoch(value):
	if isinstance(value, (int, float)) and not isinstance(value, bool):
		return _finite(value)
	if not isinstance(value, str) or len(value) > 64:
		return None
	try:
		from datetime import datetime
		parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
	except ValueError:
		return None
	return _finite(parsed.timestamp()) if parsed.tzinfo is not None else None


def normalize_credits(payload, now=None):
	"""Codex includes redeemed credits in the list; filtering before the cap keeps historical entries from crowding out usable ones."""
	if not isinstance(payload, dict) or not isinstance(payload.get("credits"), list):
		return None
	credits = []
	for credit in payload["credits"]:
		if not isinstance(credit, dict) or credit.get("status") != "available":
			continue
		expires_at = _iso_epoch(credit.get("expires_at"))
		if now is not None and expires_at is not None and expires_at <= now:
			continue
		credits.append({"status": "available", "granted_at": _iso_epoch(credit.get("granted_at")), "expires_at": expires_at})
		if len(credits) == MAX_CREDITS:
			break
	return credits


def pool_credits_available(symbols=None):
	symbols = native_symbols() if symbols is None else symbols
	return symbols.get("_codex_backend_urls") is not None and symbols.get("_codex_headers") is not None


def _fetch_codex_credits(symbols, base_url, token):
	"""Codex usage gives counts but not expiry dates; use Hermes's separate list URL (not the adjacent consume URL) and headers."""
	urls, headers = symbols.get("_codex_backend_urls"), symbols.get("_codex_headers")
	if urls is None or headers is None:
		return None
	import httpx
	try:
		with httpx.Client(timeout=CREDITS_TIMEOUT_S, follow_redirects=False) as client:
			response = client.get(urls(base_url or "")[1], headers=headers(token, None))
		if response.status_code != 200:
			return None
		return normalize_credits(response.json(), time.time())
	except Exception:
		return None


def _timestamp(value):
	try:
		return _finite(value.timestamp()) if value is not None else None
	except (AttributeError, TypeError, ValueError, OSError, OverflowError):
		return None


def normalize_snapshot(provider, snapshot):
	if snapshot is None:
		return None
	fetched_at = _timestamp(getattr(snapshot, "fetched_at", None))
	if fetched_at is None:
		return None
	windows = tuple(getattr(snapshot, "windows", None) or ())
	raw = getattr(snapshot, "raw", None)
	seconds = _codex_window_seconds(raw, windows) if provider == "openai-codex" else [None] * len(windows)
	# Hermes title-cases plan_type, losing the raw enum used by the frontend for labels and pool capacity weights.
	plan = raw.get("plan_type") if provider == "openai-codex" and isinstance(raw, dict) and isinstance(raw.get("plan_type"), str) else getattr(snapshot, "plan", None)
	plan = plan.strip()[:64] if isinstance(plan, str) and plan.strip() and "@" not in plan else None
	result_windows = []
	used_keys = set()
	for window, duration in zip(windows, seconds):
		label = str(getattr(window, "label", "") or "")[:64]
		# Hermes names a Codex window of unrecognized length by its response slot (primary "Session", secondary "Weekly"): a Free plan's 30-day window came out as "Session". Let the page name it by its length.
		if provider == "openai-codex" and duration is not None and _CODEX_LABEL_BY_SECONDS.get(duration) != label:
			label = ""
		scope = "model" if getattr(window, "scope", "account") == "model" else "account"
		key, model = window_key(label, duration, scope)
		unique, suffix = key, 2
		while unique in used_keys:
			unique, suffix = f"{key}_{suffix}", suffix + 1
		used_keys.add(unique)
		result_windows.append({
			"key": unique, "label": label or None, "window_seconds": window_seconds(provider, unique, duration), "scope": scope, "model": model,
			"used_percent": _finite(getattr(window, "used_percent", None)),
			"resets_at": _timestamp(getattr(window, "reset_at", None)),
		})
	return {"fetched_at": fetched_at, "plan": plan, "banked_resets": _banked_resets(provider, raw), "banked_applicable": _banked_applicable(provider, raw), "windows": result_windows}


def anthropic_scoped_windows(payload):
	"""Hermes maps only Anthropic's fixed window keys, so read dynamic model caps such as Fable's weekly limit from the raw list."""
	if not isinstance(payload, dict) or not isinstance(payload.get("limits"), list):
		return None
	windows = []
	for entry in payload["limits"][:MAX_SCOPED_LIMITS]:
		if not isinstance(entry, dict):
			continue
		scope = entry.get("scope")
		model = scope.get("model") if isinstance(scope, dict) else None
		name = (model.get("display_name") or model.get("id")) if isinstance(model, dict) else None
		group = entry.get("group")
		period = _ANTHROPIC_GROUP_PERIODS.get(group) if isinstance(group, str) else None
		if not isinstance(name, str) or not name.strip() or "@" in name or period is None:
			continue
		label = f"{name.strip()[:48]} {period}"
		key, slug = window_key(label, None, "model")
		if slug is None:
			continue
		windows.append({
			"key": key, "label": label, "window_seconds": window_seconds("anthropic", key, None), "scope": "model", "model": slug,
			"used_percent": _finite(entry.get("percent")), "resets_at": _iso_epoch(entry.get("resets_at")),
		})
	return windows


def _reset_kind(grant):
	# Claude Code treats grants that give back model usage to the weekly allowance as Fable resets.
	if grant.get("gives_back_weekly") is True:
		return "fable"
	if grant.get("type") in ("session", "weekly", "full"):
		return grant["type"]
	clears = grant.get("clears") if isinstance(grant.get("clears"), list) else []
	session = "five_hour" in clears
	other = any(limit != "five_hour" for limit in clears)
	return "session" if session and not other else "weekly" if other and not session else "full"


def anthropic_reset_grants(payload):
	"""weekly_share_used is the share of the overall weekly allowance consumed by model-scoped usage, which a Fable reset returns."""
	block = payload.get("cedar_ember") if isinstance(payload, dict) else None
	if not isinstance(block, dict):
		return None
	shares = payload.get("weekly_scoped_shares")
	used = [share.get("used_percent_of_weekly") for share in shares[:MAX_SCOPED_LIMITS] if isinstance(share, dict)] if isinstance(shares, list) else []
	used = [_finite(value) for value in used if _finite(value) is not None and 0 <= value <= 100]
	result = {"grants": [], "weekly_share_used": min(100.0, sum(used)) if used else None}
	if block.get("eligible") is not True:
		return result
	cooling = isinstance(block.get("cooldown_until"), str) and bool(block["cooldown_until"])
	for grant in (block.get("grants") if isinstance(block.get("grants"), list) else [])[:MAX_GRANTS]:
		if not isinstance(grant, dict) or not isinstance(grant.get("id"), str) or not GRANT_ID_PATTERN.fullmatch(grant["id"]):
			continue
		left = grant.get("resets_left")
		if grant.get("paused") is True or not isinstance(left, int) or isinstance(left, bool) or not 0 < left <= 1000:
			continue
		clears = [limit for limit in grant.get("clears") or [] if isinstance(limit, str) and _SLUG_PATTERN.fullmatch(limit)][:8] if isinstance(grant.get("clears"), list) else []
		reason = grant.get("unavailable_reason") if grant.get("usable_now") is not True else None
		if grant.get("usable_now") is not True and not isinstance(reason, str):
			# Match Claude Code's reason ordering when Anthropic omits unavailable_reason.
			blocking = [limit for limit in grant.get("blocking") or [] if isinstance(limit, str)] if isinstance(grant.get("blocking"), list) else []
			reason = "cooldown" if cooling else _BLOCKED_REASONS.get(blocking[0], "blocked_other") if blocking else "needs_limit" if grant.get("use_requires_limit") is not False else "unavailable"
		result["grants"].append({
			"id": grant["id"], "kind": _reset_kind(grant), "resets_left": left, "ends_at": _iso_epoch(grant.get("ends_at")),
			"usable": grant.get("usable_now") is True, "reason": reason if isinstance(reason, str) and _SLUG_PATTERN.fullmatch(reason) else None, "clears": clears,
		})
	return result


def claude_cli_version(clock=time.monotonic, runner=None):
	with _CLAUDE_VERSION_LOCK:
		if clock() - _CLAUDE_VERSION["checked"] < CLAUDE_VERSION_TTL_S:
			return _CLAUDE_VERSION["version"]
		_CLAUDE_VERSION["checked"] = clock()
		version = None
		try:
			if runner is None:
				import shutil
				import subprocess
				path = shutil.which("claude")
				output = subprocess.run([path, "--version"], capture_output=True, text=True, timeout=10, stdin=subprocess.DEVNULL).stdout if path else ""
			else:
				output = runner()
			match = re.match(r"\s*(\d{1,4}\.\d{1,4}\.\d{1,6})\b", output or "")
			version = match.group(1) if match else None
		except Exception:
			version = None
		_CLAUDE_VERSION["version"] = version
		return version


def hermes_headers(token):
	return {"Authorization": f"Bearer {token}", **ANTHROPIC_HEADERS, "User-Agent": HERMES_ANTHROPIC_USER_AGENT}


def claude_headers(token, version=None):
	"""Anthropic only returns limit resets to the Claude Code CLI User-Agent; the Hermes fallback does not get them."""
	version = claude_cli_version() if version is None else version
	return {**hermes_headers(token), **({"User-Agent": f"claude-cli/{version} (external, cli)"} if version else {})}


def _fetch_anthropic_usage(token):
	import httpx
	try:
		with httpx.Client(timeout=CREDITS_TIMEOUT_S, follow_redirects=False) as client:
			response = client.get(ANTHROPIC_RESETS_URL, headers=claude_headers(token))
		return response.json() if response.status_code == 200 else _http_error(response)
	except Exception:
		return None


def _is_oauth_token(token):
	"""Match Hermes's OAuth gate (agent.anthropic_credentials._is_oauth_token) so Console API keys never reach the OAuth endpoint."""
	if not token or token.startswith(("sk-ant-api", "sk-ant-usr", "sk-ant-svc", "sk-ant-admin")):
		return False
	return token.startswith(("sk-ant-", "eyJ", "cc-"))


def anthropic_snapshot(payload, fetched_at):
	"""Anthropic's utilization is already a percentage even below 1; do not treat it as a fraction."""
	if not isinstance(payload, dict):
		return None
	windows = []
	for name, label, scope in ANTHROPIC_FIXED_WINDOWS:
		block = payload.get(name)
		used = _finite(block.get("utilization")) if isinstance(block, dict) else None
		if used is None:
			continue
		key, model = window_key(label, None, scope)
		windows.append({"key": key, "label": label, "window_seconds": window_seconds("anthropic", key, None), "scope": scope, "model": model,
			"used_percent": used, "resets_at": _iso_epoch(block.get("resets_at"))})
	keys = {window["key"] for window in windows}
	for window in anthropic_scoped_windows(payload) or ():
		if window["key"] not in keys:
			keys.add(window["key"])
			windows.append(window)
	return {"fetched_at": _finite(fetched_at), "plan": None, "banked_resets": None, "banked_applicable": None, "windows": windows, "reset_grants": anthropic_reset_grants(payload)}


def _read_anthropic(token, fetcher, clock):
	if not _is_oauth_token(token):
		return {"fetched_at": _finite(clock()), "plan": None, "banked_resets": None, "banked_applicable": None, "windows": [], "reset_grants": None}
	payload = fetcher(token)
	return payload if isinstance(payload, str) else anthropic_snapshot(payload, clock())


def _cached_plan(account_id, token, fetcher, clock, timeout=None):
	"""A plan read can outlive the collection deadline; one in-flight request per home and account prevents pileups and out-of-order results."""
	key = _plan_key(account_id)
	now = float(clock())
	with _PLAN_LOCK:
		checked, plan, ok = _PLAN_READ.get(key, (None, None, False))
		if key in _PLAN_INFLIGHT or checked is not None and 0 <= now - checked < (PLAN_INTERVAL_S if ok else PLAN_RETRY_S):
			return plan
		_PLAN_INFLIGHT.add(key)

	def read():
		fresh = None
		try:
			fresh = fetcher(token)
		except Exception:
			pass
		finally:
			with _PLAN_LOCK:
				_PLAN_INFLIGHT.discard(key)
				_PLAN_READ[key] = (now, fresh if fresh is not None else plan, fresh is not None)

	if timeout is None:
		read()
	else:
		try:
			thread = threading.Thread(target=contextvars.copy_context().run, args=(read,), name="t3sidebar-limits-plan", daemon=True)
			thread.start()
		except BaseException:
			with _PLAN_LOCK:
				_PLAN_INFLIGHT.discard(key)
			raise
		thread.join(max(0.0, float(timeout)))
	with _PLAN_LOCK:
		return _PLAN_READ.get(key, (None, None, False))[1]


def _plan_key(account_id):
	try:
		return (_home_key(_default_home()), account_id)
	except Exception:
		return ("", account_id)


def _is_xai_oauth_token(token):
	"""Grok OAuth tokens are JWTs; metered xAI API keys must not reach the billing surface."""
	return isinstance(token, str) and len(token) <= 8192 and _XAI_TOKEN_PATTERN.fullmatch(token) is not None


def xai_headers(token, user_agent):
	return {"Authorization": f"Bearer {token}", **XAI_CLI_HEADERS, "User-Agent": user_agent}


def _xai_get(url, token, user_agent):
	import httpx
	try:
		with httpx.Client(timeout=CREDITS_TIMEOUT_S, follow_redirects=False) as client:
			response = client.get(url, headers=xai_headers(token, user_agent))
		if response.status_code != 200:
			return _http_error(response)
		body = response.json()
	except Exception:
		return None
	return body if isinstance(body, dict) else None


def _fetch_xai_usage(token, user_agent):
	return _xai_get(XAI_BILLING_URL, token, user_agent)


def _fetch_xai_plan(token, user_agent):
	settings = _xai_get(XAI_SETTINGS_URL, token, user_agent)
	tier = settings.get("subscription_tier_display") if isinstance(settings, dict) else None
	tier = tier.strip() if isinstance(tier, str) else None
	return tier if tier and _XAI_PLAN_PATTERN.fullmatch(tier) else None


def xai_snapshot(payload, fetched_at):
	"""The per-product figures are shares of one subscription pool, not separate quotas."""
	config = payload.get("config") if isinstance(payload, dict) else None
	if not isinstance(config, dict):
		return None
	period = config.get("currentPeriod")
	period = period if isinstance(period, dict) else {}
	weekly = isinstance(period.get("type"), str) and period["type"].upper().endswith("WEEKLY")
	start, end = _iso_epoch(period.get("start")), _iso_epoch(period.get("end"))
	if end is None:
		start, end = _iso_epoch(config.get("billingPeriodStart")), _iso_epoch(config.get("billingPeriodEnd"))
	seconds = 604800 if weekly else (_positive_int(round(end - start)) if start is not None and end is not None else None)
	# Protobuf JSON omits the default zero, so a valid period without creditUsagePercent has no usage yet.
	used = _finite(config.get("creditUsagePercent", 0.0 if end is not None else None))
	windows = []
	if used is not None:
		label = "Weekly pool" if weekly else "Usage pool"
		key, _model = window_key(label, seconds)
		windows.append({"key": key, "label": label, "window_seconds": seconds, "scope": "account", "model": None, "used_percent": used, "resets_at": end})
	return {"fetched_at": _finite(fetched_at), "plan": None, "banked_resets": None, "banked_applicable": None, "windows": windows}



def native_symbols():
	symbols: dict = {"destination_bound": None}

	def take(module, name):
		try:
			symbols[name] = getattr(__import__(module, fromlist=[name]), name)
		except Exception:
			symbols[name] = None

	take("agent.credential_pool", "PooledCredential")
	take("agent.credential_pool", "STATUS_DEAD")
	take("hermes_cli.auth", "read_credential_pool")
	take("hermes_cli.inventory", "_pool_entry_route_base_url")
	take("hermes_cli.inventory", "_pool_entry_host")
	try:
		from agent.allowance.route import destination_bound
	except ModuleNotFoundError as exc:
		if exc.name == "agent.allowance":
			symbols["legacy_codex_route"] = True
	except ImportError:
		pass
	else:
		symbols["destination_bound"] = destination_bound
	take("agent.account_usage", "_codex_backend_urls")
	take("agent.account_usage", "_codex_headers")
	take("agent.account_usage", "fetch_account_usage")
	take("hermes_cli.version_info", "hermes_user_agent")
	take("hermes_cli.auth_xai", "_xai_access_token_is_expiring")
	take("agent.credential_pool", "load_pool")
	take("agent.credential_pool", "STATUS_EXHAUSTED")
	take("hermes_cli.profiles", "list_profile_names")
	take("providers", "list_providers")
	take("providers", "provider_source")
	return symbols


def claude_code_login(clock=time.time):
	"""Follow Hermes's external-login policy and path, but keep the fallback file-only: the general reader also probes the system keychain."""
	from agent.credential_sources import adopt_external_logins_enabled

	if not adopt_external_logins_enabled():
		return None
	from agent.anthropic_credentials import claude_code_credentials_path

	path = claude_code_credentials_path()
	try:
		entry = json.loads(path.read_text(encoding="utf-8-sig")).get("claudeAiOauth")
	except (OSError, ValueError, AttributeError):
		return None
	if not isinstance(entry, dict) or not isinstance(entry.get("accessToken"), str) or not entry["accessToken"].strip():
		return None
	expires_ms = entry.get("expiresAt")
	expired = isinstance(expires_ms, (int, float)) and not isinstance(expires_ms, bool) and expires_ms / 1000.0 <= float(clock())
	return {"token": entry["accessToken"].strip(), "expired": expired}


def claude_code_provider(symbols):
	"""The Hermes provider that uses Claude Code's login: Hermes's built-in one refuses it once a provider plugin of this home serves it."""
	if symbols.get("list_providers") is None or symbols.get("provider_source") is None:
		return "anthropic"
	return next((profile.name for profile in symbols["list_providers"]()
		if "claude_code" in (getattr(profile, "serves_cli_logins", None) or ()) and symbols["provider_source"](profile.name) == "user"), "anthropic")


def renew_claude_code(symbols):
	"""Have the provider that uses Claude Code's login renew it, through its keyless usage read; a provider plugin's read runs Claude Code, which renews its own login."""
	symbols["fetch_account_usage"](claude_code_provider(symbols))


def _fetch_claude_profile_plan(token):
	import httpx
	try:
		with httpx.Client(timeout=CREDITS_TIMEOUT_S, follow_redirects=False) as client:
			response = client.get("https://api.anthropic.com/api/oauth/profile", headers=hermes_headers(token))
		if response.status_code != 200:
			return None
		organization = response.json().get("organization")
		tier = organization.get("rate_limit_tier") if isinstance(organization, dict) else None
	except Exception:
		return None
	return tier if isinstance(tier, str) and re.fullmatch(r"[A-Za-z0-9_ -]{1,64}", tier) else None


def _collect_claude_code(symbols, clock, login_reader, profile_fetcher=_fetch_claude_profile_plan, refresher=None, usage_fetcher=None):
	login = login_reader(clock)
	if login is not None and login["expired"]:
		# Keyless Hermes usage can refresh and persist the Claude Code login, but configured credentials can take precedence; reread the file rather than trusting an unattributed snapshot.
		refresh = refresher or (symbols.get("fetch_account_usage") and (lambda: renew_claude_code(symbols)))
		if refresh is not None:
			login.clear()
			try:
				refresh()
			except Exception:
				pass
			login = login_reader(clock)
	if login is None:
		return None
	account = {"id": CLAUDE_CODE_ACCOUNT_ID, "label": "Claude Code", "priority": 0, "error": None, "snapshot": None}
	reading = {"provider": "anthropic", "error": None, "accounts": [account]}
	try:
		if login["expired"]:
			account["error"] = "token_expired"
			return reading
		try:
			snapshot = _read_anthropic(login["token"], usage_fetcher or _fetch_anthropic_usage, clock)
		except Exception:
			snapshot = None
		if isinstance(snapshot, str):
			account["error"] = snapshot
		elif snapshot is None or not snapshot["windows"]:
			account["error"] = "refresh_failed"
		else:
			# The OAuth profile tier identifies the allowance; the usage body does not, and the credentials file may not.
			snapshot["plan"] = _cached_plan(CLAUDE_CODE_ACCOUNT_ID, login["token"], profile_fetcher, clock)
			account["snapshot"] = snapshot
		return reading
	finally:
		login.clear()


def account_route(symbols, provider, entry):
	return symbols["_pool_entry_route_base_url"](provider, entry), symbols["_pool_entry_host"](provider, entry)


def codex_slot(symbols, entry, base_url, token):
	"""Check the actual destination before any usage, credit or redemption request. A profile override alone is not a grant."""
	from agent import account_usage_cache as cache

	bound = symbols.get("destination_bound")
	if symbols.get("legacy_codex_route"):
		# Before Hermes added allowance routing, accept only an explicit HTTPS endpoint stored on this credential, never an ambient override.
		url = urlsplit(base_url or "")
		if (url.scheme != "https" or not url.hostname or url.username is not None or url.query or url.fragment
				or base_url != getattr(entry, "base_url", None)):
			return None, "unavailable"
	elif bound is None or not bound("openai-codex", base_url, token):
		return None, "unavailable"
	# Share the picker's account and endpoint deadline even before the first good reading. The last-known snapshot API requires a prior success.
	identity = cache._identity_id_for("openai-codex", entry)
	if hasattr(cache, "_rate_limited_until"):
		key = cache._key("openai-codex", identity, base_url)
		with cache._lock:
			if _monotonic() < cache._rate_limited_until.get(key, 0):
				return identity, "http_429"
	return identity, None


_XAI_REFRESH_LOCK = threading.Lock()
_XAI_REFRESH_ASKED = {}
_monotonic = time.monotonic


def _xai_refresh_is_serialized(symbols):
	"""Only refresh from Hermes's root home with no named profiles; fail closed if unknown.

	A named profile without its own xAI rows borrows the root grant. Hermes's pool refresh locks the root, but Grok turns refresh via resolve_xai_oauth_runtime_credentials under only the profile lock, so the two could spend the same single-use token. Leave refreshes to Grok turns when profiles exist.
	"""
	try:
		from hermes_constants import get_default_hermes_root

		if _home_key(get_default_hermes_root()) != _home_key(_default_home()):
			return False
		return list(symbols["list_profile_names"]()) == ["default"]
	except Exception:
		return False


def _refresh_xai_entries(symbols, account_ids):
	"""Hermes's forced refresh adopts a pair rotated by another process under the auth lock, but on success clears quota cooldown and on failure can bench or quarantine a row (including rows with no refresh token)."""
	entries = {}
	try:
		for account_id in account_ids:
			# Reload before each attempt to see other processes' changes; Hermes has no conditional refresh to close the remaining race.
			pool = symbols["load_pool"]("xai-oauth")
			entries = {str(entry.id): entry for entry in pool.entries()}
			entry = entries.get(account_id)
			if entry is None or getattr(entry, "auth_type", None) != "oauth" or not getattr(entry, "refresh_token", None):
				continue
			if getattr(entry, "last_status", None) == symbols["STATUS_EXHAUSTED"]:
				continue
			try:
				# Inference may already have renewed it since discovery; a forced refresh could needlessly rotate the fresh pair.
				if symbols["_xai_access_token_is_expiring"](entry.access_token, XAI_EXPIRY_MARGIN_S):
					pool.try_refresh_matching(credential_id=account_id)
			except Exception:
				continue
	finally:
		entries.clear()


_CREDITS_LOCK = threading.Lock()
_CREDITS_READ = {}


def _fetch_accounts(fetch, requests, join_timeout):
	def read(result, provider, base_url, token, identity_id):
		failures = []
		try:
			# Hermes's normal Codex path can refresh on expiry or 401; identity_id confines this read to the account cache slot, not the single-account gauge.
			value = fetch(provider, base_url=base_url, api_key=token, read_only=True, identity_id=identity_id, on_error=failures.append)
			result[0] = value if value is not None or not failures else _http_error(getattr(failures[0], "response", None))
		except Exception:
			result[0] = None

	cells, threads = [], []
	for request in requests:
		# A timed-out worker must not keep the other accounts' snapshots alive.
		result = [TIMEOUT]
		cells.append(result)
		# Hermes keys its cache by the active profile, which a new thread does not inherit.
		thread = threading.Thread(target=contextvars.copy_context().run, args=(read, result, *request), name="t3sidebar-limits-fetch", daemon=True)
		thread.start()
		threads.append(thread)
	deadline = time.monotonic() + max(0.0, float(join_timeout))
	for thread in threads:
		thread.join(max(0.0, deadline - time.monotonic()))
	return [result[0] for result in cells]


def _token_fingerprint(token):
	"""Match the Hermes picker's fallback cache key for credentials with no decoded account identity."""
	return "fp:" + hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]


def collect_native(join_timeout=JOIN_TIMEOUT_S, clock=time.time, credits_fetcher=None, claude_login=claude_code_login, claude_profile=_fetch_claude_profile_plan, claude_refresher=None, anthropic_fetcher=None, xai_fetcher=None, xai_profile=None):
	"""Run under the target home: Hermes resolves auth.json and keys its usage cache from the active profile."""
	symbols = native_symbols()
	read_pool = symbols["read_credential_pool"]
	if read_pool is None:
		raise RuntimeError("unavailable")
	# load_pool can seed or heal the store, and pool.select can rotate credentials; neither is a read.
	pool = read_pool()
	if not isinstance(pool, dict):
		return []
	# Do not guess missing routes: a proxy key can leak to chatgpt.com (Hermes #121486).
	required = ("fetch_account_usage", "PooledCredential", "_pool_entry_route_base_url", "_pool_entry_host")
	xai_required = ("hermes_user_agent", "_xai_access_token_is_expiring")

	def xai_expiring(token):
		# A token can pass discovery but expire while other reads are running.
		return bool(symbols["_xai_access_token_is_expiring"](token, XAI_EXPIRY_MARGIN_S))

	def xai_gate(entry, base_url, token):
		try:
			if getattr(entry, "auth_type", None) != "oauth" or not _is_xai_oauth_token(token):
				return "no_data"
			route = urlsplit(base_url or "")
			# Hermes also routes subscriptions through Grok Build. Match the authority to exclude userinfo and non-default ports.
			authority = route.netloc.lower().removesuffix(":443")
			if not (route.scheme == "https" and route.netloc.isascii() and authority in XAI_INFERENCE_HOSTS):
				return "no_data"
			return "token_expired" if xai_expiring(token) else None
		except Exception:
			return "internal_error"
	started = float(clock())
	providers, slots, requests, xai_plans, xai_expired = [], [], [], [], []
	xai_agent = None
	pool_credits = pool_credits_available(symbols)
	try:
		home = _home_key(_default_home())
	except Exception:
		home = ""
	for provider in sorted(slug for slug in pool if slug in VETTED_PROVIDERS):
		rows = [row for row in (pool.get(provider) or []) if isinstance(row, dict) and row.get("id")]
		if not rows:
			# Hermes leaves an empty key after logout; a provider never configured has no key.
			providers.append({"provider": provider, "error": "logged_out", "accounts": []})
			continue
		reading = {"provider": provider, "error": None, "accounts": []}
		providers.append(reading)
		if any(symbols.get(name) is None for name in required + (xai_required if provider == "xai-oauth" else ())):
			reading["error"] = "unavailable"
			continue
		if provider == "xai-oauth":
			try:
				xai_agent = str(symbols["hermes_user_agent"]("Hermes-Agent"))
			except Exception:
				xai_agent = None
			if not xai_agent or len(xai_agent) > 128 or not xai_agent.isascii() or not xai_agent.isprintable():
				reading["error"] = "unavailable"
				continue
		try:
			entries = [symbols["PooledCredential"].from_dict(provider, row) for row in rows]
		except Exception:
			reading["error"] = "pool_unreadable"
			continue
		entries.sort(key=lambda entry: (_positive_int(getattr(entry, "priority", 0)) or 0))
		seen = set()
		for entry in entries:
			account_id = str(entry.id)
			if not _ACCOUNT_ID_PATTERN.fullmatch(account_id):
				continue
			priority = getattr(entry, "priority", None)
			account = {
				"id": account_id, "label": _safe_label(getattr(entry, "label", None), account_id),
				"priority": int(priority) if isinstance(priority, int) and not isinstance(priority, bool) else None,
				"error": None, "snapshot": None,
			}
			try:
				if symbols["STATUS_DEAD"] is not None and getattr(entry, "last_status", None) == symbols["STATUS_DEAD"]:
					account["error"] = _dead_error(entry)
					reading["accounts"].append(account)
					continue
				token = str(entry.runtime_api_key or "").strip()
				if not token:
					account["error"] = "no_credential"
					reading["accounts"].append(account)
					continue
				base_url, host = account_route(symbols, provider, entry)
				# Gateways can share a password without sharing quotas; merge distinct tokens by confirmed identity only after fetching.
				identity = _token_fingerprint(token)
				if (host, identity) in seen:
					continue
				seen.add((host, identity))
				if provider == "openai-codex":
					identity, account["error"] = codex_slot(symbols, entry, base_url, token)
			except Exception:
				account["error"] = "internal_error"
			reading["accounts"].append(account)
			if account["error"]:
				continue
			if provider == "xai-oauth":
				account["error"] = xai_gate(entry, base_url, token)
				if account["error"] == "token_expired":
					xai_expired.append((account, reading))
				if account["error"] is not None:
					continue
				xai_plans.append((account, token))
			credit = (base_url, token) if pool_credits and provider == "openai-codex" else None
			slots.append((account, reading, host, credit))
			requests.append((provider, base_url, token, identity))
	# Back off a failing token endpoint rather than retrying on every sample.
	if xai_expired and symbols.get("load_pool") is not None and symbols.get("STATUS_EXHAUSTED") is not None and symbols.get("list_profile_names") is not None and _xai_refresh_is_serialized(symbols):
		asked = _monotonic()
		with _XAI_REFRESH_LOCK:
			due = [account["id"] for account, _reading in xai_expired if not asked - _XAI_REFRESH_ASKED.get((home, account["id"]), float("-inf")) < XAI_REFRESH_RETRY_S]
			for account_id in due:
				_XAI_REFRESH_ASKED[(home, account_id)] = asked
		rows = None
		try:
			if due:
				try:
					_refresh_xai_entries(symbols, due)
				except Exception:
					pass
				try:
					rows = {row.get("id"): row for row in ((read_pool() or {}).get("xai-oauth") or []) if isinstance(row, dict)}
				except Exception:
					rows = None
			for account, reading in xai_expired:
				if rows is None or account["id"] not in due:
					continue
				row = rows.get(account["id"])
				if row is None:
					# Hermes can remove a device-code login after a terminal refresh failure.
					account["error"] = "credential_dead"
					continue
				try:
					entry = symbols["PooledCredential"].from_dict("xai-oauth", row)
					dead = symbols["STATUS_DEAD"] is not None and getattr(entry, "last_status", None) == symbols["STATUS_DEAD"]
					token = str(entry.runtime_api_key or "").strip()
					base_url, host = account_route(symbols, "xai-oauth", entry)
				except Exception:
					account["error"] = "internal_error"
					continue
				account["error"] = _dead_error(entry) if dead else xai_gate(entry, base_url, token) if token else "no_credential"
				if account["error"] is not None:
					continue
				with _XAI_REFRESH_LOCK:
					_XAI_REFRESH_ASKED.pop((home, account["id"]), None)
				xai_plans.append((account, token))
				slots.append((account, reading, host, None))
				requests.append(("xai-oauth", base_url, token, _token_fingerprint(token)))
		finally:
			if rows is not None:
				rows.clear()
	xai_expired.clear()
	try:
		hermes_fetch, own_fetch = symbols["fetch_account_usage"], anthropic_fetcher or _fetch_anthropic_usage
		own_xai = xai_fetcher or (lambda token: _fetch_xai_usage(token, xai_agent))

		def fetch(provider, **kwargs):
			# Anthropic's resets response includes the standard usage fields; calling Hermes as well would repeat the GET.
			if provider == "anthropic":
				return _read_anthropic(kwargs["api_key"], own_fetch, clock)
			if provider == "xai-oauth":
				if xai_expiring(kwargs["api_key"]):
					return TOKEN_EXPIRED
				payload = own_xai(kwargs["api_key"])
				return payload if isinstance(payload, str) else xai_snapshot(payload, clock())
			snapshot = hermes_fetch(provider, **kwargs)
			# Hermes now consumes 429 before on_error. Keep only the status, not its free-form retry notice.
			reason = getattr(snapshot, "unavailable_reason", None)
			if isinstance(reason, str) and reason.startswith("Rate limited; retry after "):
				return "http_429"
			return snapshot
		results = _fetch_accounts(fetch, requests, join_timeout) if requests else []
		requests.clear()
		identities = set()
		for (account, reading, host, _credit), snapshot in zip(slots, results):
			if snapshot is TIMEOUT:
				account["error"] = "timeout"
				continue
			if snapshot is TOKEN_EXPIRED:
				account["error"] = "token_expired"
				continue
			if isinstance(snapshot, str):
				account["error"] = snapshot
				continue
			if snapshot is None:
				account["error"] = "refresh_failed"
				continue
			identity = getattr(snapshot, "identity", None)
			if isinstance(identity, str) and identity:
				if (reading["provider"], host, identity) in identities:
					reading["accounts"].remove(account)
					continue
				identities.add((reading["provider"], host, identity))
			try:
				account["snapshot"] = snapshot if isinstance(snapshot, dict) else normalize_snapshot(reading["provider"], snapshot)
			except Exception:
				account["error"] = "internal_error"
				continue
			if not account["snapshot"] or account["snapshot"]["fetched_at"] is None or not account["snapshot"]["windows"]:
				account["error"] = "no_data"
		fetch_credits = credits_fetcher or (lambda base_url, token: _fetch_codex_credits(symbols, base_url, token))
		for account, reading, _host, credit in slots:
			if credit is None or account["error"] == "http_429" or account not in reading["accounts"]:
				continue
			with _CREDITS_LOCK:
				due = started - _CREDITS_READ.get((home, "openai-codex", account["id"]), float("-inf")) >= CREDITS_INTERVAL_S
				if due:
					_CREDITS_READ[(home, "openai-codex", account["id"])] = started
			if not due:
				continue
			try:
				credits = fetch_credits(*credit)
			except Exception:
				credits = None
			if credits is not None:
				account["credits"] = credits
		fetch_xai_plan = xai_profile or (lambda token: _fetch_xai_plan(token, xai_agent))
		for account, token in xai_plans:
			if account["error"] is None and account["snapshot"]:
				plan_id = f"xai-oauth:{account['id']}"
				account["snapshot"]["plan"] = _cached_plan(plan_id, token, lambda token: None if xai_expiring(token) else fetch_xai_plan(token), clock, timeout=PLAN_DEADLINE_S)
	finally:
		requests.clear()
		slots.clear()
		xai_plans.clear()
	# Claude Code CLI sessions consume the CLI login's quota, not a Hermes pool entry.
	current = next((reading for reading in providers if reading["provider"] == "anthropic"), None)
	if current is None or current["error"] == "logged_out":
		fallback = _collect_claude_code(symbols, clock, claude_login, claude_profile, claude_refresher, anthropic_fetcher)
		if fallback is not None:
			providers = sorted([reading for reading in providers if reading is not current] + [fallback], key=lambda reading: reading["provider"])
	return providers


def forget_credit_read(provider, account_id):
	try:
		home = _home_key(_default_home())
	except Exception:
		home = ""
	with _CREDITS_LOCK:
		_CREDITS_READ.pop((home, provider, account_id), None)


def forget_due_credit_reads(now):
	"""Keep the process-wide throttle from retaining removed accounts indefinitely."""
	try:
		home = _home_key(_default_home())
	except Exception:
		home = ""
	with _CREDITS_LOCK:
		for key in [key for key, read_at in _CREDITS_READ.items() if key[0] == home and now - read_at >= CREDITS_INTERVAL_S]:
			del _CREDITS_READ[key]



class LimitsStore:
	def __init__(self, path, clock=time.time):
		self.path = Path(path)
		self.clock = clock

	@staticmethod
	def ensure_schema(connection):
		connection.execute("""
			CREATE TABLE IF NOT EXISTS limit_samples (
				t REAL NOT NULL,
				provider TEXT NOT NULL,
				account_id TEXT NOT NULL,
				account_label TEXT,
				priority INTEGER,
				plan TEXT,
				banked_resets INTEGER,
				window_key TEXT,
				window_label TEXT,
				window_seconds INTEGER,
				scope TEXT,
				model TEXT,
				used_percent REAL,
				resets_at REAL,
				error TEXT
			)
		""")
		connection.execute("CREATE INDEX IF NOT EXISTS limit_samples_account ON limit_samples (provider, account_id, t)")
		connection.execute("CREATE INDEX IF NOT EXISTS limit_samples_t ON limit_samples (t)")
		connection.execute("""
			CREATE TABLE IF NOT EXISTS limit_provider_status (
				provider TEXT PRIMARY KEY,
				checked_at REAL NOT NULL,
				error TEXT
			)
		""")
		connection.execute("""
			CREATE TABLE IF NOT EXISTS limit_credits (
				provider TEXT NOT NULL,
				account_id TEXT NOT NULL,
				credits_fetched_at REAL,
				credits_json TEXT,
				applicable_count INTEGER,
				PRIMARY KEY (provider, account_id)
			)
		""")
		connection.execute("""
			CREATE TABLE IF NOT EXISTS limit_reset_grants (
				provider TEXT NOT NULL,
				account_id TEXT NOT NULL,
				fetched_at REAL NOT NULL,
				grants_json TEXT NOT NULL,
				weekly_share_used REAL,
				PRIMARY KEY (provider, account_id)
			)
		""")
		# Legacy stores may still carry the experimental per-account opt-out table.
		connection.execute("DROP TABLE IF EXISTS limit_settings")
		connection.execute("""
			CREATE TABLE IF NOT EXISTS limit_sampler_status (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				interval_s REAL,
				started_at REAL,
				last_run_at REAL,
				last_error TEXT
			)
		""")

	@contextmanager
	def _writer(self):
		self.path.parent.mkdir(parents=True, exist_ok=True)
		with closing(sqlite3.connect(self.path, timeout=30, isolation_level=None)) as connection:
			connection.execute("PRAGMA journal_mode=WAL")
			connection.execute("BEGIN IMMEDIATE")
			try:
				self.ensure_schema(connection)
				yield connection
				connection.execute("COMMIT")
			except BaseException:
				if connection.in_transaction:
					connection.execute("ROLLBACK")
				raise

	@contextmanager
	def _reader(self, snapshot=False):
		if not self.path.exists():
			yield None
			return
		# Use mode=rw so SQLite can recreate a missing WAL shared-memory (-shm) file without creating the database.
		with closing(sqlite3.connect(f"{self.path.resolve().as_uri()}?mode=rw", uri=True, timeout=30)) as connection:
			if snapshot:
			# A sampler can commit mid-response; all payload queries must see the same version.
				connection.execute("BEGIN")
			tables = {name for (name,) in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
			yield connection if "limit_samples" in tables else None

	def record(self, readings, checked_at=None):
		checked_at = _finite(self.clock() if checked_at is None else checked_at)
		if checked_at is None or checked_at <= 0:
			raise ValueError("checked_at must be a positive finite epoch timestamp")
		inserted = 0
		with self._writer() as connection:
			for reading in readings or ():
				provider = str(reading.get("provider") or "").strip().lower()
				if not provider or len(provider) > 64:
					continue
				connection.execute(
					"INSERT INTO limit_provider_status (provider, checked_at, error) VALUES (?, ?, ?) "
					"ON CONFLICT(provider) DO UPDATE SET checked_at = excluded.checked_at, error = excluded.error",
					(provider, checked_at, _safe_error(reading.get("error"))))
				accounts = reading.get("accounts") or ()
				if reading.get("error") in (None, "logged_out"):
					self._record_departures(connection, provider, accounts, checked_at)
				for account in accounts:
					inserted += self._record_account(connection, provider, account, checked_at)
			connection.execute("DELETE FROM limit_samples WHERE t < ?", (checked_at - RETENTION_S,))
			connection.execute("DELETE FROM limit_provider_status WHERE checked_at < ?", (checked_at - RETENTION_S,))
			connection.execute(
				"DELETE FROM limit_credits WHERE NOT EXISTS "
				"(SELECT 1 FROM limit_samples WHERE limit_samples.provider = limit_credits.provider AND limit_samples.account_id = limit_credits.account_id AND (window_key IS NOT NULL OR error IS NOT NULL))")
			connection.execute("DELETE FROM limit_reset_grants WHERE fetched_at < ?", (checked_at - STALE_AFTER_S,))
		return inserted

	@staticmethod
	def _record_departures(connection, provider, accounts, checked_at):
		# Only a complete inventory establishes a departure. A failed quota read still has an account, and repeated errors have no new sample.
		present = {str(account.get("id")) for account in accounts}
		known = {row[0] for row in connection.execute("SELECT DISTINCT account_id FROM limit_samples WHERE provider = ?", (provider,))}
		for account_id in known - present:
			# A row with neither a window nor an error closes the account without inventing a quota reading.
			connection.execute(
				"INSERT INTO limit_samples (t, provider, account_id) SELECT ?, ?, ? FROM "
				"(SELECT t, window_key, error FROM limit_samples WHERE provider = ? AND account_id = ? ORDER BY t DESC, rowid DESC LIMIT 1) "
				"WHERE t <= ? AND (window_key IS NOT NULL OR error IS NOT NULL)",
				(checked_at, provider, account_id, provider, account_id, checked_at))

	@staticmethod
	def _record_account(connection, provider, account, checked_at):
		account_id = str(account.get("id") or "")
		if not _ACCOUNT_ID_PATTERN.fullmatch(account_id):
			return 0
		label = _safe_label(account.get("label"), account_id)
		priority = account.get("priority")
		priority = priority if isinstance(priority, int) and not isinstance(priority, bool) else None
		inserted = 0
		snapshot = account.get("snapshot")
		fetched_at = _finite(snapshot.get("fetched_at")) if isinstance(snapshot, dict) else None
		applicable = snapshot.get("banked_applicable") if isinstance(snapshot, dict) and fetched_at else None
		if isinstance(applicable, int) and not isinstance(applicable, bool):
			connection.execute(
				"INSERT INTO limit_credits (provider, account_id, applicable_count) VALUES (?, ?, ?) "
				"ON CONFLICT(provider, account_id) DO UPDATE SET applicable_count = excluded.applicable_count",
				(provider, account_id, applicable))
		credits = account.get("credits")
		if isinstance(credits, list):
			# The store is also called directly, so sanitize extras at the write boundary, not just during collection.
			clean = normalize_credits({"credits": credits}, checked_at) or []
			connection.execute(
				"INSERT INTO limit_credits (provider, account_id, credits_fetched_at, credits_json) VALUES (?, ?, ?, ?) "
				"ON CONFLICT(provider, account_id) DO UPDATE SET credits_fetched_at = excluded.credits_fetched_at, credits_json = excluded.credits_json",
				(provider, account_id, checked_at, json.dumps(clean, separators=(",", ":"))))
		grants = snapshot.get("reset_grants") if isinstance(snapshot, dict) and fetched_at else None
		if isinstance(grants, dict):
			clean = [grant for grant in map(_clean_grant, (grants.get("grants") or [])[:MAX_GRANTS] if isinstance(grants.get("grants"), list) else []) if grant]
			share = _finite(grants.get("weekly_share_used"))
			connection.execute(
				"INSERT INTO limit_reset_grants (provider, account_id, fetched_at, grants_json, weekly_share_used) VALUES (?, ?, ?, ?, ?) "
				"ON CONFLICT(provider, account_id) DO UPDATE SET fetched_at = excluded.fetched_at, grants_json = excluded.grants_json, weekly_share_used = excluded.weekly_share_used "
				"WHERE excluded.fetched_at >= limit_reset_grants.fetched_at",
				(provider, account_id, fetched_at, json.dumps(clean, separators=(",", ":")), share if share is not None and 0 <= share <= 100 else None))
		windows = [w for w in (snapshot or {}).get("windows") or () if isinstance(w, dict) and w.get("key")] if fetched_at else []
		if windows:
			(last,) = connection.execute(
				"SELECT MAX(t) FROM limit_samples WHERE provider = ? AND account_id = ? AND window_key IS NOT NULL",
				(provider, account_id)).fetchone()
			if last is None or fetched_at > last:
				plan = snapshot.get("plan") if isinstance(snapshot.get("plan"), str) else None
				banked = snapshot.get("banked_resets")
				banked = banked if isinstance(banked, int) and not isinstance(banked, bool) else None
				for window in windows:
					scope = window.get("scope") if window.get("scope") in ("account", "model") else None
					connection.execute(
						"INSERT INTO limit_samples (t, provider, account_id, account_label, priority, plan, banked_resets, window_key, "
						"window_label, window_seconds, scope, model, used_percent, resets_at, error) "
						"VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
						(fetched_at, provider, account_id, label, priority, plan, banked, str(window["key"])[:120],
						 (str(window.get("label"))[:64] if window.get("label") else None), _positive_int(window.get("window_seconds")),
						 scope, (str(window.get("model"))[:64] if window.get("model") else None),
						 _finite(window.get("used_percent")), _finite(window.get("resets_at"))))
					inserted += 1
		error = _safe_error(account.get("error"))
		if error:
			latest = connection.execute(
				"SELECT window_key, error FROM limit_samples WHERE provider = ? AND account_id = ? ORDER BY t DESC, rowid DESC LIMIT 1",
				(provider, account_id)).fetchone()
			if latest is None or latest[0] is not None or latest[1] != error:
				connection.execute(
					"INSERT INTO limit_samples (t, provider, account_id, account_label, priority, error) VALUES (?, ?, ?, ?, ?, ?)",
					(max(checked_at, fetched_at or 0.0), provider, account_id, label, priority, error))
				inserted += 1
		return inserted

	def write_status(self, status):
		with self._writer() as connection:
			connection.execute(
				"INSERT INTO limit_sampler_status (id, interval_s, started_at, last_run_at, last_error) VALUES (1, ?, ?, ?, ?) "
				"ON CONFLICT(id) DO UPDATE SET interval_s = excluded.interval_s, started_at = excluded.started_at, "
				"last_run_at = excluded.last_run_at, last_error = excluded.last_error",
				(_finite(status.get("interval_s")), _finite(status.get("started_at")), _finite(status.get("last_run_at")),
				 _status_error(status.get("last_error"))))

	def read_status(self):
		with self._reader() as connection:
			return None if connection is None else self._status(connection)

	@staticmethod
	def _status(connection):
		row = connection.execute(
			"SELECT interval_s, started_at, last_run_at, last_error FROM limit_sampler_status WHERE id = 1").fetchone()
		if row is None:
			return None
		return {"interval_s": row[0], "started_at": row[1], "last_run_at": row[2], "last_error": row[3]}

	def read_rows(self, since=None):
		with self._reader() as connection:
			return ([], {}) if connection is None else self._rows(connection, since)

	@staticmethod
	def _rows(connection, since):
		columns = ("SELECT t, provider, account_id, account_label, priority, plan, banked_resets, window_key, window_label, "
			"window_seconds, scope, model, used_percent, resets_at, error FROM limit_samples")
		order = " ORDER BY provider, account_id, t, rowid"
		if since is None:
			rows = connection.execute(columns + order).fetchall()
		else:
			# Start each account at its own last reading at the left edge, even if its next update is a departure.
			rows = connection.execute(
				"SELECT s.t, s.provider, s.account_id, s.account_label, s.priority, s.plan, s.banked_resets, s.window_key, s.window_label, "
				"s.window_seconds, s.scope, s.model, s.used_percent, s.resets_at, s.error "
				"FROM (SELECT DISTINCT provider, account_id FROM limit_samples) a JOIN limit_samples s "
				"ON s.provider = a.provider AND s.account_id = a.account_id AND s.t >= MIN(?, COALESCE("
				"(SELECT w.t FROM limit_samples w WHERE w.provider = a.provider AND w.account_id = a.account_id AND w.t <= ? AND w.window_key IS NOT NULL ORDER BY w.t DESC LIMIT 1), "
				"(SELECT MAX(m.t) FROM limit_samples m WHERE m.provider = a.provider AND m.account_id = a.account_id))) "
				"ORDER BY s.provider, s.account_id, s.t, s.rowid", (since, since)).fetchall()
		statuses = {provider: error for provider, error in connection.execute("SELECT provider, error FROM limit_provider_status")}
		return rows, statuses

	def read_account_extras(self):
		with self._reader() as connection:
			return ({}, {}) if connection is None else self._account_extras(connection)

	@staticmethod
	def _account_extras(connection):
		def rows(sql):
			# Older stores may lack these tables; a failed SELECT avoids a separate existence query on every read.
			try:
				return connection.execute(sql).fetchall()
			except sqlite3.OperationalError:
				return []
		credits = {(provider, account_id): (fetched, text, applicable) for provider, account_id, fetched, text, applicable in rows(
			"SELECT provider, account_id, credits_fetched_at, credits_json, applicable_count FROM limit_credits")}
		grants = {(provider, account_id): (fetched, text, share) for provider, account_id, fetched, text, share in rows(
			"SELECT provider, account_id, fetched_at, grants_json, weekly_share_used FROM limit_reset_grants")}
		return credits, grants

	def read_payload(self, since, *, status):
		with self._reader(snapshot=True) as connection:
			if connection is None:
				return [], {}, {}, {}, None
			rows, statuses = self._rows(connection, since)
			credits, grants = self._account_extras(connection)
			return rows, statuses, credits, grants, self._status(connection) if status else None


def _status_error(value):
	if value is None:
		return None
	text = str(value)
	prefix, _, name = text.partition(":")
	if prefix in ("collector_failed", "store_failed") and _EXCEPTION_NAME_PATTERN.fullmatch(name):
		return text
	return _safe_error(text)



def _sampler_block(status, now=None):
	"""The client subtracts generated_at from next_collect_at so its wall clock need not agree with the server's."""
	status = status if isinstance(status, dict) else {}
	sampled_at, upcoming = _finite(status.get("generated_at")), _finite(status.get("next_collect_at"))
	now = _finite(now)
	next_collect_at = None
	if upcoming is not None and sampled_at is not None:
		next_collect_at = (now if now is not None else sampled_at) + max(0.0, upcoming - sampled_at)
	return {
		"interval_s": _finite(status.get("interval_s")),
		"started_at": _finite(status.get("started_at")),
		"last_run_at": _finite(status.get("last_run_at")),
		"last_error": _status_error(status.get("last_error")),
		"last_collect_at": _finite(status.get("last_collect_at")),
		"next_collect_at": next_collect_at,
	}


def _credits_block(row, now):
	if row is None or row[0] is None or row[1] is None:
		return None
	fetched_at, text, applicable = row
	try:
		credits = json.loads(text)
	except ValueError:
		return None
	available = [c for c in credits if isinstance(c, dict) and c.get("status") == "available" and (c.get("expires_at") is None or c["expires_at"] > now)]
	available.sort(key=lambda c: (c["expires_at"] is None, c["expires_at"] or 0.0))
	return {"fetched_at": fetched_at, "applicable_count": applicable, "credits": [{"status": "available", "expires_at": c.get("expires_at"), "granted_at": c.get("granted_at")} for c in available]}


def _clean_grant(grant):
	if not isinstance(grant, dict) or not isinstance(grant.get("id"), str) or not GRANT_ID_PATTERN.fullmatch(grant["id"]) or grant.get("kind") not in RESET_KINDS:
		return None
	left = grant.get("resets_left")
	if not isinstance(left, int) or isinstance(left, bool) or not 0 < left <= 1000:
		return None
	reason = grant.get("reason")
	clears = grant.get("clears") if isinstance(grant.get("clears"), list) else []
	return {"id": grant["id"], "kind": grant["kind"], "resets_left": left, "ends_at": _finite(grant.get("ends_at")), "usable": grant.get("usable") is True,
		"reason": reason if isinstance(reason, str) and _SLUG_PATTERN.fullmatch(reason) else None,
		"clears": [limit for limit in clears if isinstance(limit, str) and _SLUG_PATTERN.fullmatch(limit)][:8]}


def _grants_block(row, now):
	"""A stale list could offer a reset already spent elsewhere."""
	if row is None:
		return None
	fetched_at, text, share = row
	if fetched_at is None or not 0 <= now - fetched_at <= STALE_AFTER_S:
		return None
	try:
		grants = [grant for grant in map(_clean_grant, json.loads(text)) if grant and (grant["ends_at"] is None or grant["ends_at"] > now)]
	except (ValueError, TypeError):
		return None
	grants.sort(key=lambda grant: (grant["ends_at"] is None, grant["ends_at"] or 0.0, RESET_KINDS.index(grant["kind"])))
	return {"fetched_at": fetched_at, "weekly_share_used": share, "grants": grants}


def _history_number(value, digits=0):
	"""History timestamps on the wire use epoch seconds, not JavaScript milliseconds."""
	if value is None:
		return None
	rounded = round(value, digits)
	return int(rounded) if rounded == int(rounded) else rounded


def _append_history(series, t, remaining, resets_at):
	"""Keep both ends of each unchanged run: the drain average needs the sample just before a change."""
	times, values, resets = series["t"], series["remaining_percent"], series["resets_at"]
	if len(times) >= 2 and remaining == values[-1] == values[-2] and resets_at == resets[-1] == resets[-2]:
		times[-1], values[-1], resets[-1] = t, remaining, resets_at
	else:
		times.append(t)
		values.append(remaining)
		resets.append(resets_at)


def _compact_series(account_id, key, samples=()):
	series = {"account": account_id, "window": key, "t": [], "remaining_percent": [], "resets_at": []}
	for t, remaining, resets_at in samples:
		_append_history(series, t, remaining, resets_at)
	return series


def _remaining(used):
	return None if used is None else max(0.0, min(100.0, 100.0 - used))


def limits_payload(store, *, hours, now, sampler_status=None):
	if type(hours) is not int or not 1 <= hours <= MAX_HOURS:
		raise ValueError(f"hours must be an integer between 1 and {MAX_HOURS}")
	now = _finite(now)
	if now is None:
		raise ValueError("now must be a finite epoch timestamp")
	since = now - hours * 3600.0
	rows, statuses, credit_rows, grant_rows, stored_status = store.read_payload(since, status=sampler_status is None)
	providers = {}

	def provider_block(slug):
		if slug not in providers:
			providers[slug] = {
				"provider": slug, "label": PROVIDER_LABELS.get(slug, slug), "error": _safe_error(statuses.get(slug)),
				"accounts": defaultdict(lambda: {"fetched_at": None, "sample": None, "windows": [], "series": {}}), "history": [],
			}
		return providers[slug]

	for slug in statuses:
		provider_block(slug)
	# A successful snapshot replaces all windows together. Close a series where its plan or membership ends, not at its last successful poll.
	for (slug, account_id, t), batch in groupby(rows, itemgetter(1, 2, 0)):
		block = provider_block(slug)
		account = block["accounts"][account_id]
		previous, current = account["series"], {}
		# Carry the real timestamp through the boundary so the drain calculation can interpolate the straddling pair.
		if not previous and account["fetched_at"] is not None and account["fetched_at"] < since < t:
			for key, _, _, _, _, used, resets_at in account["windows"]:
				series = _compact_series(account_id, key, [(_history_number(account["fetched_at"]), _history_number(_remaining(used), 1), _history_number(resets_at))])
				series["plan"] = account["sample"][0]
				previous[key] = series
				block["history"].append(series)
		for _, _, _, label, priority, plan, banked, key, window_label, seconds, scope, model, used, resets_at, error in batch:
			account["last"] = (label, priority, error if key is None else None)
			if key is None:
				if error is None:
					del block["accounts"][account_id]
					current.clear()
				continue
			if account["fetched_at"] != t:
				account["fetched_at"], account["sample"] = t, (plan, banked)
				account["windows"].clear()
			account["windows"].append((key, window_label, seconds, scope, model, used, resets_at))
			if since <= t <= now:
				series = current.get(key) or previous.get(key)
				if series is None or series["plan"] != plan:
					series = _compact_series(account_id, key)
					series["plan"] = plan
					block["history"].append(series)
				current[key] = series
				_append_history(series, _history_number(t), _history_number(_remaining(used), 1), _history_number(resets_at))
		if current or account_id not in block["accounts"]:
			for key, series in previous.items():
				if current.get(key) is not series:
					series["ended_at"] = _history_number(t)
			account["series"] = current
	result = []
	for slug in sorted(providers):
		block = providers[slug]
		accounts = []
		history = block["history"]
		for account_id, account in block["accounts"].items():
			label, priority, error = account["last"]
			fetched_at = account["fetched_at"]
			plan, banked = account["sample"] or (None, None)
			age = None if fetched_at is None else now - fetched_at
			accounts.append({
				"id": account_id, "label": label, "priority": priority, "plan": plan, "banked_resets": banked,
				"banked_credits": _credits_block(credit_rows.get((slug, account_id)), now),
				"reset_grants": _grants_block(grant_rows.get((slug, account_id)), now),
				"fetched_at": fetched_at, "stale": age is None or age < 0 or age > STALE_AFTER_S, "error": error,
				"windows": [{
					# Older Anthropic samples lack explicit durations.
					"key": key, "label": window_label, "window_seconds": window_seconds(slug, key, seconds), "scope": scope, "model": model,
					"used_percent": used, "remaining_percent": _remaining(used), "resets_at": resets_at,
				} for key, window_label, seconds, scope, model, used, resets_at in account["windows"]],
			})
		accounts.sort(key=lambda a: (a["priority"] is None, a["priority"] or 0, a["label"] or "", a["id"]))
		history.sort(key=lambda series: (series["account"], series["window"]))
		logged_out = block["error"] == "logged_out"
		result.append({**block, "error": None if logged_out else block["error"], "auth": "logged_out" if logged_out else "ok", "auth_reason": None, "accounts": accounts, "history": history})
	if sampler_status is None:
		sampler_status = stored_status
	return {"generated_at": now, "sampler": _sampler_block(sampler_status, now), "providers": result}



_REGISTRY_LOCK = threading.Lock()
_REGISTRY = {}
_OWNERS_LOCK = threading.RLock()
_OWNERS = {}


class _SamplerOwner:
	def __init__(self, home):
		self.home = Path(home).resolve()
		self.key = (os.getpid(), _home_key(self.home))
		self.sampler = None
		self.closed = False

	def start(self, store):
		with _OWNERS_LOCK:
			if self.closed or _OWNERS.get(self.key) is not self:
				return None
			if self.sampler is None:
				self.sampler = LimitsSampler(store, home_resolver=lambda: self.home).start()
			return self.sampler

	def close(self):
		with _OWNERS_LOCK:
			sampler = self._shut()
		# A tick can take seconds to stop; joining under the lock would block async /runtime polls.
		if sampler is not None:
			sampler.stop()

	def _shut(self):
		"""Caller holds _OWNERS_LOCK; join the returned sampler outside it."""
		if self.closed:
			return None
		self.closed = True
		if _OWNERS.get(self.key) is self:
			del _OWNERS[self.key]
		if self.sampler is not None:
			self.sampler._stop.set()
		return self.sampler


def register_limits_sampler(ctx):
	owner = _SamplerOwner(_default_home())
	ctx.on_unload(owner.close)
	stale = None
	with _OWNERS_LOCK:
		if not owner.closed:
			previous = _OWNERS.get(owner.key)
			if previous is not None:
				stale = previous._shut()
			_OWNERS[owner.key] = owner
	if stale is not None:
		stale.stop()


def start_limits_sampler(store):
	key = (os.getpid(), _home_key(_default_home()))
	with _OWNERS_LOCK:
		owner = _OWNERS.get(key)
		return owner.start(store) if owner is not None else None


def _default_home():
	from hermes_constants import get_hermes_home

	return get_hermes_home()


def _home_key(home):
	try:
		from hermes_constants import hermes_home_key

		return hermes_home_key(home)
	except Exception:
		return os.path.normcase(str(Path(home).expanduser().resolve(strict=False)))


@contextmanager
def _home_scope(home):
	try:
		from hermes_constants import reset_hermes_home_override, set_hermes_home_override
	except Exception:
		yield
		return
	token = set_hermes_home_override(home)
	try:
		yield
	finally:
		reset_hermes_home_override(token)


class _Admission:
	"""Survives sampler replacement so re-registration neither resets the cooldown nor overlaps an old collection."""

	def __init__(self):
		self.cond = threading.Condition()
		# Use monotonic time for the cooldown so wall-clock corrections cannot change admission.
		self.began = None
		self.began_at = None
		self.flight = None


class _Flight:
	def __init__(self):
		self._lock = threading.Lock()
		self._done = threading.Event()
		self._waiters = []
		self.outcome = None

	def is_set(self):
		return self._done.is_set()

	def wait(self, timeout=None):
		return self._done.wait(timeout)

	def set(self, outcome=None):
		with self._lock:
			if self._done.is_set():
				return
			self.outcome = outcome
			self._done.set()
			waiters, self._waiters = self._waiters, []
		for loop, future in waiters:
			try:
				loop.call_soon_threadsafe(_wake, future)
			except RuntimeError:
				pass

	async def wait_async(self):
		import asyncio

		loop = asyncio.get_running_loop()
		# Check and register under the completion lock so a waiter cannot miss the wakeup.
		with self._lock:
			if self._done.is_set():
				return
			future = loop.create_future()
			self._waiters.append((loop, future))
		try:
			await future
		finally:
			with self._lock:
				if (loop, future) in self._waiters:
					self._waiters.remove((loop, future))


def _wake(future):
	if not future.done():
		future.set_result(None)


_ADMISSIONS_LOCK = threading.Lock()
_ADMISSIONS = {}


def _admission_for(home):
	key = _home_key(home)
	with _ADMISSIONS_LOCK:
		return _ADMISSIONS.setdefault(key, _Admission())


class LimitsSampler:
	def __init__(self, store, home_resolver=None, interval_s=DEFAULT_INTERVAL_S, collector=None, clock=time.time,
			first_delay_s=FIRST_TICK_DELAY_S, join_timeout_s=JOIN_TIMEOUT_S, cooldown_s=COLLECT_COOLDOWN_S, monotonic=time.monotonic):
		if _finite(interval_s) is None or interval_s <= 0:
			raise ValueError("interval_s must be positive")
		self.store = store
		self.home_resolver = home_resolver or _default_home
		self.interval_s = float(interval_s)
		self.collector = collector
		self.clock = clock
		self.first_delay_s = max(0.0, float(first_delay_s))
		self.join_timeout_s = float(join_timeout_s)
		self.cooldown_s = max(0.0, float(cooldown_s))
		self.monotonic = monotonic
		self.home = None
		self.started_at = None
		self.last_run_at = None
		self.last_error = None
		self._admission_state = None
		self._thread = None
		self._stop = threading.Event()
		self._registry_key = None

	def status(self):
		return {"interval_s": self.interval_s, "started_at": self.started_at, "last_run_at": self.last_run_at, "last_error": self.last_error, **self.collect_window()}

	def _admission(self):
		if self._admission_state is None:
			self._admission_state = _admission_for(self.home or Path(self.home_resolver()))
		return self._admission_state

	def collect_window(self):
		admission = self._admission()
		with admission.cond:
			now = float(self.clock())
			if admission.began is None:
				return {"generated_at": now, "last_collect_at": None, "next_collect_at": None}
			wait = max(0.0, admission.began + self.cooldown_s - self.monotonic())
			return {"generated_at": now, "last_collect_at": admission.began_at, "next_collect_at": now + wait}

	def admit(self, mode):
		"""A run decision reserves the slot: the caller must run or release the flight, even if its thread fails to start.

		The cooldown starts on execution so scheduling delay cannot consume it; a reset needs a collection that starts after redemption.
		"""
		admission = self._admission()
		with admission.cond:
			if mode == "force":
				while admission.flight is not None:
					admission.cond.wait()
			elif admission.flight is not None:
				return ("joined" if mode == "manual" else "skipped"), admission.flight
			else:
				spacing = self.cooldown_s if mode == "manual" else min(self.cooldown_s, self.interval_s)
				if admission.began is not None and self.monotonic() - admission.began < spacing:
					return ("cooldown" if mode == "manual" else "skipped"), None
			admission.flight = _Flight()
			return "run", admission.flight

	def is_running(self):
		thread = self._thread
		return thread is not None and thread.is_alive() and not self._stop.is_set()

	def start(self):
		home = Path(self.home_resolver())
		key = (os.getpid(), _home_key(home))
		with _REGISTRY_LOCK:
			existing = _REGISTRY.get(key)
			if existing is not None and existing.is_running():
				return existing
			self.home = home
			self.started_at = float(self.clock())
			self._stop = threading.Event()
			self._registry_key = key
			# The home override alone does not carry Hermes's profile-scoped secret scope or multiplex flag.
			context = contextvars.copy_context()
			self._thread = threading.Thread(
				target=context.run, args=(self._loop, self._stop), name="t3sidebar-limits-sampler", daemon=True)
			_REGISTRY[key] = self
			self._thread.start()
		return self

	def stop(self, timeout=5.0):
		self._stop.set()
		thread = self._thread
		if thread is not None and thread is not threading.current_thread():
			thread.join(timeout)
		with _REGISTRY_LOCK:
			if self._registry_key is not None and _REGISTRY.get(self._registry_key) is self:
				del _REGISTRY[self._registry_key]

	def _first_delay(self):
		"""A plugin reload restarts this thread, so resume the cadence persisted by the previous one instead of polling again within seconds."""
		try:
			status = self.store.read_status() or {}
		except Exception:
			# Polling early is harmless; letting this kill the thread would stop the history altogether.
			status = {}
		last_run_at = _finite(status.get("last_run_at"))
		if last_run_at is None:
			return self.first_delay_s
		if self.last_run_at is None:
			# Until this thread polls, report the previous one's result rather than "no sample yet".
			self.last_run_at, self.last_error = last_run_at, _status_error(status.get("last_error"))
		# Cap at one interval so a clock stepped backwards cannot postpone the poll.
		return max(self.first_delay_s, min(self.interval_s, last_run_at + self.interval_s - float(self.clock())))

	def _loop(self, stop):
		delay = self._first_delay()
		while not stop.wait(delay):
			began = time.monotonic()
			try:
				self.tick()
			except Exception as exc:
				LOG.debug("t3sidebar limits sampler tick crashed: %s", type(exc).__name__)
			# Floor the wait so an overrunning tick cannot create a hot loop.
			delay = max(min(1.0, self.interval_s), self.interval_s - (time.monotonic() - began))

	def _collect(self):
		if self.collector is not None:
			return self.collector()
		return collect_native(join_timeout=self.join_timeout_s, clock=self.clock)

	def tick(self):
		decision, flight = self.admit("tick")
		return self._run_admitted(flight) if decision == "run" else None

	def run_once(self):
		_decision, flight = self.admit("force")
		return self._run_admitted(flight)

	def _run_admitted(self, flight):
		admission = self._admission()
		outcome = None
		try:
			with admission.cond:
				admission.began, admission.began_at = self.monotonic(), float(self.clock())
			outcome = self._collect_and_record()
			return outcome
		except BaseException as exc:
			outcome = {"error": f"collector_failed:{type(exc).__name__}"}
			raise
		finally:
			self._release(flight, outcome)

	def _release(self, flight, outcome=None):
		admission = self._admission()
		with admission.cond:
			if admission.flight is flight:
				admission.flight = None
			admission.cond.notify_all()
		flight.set(outcome)

	def _collect_and_record(self):
		home = self.home or Path(self.home_resolver())
		checked_at = float(self.clock())
		inserted, error = 0, None
		with _home_scope(home):
			try:
				readings = self._collect()
			except Exception as exc:
				readings, error = None, f"collector_failed:{type(exc).__name__}"
			forget_due_credit_reads(checked_at)
			if readings is not None:
				try:
					inserted = self.store.record(readings, checked_at=checked_at)
				except Exception as exc:
					error = f"store_failed:{type(exc).__name__}"
			self.last_run_at = float(self.clock())
			self.last_error = _status_error(error)
			if error:
				LOG.debug("t3sidebar limits sampler: %s", self.last_error)
			try:
				self.store.write_status(self.status())
			except Exception as exc:
				LOG.debug("t3sidebar limits sampler status write failed: %s", type(exc).__name__)
		return {"inserted": inserted, "error": self.last_error}

	def _collect_answer(self, decision, result):
		status = {"run": "collected", "joined": "joined"}.get(decision, "cooldown")
		error = (result or {}).get("error") if decision == "run" else None
		return {"status": status, "error": error, **self.collect_window()}

	def collect_now(self):
		decision, flight = self.admit("manual")
		result = None
		if decision == "run":
			result = self._run_admitted(flight)
		elif decision == "joined":
			flight.wait()
		return self._collect_answer(decision, result)

	async def collect_now_async(self):
		"""A dedicated thread bypasses the shared executor and prevents HTTP cancellation from stranding an admitted collection before it starts."""
		decision, flight = self.admit("manual")
		if decision == "run":
			def work():
				try:
					self._run_admitted(flight)
				except Exception:
					pass
			thread = threading.Thread(target=contextvars.copy_context().run, args=(work,), name="t3sidebar-limits-collect", daemon=True)
			try:
				thread.start()
			except BaseException:
				self._release(flight)
				raise
		if flight is not None:
			await flight.wait_async()
		return self._collect_answer(decision, flight.outcome if decision == "run" else None)
