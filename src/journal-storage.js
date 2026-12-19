// SQLite-backed Durable Objects cap each key/value at 2 MB. Keep ordinary
// journals compact; larger histories use bounded chunks behind one atomic
// manifest. A failed write can leave orphaned staging chunks, never half a
// published journal. This also reads the original single-key format unchanged.
const THRESHOLD = 262_144;
const CHUNK = 65_536;
const FORMAT = 'journal-chunks-v1';
const keysFor = manifest => Array.from({ length: manifest.count }, (_, index) => `journal:${manifest.generation}:${index}`);

export async function readJournal(storage) {
  const value = await storage.get('journal');
  if (value?.storageFormat !== FORMAT) return value;
  if (!Number.isInteger(value.count) || value.count < 1 || value.count > 4096 || typeof value.generation !== 'string')
    throw new Error('Invalid journal manifest');
  const chunks = await Promise.all(keysFor(value).map(key => storage.get(key)));
  if (chunks.some(chunk => typeof chunk !== 'string')) throw new Error('Incomplete journal');
  const json = chunks.join('');
  if (json.length !== value.characters) throw new Error('Incomplete journal');
  return JSON.parse(json);
}

export async function writeJournal(storage, state) {
  const json = JSON.stringify(state);
  const previous = await storage.get('journal');
  if (json.length <= THRESHOLD) await storage.put('journal', state);
  else {
    const generation = crypto.randomUUID();
    const chunks = [];
    for (let offset = 0; offset < json.length; offset += CHUNK) chunks.push(json.slice(offset, offset + CHUNK));
    if (chunks.length > 4096) throw new Error('Journal capacity exceeded');
    // Avoid a large burst of storage writes. Each batch remains well below the
    // platform key count and key/value limits, including non-ASCII text.
    for (let offset = 0; offset < chunks.length; offset += 32)
      await Promise.all(chunks.slice(offset, offset + 32).map((chunk, index) => storage.put(`journal:${generation}:${offset + index}`, chunk)));
    await storage.put('journal', { storageFormat: FORMAT, generation, count: chunks.length, characters: json.length });
  }
  // The manifest has committed. Cleanup failure must not turn that successful
  // user mutation into a failed operation or roll back published data.
  if (previous?.storageFormat === FORMAT && typeof storage.delete === 'function') {
    const keys = keysFor(previous);
    for (let offset = 0; offset < keys.length; offset += 128) {
      try { await storage.delete(keys.slice(offset, offset + 128)); } catch { break; }
    }
  }
}
