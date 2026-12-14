import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pythonCandidates } from '../../src/scrape/python.js';

/**
 * scrape.py's account lookup, through a real interpreter and a fake client:
 * nothing here touches Instagram. The lookup is the same question as opening
 * instagram.com/<username>: a profile, or "this page isn't available".
 */
function python(): string | null {
  for (const cmd of pythonCandidates()) {
    try {
      execFileSync(cmd, ['-c', 'import sys'], { stdio: 'ignore', timeout: 10_000 });
      return cmd;
    } catch { /* try the next */ }
  }
  return null;
}

const PY = python();
const run = (body: string) =>
  execFileSync(PY as string, ['-c', `
import importlib.util, json, csv, io, os
spec = importlib.util.spec_from_file_location("scrape", "scrape.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.pace = lambda lo, hi: None
m.emit = lambda **kw: None

class UserNotFound(Exception): pass
class U:
    def __init__(self, pk, username): self.pk, self.username = pk, username

class Fake:
    """Accounts by id: 1 exists, 2 renamed to bea.new, 3 deactivated, 4 times out."""
    def __init__(self): self.calls = []
    def user_info(self, pk):
        self.calls.append(("id", pk))
        if pk == "1": return U(1, "ann")
        if pk == "2": return U(2, "bea.new")
        if pk == "4": raise TimeoutError("read timed out")
        raise UserNotFound("User not found")
    def user_info_by_username(self, name):
        self.calls.append(("name", name))
        if name == "dee": return U(5, "dee")
        raise UserNotFound("User not found")

${body}
`], { encoding: 'utf8', timeout: 20_000 }).trim();

describe.skipIf(!PY)('scrape.py account lookup', () => {
  it('works out who left, matching on id so a rename is not a departure', () => {
    const out = run(`
prev = [{"username": "ann", "id": "1"}, {"username": "bea", "id": "2"}, {"username": "cal", "id": "3"},
        {"username": "dee", "id": ""}]
now = {"1": U(1, "ann"), "2": U(2, "bea.new"), "5": U(5, "dee")}
print(json.dumps([p["username"] for p in m.who_left(prev, now)]))`);
    expect(JSON.parse(out)).toEqual(['cal']);
  });

  it('records exists, renamed and gone, and leaves a failed lookup out', () => {
    const d = mkdtempSync(join(tmpdir(), 'chk-'));
    const out = run(`
cl = Fake()
targets = [{"username": "ann", "id": "1"}, {"username": "bea", "id": "2"}, {"username": "cal", "id": "3"},
           {"username": "dov", "id": "4"}, {"username": "dee", "id": ""}, {"username": "ann", "id": "1"}]
path = m.job_check_accounts(cl, targets, ${JSON.stringify(d)}, 0, 0)
rows = list(csv.DictReader(open(path)))
print(json.dumps({"rows": [[r["username"], r["status"], r["current_username"]] for r in rows], "calls": cl.calls}))`);
    const r = JSON.parse(out);
    expect(r.rows).toEqual([
      ['ann', 'exists', 'ann'],
      ['bea', 'exists', 'bea.new'],
      ['cal', 'gone', ''],
      ['dee', 'exists', 'dee'],
    ]);
    // Looked up by id where known (an id survives a rename), once per person.
    expect(r.calls).toEqual([['id', '1'], ['id', '2'], ['id', '3'], ['id', '4'], ['name', 'dee']]);
  });

  it('caps how many profiles one pull looks up', () => {
    const d = mkdtempSync(join(tmpdir(), 'chk-'));
    const out = run(`
cl = Fake()
targets = [{"username": "u%d" % i, "id": "3"} for i in range(1)] + [{"username": "n%d" % i, "id": ""} for i in range(100)]
m.job_check_accounts(cl, targets, ${JSON.stringify(d)}, 0, 0)
print(len(cl.calls), m.MAX_CHECKS)`);
    const [calls, cap] = out.split(' ').map(Number);
    expect(calls).toBe(cap);
  });
});
