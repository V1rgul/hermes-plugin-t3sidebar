import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeRows, mergeStored, overlayLive, aliases, durableId, visibleSource, isEmptySession } from '../desktop/plugin.js';

// Frozen pre-optimization semantics, including direct-key priority and first alias match.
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
		// The split form on the same cases: one stored merge, overlaid with this live array and others drawn from a separate sequence, so the cases above stay the same.
		const base = mergeStored(sets[0], sets[1], true, sets[2]), frozen = structuredClone(base);
		for (const snapshot of [live, ...Array.from({ length: 3 }, () => Array.from({ length: other(6) }, () => ({ session_key: `id${other(25)}`, source: other(8) ? 'desktop' : 'cron' })))]) {
			assert.deepEqual(overlayLive(base, snapshot), reference(sets[0], sets[1], snapshot, true, sets[2]));
		}
		assert.deepEqual(base, frozen, 'an overlay never changes the stored merge it reads');
	}
});

// mergeRows as it was before the stored merge and the live overlay were split, runtime fill-in included (d270d27).
const knownWorkspace = row => typeof row.cwd === 'string' || row.project?.is_home === true;
const knownProvider = value => typeof value === 'string' && value.trim().length > 0 && !/^(auto|unknown|default|none)$/i.test(value.trim());
function unsplit(rich, extra = [], live = [], extraRich = false, archives = []) {
	const rows = new Map(), aliasIndex = new Map(), order = new Map();
	let sequence = 0;
	for (const [list, limited] of [[extra, !extraRich], [rich, false], [archives, false]]) for (const row of list) {
		const key = durableId(row);
		if (!key || !visibleSource(row)) continue;
		const incoming = aliases(row);
		let previousKey = rows.has(key) ? key : undefined;
		if (previousKey === undefined) {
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
	const known = new Set([...rows.values()].flatMap(aliases)), byStoredId = new Map();
	for (const item of live) {
		if (!visibleSource(item) || !item.session_key) continue;
		byStoredId.set(item.session_key, byStoredId.has(item.session_key) ? null : item);
		if (known.has(item.session_key)) continue;
		const row = { ...item, id: item.session_key, _limited: !knownWorkspace(item), _liveOnly: true };
		rows.set(row.id, row); known.add(row.id);
	}
	return [...rows.values()].map(row => {
		const runtime = byStoredId.get(row.resolved_id || row.id);
		if (!runtime) return row;
		const fields = {};
		if (isEmptySession(row, [runtime]) && knownWorkspace(runtime) && runtime.project) Object.assign(fields, { cwd: runtime.cwd ?? null, project: runtime.project });
		if (!knownProvider(row.provider) && knownProvider(runtime.provider)) fields.provider = runtime.provider;
		return { ...row, ...fields };
	});
}

test('a stored merge reused under successive live snapshots matches the unsplit merge, runtime fill-in and ambiguous runtimes included', () => {
	let seed = 777;
	const random = max => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max; };
	const statuses = ['idle', 'working', 'waiting', 'starting'], providers = [null, 'auto', 'anthropic', 'openai-codex'];
	for (let run = 0; run < 120; run++) {
		const sets = Array.from({ length: 3 }, () => Array.from({ length: 35 }, () => ({ id: `id${random(18)}`, _lineage_root_id: random(3) ? undefined : `id${random(18)}`,
			_lineage_ids: Array.from({ length: random(3) }, () => `id${random(18)}`), ...(random(4) ? {} : { resolved_id: `id${random(18)}` }), title: `Version ${random(1000)}`,
			source: random(10) ? 'desktop' : 'cron', archived: !!random(2), message_count: random(3), provider: providers[random(4)], ...(random(4) ? { cwd: `/p${random(3)}` } : {}) })));
		const base = mergeStored(sets[0], sets[1], true, sets[2]), frozen = structuredClone(base);
		for (let snapshot = 0; snapshot < 4; snapshot++) {
			// Repeated keys make ambiguous runtimes; Home projects and providers exercise the fill-in.
			const live = Array.from({ length: random(7) }, () => ({ id: `rt${random(9)}`, session_key: `id${random(25)}`, source: random(8) ? 'desktop' : 'cron', status: statuses[random(4)],
				message_count: random(2), provider: providers[random(4)], ...(random(3) ? {} : { cwd: null, project: { is_home: true } }), ...(random(5) ? {} : { cwd: `/p${random(3)}`, project: { id: 'p' } }) }));
			assert.deepEqual(overlayLive(base, live), unsplit(sets[0], sets[1], live, true, sets[2]));
			assert.deepEqual(mergeRows(sets[0], sets[1], live, true, sets[2]), unsplit(sets[0], sets[1], live, true, sets[2]));
			assert.deepEqual(base, frozen, 'an overlay never changes the stored merge it reads');
		}
	}
});

test('a live-only row keeps its resolved_id, so a runtime keyed on that id lends it its provider, in both forms and without reordering', () => {
	// No stored history: both rows are live-only. The first resolves to the second's session, whose runtime knows the provider.
	const live = [{ id: 'first', session_key: 'only', resolved_id: 'borrow' }, { id: 'second', session_key: 'borrow', provider: 'real' }];
	for (const [form, rows] of [['split', overlayLive(mergeStored([]), live)], ['unsplit', mergeRows([], [], live)]]) {
		assert.deepEqual(rows.map(row => [row.id, row.resolved_id, row.provider]), [['only', 'borrow', 'real'], ['borrow', undefined, 'real']], form);
	}
});

test('a stored row no runtime matches is the very same object in every overlay of one stored merge', () => {
	// Overlays run on every runtime poll; a row nothing lends a field to is not copied again.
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
