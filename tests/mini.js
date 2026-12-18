// A tiny shared test runner (no dependencies) for the browser test page and Node.
export const tests = [];
export const test = (name, fn) => tests.push({ name, fn });
export const eq = (a, b, m = '') => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
export const ok = (c, m) => { if (!c) throw new Error(m); };
export async function rejects(p, name) {
  try { await p; } catch (e) { if (name && e.name !== name) throw new Error(`Expected ${name}, got ${e.name}: ${e.message}`); return e; }
  throw new Error('Expected rejection, but it resolved');
}
export async function runAll(summaryId) {
  const list = document.getElementById('results');
  let pass = 0, fail = 0;
  for (const { name, fn } of tests) {
    const li = document.createElement('li');
    try { await fn(); pass++; li.className = 'pass'; li.textContent = 'PASS  ' + name; }
    catch (e) { fail++; li.className = 'fail'; li.textContent = 'FAIL  ' + name; const pre = document.createElement('pre'); pre.textContent = e.message; li.append(pre); }
    list.append(li);
  }
  document.getElementById(summaryId).textContent = `${pass} passed, ${fail} failed, ${tests.length} total`;
  return fail;
}
