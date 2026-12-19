import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeepSeek, DEEPSEEK_MODEL, DeepSeekError } from '../src/deepseek.js';
import { prepareInsight } from '../src/insights.js';

const key = 'synthetic-deepseek-key-not-a-real-credential';
const schema = { type: 'object', additionalProperties: false, required: ['summary'], properties: { summary: { type: 'string' } } };
const input = () => ({ messages: [{ role: 'system', content: '按真实记录给出建议。/no_think' },
  { role: 'user', content: '{"task":"keep /no_think inside user data"}\n/no_think' }],
  response_format: { type: 'json_schema', json_schema: schema }, max_tokens: 999999, top_k: 999,
  thinking: { type: 'enabled' }, endpoint: 'https://untrusted.invalid', token: 'PRIVATE_INPUT_EXTRA' });
const envelope = (content = '{"summary":"先推进一件关键事项。"}', extra = {}) => ({
  choices: [{ finish_reason: 'tool_calls', message: { content: null, reasoning_content: 'PRIVATE_REASONING',
    tool_calls: [{ id: 'PRIVATE_CALL_ID', type: 'function', function: { name: 'submit_insight', arguments: content } }] } }],
  id: 'PRIVATE_PROVIDER_ID', ...extra,
});
const run = data => createDeepSeek(key).run(DEEPSEEK_MODEL, data ?? input());

test('one fixed-origin Bearer request forces the strict result function and disabled thinking', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    return Response.json(envelope());
  });
  const prepared = input(), before = structuredClone(prepared);
  assert.deepEqual(await run(prepared), { response: { summary: '先推进一件关键事项。' } });
  assert.deepEqual(prepared, before, 'legacy prepared requests must remain unchanged');
  assert.equal(calls.length, 1);
  const { url, options } = calls[0], payload = JSON.parse(options.body);
  assert.equal(url, 'https://api.deepseek.com/beta/chat/completions');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'manual');
  assert.equal(options.headers.Authorization, `Bearer ${key}`);
  assert.equal(options.headers['Content-Type'], 'application/json');
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(payload.model, 'deepseek-flash');
  assert.equal(payload.response_format, undefined);
  assert.deepEqual(payload.tool_choice, { type: 'function', function: { name: 'submit_insight' } });
  assert.equal(payload.tools.length, 1);
  assert.equal(payload.tools[0].function.name, 'submit_insight');
  assert.equal(payload.tools[0].function.strict, true);
  assert.deepEqual(payload.tools[0].function.parameters, schema);
  assert.deepEqual(payload.thinking, { type: 'disabled' });
  assert.equal(payload.max_tokens, 1600);
  assert.equal(payload.stream, false);
  assert.equal(payload.temperature, 0.3);
  assert.match(payload.messages[0].content, /JSON Schema/);
  assert.match(payload.messages[0].content, /工具定义中的 JSON Schema 是唯一输出格式/);
  assert.match(payload.messages[0].content, /只调用一次 submit_insight/);
  assert.equal(payload.messages[1].content, '{"task":"keep /no_think inside user data"}');
  assert.doesNotMatch(options.body, /PRIVATE_|synthetic-deepseek-key|untrusted\.invalid|top_k/);
});

test('missing or unsafe credentials cannot create a provider, and model/format misuse makes no request', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('must not run'); });
  for (const value of [null, undefined, '', ' ', 'bad\nkey', 123, 'x'.repeat(513)]) assert.equal(createDeepSeek(value), null);
  assert.ok(createDeepSeek(` ${key} `));
  await assert.rejects(createDeepSeek(key).run('@cf/qwen/qwen3-30b-a3b-fp8', input()), { code: 'configuration' });
  await assert.rejects(run({ messages: input().messages }), { code: 'configuration' });
  await assert.rejects(run({ ...input(), messages: [{ role: 'tool', content: 'not supported' }] }), { code: 'configuration' });
  await assert.rejects(run({ ...input(), messages: [{ role: 'user', content: 'x'.repeat(100001) }] }), { code: 'configuration' });
  await assert.rejects(run({ ...input(), messages: [{ role: 'user', content: key }] }), { code: 'configuration' });
  await assert.rejects(run({ ...input(), outputLanguage: 'anything-else' }), { code: 'configuration' });
  assert.equal(calls, 0);
});

test('English prepared reviews keep all controlled wire instructions and tool text in English without translating source records', async t => {
  const now = Date.parse('2026-11-15T22:00:00Z');
  const prepared = prepareInsight({ settings: { language: 'en', timezone: 'UTC', weekStart: 1 },
    tasks: [{ id: 'read', title: '原始书名', source: 'manual', createdAt: now - 86400000 }],
    sessions: [{ id: 'synthetic', taskId: 'read', start: now - 3600000, end: now - 2700000 }],
    checkins: [], categories: [], insights: [], feedback: [] }, { kind: 'week', date: '2026-11-15' }, now);
  const expected = { summary: 'You made time for reading.', observations: ['This reflects the recorded reading session.'],
    adjustments: ['Keep the reading time that already fits your day.'] };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    calls++;
    const payload = JSON.parse(options.body);
    assert.doesNotMatch(payload.messages[0].content, /\p{Script=Han}/u);
    assert.match(payload.messages[0].content, /Write every explanatory string in English/);
    assert.doesNotMatch(payload.tools[0].function.description, /\p{Script=Han}/u);
    assert.match(payload.messages[1].content, /原始书名/);
    assert.match(payload.messages[1].content, /^Analyze these records:/);
    assert.equal(payload.outputLanguage, undefined, 'the internal language option is not an unsupported API field');
    return Response.json(envelope(JSON.stringify({ ...expected,
      observations: { item1: expected.observations[0], item2: false, item3: false }, adjustments: { item1: expected.adjustments[0], item2: false, item3: false } })));
  });
  assert.deepEqual((await run({ messages: prepared.messages, ...prepared.options })).response, expected);
  assert.equal(calls, 1);
});

test('overlong English advice is rejected unchanged, while a concise clause passes the same bound', async t => {
  const now = Date.parse('2026-11-15T22:00:00Z');
  const prepared = prepareInsight({ settings: { language: 'en', timezone: 'UTC', weekStart: 1 }, tasks: [],
    sessions: [], checkins: [], categories: [], insights: [], feedback: [] }, { kind: 'week', date: '2026-11-15' }, now);
  const result = { summary: "One short reading session is all that's recorded this week.",
    observations: { item1: false, item2: false, item3: false }, adjustments: {
      item2: false, item3: false,
      item1: 'If reading matters, check whether 15 minutes matches your real schedule.',
    } };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    calls++;
    const payload = JSON.parse(options.body);
    assert.ok(payload.tools[0].function.parameters.properties.adjustments.properties.item1.anyOf
      .some(schema => schema.pattern === '^[\\s\\S]{1,64}$'));
    assert.match(payload.messages[0].content, /all limits count characters, not words/);
    assert.match(payload.messages[0].content, /one entry per supported area/);
    return Response.json(envelope(JSON.stringify(result)));
  });
  const data = { messages: prepared.messages, ...prepared.options };
  const before = structuredClone(result);
  assert.ok(result.adjustments.item1.length > 64);
  await assert.rejects(run(data), { code: 'invalid' });
  assert.deepEqual(result, before, 'do not truncate, drop or repair the failed output');
  assert.equal(calls, 1, 'the invalid provider result triggers no retry');
  result.adjustments = { item1: 'Check where reading fits.', item2: false, item3: false };
  const accepted = await run(data);
  assert.deepEqual(accepted.response.adjustments, ['Check where reading fits.']);
  result.adjustments = { item1: false, item2: false, item3: false };
  assert.deepEqual((await run(data)).response, { summary: result.summary, observations: [], adjustments: [] });
  assert.equal(calls, 3, 'each fixture is a separate explicit request');
});

test('redirects, auth, rate-limit, provider and network failures are redacted with exactly one attempt each', async t => {
  let calls = 0, status = 302;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    assert.equal(options.redirect, 'manual');
    if (status === 'network') throw new Error(`PRIVATE_TRANSPORT ${key}`);
    return new Response(`PRIVATE_RESPONSE ${key}`, { status, headers: { Location: 'https://evil.invalid/' } });
  });
  for (const [value, code] of [[302, 'unavailable'], [401, 'authentication'], [403, 'authentication'],
    [429, 'busy'], [500, 'unavailable'], ['network', 'unavailable']]) {
    status = value;
    const before = calls;
    await assert.rejects(run(), error => {
      assert.ok(error instanceof DeepSeekError);
      assert.equal(error.code, code);
      assert.equal(error.status, 503);
      assert.doesNotMatch(`${error.message} ${error.stack} ${JSON.stringify(error)}`, /PRIVATE_|synthetic-deepseek-key|evil\.invalid/);
      return true;
    });
    assert.equal(calls, before + 1, 'no automatic retry, redirect or fallback');
  }
});

test('malformed, empty, interrupted and overlong output cannot leave the provider adapter', async t => {
  let response;
  t.mock.method(globalThis, 'fetch', async () => response);
  const invalid = [
    new Response('PRIVATE_NOT_JSON'), Response.json({}), Response.json({ choices: [null] }),
    Response.json({ choices: [{ finish_reason: 'stop', message: null }] }), Response.json(envelope('')),
    Response.json(envelope('not json')), Response.json(envelope('{"summary":"x","observations":["x"]","adjustments":["x"]}')), Response.json(envelope('null')), Response.json(envelope('[]')),
    Response.json(envelope('x'.repeat(16001))), Response.json(envelope(JSON.stringify({ summary: key }))),
    Response.json(envelope('', { choices: [{ finish_reason: 'length', message: { content: '{"summary":"valid but truncated"}' } }] })),
    Response.json(envelope('', { choices: [{ finish_reason: 'stop', message: { content: '{}', tool_calls: [{}] } }] })),
    Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"summary":"valid prose format is not the strict protocol"}' } }] }),
    Response.json(envelope('{}', { choices: [{ finish_reason: 'tool_calls', message: { content: 'PRIVATE_PROSE', tool_calls: [] } }] })),
    Response.json(envelope('{}', { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ type: 'function', function: { name: 'other_function', arguments: '{"summary":"valid"}' } }] } }] })),
    Response.json(envelope('{}', { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [envelope().choices[0].message.tool_calls[0], envelope().choices[0].message.tool_calls[0]] } }] })),
    new Response(new Uint8Array([0xff, 0xff])),
  ];
  for (response of invalid) await assert.rejects(run(), error => error instanceof DeepSeekError && error.code === 'invalid' && error.status === 502);
});

test('response byte limits hold with and without a declared content length', async t => {
  let response, cancelled = 0;
  t.mock.method(globalThis, 'fetch', async () => response);
  response = new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'Content-Length': String(128 * 1024 + 1) } });
  await assert.rejects(run(), { code: 'invalid' });
  assert.equal(cancelled, 1);
  response = new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(128 * 1024));
    controller.enqueue(new Uint8Array(1));
  }, cancel() { cancelled++; } }));
  await assert.rejects(run(), { code: 'invalid' });
  assert.equal(cancelled, 2);
});

test('deadline aborts a stalled fetch once and returns no provider details', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal, calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++; signal = options.signal;
    return new Promise(() => {});
  });
  const pending = run();
  const checked = assert.rejects(pending, { code: 'timeout', status: 503 });
  t.mock.timers.tick(24_000);
  await checked;
  assert.equal(signal.aborted, true);
  assert.equal(calls, 1);
});

test('the same deadline covers a stalled response body', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal, bodyStarted, cancelled = false;
  const started = new Promise(resolve => { bodyStarted = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    signal = options.signal;
    return new Response(new ReadableStream({ pull() { bodyStarted(); }, cancel() { cancelled = true; } }));
  });
  const pending = run(), checked = assert.rejects(pending, { code: 'timeout', status: 503 });
  await started;
  t.mock.timers.tick(24_000);
  await checked;
  assert.equal(signal.aborted, true);
  assert.equal(cancelled, true);
});


test('strict fixed slots enforce bounded arrays without dropping, repairing or inventing values', async t => {
  const bounded = { type: 'object', additionalProperties: false, required: ['observations'], properties: {
    observations: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', minLength: 1, maxLength: 5 } },
  } };
  let value = { observations: { item1: '第一条', item2: false } }, payload;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    payload = JSON.parse(options.body);
    return Response.json(envelope(JSON.stringify(value)));
  });
  const data = { ...input(), response_format: { type: 'json_schema', json_schema: bounded } };
  assert.deepEqual(await run(data), { response: { observations: ['第一条'] } });
  const wire = payload.tools[0].function.parameters.properties.observations;
  assert.deepEqual(wire.required, ['item1', 'item2']);
  assert.equal(wire.additionalProperties, false);
  assert.equal(wire.properties.item1.pattern, '^[\\s\\S]{1,5}$');
  assert.deepEqual(wire.properties.item2.anyOf[1], { type: 'boolean', enum: [false] });
  assert.doesNotMatch(JSON.stringify(payload.tools), /minLength|maxLength|minItems|maxItems/);
  value = { observations: { item1: '第一条' } };
  assert.deepEqual(await run(data), { response: { observations: ['第一条'] } });
  value.observations.item2 = '第二条';
  assert.deepEqual(await run(data), { response: { observations: ['第一条', '第二条'] } });
  for (const bad of [
    { item1: false, item2: false }, { item2: '缺必填槽' }, {}, { item1: '第一条', item2: true },
    { item1: '第一条', item2: false, item3: '不能截断' }, { item1: '超过五个字符', item2: false },
  ]) { value = { observations: bad }; await assert.rejects(run(data), { code: 'invalid' }); }
});

test('strict candidate choices retain task-specific integer bounds and exact fields after decoding', async t => {
  const candidate = (id, max) => ({ type: 'object', additionalProperties: false, required: ['taskId', 'minutes'],
    properties: { taskId: { type: 'string', enum: [id] }, minutes: { type: 'integer', minimum: 1, maximum: max } } });
  const bounded = { type: 'object', additionalProperties: false, required: ['suggestions'], properties: {
    suggestions: { type: 'array', minItems: 1, maxItems: 1, items: { anyOf: [candidate('a', 10), candidate('b', 20)] } },
  } };
  let value = { suggestions: { item1: { taskId: 'b', minutes: 20 } } };
  t.mock.method(globalThis, 'fetch', async () => Response.json(envelope(JSON.stringify(value))));
  const data = { ...input(), response_format: { type: 'json_schema', json_schema: bounded } };
  assert.deepEqual(await run(data), { response: { suggestions: [{ taskId: 'b', minutes: 20 }] } });
  for (const bad of [{ taskId: 'a', minutes: 11 }, { taskId: 'b', minutes: 1.5 }, { taskId: 'outside', minutes: 1 },
    { taskId: 'b', minutes: 20, extra: 'cannot be ignored' }]) {
    value = { suggestions: { item1: bad } }; await assert.rejects(run(data), { code: 'invalid' });
  }
});


test('legacy three-choice schemas with 80 candidates fit the unchanged request bound without duplicating the tool schema in prose', async t => {
  const candidates = Array.from({ length: 80 }, (_, index) => ({ type: 'object', additionalProperties: false,
    required: ['taskId', 'minutes', 'reason'], properties: { taskId: { type: 'string', enum: [`synthetic-task-${index}`] },
      minutes: { type: 'integer', minimum: 1, maximum: 20 }, reason: { type: 'string', minLength: 1, maxLength: 180 } } }));
  const bounded = { type: 'object', additionalProperties: false, required: ['summary', 'suggestions'], properties: {
    summary: { type: 'string', minLength: 1, maxLength: 300 },
    suggestions: { type: 'array', minItems: 1, maxItems: 3, items: { anyOf: candidates } },
  } };
  let payload, bodyLength;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    payload = JSON.parse(options.body); bodyLength = options.body.length;
    return Response.json(envelope(JSON.stringify({ summary: '先推进一件事。', suggestions: {
      item1: { taskId: 'synthetic-task-79', minutes: 20, reason: '先投入一段时间。' }, item2: false, item3: false,
    } })));
  });
  const data = { ...input(), messages: [input().messages[0], { role: 'user', content: 'x'.repeat(30_000) }], response_format: { type: 'json_schema', json_schema: bounded } };
  assert.deepEqual((await run(data)).response.suggestions, [{ taskId: 'synthetic-task-79', minutes: 20, reason: '先投入一段时间。' }]);
  assert.ok(bodyLength < 100_000);
  assert.equal(payload.tools[0].function.parameters.properties.suggestions.properties.item1.properties.taskId.enum.length, 80);
  assert.equal(payload.messages[0].content.includes('synthetic-task-79'), false);
});

test('a daily opening crosses the existing strict-tool codec in the same single response with bounded nested fields', async t => {
  const now = Date.parse('2026-11-05T22:00:00+08:00');
  const prepared = prepareInsight({ tasks: [], sessions: [], checkins: [], categories: [], insights: [], feedback: [], settings: {} },
    { kind: 'day', date: '2026-11-05' }, now);
  let calls = 0, payload;
  let opening = { strength: '你为阅读留出了一段投入。', adjustment: '下一天先挑一个阅读步骤。' };
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    calls++; payload = JSON.parse(options.body);
    return Response.json(envelope(JSON.stringify({ summary: '已记录的投入值得保留。',
      observations: { item1: '记录只覆盖实际计时。', item2: false, item3: false },
      adjustments: { item1: '下一天先挑一个阅读步骤。', item2: false, item3: false }, opening })));
  });
  const before = structuredClone(prepared);
  const output = await run({ messages: prepared.messages, ...prepared.options });
  assert.deepEqual(output.response.opening, opening);
  assert.equal(calls, 1);
  assert.deepEqual(prepared, before);
  const schema = payload.tools[0].function.parameters;
  assert.ok(schema.required.includes('opening'));
  assert.deepEqual(schema.properties.opening.required, ['strength', 'adjustment']);
  assert.equal(schema.properties.opening.properties.strength.pattern, '^[\\s\\S]{1,64}$');
  assert.equal(payload.max_tokens, 1600);
  assert.equal(schema.properties.opening.properties.adjustment.pattern, '^[\\s\\S]{0,64}$');
  opening = { ...opening, adjustment: '' };
  assert.deepEqual((await run({ messages: prepared.messages, ...prepared.options })).response.opening, opening);
  assert.equal(calls, 2, 'an empty optional correction uses the same one-attempt codec');
  opening = { ...opening, adjustment: '文'.repeat(65) };
  await assert.rejects(run({ messages: prepared.messages, ...prepared.options }), { code: 'invalid' });
  assert.equal(calls, 3, 'the explicit overlong request is rejected without an automatic retry');
});
