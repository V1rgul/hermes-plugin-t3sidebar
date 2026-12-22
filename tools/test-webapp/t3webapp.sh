#!/bin/sh
# Real Hermes Webapp in a container, for testing the plugin against the actual Desktop renderer and gateway with invented data only.
# Usage: tools/test-webapp/t3webapp.sh <setup|sync|seed|start|stop|login-url|browser|drive '<code>'|browser-reset|status|destroy|prune>
# Settings (environment): T3WEBAPP_RUNTIME (podman when installed, else docker), T3WEBAPP_NAME (t3demo, or t3demo-<worktree> in a linked worktree), T3WEBAPP_DIR (~/t3sidebar-demo, or ~/t3sidebar-demo-worktrees/<worktree>), T3WEBAPP_PORT (19120, or the first free port from 19121 in a linked worktree), T3WEBAPP_CDP_PORT (the test browser's, T3WEBAPP_PORT + 1000), T3WEBAPP_IMAGE (docker.io/nousresearch/hermes-agent at the version of the Hermes installed on this machine).
set -eu

# An agent's shell can point these at its own desktop profile: rootless Podman then uses another container store, where destroy misses the container setup created, and a bus without systemd, where no container starts. Playwright would also pick another Chromium, and an older one crashes on a newer one's profile.
unset XDG_DATA_HOME XDG_CONFIG_HOME XDG_CACHE_HOME
USER_BUS=/run/user/$(id -u)/bus
[ ! -S "$USER_BUS" ] || export XDG_RUNTIME_DIR="${USER_BUS%/bus}" DBUS_SESSION_BUS_ADDRESS="unix:path=$USER_BUS"

RUNTIME=${T3WEBAPP_RUNTIME:-$(command -v podman >/dev/null 2>&1 && echo podman || echo docker)}
IMAGE=${T3WEBAPP_IMAGE:-}
if [ -z "$IMAGE" ]; then
	VERSION=$(hermes --version 2>/dev/null | sed -n '1s/^Hermes Agent \(v[0-9][0-9.]*\).*/\1/p')
	[ -n "$VERSION" ] || { echo "Cannot read the installed Hermes version; set T3WEBAPP_IMAGE" >&2; exit 1; }
	IMAGE=docker.io/nousresearch/hermes-agent:$VERSION
fi
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
PLUGIN=/opt/data/plugins/hermes-t3sidebar
ENABLER=/opt/data/desktop-plugins/t3webapp-enable-sidebar
MAIN_NAME=t3demo
MAIN_DIR=$HOME/t3sidebar-demo
MAIN_PORT=19120

WORKTREE=
if [ "$(git -C "$REPO" rev-parse --path-format=absolute --git-dir 2>/dev/null)" != "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ]; then
	WORKTREE=$REPO
fi
if [ -n "$WORKTREE" ]; then
	SLUG=$(basename "$WORKTREE" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9_.\n-' '-')
	NAME=${T3WEBAPP_NAME:-$MAIN_NAME-$SLUG}
	DIR=${T3WEBAPP_DIR:-$HOME/t3sidebar-demo-worktrees/$SLUG}
else
	NAME=${T3WEBAPP_NAME:-$MAIN_NAME}
	DIR=${T3WEBAPP_DIR:-$MAIN_DIR}
fi

in_box() { "$RUNTIME" exec --user hermes -e HERMES_HOME=/opt/data "$NAME" "$@"; }
exists() { "$RUNTIME" container inspect "$1" >/dev/null 2>&1; }
running() { [ "$("$RUNTIME" container inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }
label() { "$RUNTIME" container inspect -f "{{index .Config.Labels \"$2\"}}" "$1" 2>/dev/null; }

# Avoid ports configured for stopped containers so they can restart; curl exit 7 means the host refused the connection.
port_free() {
	if "$RUNTIME" ps -a --format '{{.Ports}}' | grep -q ":$1->"; then return 1; fi
	rc=0
	curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$1/" || rc=$?
	[ "$rc" -eq 7 ]
}

PORT=${T3WEBAPP_PORT:-$("$RUNTIME" container inspect -f '{{(index (index .HostConfig.PortBindings "9120/tcp") 0).HostPort}}' "$NAME" 2>/dev/null || true)}
if [ -z "$PORT" ] && [ -z "$WORKTREE" ]; then
	PORT=$MAIN_PORT
elif [ -z "$PORT" ]; then
	PORT=$((MAIN_PORT + 1))
	until port_free "$PORT"; do
		PORT=$((PORT + 1))
		[ "$PORT" -lt $((MAIN_PORT + 100)) ] || { echo "No free port below $((MAIN_PORT + 100))" >&2; exit 1; }
	done
fi

BROWSER_DIR=$REPO/.t3webapp
PROFILE=$BROWSER_DIR/browser-profile
CDP_PORT=${T3WEBAPP_CDP_PORT:-$((PORT + 1000))}

# Hermes requires authentication for non-loopback binds and only the server's OS user can redeem loopback launch links, so the forwarder runs as hermes.
FORWARD='import asyncio
async def pipe(reader, writer):
	try:
		while data := await reader.read(65536):
			writer.write(data); await writer.drain()
	finally:
		writer.close()
async def client(reader, writer):
	try:
		upstream = await asyncio.open_connection("127.0.0.1", 9121)
	except OSError:
		writer.close(); return
	await asyncio.gather(pipe(reader, upstream[1]), pipe(upstream[0], writer), return_exceptions=True)
async def main():
	async with await asyncio.start_server(client, "0.0.0.0", 9120):
		await asyncio.Event().wait()
asyncio.run(main())'

# Container root can access mapped-UID files the host user cannot; disabling SELinux labeling avoids relabeling the source volume.
as_root() { "$RUNTIME" run --rm --security-opt label=disable "$@"; }

# Hermes responds with HTTP 503 while startup is still in progress.
wait_ready() {
	i=0
	until code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/") && [ "$code" -ge 200 ] && [ "$code" -lt 500 ]; do
		i=$((i + 1))
		[ "$i" -lt 90 ] || { echo "Webapp on port $PORT did not answer within 90 s" >&2; exit 1; }
		sleep 1
	done
}

# The plugin marks Limits readings stale after 15 minutes.
follow() {
	in_box test -f /opt/data/demo/seed_limits.py || return 0
	in_box pgrep -f "seed_limits.py follow" >/dev/null && return 0
	"$RUNTIME" exec -d --user hermes -e HERMES_HOME=/opt/data "$NAME" sh -c 'cd /opt/data/demo && exec /opt/hermes/.venv/bin/python seed_limits.py follow >> /opt/data/demo/limits-follow.log 2>&1' >/dev/null
}

# A stale PID file may name a recycled PID, so match the complete profile argument before signaling. Chromium rewrites its command line into a single argument joined with spaces.
holds_profile() {
	grep -zFxq -- "--user-data-dir=$2" "/proc/$1/cmdline" 2>/dev/null || { sed -z 1q "/proc/$1/cmdline" | tr '\0' ' '; echo ' '; } 2>/dev/null | grep -Fq -- " --user-data-dir=$2 "
}

browser_pid() {
	pid=$(cat "$BROWSER_DIR/browser.pid" 2>/dev/null) || return 1
	holds_profile "$pid" "$PROFILE" && echo "$pid"
}

# Close through CDP first so Chromium flushes site storage before a fallback signal.
stop_browser() {
	pid=$(browser_pid) || return 0
	drive 'const cdp = await context.browser().newBrowserCDPSession(); await cdp.send("Browser.close").catch(() => {});' >/dev/null 2>&1 || true
	i=0
	while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
	! kill -0 "$pid" 2>/dev/null || kill "$pid"
	rm -f "$BROWSER_DIR/browser.pid"
}

drive() { T3WEBAPP_CDP_PORT=$CDP_PORT T3WEBAPP_SHOTS=$BROWSER_DIR/shots node "$HERE/drive.mjs" "$@"; }

# A container's command, environment and image are immutable. Pull first, so a failed download keeps the old container.
recreate() {
	echo "Recreating $NAME $1; its data, test account included, is kept"
	"$RUNTIME" pull "$IMAGE"
	"$RUNTIME" rm -f "$NAME" >/dev/null
	create
}

# Hermes updates between two uses of a container, so every use checks its version. Recreating must act on this checkout's container and on the data directory it was created with.
ensure_running() {
	if exists "$NAME"; then
		owner=$(label "$NAME" t3webapp.worktree)
		[ "$owner" = "$WORKTREE" ] || { echo "Container $NAME belongs to ${owner:-the main checkout}; set T3WEBAPP_NAME and T3WEBAPP_DIR" >&2; exit 1; }
		recorded=$(label "$NAME" t3webapp.dir)
		DIR=${recorded:-$DIR}
		image=$("$RUNTIME" container inspect -f '{{.Config.Image}}' "$NAME")
		if [ "$(label "$NAME" t3webapp.login)" != none ]; then
			recreate "without a login"
			rm -f "$DIR/demo-login.env"
		elif [ "$image" != "$IMAGE" ]; then
			recreate "on $IMAGE"
		fi
	fi
	running "$NAME" || "$RUNTIME" start "$NAME" >/dev/null
	wait_ready
}

# Hermes loads dashboard routes, hooks and the sampler at gateway startup.
restart_box() {
	"$RUNTIME" restart "$NAME" >/dev/null
	wait_ready
	follow
}

on_exit() { trap "$1" EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM; }
release() { trap - EXIT HUP INT TERM; }

project_files() {
	git -C "$REPO" ls-files -z -c -o --exclude-standard -- . ':(exclude).worktrees' ':(exclude).t3webapp' ':(exclude)node_modules' ':(exclude,glob)**/__pycache__/**' \
		':(exclude)artifacts' ':(exclude)harness' ':(exclude)tests' ':(exclude)docs' ':(exclude)tools' ':(exclude)AGENTS.md' > "$1/listed"
	(cd "$REPO" && xargs -0 sh -c 'for f; do if [ -e "$f" ] || [ -L "$f" ]; then printf "%s\0" "$f"; fi; done' sh) < "$1/listed" > "$1/files"
}

# Build and validate the archive before removing the installed plugin; POSIX sh can hide a failed producer in a pipeline.
sync_plugin() {
	staging=$(mktemp -d "${TMPDIR:-/tmp}/t3webapp-sync.XXXXXX")
	on_exit 'rm -rf -- "$staging"'
	project_files "$staging"
	# A tracked file may have become a directory; recursion could include ignored files.
	tar -C "$REPO" --null --no-recursion -T "$staging/files" -cf "$staging/plugin.tar"
	tar -tf "$staging/plugin.tar" | grep -Fqx -- plugin.yaml || { echo "Refusing to sync: the archive holds no plugin.yaml" >&2; exit 1; }
	"$RUNTIME" exec "$NAME" rm -rf "$PLUGIN"
	"$RUNTIME" exec "$NAME" mkdir -p "$PLUGIN"
	"$RUNTIME" exec -i "$NAME" tar -C "$PLUGIN" -xf - < "$staging/plugin.tar"
	rm -rf -- "$staging"
	release
	"$RUNTIME" exec "$NAME" chown -R hermes:hermes "$PLUGIN"
	"$RUNTIME" exec "$NAME" mkdir -p "$ENABLER"
	"$RUNTIME" cp "$HERE/enable-sidebar.js" "$NAME:$ENABLER/plugin.js"
	"$RUNTIME" exec "$NAME" chown -R hermes:hermes "$ENABLER"
}

loopback_config() {
	as_root -v "$DIR/data:/d" --entrypoint /opt/hermes/.venv/bin/python "$IMAGE" -c 'from ruamel.yaml import YAML
yaml, path = YAML(), "/d/config.yaml"
with open(path) as file:
	config = yaml.load(file) or {}
config.setdefault("webapp", {}).update(host="127.0.0.1", port=9121)
with open(path, "w") as file:
	yaml.dump(config, file)'
}

# Pause the shared container so the copy cannot catch its databases mid-write.
clone_main_data() {
	paused=
	if running "$MAIN_NAME" && "$RUNTIME" pause "$MAIN_NAME" >/dev/null; then
		paused=1
		on_exit '"$RUNTIME" unpause "$MAIN_NAME" >/dev/null'
	fi
	rc=0
	as_root -v "$MAIN_DIR/data:/src:ro" -v "$DIR/data:/dst" --entrypoint sh "$IMAGE" -c 'cp -a /src/. /dst/ && sed -i "s|^\( *public_url:\).*|\1 \"http://127.0.0.1:$1\"|" /dst/config.yaml' sh "$PORT" || rc=$?
	if [ -n "$paused" ]; then
		"$RUNTIME" unpause "$MAIN_NAME" >/dev/null
		release
	fi
	return "$rc"
}

create() {
	mkdir -p "$DIR/data"
	# The host user cannot list data a container already owns, which must not pass for empty: cloning would overwrite it.
	if [ -n "$WORKTREE" ] && [ -d "$MAIN_DIR/data" ] && as_root -v "$DIR/data:/d:ro" --entrypoint sh "$IMAGE" -c '[ -z "$(ls -A /d)" ]'; then
		echo "Cloning the data of $MAIN_NAME"
		clone_main_data
	elif ! as_root -v "$DIR/data:/d:ro" --entrypoint test "$IMAGE" -f /d/config.yaml; then
		printf 'webapp:\n  enabled: true\n  public_url: "http://127.0.0.1:%s"\ntelemetry:\n  shared_metrics:\n    enabled: false\n    send: false\n' "$PORT" > "$DIR/data/config.yaml"
	fi
	loopback_config
	# The mounted data directory must never be a real Hermes home.
	"$RUNTIME" run -d --name "$NAME" --label "t3webapp.worktree=$WORKTREE" --label "t3webapp.dir=$DIR" --label t3webapp.login=none -v "$DIR/data:/opt/data:Z" -p "127.0.0.1:$PORT:9120" \
		--entrypoint sh "$IMAGE" -c '/command/s6-setuidgid hermes /opt/hermes/.venv/bin/python -c "$1" & exec /opt/hermes/docker/entrypoint-dispatch.sh gateway run' sh "$FORWARD" >/dev/null
	wait_ready
}

# Removing a worktree loses its PID file, but the profile path still identifies its browser processes.
stop_worktree_browser() {
	for candidate in $(pgrep -f -- '--user-data-dir=' 2>/dev/null || true); do
		! holds_profile "$candidate" "$1/.t3webapp/browser-profile" || kill "$candidate" 2>/dev/null || true
	done
}

# Resolve physical paths to catch aliases of shared data; treat an unresolvable existing directory as shared.
canonical() { (CDPATH= cd -P -- "$1" 2>/dev/null && pwd -P); }
is_shared_dir() {
	[ -d "$1" ] && [ -d "$MAIN_DIR" ] || return 1
	dir=$(canonical "$1") && main=$(canonical "$MAIN_DIR") || return 0
	[ "$dir" = "$main" ]
}

remove_box() {
	! exists "$1" || "$RUNTIME" rm -f "$1" >/dev/null
	[ -n "$2" ] && [ -d "$2" ] || return 0
	! is_shared_dir "$2" || { echo "Kept $2: it is the shared container's data directory, or cannot be resolved" >&2; return 0; }
	[ ! -d "$2/data" ] || as_root -v "$2:/d" --entrypoint rm "$IMAGE" -rf /d/data
	rm -f "$2/demo-login.env"
	rmdir "$2" 2>/dev/null || echo "Kept $2: it holds other files"
}

# Git has no worktree-removal hook to clean up orphaned containers.
prune() {
	for box in $("$RUNTIME" ps -a --filter label=t3webapp.worktree --format '{{.Names}}'); do
		wt=$(label "$box" t3webapp.worktree)
		[ -n "$wt" ] && [ ! -e "$wt/.git" ] || continue
		echo "Removing $box: worktree $wt is gone"
		stop_worktree_browser "$wt"
		remove_box "$box" "$(label "$box" t3webapp.dir)"
	done
}

case "${1:-}" in
setup)
	prune
	if exists "$NAME"; then
		ensure_running
	else
		"$RUNTIME" pull "$IMAGE"
		create
	fi
	sync_plugin
	in_box hermes plugins enable hermes-t3sidebar >/dev/null
	restart_box
	echo "Container $NAME is up on http://127.0.0.1:$PORT; sign a browser in with: $0 login-url"
	if ! in_box test -s /opt/data/auth.json; then
		cat <<EOF
For live turns, sign the container into a dedicated free Nous Portal account (never a personal one), then pick a free model:
  $RUNTIME exec -it --user hermes -e HERMES_HOME=/opt/data $NAME hermes auth add nous --no-browser --label demo
  $RUNTIME exec --user hermes -e HERMES_HOME=/opt/data $NAME hermes config set model.provider nous
  $RUNTIME exec --user hermes -e HERMES_HOME=/opt/data $NAME hermes config set model.default <free model id>
EOF
	fi
	in_box test -f /opt/data/demo/seed_limits.py || echo "Seed invented data with: $0 seed"
	;;
sync)
	ensure_running
	sync_plugin
	restart_box
	;;
seed)
	ensure_running
	"$RUNTIME" exec "$NAME" mkdir -p /opt/data/demo
	for f in seed_limits.py seed_usage.py bootstrap_workspace.sh; do "$RUNTIME" cp "$HERE/$f" "$NAME:/opt/data/demo/$f"; done
	"$RUNTIME" exec "$NAME" chown -R hermes:hermes /opt/data/demo
	# A live follower can race with backfill and write into the history being replaced.
	in_box pkill -f "seed_limits.py follow" || true
	in_box sh /opt/data/demo/bootstrap_workspace.sh
	in_box sh -c 'cd /opt/data/demo && /opt/hermes/.venv/bin/python seed_limits.py backfill && /opt/hermes/.venv/bin/python seed_usage.py'
	follow
	;;
start)
	ensure_running
	follow
	;;
stop)
	stop_browser
	"$RUNTIME" stop "$NAME"
	;;
login-url)
	# Hermes issues one-use launch links that expire after 60 seconds.
	ensure_running >&2
	in_box hermes webapp --no-open --skip-build | sed -n "s|^ *http://127.0.0.1:9121/|http://127.0.0.1:$PORT/|p"
	;;
browser)
	ensure_running
	if ! browser_pid >/dev/null; then
		mkdir -p "$PROFILE" "$BROWSER_DIR/shots"
		chrome=$(node "$HERE/drive.mjs" --chromium)
		# Ubuntu can deny the Chromium sandbox to unprivileged users; this browser is reserved for loopback fixtures.
		nohup "$chrome" --headless=new --no-sandbox --user-data-dir="$PROFILE" --remote-debugging-address=127.0.0.1 --remote-debugging-port="$CDP_PORT" \
			--window-size=1400,900 --no-first-run --no-default-browser-check about:blank > "$BROWSER_DIR/browser.log" 2>&1 &
		echo $! > "$BROWSER_DIR/browser.pid"
		i=0
		until curl -s -o /dev/null "http://127.0.0.1:$CDP_PORT/json/version"; do
			i=$((i + 1))
			[ "$i" -lt 100 ] || { echo "Test browser did not open CDP port $CDP_PORT; see $BROWSER_DIR/browser.log" >&2; exit 1; }
			sleep 0.1
		done
	fi
	link=$(in_box hermes webapp --no-open --skip-build | sed -n "s|^ *http://127.0.0.1:9121/|http://127.0.0.1:$PORT/|p")
	# The enable helper reloads a first-run profile and can destroy the execution context during evaluation.
	T3WEBAPP_URL=$link drive 'await page.goto(process.env.T3WEBAPP_URL);
		// The redesigned shell keeps the sidebar hidden until it is asked for, and first covers the page with a welcome screen.
		const ready = () => {
			if (JSON.parse(localStorage.getItem("hermes.desktop.pluginDecisions.v2") || "{}")["hermes-t3sidebar"] === false) return true;
			[...document.querySelectorAll("button")].find(button => /^Let.s get to work$/.test(button.textContent.trim()))?.click();
			if (document.querySelector("aside.sf")) return true;
			window.__HERMES_PLUGIN_SDK__?.host.revealPane?.("hermes-t3sidebar:sidebar");
			return false;
		};
		for (let i = 0; i < 60; i++) {
			try { if (await page.evaluate(ready)) return page.url(); } catch (_) { /* the reload replaced the page mid-read */ }
			await page.waitForTimeout(500);
		}
		throw new Error("The Webapp did not show the sidebar within 30 s");' >/dev/null
	echo "Test browser signed in to http://127.0.0.1:$PORT (CDP port $CDP_PORT, profile $PROFILE); drive it with: $0 drive '<code>'"
	;;
drive)
	shift
	drive "$@"
	;;
browser-reset)
	stop_browser
	rm -rf -- "$PROFILE"
	echo "Erased $PROFILE; $0 browser starts a blank one"
	;;
status)
	"$RUNTIME" ps -a --filter "name=^$NAME\$" --format '{{.Names}} {{.Status}} {{.Ports}}'
	;;
destroy)
	# The shared container holds the dedicated test-account login that worktrees clone.
	[ "$NAME" != "$MAIN_NAME" ] || { echo "Refusing to destroy the shared container $MAIN_NAME" >&2; exit 1; }
	! is_shared_dir "$DIR" || { echo "Refusing to destroy $NAME: its data directory $DIR is the shared container's, or cannot be resolved; set T3WEBAPP_DIR" >&2; exit 1; }
	stop_browser
	rm -rf -- "$BROWSER_DIR"
	remove_box "$NAME" "$DIR"
	;;
prune)
	prune
	;;
*)
	sed -n '2,4p' "$0" | sed 's/^# //'
	exit 2
	;;
esac
