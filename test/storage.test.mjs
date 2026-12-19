import test from 'node:test';
import assert from 'node:assert/strict';
import { readJournal, writeJournal } from '../src/journal-storage.js';
function fixture() {
  const map = new Map();
  const storage = { get: async key => structuredClone(map.get(key)), put: async (key, value) => { map.set(key, structuredClone(value)); },
    delete: async keys => { for (const key of [].concat(keys)) map.delete(key); } };
  return { map, storage };
}
const large = () => ({ tasks: Array.from({ length: 2200 }, (_, i) => ({ id: `task-${i}`, title: '阅读写作与散步🌱'.repeat(50) })), sessions: [{ start: 1, end: null }] });
test('legacy journal and large UTF-8 history roundtrip without exceeding per-value platform limits', async () => {
  const { map, storage } = fixture();
  await writeJournal(storage, { tasks: [], sessions: [] });
  assert.deepEqual(await readJournal(storage), { tasks: [], sessions: [] });
  const value = large();
  assert.ok(Buffer.byteLength(JSON.stringify(value)) > 2_000_000);
  await writeJournal(storage, value);
  assert.deepEqual(await readJournal(storage), value);
  for (const entry of map.values()) assert.ok(Buffer.byteLength(JSON.stringify(entry)) < 2_000_000);
  const oldKeys = [...map.keys()].filter(key => key !== 'journal');
  value.sessions[0].end = 10;
  await writeJournal(storage, value);
  assert.deepEqual(await readJournal(storage), value);
  assert.ok(oldKeys.every(key => !map.has(key)));
});
test('interrupted staging leaves previous journal usable; missing committed chunk is an error, never an empty history', async () => {
  const { storage, map } = fixture();
  const previous = { tasks: [{ id: 'existing' }], sessions: [] };
  await writeJournal(storage, previous);
  let writes = 0;
  const broken = { ...storage, put: async (key, value) => {
    if (++writes === 3) throw new Error('Synthetic storage interruption');
    return storage.put(key, value);
  } };
  await assert.rejects(writeJournal(broken, large()), /interruption/);
  assert.deepEqual(await readJournal(storage), previous);
  await writeJournal(storage, large());
  const manifest = map.get('journal');
  map.delete(`journal:${manifest.generation}:0`);
  await assert.rejects(readJournal(storage), /Incomplete/);
});
test('cleanup failure cannot turn a committed new journal into a failed mutation', async () => {
  const { storage } = fixture();
  await writeJournal(storage, large());
  const next = { tasks: [{ id: 'small-again' }] };
  await writeJournal({ ...storage, delete: async () => { throw new Error('Cleanup failed'); } }, next);
  assert.deepEqual(await readJournal(storage), next);
});
