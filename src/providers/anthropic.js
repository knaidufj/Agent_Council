// Streaming client for the native Claude API (Messages API).
// Returns the same shape as the other clients, plus token usage so spending can be tracked.
// Claude's thinking blocks are kept and sent back during tool use, as the API requires.

const { ProviderError } = require('./openai');

const VERSION = '2023-06-01';

// Internal messages -> Claude format (system text separate; tool results grouped into user turns).
function toAnthropic(messages) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const out = [];
  const push = (role, blocks) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') { push('user', [{ type: 'text', text: String(m.content || ' ') }]); continue; }
    if (m.role === 'tool') {
      push('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: String(m.content || '(empty)') }]);
      continue;
    }
    if (m.role === 'assistant') {
      if (m.anthropicBlocks && m.anthropicBlocks.length) { push('assistant', m.anthropicBlocks.map((b) => ({ ...b }))); continue; }
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const c of m.tool_calls || []) blocks.push({ type: 'tool_use', id: c.id, name: c.function.name, input: c.function.arguments || {} });
      if (!blocks.length) blocks.push({ type: 'text', text: '(no reply)' });
      push('assistant', blocks);
    }
  }
  if (!out.length || out[0].role !== 'user') out.unshift({ role: 'user', content: [{ type: 'text', text: '(start)' }] });
  return { system, messages: out };
}

function toTools(tools) {
  return (tools || []).map((t) => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters }));
}

async function listModels(baseUrl, apiKey, signal) {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/models?limit=100`, { headers: { 'x-api-key': apiKey, 'anthropic-version': VERSION }, signal });
  if (!res.ok) throw new ProviderError(`${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`, res.status);
  const data = await res.json();
  return (data.data || []).map((m) => m.id).sort();
}

async function chat({ baseUrl, apiKey, model, messages, tools, format, signal, onToken, onThinking, maxTokens = 16000, firstByteTimeoutMs = 90000 }) {
  const conv = toAnthropic(messages);
  let system = conv.system;
  if (format) system += `\n\nReply with ONLY a JSON object matching this JSON schema, no other text:\n${JSON.stringify(format)}`;
  const body = { model, max_tokens: maxTokens, messages: conv.messages, stream: true };
  if (system) body.system = system;
  if (tools && tools.length) body.tools = toTools(tools);
  // No temperature: newer Claude models only accept the default.

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal.reason);
  signal && signal.addEventListener('abort', onAbort);
  let timer = setTimeout(() => ctrl.abort(new Error('timeout')), firstByteTimeoutMs);

  try {
    let res;
    try {
      res = await fetch(`${baseUrl.replace(/\/$/, '')}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': VERSION },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (signal && signal.aborted) throw e;
      throw new ProviderError(ctrl.signal.aborted ? 'No response (timed out)' : `Network error: ${e.message}`, 0);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const ra = parseFloat(res.headers.get('retry-after') || '') || undefined;
      // 529 = Claude is overloaded; treat like a temporary service error.
      throw new ProviderError(`${res.status}: ${text.slice(0, 300)}`, res.status === 529 ? 503 : res.status, ra);
    }

    const blocks = []; // by index: { type, text | thinking | signature | data | id, name, json }
    const usage = { input: 0, output: 0 };
    let content = '';
    let thinking = '';
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      if (timer) { clearTimeout(timer); timer = null; }
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        let ev;
        try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
        switch (ev.type) {
          case 'message_start': {
            const u = ev.message?.usage || {};
            usage.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
            usage.output += u.output_tokens || 0;
            break;
          }
          case 'content_block_start': {
            const b = ev.content_block || {};
            blocks[ev.index] = { ...b, json: '' };
            if (b.type === 'text' && b.text) { content += b.text; onToken && onToken(b.text); }
            break;
          }
          case 'content_block_delta': {
            const b = blocks[ev.index] || (blocks[ev.index] = { type: 'text', text: '', json: '' });
            const d = ev.delta || {};
            if (d.type === 'text_delta') { b.text = (b.text || '') + d.text; content += d.text; onToken && onToken(d.text); }
            else if (d.type === 'thinking_delta') { b.thinking = (b.thinking || '') + d.thinking; thinking += d.thinking; onThinking && onThinking(d.thinking); }
            else if (d.type === 'signature_delta') { b.signature = (b.signature || '') + d.signature; }
            else if (d.type === 'input_json_delta') { b.json += d.partial_json; }
            break;
          }
          case 'message_delta': usage.output = Math.max(usage.output, ev.usage?.output_tokens || 0); break;
          case 'error': throw new ProviderError(ev.error?.message || 'Claude stream error', ev.error?.type === 'overloaded_error' ? 503 : 500);
          default: break;
        }
      }
    }

    // Finish blocks: parse tool inputs, and keep exactly what Claude sent for replay.
    const finalBlocks = blocks.filter(Boolean).map((b) => {
      const { json, ...rest } = b;
      if (b.type === 'tool_use') {
        let input = {};
        try { input = json ? JSON.parse(json) : (b.input || {}); } catch { input = { input: json }; }
        return { type: 'tool_use', id: b.id, name: b.name, input };
      }
      if (b.type === 'text') return { type: 'text', text: b.text || '' };
      return rest; // thinking / redacted_thinking blocks, signature included
    }).filter((b) => !(b.type === 'text' && !b.text));

    const tool_calls = finalBlocks.filter((b) => b.type === 'tool_use')
      .map((b) => ({ id: b.id, function: { name: b.name, arguments: b.input } }));
    return { role: 'assistant', content, thinking, tool_calls, anthropicBlocks: finalBlocks, usage };
  } finally {
    if (timer) clearTimeout(timer);
    signal && signal.removeEventListener('abort', onAbort);
  }
}

module.exports = { chat, listModels, toAnthropic };
