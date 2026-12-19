import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Exercise the deployed Worker entry and SQLite-backed Durable Object in
// workerd. Credentials and records are synthetic; no remote service is used.
test('project creation HTTP returns its request identity and deduplicates the same request in workerd', async () => {
  const access = 'synthetic-project-access', origin = 'https://project-create.invalid';
  const bundled = await build({ entryPoints: [fileURLToPath(new URL('../src/worker.js', import.meta.url))],
    external: ['cloudflare:workers'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const runtime = new Miniflare(convertV4MiniflareOptions({ name: 'project-create-runtime',
    modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-25',
    bindings: { THIS_MOMENT_ACCESS_CODE: access },
    durableObjects: { JOURNAL: { className: 'TimeJournal', useSQLite: true } },
    outboundService: () => { throw new Error('Project creation must not contact a remote service'); },
  }));
  try {
    const login = await runtime.dispatchFetch(`${origin}/api/login`, { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ accessCode: access }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('Set-Cookie').split(';')[0];
    async function call(path, body) {
      const response = await runtime.dispatchFetch(`${origin}${path}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { Cookie: cookie, ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const value = await response.json();
      assert.equal(response.status, 200, `${path}: ${JSON.stringify(value)}`);
      return value;
    }
    const before = await call('/api/state');
    const request = { requestId: 'project-from-task-draft', name: '阅读', quotaMinutes: 30, expectedRevision: before.revision };
    const created = await call('/api/projects', request);
    const project = created.projects.find(item => item.id === request.requestId);
    assert.ok(project, 'the task draft can find exactly the project created by its pending request');
    assert.equal(project.name, request.name); assert.equal(project.quotaMinutes, request.quotaMinutes);
    assert.equal(created.projects.length, before.projects.length + 1);
    const repeated = await call('/api/projects', request);
    assert.equal(repeated.revision, created.revision, 'replaying the original request does not perform another write');
    assert.deepEqual(repeated.projects, created.projects);
    const reread = await call('/api/state');
    assert.equal(reread.projects.filter(item => item.id === request.requestId).length, 1);
    assert.equal(reread.projects.length, before.projects.length + 1);
    assert.equal(reread.revision, created.revision);
  } finally { await runtime.dispose(); }
});
