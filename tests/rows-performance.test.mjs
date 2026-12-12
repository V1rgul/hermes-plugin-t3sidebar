import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeRows, mergeStored, overlayLive, aliases, durableId, visibleSource } from '../desktop/plugin.js';

function reference(rich, extra = [], live = [], extraRich = false, archives = []) {
	const rows = new Map();
	for (const row of [...extra.map(r => ({ ...r, _limited: !extraRich })), ...rich.map(r => ({ ...r, _limited: false })), ...archives.map(r => ({ ...r, _limited: false }))]) {
		const key = durableId(row), previousKey = rows.has(key) ? key : [...rows.keys()].find(id => aliases(rows.get(id)).some(alias => aliases(row).includes(alias))), previous = rows.get(previousKey);
		if (!key || !visibleSource(row)) continue;
		if (previousKey && previousKey !== key) rows.delete(previousKey);
		rows.set(key, { ...previous, ...row, _lineage_ids: [...new Set([...(previous ? aliases(previous) : []), ...aliases(row)])] });
	}
	const known = new Set([...rows.values()].flatMap(aliases));
	for (const item of live) {
		if (!visibleSource(item) || !item.session_key || known.has(item.session_key)) continue;
		const row = { ...item, id: item.session_key, _limited: true, _liveOnly: true };
		rows.set(row.id, row); known.add(row.id);
	}
	return [...rows.values()];
}

test('indexed lineage merge preserves baseline ordering, rich/archive precedence and collisions', () => {
	let seed = 12345;
	const random = max => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max; };
	let otherSeed = 54321;
	const other = max => { otherSeed = (Math.imul(otherSeed, 1664525) + 1013904223) >>> 0; return otherSeed % max; };
	for (let run = 0; run < 120; run++) {
		const sets = Array.from({ length: 3 }, () => Array.from({ length: 35 }, () => ({ id: `id${random(18)}`, _lineage_root_id: random(3) ? undefined : `id${random(18)}`, _lineage_ids: Array.from({ length: random(3) }, () => `id${random(18)}`), title: `Version ${random(1000)}`, source: random(10) ? 'desktop' : 'cron', archived: !!random(2) })));
		const live = Array.from({ length: 4 }, () => ({ session_key: `id${random(25)}`, source: 'desktop' }));
		assert.deepEqual(mergeRows(sets[0], sets[1], live, true, sets[2]), reference(sets[0], sets[1], live, true, sets[2]));
		// Use a separate seed sequence so extra overlay passes do not change the lineage parity cases.
		const base = mergeStored(sets[0], sets[1], true, sets[2]), frozen = structuredClone(base);
		assert.deepEqual(base.known, new Set(base.rows.flatMap(aliases)), 'runtime coverage must track every alias after row replacements');
		for (const snapshot of [live, ...Array.from({ length: 3 }, () => Array.from({ length: other(6) }, () => ({ session_key: `id${other(25)}`, source: other(8) ? 'desktop' : 'cron' })))]) {
			assert.deepEqual(overlayLive(base, snapshot), reference(sets[0], sets[1], snapshot, true, sets[2]));
		}
		assert.deepEqual(base, frozen, 'an overlay never changes the stored merge it reads');
	}
});

test('a stored merge reused under successive live snapshots matches the unsplit merge, runtime fill-in and ambiguous runtimes included', () => {
	const rich = [{ id: 'fill', message_count: 0, provider: 'auto' }, { id: 'ambiguous', message_count: 0 }];
	const extra = [{ id: 'older', message_count: 2 }];
	const archives = [{ id: 'archive', archived: true, message_count: 3, cwd: '/old', project: { id: 'old' }, provider: 'anthropic' }];
	const project = { id: 'p' }, secondProject = { id: 'p2' }, home = { is_home: true };
	const workspace = { cwd: '/project', project, provider: 'anthropic' };
	const otherWorkspace = { cwd: '/second', project: secondProject, provider: 'openai-codex' };
	const base = mergeStored(rich, extra, true, archives), original = structuredClone(base);
	const savedArchive = ['archive', '/old', { id: 'old' }, 'anthropic'];
	const projectFields = rows => rows.map(row => [row.id, row.cwd, row.project, row.provider]);
	for (const [label, live, expected] of [
		['unique and conflicting runtimes', [
			{ session_key: 'fill', ...workspace }, { session_key: 'ambiguous', ...workspace },
			{ session_key: 'ambiguous', ...otherWorkspace }, { session_key: 'older', provider: 'openai-codex' },
			{ session_key: 'new' }, { session_key: 'internal', source: 'cron' }
		], [
			['older', undefined, undefined, 'openai-codex'], ['fill', '/project', project, 'anthropic'],
			['ambiguous', undefined, undefined, undefined], savedArchive, ['new', undefined, undefined, undefined]
		]],
		['changed workspace and provider', [
			{ session_key: 'fill', ...otherWorkspace }, { session_key: 'ambiguous', cwd: null, project: home, provider: 'unknown' },
			{ session_key: 'archive', ...otherWorkspace }
		], [
			['older', undefined, undefined, undefined], ['fill', '/second', secondProject, 'openai-codex'],
			['ambiguous', null, home, undefined], savedArchive
		]],
		['no runtime', [], [
			['older', undefined, undefined, undefined], ['fill', undefined, undefined, 'auto'],
			['ambiguous', undefined, undefined, undefined], savedArchive
		]]
	]) {
		const split = overlayLive(base, live);
		assert.deepEqual(projectFields(split), expected, label);
		assert.deepEqual(split, mergeRows(rich, extra, live, true, archives), label);
		assert.deepEqual(base, original, `${label} must not change the reused stored merge`);
		if (label === 'unique and conflicting runtimes') {
			assert.equal(split.at(-1)._liveOnly, true);
			assert.equal(split.at(-1)._limited, true);
		}
	}
});

test('a live-only row keeps its resolved_id, so a runtime keyed on that id lends it its provider, in both forms and without reordering', () => {
	const live = [{ id: 'first', session_key: 'only', resolved_id: 'borrow' }, { id: 'second', session_key: 'borrow', provider: 'real' }];
	for (const [form, rows] of [['split', overlayLive(mergeStored([]), live)], ['unsplit', mergeRows([], [], live)]]) {
		assert.deepEqual(rows.map(row => [row.id, row.resolved_id, row.provider]), [['only', 'borrow', 'real'], ['borrow', undefined, 'real']], form);
	}
});

test('a stored row no runtime matches is the very same object in every overlay of one stored merge', () => {
	const stored = mergeStored([{ id: 'card', title: 'written', provider: 'fixed', message_count: 1 }, { id: 'other', title: 'busy' }]);
	const quiet = overlayLive(stored, [{ session_key: 'another' }]), busy = overlayLive(stored, [{ id: 'run', session_key: 'other', status: 'working', provider: 'real' }]);
	assert.strictEqual(quiet[0], stored.rows[0]);
	assert.strictEqual(busy[0], stored.rows[0]);
	assert.equal(busy[1].provider, 'real', 'the matched row did take the runtime\'s provider');
});


test('merging unique history visits lineage arrays linearly instead of rescanning all prior rows', () => {
	let iterations = 0;
	const rows = Array.from({ length: 500 }, (_, index) => {
		const id = `session${index}`, lineage = [id];
		lineage[Symbol.iterator] = function* () { iterations++; yield id; };
		return { id, _lineage_ids: lineage };
	});
	assert.equal(mergeRows(rows).length, rows.length);
	assert.ok(iterations <= rows.length * 8, `lineage scans: ${iterations} for ${rows.length} rows`);
});
