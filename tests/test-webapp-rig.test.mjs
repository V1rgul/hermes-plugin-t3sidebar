// Isolate the rig's HOME and runtime so tests cannot reach real containers, demo data, or browser profiles.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../tools/test-webapp/', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 't3webapp-rig-'));
after(() => rmSync(root, { recursive: true, force: true }));

const server = createServer((request, response) => { response.writeHead(200); response.end('ok'); });
await new Promise(done => server.listen(0, '127.0.0.1', done));
server.unref();
const port = String(server.address().port);

const stub = join(root, 'runtime.sh');
writeFileSync(stub, `#!/bin/sh
{ printf '%s\\037' "$@"; printf '\\n'; } >> "$STUB_LOG"
[ -z "$XDG_DATA_HOME" ] || { echo 'another container store' >&2; exit 1; }
case "$1 $2" in
'container inspect')
	if [ "$3" = -f ]; then
		case "$4" in
		*State.Running*) case " $STUB_RUNNING " in *" $5 "*) echo true;; *) echo false;; esac;;
		*t3webapp.worktree*) printf '%s\\n' "$STUB_LABEL_WORKTREE";;
		*t3webapp.dir*) printf '%s\\n' "$STUB_LABEL_DIR";;
		*t3webapp.login*) echo none;;
		*Config.Image*) printf '%s\\n' "$STUB_IMAGE";;
		*) exit 1;;
		esac
		exit 0
	fi
	case " $STUB_EXISTING " in *" $3 "*) exit 0;; esac
	exit 1;;
'ps -a') [ -z "$STUB_PS" ] || printf '%s\\n' "$STUB_PS"; exit 0;;
esac
case "$*" in
pull*) [ -z "$STUB_OFFLINE" ] || exit 1;;
*'tar -C /opt/data/plugins/hermes-t3sidebar -xf -'*) cat > "$STUB_TAR";;
*' test '*) exit 1;;
*'ls -A /d'*) [ -z "$STUB_DATA" ] || exit 1;;
*'cp -a /src/.'*) [ -z "$STUB_INTERRUPT" ] || kill -TERM "$PPID";;
esac
exit 0
`);
chmodSync(stub, 0o755);

const run = (command, args, options = {}) => new Promise(resolve => {
  execFile(command, args, { encoding: 'utf8', ...options }, (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }));
});
const git = (cwd, ...args) => run('git', ['-c', 'user.name=Rig', '-c', 'user.email=rig@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd, env: { PATH: process.env.PATH, HOME: join(root, 'home') } });
const write = (path, text = '') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };

let checkouts = 0;
// The rig derives its checkout from its own path, so make a scratch copy rather than invoking the original.
async function checkout(files = {}) {
  const repo = join(root, `checkout-${++checkouts}`);
  for (const name of ['t3webapp.sh', 'enable-sidebar.js']) { write(join(repo, 'tools/test-webapp', name)); copyFileSync(join(source, name), join(repo, 'tools/test-webapp', name)); }
  for (const [path, text] of Object.entries({ 'plugin.yaml': 'name: hermes-t3sidebar\n', ...files })) write(join(repo, path), text);
  assert.equal((await git(repo, 'init', '-q')).code, 0);
  assert.equal((await git(repo, 'add', '-A')).code, 0);
  assert.equal((await git(repo, 'commit', '-q', '-m', 'fixture')).code, 0);
  return repo;
}

async function rig(repo, args, env = {}) {
  const log = join(root, `runtime-${checkouts}-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
  writeFileSync(log, '');
  const result = await run('sh', [join(repo, 'tools/test-webapp/t3webapp.sh'), ...args], { cwd: repo, timeout: 30000, env: {
    PATH: process.env.PATH, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), T3WEBAPP_RUNTIME: stub, T3WEBAPP_PORT: port, T3WEBAPP_IMAGE: 'stub.invalid/hermes',
    STUB_LOG: log, STUB_TAR: join(root, 'sync.tar'), ...env
  } });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => line.split('\x1f').slice(0, -1));
  return { ...result, calls };
}
mkdirSync(join(root, 'tmp'), { recursive: true });
const shared = join(root, 'home/t3sidebar-demo');

function assertScratchVolumes(calls) {
  for (const call of calls) for (let i = 0; i < call.length - 1; i++) if (call[i] === '-v') assert.equal(call[i + 1].startsWith(root + '/'), true, `volume outside scratch: ${call[i + 1]}`);
}

test('destroy refuses the shared data directory whatever the container name or spelling, and a directory it cannot resolve', async () => {
  const repo = await checkout();
  write(join(shared, 'data/state.db'), 'shared');
  write(join(shared, 'demo-login.env'), 'invented marker');
  const alias = join(root, 'shared-alias');
  symlinkSync(shared, alias);
  const locked = join(root, 'locked-demo');
  write(join(locked, 'data/state.db'), 'locked');
  chmodSync(locked, 0);
  try {
    // Root can enter the locked directory; the kernel resolves a symlink followed by .. to the target's parent.
    const other = dir => ({ T3WEBAPP_NAME: 't3demo-other', T3WEBAPP_DIR: dir });
    for (const env of [{ T3WEBAPP_NAME: 't3demo-other' }, other(`${shared}/`), other(`${root}/home/./t3sidebar-demo`), other(alias), other(`${alias}/../t3sidebar-demo`), ...(process.getuid() === 0 ? [] : [other(locked)]), {}]) {
      const result = await rig(repo, ['destroy'], { STUB_EXISTING: 't3demo-other t3demo', ...env });
      assert.equal(result.code, 1, JSON.stringify(env));
      assert.match(result.stderr, /Refusing to destroy/);
      assert.deepEqual(result.calls.filter(call => call[0] === 'rm' || call[0] === 'run'), []);
      assert.equal(existsSync(join(shared, 'demo-login.env')), true, JSON.stringify(env));
    }
  } finally { chmodSync(locked, 0o755); }
  assert.equal(readFileSync(join(shared, 'data/state.db'), 'utf8'), 'shared');
});

test('destroy of a container whose data directory is missing removes only the container', async () => {
  const repo = await checkout();
  const result = await rig(repo, ['destroy'], { STUB_EXISTING: 't3demo-gone', T3WEBAPP_NAME: 't3demo-gone', T3WEBAPP_DIR: join(root, 'missing-demo') });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.calls.filter(call => call[0] === 'rm' || call[0] === 'run').map(call => call.join(' ')), ['rm -f t3demo-gone']);
});

test('destroy removes a container and its own data directory', async () => {
  const repo = await checkout();
  const own = join(root, 'own-demo');
  write(join(own, 'data/state.db'), 'own');
  write(join(repo, '.t3webapp/shots/a.png'), 'png');
  const result = await rig(repo, ['destroy'], { STUB_EXISTING: 't3demo-own', T3WEBAPP_NAME: 't3demo-own', T3WEBAPP_DIR: own });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.calls.filter(call => call[0] === 'rm').map(call => call.join(' ')), ['rm -f t3demo-own']);
  assert.deepEqual(result.calls.filter(call => call[0] === 'run').map(call => call.join(' ')), [`run --rm --security-opt label=disable -v ${own}:/d --entrypoint rm stub.invalid/hermes -rf /d/data`]);
  assert.equal(existsSync(join(repo, '.t3webapp')), false);
  assertScratchVolumes(result.calls);
});

const gitignore = readFileSync(fileURLToPath(new URL('../.gitignore', import.meta.url)), 'utf8');
const tarList = async archive => (await run('tar', ['-tf', archive])).stdout.split('\n').filter(Boolean).sort();

test('sync copies tracked and unignored project files with their uncommitted edits, and nothing ignored or development-only', async () => {
  const repo = await checkout({ '.gitignore': gitignore, '__init__.py': '', 'desktop/plugin.js': 'committed', 'tests/a.test.mjs': '', 'docs/a.md': '', 'harness/app.mjs': '', 'AGENTS.md': '', 'artifacts/notes.txt': '', 'gone.py': '' });
  write(join(repo, 'desktop/plugin.js'), 'uncommitted edit');
  rmSync(join(repo, 'gone.py'));
  for (const path of ['new_module.py', 'name with space.py', 'odd \'"$name\n.py', '.scratch/capture.json', 'usage.sqlite3', '.venv/lib.py', '__pycache__/x.pyc', '.t3webapp/shots/a.png', 'node_modules/react/index.js', '.worktrees/other/plugin.yaml']) write(join(repo, path), 'x');
  const result = await rig(repo, ['sync'], { STUB_RUNNING: 't3demo' });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await tarList(join(root, 'sync.tar')), ['.gitignore', '__init__.py', 'desktop/plugin.js', 'name with space.py', 'new_module.py', 'odd \'"$name\\n.py', 'plugin.yaml']);
  assert.equal((await run('tar', ['-xOf', join(root, 'sync.tar'), 'desktop/plugin.js'])).stdout, 'uncommitted edit');
  assertScratchVolumes(result.calls);
});

test('sync copies the listed files of a directory that replaced a tracked file, not its ignored ones', async () => {
  const repo = await checkout({ '.gitignore': gitignore, 'payload': 'tracked file' });
  rmSync(join(repo, 'payload'));
  write(join(repo, 'payload/new.py'), 'new project file');
  write(join(repo, 'payload/ignored.sqlite3'), 'ignored');
  const result = await rig(repo, ['sync'], { STUB_RUNNING: 't3demo' });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual((await tarList(join(root, 'sync.tar'))).filter(name => name.startsWith('payload/')), ['payload/', 'payload/new.py']);
});

test('sync keeps the installed plugin when the archive cannot be built, and leaves no temporary file', async () => {
  const repo = await checkout({ '__init__.py': '', 'unreadable.py': 'x' });
  chmodSync(join(repo, 'unreadable.py'), 0);
  try {
    const result = await rig(repo, ['sync'], { STUB_RUNNING: 't3demo' });
    assert.notEqual(result.code, 0);
    assert.deepEqual(result.calls.filter(call => call[0] === 'exec' || call[0] === 'restart').map(call => call.join(' ')), []);
  } finally { chmodSync(join(repo, 'unreadable.py'), 0o644); }
  assert.deepEqual(readdirSync(join(root, 'tmp')), []);
  const result = await rig(repo, ['sync'], { STUB_RUNNING: 't3demo' });
  assert.equal(result.code, 0, result.stderr);
  const plugin = result.calls.filter(call => call.includes('/opt/data/plugins/hermes-t3sidebar')).map(call => call.slice(0, 4).join(' '));
  assert.deepEqual(plugin.slice(0, 3), ['exec t3demo rm -rf', 'exec t3demo mkdir -p', 'exec -i t3demo tar']);
  assert.deepEqual(readdirSync(join(root, 'tmp')), []);
});

test('sync refuses an archive without a plugin.yaml, even with a name that differs only where a pattern would match anything', async () => {
  const repo = await checkout({ '__init__.py': '', 'pluginXyaml': 'not a manifest' });
  rmSync(join(repo, 'plugin.yaml'));
  const result = await rig(repo, ['sync'], { STUB_RUNNING: 't3demo' });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Refusing to sync/);
  assert.deepEqual(result.calls.filter(call => call[0] === 'exec' || call[0] === 'restart').map(call => call.join(' ')), []);
});

async function worktree() {
  const main = await checkout({ '__init__.py': '' });
  const path = join(root, `worktree-${checkouts}`, 'feature');
  assert.equal((await git(main, 'worktree', 'add', '-q', path)).code, 0);
  write(join(shared, 'data/state.db'), 'shared');
  return path;
}
const pauses = calls => calls.filter(call => call[0] === 'pause' || call[0] === 'unpause').map(call => call.join(' '));

test('an interrupted worktree setup unpauses the shared container it paused, and only that', async () => {
  const interrupted = await rig(await worktree(), ['setup'], { STUB_RUNNING: 't3demo', STUB_INTERRUPT: '1' });
  assert.equal(interrupted.code, 143, interrupted.stderr);
  assert.deepEqual(pauses(interrupted.calls), ['pause t3demo', 'unpause t3demo']);
  const completed = await rig(await worktree(), ['setup'], { STUB_RUNNING: 't3demo' });
  assert.equal(completed.code, 0, completed.stderr);
  assert.deepEqual(pauses(completed.calls), ['pause t3demo', 'unpause t3demo']);
  const stopped = await rig(await worktree(), ['setup'], { STUB_RUNNING: '', STUB_INTERRUPT: '1' });
  assert.notEqual(stopped.code, 0);
  assert.deepEqual(pauses(stopped.calls), []);
  for (const result of [interrupted, completed, stopped]) assertScratchVolumes(result.calls);
});

test('a container follows the Hermes installed on the machine, and a failed download keeps the old one', async () => {
  const repo = await checkout({ '__init__.py': '' }), bin = join(root, 'bin');
  write(join(bin, 'hermes'), '#!/bin/sh\necho "Hermes Agent v1.2.3 (2026.1.2) · stable · local abc"\necho "Install method: git"\n');
  chmodSync(join(bin, 'hermes'), 0o755);
  // An agent's own desktop profile must not select another container store.
  const env = { PATH: `${bin}:${process.env.PATH}`, T3WEBAPP_IMAGE: '', XDG_DATA_HOME: join(root, 'agent-desktop'), STUB_EXISTING: 't3demo', STUB_RUNNING: 't3demo' };
  const image = version => `docker.io/nousresearch/hermes-agent:${version}`;
  const recreated = calls => calls.filter(call => ['pull', 'rm'].includes(call[0]) || call[0] === 'run' && call[1] === '-d').map(call => call[0] === 'run' ? `run ${call.find(arg => arg.includes('hermes-agent'))}` : call.join(' '));
  const outdated = await rig(repo, ['sync'], { ...env, STUB_IMAGE: image('v1.2.2') });
  assert.equal(outdated.code, 0, outdated.stderr);
  assert.deepEqual(recreated(outdated.calls), [`pull ${image('v1.2.3')}`, 'rm -f t3demo', `run ${image('v1.2.3')}`]);
  assertScratchVolumes(outdated.calls);
  const mounted = calls => calls.find(call => call[0] === 'run' && call[1] === '-d').find(arg => arg.endsWith(':/opt/data:Z'));
  const elsewhere = join(root, 'custom-demo');
  const custom = await rig(repo, ['sync'], { ...env, STUB_IMAGE: image('v1.2.2'), STUB_LABEL_DIR: elsewhere });
  assert.equal(mounted(custom.calls), `${elsewhere}/data:/opt/data:Z`, 'the container keeps the data directory it was created with');
  const foreign = await rig(repo, ['sync'], { ...env, STUB_IMAGE: image('v1.2.2'), STUB_LABEL_WORKTREE: '/another/worktree' });
  assert.equal(foreign.code, 1);
  assert.match(foreign.stderr, /belongs to \/another\/worktree/);
  assert.deepEqual(recreated(foreign.calls), []);
  const linked = await worktree(), own = { ...env, T3WEBAPP_NAME: 't3demo-own', STUB_EXISTING: 't3demo-own', STUB_RUNNING: 't3demo-own', STUB_IMAGE: image('v1.2.2'), STUB_LABEL_WORKTREE: linked };
  const kept = await rig(linked, ['sync'], { ...own, STUB_DATA: '1' });
  assert.equal(kept.code, 0, kept.stderr);
  assert.equal(recreated(kept.calls).length, 3);
  assert.equal(kept.calls.some(call => call.join(' ').includes('cp -a /src/.')), false, 'the shared data never overwrites a worktree\'s own');
  const current = await rig(repo, ['sync'], { ...env, STUB_IMAGE: image('v1.2.3') });
  assert.equal(current.code, 0, current.stderr);
  assert.deepEqual(recreated(current.calls), []);
  const offline = await rig(repo, ['sync'], { ...env, STUB_IMAGE: image('v1.2.2'), STUB_OFFLINE: '1' });
  assert.notEqual(offline.code, 0);
  assert.deepEqual(recreated(offline.calls), [`pull ${image('v1.2.3')}`]);
  write(join(bin, 'hermes'), '#!/bin/sh\nexit 1\n');
  const unknown = await rig(repo, ['sync'], env);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /set T3WEBAPP_IMAGE/);
});

test('prune stops only the browser whose profile argument is exactly the gone worktree\'s', async () => {
  const repo = await checkout();
  const gone = join(root, 'gone/wt.1'), data = join(root, 'gone-data');
  write(join(data, 'data/state.db'), 'x');
  const profiles = { target: `${gone}/.t3webapp/browser-profile`, longer: `${gone}/.t3webapp/browser-profile-other`, pattern: `${join(root, 'gone/wtx1')}/.t3webapp/browser-profile` };
  const args = { ...Object.fromEntries(Object.entries(profiles).map(([name, profile]) => [name, `--user-data-dir=${profile}`])), embedded: `not-a-profile\n--user-data-dir=${profiles.target}\nnot-a-profile`, quoted: `run chrome --user-data-dir=${profiles.target} --headless`, rewritten: 'last' };
  // Chromium replaces its whole command line with one space-joined argument.
  const rewritten = `chrome --headless=new --user-data-dir=${profiles.target} --no-first-run`;
  const browsers = Object.fromEntries(Object.entries(args).map(([name, arg]) => [name,
    spawn(process.execPath, ['-e', 'process.send("ready"); setInterval(() => {}, 1000)', '--', arg], { argv0: name === 'rewritten' ? rewritten : undefined, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })]));
  const ended = Object.fromEntries(Object.entries(browsers).map(([name, child]) => [name, new Promise(resolve => child.once('close', (code, signal) => resolve(signal)))]));
  try {
    const signal = AbortSignal.timeout(30000);
    await Promise.all(Object.entries(browsers).map(async ([name, child]) => {
      const [message] = await Promise.race([once(child, 'message', { signal }), ended[name].then(() => assert.fail(`${name} exited before readiness`))]);
      assert.equal(message, 'ready');
      const argv = readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').split('\0').slice(0, -1);
      assert.equal(argv.at(-1), args[name]);
    }));
    const result = await rig(repo, ['prune'], { STUB_PS: 't3demo-gone', STUB_EXISTING: 't3demo-gone', STUB_LABEL_WORKTREE: gone, STUB_LABEL_DIR: data });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Removing t3demo-gone: worktree .* is gone/);
    let killDeadline;
    try {
      const deadline = new Promise((_, reject) => { killDeadline = setTimeout(() => reject(new Error('prune did not stop the target browser')), 30000); });
      assert.equal(await Promise.race([ended.target, deadline]), 'SIGTERM');
      assert.equal(await Promise.race([ended.rewritten, deadline]), 'SIGTERM');
    } finally { clearTimeout(killDeadline); }
    assert.equal(browsers.longer.exitCode === null && browsers.longer.signalCode === null, true);
    assert.equal(browsers.pattern.exitCode === null && browsers.pattern.signalCode === null, true);
    assert.equal(browsers.embedded.exitCode === null && browsers.embedded.signalCode === null, true);
    assert.equal(browsers.quoted.exitCode === null && browsers.quoted.signalCode === null, true, 'a process that only mentions the profile is not the browser');
    assertScratchVolumes(result.calls);
  } finally {
    for (const child of Object.values(browsers)) child.kill('SIGKILL');
    await Promise.all(Object.values(ended));
  }
});
