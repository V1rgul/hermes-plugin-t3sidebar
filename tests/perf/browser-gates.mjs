
export function selectSuites(suites, only) {
  if (only === undefined) return suites;
  const names = only.split(',').map(name => name.trim()).filter(Boolean);
  const unknown = names.filter(name => !suites.some(suite => suite.name === name));
  if (unknown.length) throw new Error(`unknown suite ${unknown.join(', ')} (known: ${suites.map(suite => suite.name).join(', ')})`);
  if (!names.length) throw new Error('--only selects no suite');
  return suites.filter(suite => names.includes(suite.name));
}

export const COUNT_ROUNDS = 3;
const countMetrics = ['cardRenders', 'mounted', 'componentRenders'];

export function measurementFailures({ results, steady, suites, rounds, compare, errors = [] }) {
  const failures = errors.map(error => `page error ${error}`);
  for (const variant of compare ? ['candidate', 'baseline'] : ['candidate']) {
    const totals = {};
    // A failure before the label is known lives under a key absent from the candidate.
    for (const [key, entry] of Object.entries(results[variant] || {})) {
      const [suite] = key.split('/'), n = entry.samples?.length || 0;
      totals[suite] = (totals[suite] || 0) + n;
      if (entry.error !== undefined) failures.push(`${key}: ${variant} error (${entry.error})`);
      else if (!n || n % rounds || entry.gaps?.length !== n || !entry.samples.every(Number.isFinite) || !entry.gaps.every(Number.isFinite)) failures.push(`${key}: ${variant} incomplete timings`);
      else if (Object.keys(entry.countRounds || {}).length !== COUNT_ROUNDS || !countMetrics.every(metric => Number.isFinite(entry.counts?.[metric]))) failures.push(`${key}: ${variant} incomplete counts`);
    }
    // Repeated actions can share one key (focus) or split into separate keys (fold open/close).
    for (const { name, ops } of suites) {
      if (!Number.isFinite(steady[variant]?.[name])) failures.push(`${name}: ${variant} missing cards mounted at rest`);
      if (totals[name] !== ops.length * rounds) failures.push(`${name}: ${variant} has ${totals[name] || 0} samples, expected ${ops.length * rounds}`);
    }
  }
  if (compare) for (const [key, candidate] of Object.entries(results.candidate)) {
    const base = results.baseline?.[key], expected = candidate.samples?.length || 0;
    if (!base) failures.push(`${key}: baseline missing operation`);
    else if (base.samples?.length !== expected) failures.push(`${key}: baseline has ${base.samples?.length || 0} samples, expected ${expected}`);
  }
  return failures;
}

export function parseBudgets(text, { path, recording }) {
  if (text === null) {
    if (recording) return { ops: {}, steady: {} };
    throw new Error(`no budget file at ${path}; record one with --update-budgets`);
  }
  let budgets;
  try { budgets = JSON.parse(text); } catch (error) { throw new Error(`unreadable budget file ${path}: ${error.message}`); }
  if (!budgets || typeof budgets !== 'object' || typeof budgets.ops !== 'object' || typeof budgets.steady !== 'object' || !budgets.ops || !budgets.steady) throw new Error(`budget file ${path} lacks its ops and steady sections`);
  return budgets;
}

export function missingBudgets(budgets, operations, suites) {
  const missing = operations.filter(key => !budgets.ops?.[key]).map(key => `${key}: no budget; record it with --update-budgets`);
  for (const suite of suites) if (budgets.steady?.[suite]?.mountedRows === undefined) missing.push(`${suite}: no budget for cards mounted at rest; record it with --update-budgets`);
  return missing;
}

export function mergeBudgets(existing, measured, suites, measuredSuites) {
  const ops = {}, steady = {};
  for (const suite of suites) {
    const source = measuredSuites.includes(suite) ? measured : existing;
    for (const [key, entry] of Object.entries(source.ops || {})) if (key.slice(0, key.indexOf('/')) === suite) ops[key] = entry;
    if (source.steady?.[suite] !== undefined) steady[suite] = source.steady[suite];
  }
  return { tolerance: measured.tolerance, ops, steady };
}
