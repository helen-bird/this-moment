// Direct API adapter: no SDK, endpoint override, retry or alternate provider.
export const DEEPSEEK_MODEL = 'deepseek-flash';
const ENDPOINT = 'https://api.deepseek.com/beta/chat/completions';
const RESULT_FUNCTION = 'submit_insight';
const TIMEOUT_MS = 24_000;
const MAX_BODY_BYTES = 128 * 1024;
const MAX_REQUEST_CHARS = 100_000;
const MAX_OUTPUT_CHARS = 16_000;

export class DeepSeekError extends Error {
  constructor(code) {
    const messages = {
      configuration: 'DeepSeek 尚未配置，计时和统计仍可使用。',
      authentication: 'DeepSeek 连接认证未通过，请检查服务端配置；计时和统计仍可使用。',
      busy: 'DeepSeek 暂时繁忙，请稍后再试；计时和统计仍可使用。',
      unavailable: 'DeepSeek 暂时不可用，请稍后再试；计时和统计仍可使用。',
      timeout: 'DeepSeek 分析等待超时，本次不会自动重试；计时和统计仍可使用。',
      invalid: '这次分析结果不符合要求，未保存。请稍后再试。',
    };
    super(messages[code] || messages.unavailable);
    this.name = 'DeepSeekError';
    this.code = Object.hasOwn(messages, code) ? code : 'unavailable';
    this.status = this.code === 'invalid' ? 502 : 503;
  }
}

async function readBounded(response, signal) {
  const declared = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new DeepSeekError('invalid');
  }
  if (!response.body) throw new DeepSeekError('invalid');
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) throw new DeepSeekError('invalid');
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

// DeepSeek strict tools do not support min/maxLength or min/maxItems. Encode
// bounded arrays as fixed slots, using false only for unused optional slots.
// This is a format codec: it never truncates, repairs or guesses model values.
function strictFormat(schema, depth = 0) {
  const configuration = () => { throw new DeepSeekError('configuration'); };
  const invalid = () => { throw new DeepSeekError('invalid'); };
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || depth > 16) configuration();
  if (schema.anyOf) {
    if (!Array.isArray(schema.anyOf) || !schema.anyOf.length || schema.anyOf.length > 200) configuration();
    const choices = schema.anyOf.map(item => strictFormat(item, depth + 1));
    let wire = { anyOf: choices.map(choice => choice.schema) };
    // Candidate unions repeat the same object for every task. Send its task-ID
    // enum and overall numeric envelope once. Decoding still matches a complete
    // original branch, so a task can never inherit another task's time limit.
    const first = choices[0].schema, names = Object.keys(first.properties || {});
    const commonCandidates = names.includes('taskId') && names.includes('minutes') && choices.every(({ schema: item }) => {
      const fields = item.properties;
      return item.type === 'object' && fields && Object.keys(fields).length === names.length
        && names.every(name => Object.hasOwn(fields, name))
        && fields.taskId?.type === 'string' && Array.isArray(fields.taskId.enum) && fields.taskId.enum.length === 1
        && fields.minutes?.type === 'integer' && Number.isFinite(fields.minutes.minimum) && Number.isFinite(fields.minutes.maximum)
        && names.filter(name => !['taskId', 'minutes'].includes(name)).every(name => JSON.stringify(fields[name]) === JSON.stringify(first.properties[name]));
    });
    if (commonCandidates) wire = { ...first, properties: { ...first.properties,
      taskId: { type: 'string', enum: [...new Set(choices.flatMap(choice => choice.schema.properties.taskId.enum))] },
      minutes: { type: 'integer', minimum: Math.min(...choices.map(choice => choice.schema.properties.minutes.minimum)),
        maximum: Math.max(...choices.map(choice => choice.schema.properties.minutes.maximum)) },
    } };
    return { schema: wire, decode(value) {
      for (const choice of choices) { try { return choice.decode(value); } catch (error) { if (!(error instanceof DeepSeekError) || error.code !== 'invalid') throw error; } }
      invalid();
    } };
  }
  if (schema.type === 'object') {
    const properties = schema.properties;
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)
      || schema.additionalProperties !== false || !Array.isArray(schema.required)) configuration();
    const names = Object.keys(properties);
    if (!names.length || names.length > 100 || schema.required.length !== names.length
      || names.some(name => !schema.required.includes(name))) configuration();
    const fields = Object.fromEntries(names.map(name => [name, strictFormat(properties[name], depth + 1)]));
    return { schema: { type: 'object', additionalProperties: false, required: names,
      properties: Object.fromEntries(names.map(name => [name, fields[name].schema])) }, decode(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== names.length
        || names.some(name => !Object.hasOwn(value, name))) invalid();
      return Object.fromEntries(names.map(name => [name, fields[name].decode(value[name])]));
    } };
  }
  if (schema.type === 'array') {
    const min = schema.minItems ?? 0, max = schema.maxItems;
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < 1 || max < min || max > 10) configuration();
    const item = strictFormat(schema.items, depth + 1);
    // App arrays contain strings or task objects, so false cannot be an item.
    if (schema.items?.type === 'boolean') configuration();
    const names = Array.from({ length: max }, (_, index) => `item${index + 1}`);
    return { schema: { type: 'object', additionalProperties: false, required: names,
      properties: Object.fromEntries(names.map((name, index) => [name, index < min ? item.schema
        : { anyOf: [item.schema, { type: 'boolean', enum: [false] }] }])) }, decode(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(name => !names.includes(name))
        || names.slice(0, min).some(name => !Object.hasOwn(value, name))) invalid();
      const items = [];
      for (let index = 0; index < names.length; index++) {
        // An absent optional slot is no element, just like explicit false.
        // Never fill content, drop an unknown slot or waive an item's checks.
        if (!Object.hasOwn(value, names[index])) continue;
        const next = value[names[index]];
        if (next === false) { if (index < min) invalid(); }
        else items.push(item.decode(next));
      }
      return items;
    } };
  }
  if (schema.type === 'string') {
    const min = schema.minLength ?? 0, max = schema.maxLength;
    if (!Number.isInteger(min) || min < 0 || (max !== undefined && (!Number.isInteger(max) || max < min || max > MAX_OUTPUT_CHARS))) configuration();
    const encoded = { type: 'string' };
    if (max !== undefined || min) encoded.pattern = `^[\\s\\S]{${min},${max ?? ''}}$`;
    if (schema.enum) {
      if (!Array.isArray(schema.enum) || !schema.enum.length || schema.enum.some(value => typeof value !== 'string')) configuration();
      encoded.enum = schema.enum.slice();
    }
    return { schema: encoded, decode(value) {
      // JS length retains the app's original UTF-16 limit as well as strict's pattern.
      if (typeof value !== 'string' || value.length < min || (max !== undefined && value.length > max)
        || (schema.enum && !schema.enum.includes(value))) invalid();
      return value;
    } };
  }
  if (schema.type === 'integer' || schema.type === 'number') {
    const encoded = { type: schema.type };
    for (const field of ['minimum', 'maximum']) if (schema[field] !== undefined) {
      if (!Number.isFinite(schema[field])) configuration();
      encoded[field] = schema[field];
    }
    return { schema: encoded, decode(value) {
      if (!Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))
        || (schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum)) invalid();
      return value;
    } };
  }
  configuration();
}

// This preserves the app's run(model, options) interface for isolated tests.
// Missing/invalid credentials produce no provider and no reserved analysis use.
export function createDeepSeek(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!/^[\x21-\x7e]{1,512}$/.test(key)) return null;
  return {
    async run(model, input) {
      if (model !== DEEPSEEK_MODEL || !Array.isArray(input?.messages) || !input.messages.length)
        throw new DeepSeekError('configuration');
      if (input.outputLanguage !== undefined && !['zh', 'en'].includes(input.outputLanguage))
        throw new DeepSeekError('configuration');
      // Preserve the app schema, including old prepared requests. The wire
      // schema guides the strict API; local decoding remains authoritative.
      const schema = input.response_format?.json_schema;
      const format = strictFormat(schema);
      const messages = input.messages.map(message => {
        if (!['system', 'user'].includes(message?.role) || typeof message.content !== 'string')
          throw new DeepSeekError('configuration');
        return { role: message.role, content: message.content.replace(/(?:\n)?\/no_think\s*$/, '') };
      });
      const formatInstruction = input.outputLanguage === 'en'
        ? 'Call submit_insight exactly once. Submit analysis data only; execute no external action and emit no other prose, reasoning or Markdown. The tool JSON Schema is the sole output format. observations, adjustments and suggestions, when present, must be objects with all numbered properties item1, item2, and so on, never arrays. Fill required slots with content; fill unused optional slots with false rather than inventing extra items. Rank items by slot number and obey every pattern, enum and duration bound. String pattern limits count total characters, including spaces, punctuation and Markdown markers, not words. Rephrase any overlong draft before submitting; never exceed a field limit. Write every explanatory string in English, preserving original task and project names.'
        : `只调用一次 submit_insight 提交结果，不输出正文、思考或 Markdown。这只是提交分析数据，不执行外部操作。工具定义中的 JSON Schema 是唯一输出格式。observations、adjustments、suggestions 如出现，必须是包含所有 item1、item2 等编号属性的对象，绝不能写成数组。所有槽位都要填写；必填槽填内容，不使用的可选槽填 false，不用凑条数。按编号顺序排列优先级，严格遵守工具参数的 pattern、枚举和时长限制。`;
      if (messages[0].role === 'system') messages[0].content += `\n${formatInstruction}`;
      else messages.unshift({ role: 'system', content: formatInstruction });
      const payload = {
        model: DEEPSEEK_MODEL, messages, thinking: { type: 'disabled' }, stream: false,
        max_tokens: 1600, temperature: 0.3,
        tools: [{ type: 'function', function: { name: RESULT_FUNCTION, strict: true,
          description: input.outputLanguage === 'en' ? 'Submit structured personal time-review or next-action analysis; execute no actions.'
            : '提交个人时间复盘或下一步推荐的结构化数据，不执行任何操作。', parameters: format.schema } }],
        tool_choice: { type: 'function', function: { name: RESULT_FUNCTION } },
      };
      const serialized = JSON.stringify(payload);
      if (serialized.length > MAX_REQUEST_CHARS || serialized.includes(key)) throw new DeepSeekError('configuration');
      const controller = new AbortController();
      let timer;
      try {
        return await Promise.race([
          (async () => {
            const response = await fetch(ENDPOINT, {
              method: 'POST', redirect: 'manual', signal: controller.signal,
              headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
              body: serialized,
            });
            if (response.status !== 200) {
              void response.body?.cancel().catch(() => {});
              throw new DeepSeekError([401, 403].includes(response.status) ? 'authentication'
                : response.status === 429 ? 'busy' : 'unavailable');
            }
            let result;
            try { result = JSON.parse(await readBounded(response, controller.signal)); }
            catch (error) {
              if (error instanceof DeepSeekError) throw error;
              throw new DeepSeekError('invalid');
            }
            const choice = result?.choices?.[0], message = choice?.message;
            if (!Array.isArray(result?.choices) || result.choices.length !== 1 || choice?.finish_reason !== 'tool_calls'
              || !message || (message.content !== null && message.content !== undefined && message.content !== '')
              || !Array.isArray(message.tool_calls) || message.tool_calls.length !== 1) throw new DeepSeekError('invalid');
            const call = message.tool_calls[0], content = call?.function?.arguments;
            if (call?.type !== 'function' || call.function?.name !== RESULT_FUNCTION || typeof content !== 'string' || !content.trim()
              || content.length > MAX_OUTPUT_CHARS || content.includes(key)) throw new DeepSeekError('invalid');
            let output;
            try { output = format.decode(JSON.parse(content)); } catch { throw new DeepSeekError('invalid'); }
            if (!output || typeof output !== 'object' || Array.isArray(output) || JSON.stringify(output).includes(key)) throw new DeepSeekError('invalid');
            // Provider metadata, reasoning and error text never leave the adapter.
            return { response: output };
          })(),
          new Promise((_, reject) => { timer = setTimeout(() => {
            controller.abort();
            reject(new DeepSeekError('timeout'));
          }, TIMEOUT_MS); }),
        ]);
      } catch (error) {
        if (error instanceof DeepSeekError) throw error;
        throw new DeepSeekError('unavailable');
      } finally { clearTimeout(timer); }
    },
  };
}
