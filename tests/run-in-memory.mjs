// Runs one test command with TMPDIR on a private directory in memory, then removes it.
// The suites write thousands of scratch SQLite files and fsync them: on a disk shared with other jobs, each fsync can stall for seconds, which made whole runs several times slower and tripped readiness deadlines. In memory fsync costs nothing, and removing the directory also removes whatever a killed fixture left behind.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MEMORY = '/dev/shm';
const NEEDED_BYTES = 1024 ** 3;

function base() {
	try {
		const { bavail, bsize } = statfsSync(MEMORY);
		// A container's default 64 MB /dev/shm would fill up, so fall back to the usual temporary directory.
		if (bavail * bsize >= NEEDED_BYTES) return MEMORY;
	} catch (_) {}
	return tmpdir();
}

const scratch = mkdtempSync(join(base(), 'hermes-t3sidebar-test-'));
const [command, ...args] = process.argv.slice(2);
const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch, T3SIDEBAR_OUTER_TMPDIR: tmpdir() } });
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => child.kill(name));
const cleanUp = () => rmSync(scratch, { recursive: true, force: true });
child.once('error', error => { cleanUp(); console.error(error.message); process.exit(127); });
child.once('exit', (code, signal) => {
	cleanUp();
	process.exit(code ?? 128 + (signal === 'SIGINT' ? 2 : signal === 'SIGHUP' ? 1 : 15));
});
