// Streaming client for OpenAI-compatible chat APIs (NVIDIA Build, Gemini, Groq,
// OpenRouter, Cerebras, …). Returns the same shape as src/ollama.js so agents
// don't care where a reply came from.

class ProviderError extends Error {
  constructor(message, status, retryAfterSec) {
    super(message);
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

// Internal messages -> OpenAI format.
function toOpenAI(messages) {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      const out = { role: 'assistant', content: m.content || '' };
      if (m.tool_calls && m.tool_calls.length) {
        out.tool_calls = m.tool_calls.map((c) => ({
          ...(c.raw || {}), // keeps provider extras such as Gemini's thought signatures
          id: c.id,
          type: 'function',
          function: { name: c.function.name, arguments: JSON.stringify(c.function.arguments ?? {}) },
        }));
        if (!out.content) out.content = null;
      }
      return out;
    }
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: String(m.content) };
    return { role: m.role, content: m.content };
  });
}

function parseArgs(s) {
  if (s == null || s === '') return {};
  if (typeof s !== 'string') return s;
  try { return JSON.parse(s); } catch { return { input: s }; }
}

async function listModels(baseUrl, apiKey, signal) {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/models`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal });
  if (!res.ok) throw new ProviderError(`${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`, res.status);
  const data = await res.json();
  return (data.data || data.models || []).map((m) => (m.id || m.name || '').replace(/^models\//, '')).filter(Boolean).sort();
}

async function chat(args) {
  const { baseUrl, apiKey, model, messages, tools, format, think, temperature, signal, onToken, onThinking, firstByteTimeoutMs = 60000, noResponseFormat } = args;
  const body = {
    model,
    messages: toOpenAI(messages),
    stream: true,
    temperature: temperature ?? 0.6,
  };
  if (tools && tools.length) body.tools = tools;
  if (format) {
    if (!noResponseFormat) body.response_format = { type: 'json_object' };
    // Not every service enforces a schema, so describe it in words as well.
    const sys = body.messages.find((m) => m.role === 'system');
    const note = `\n\nReply with ONLY a JSON object matching this JSON schema, no other text:\n${JSON.stringify(format)}`;
    if (sys) sys.content += note; else body.messages.unshift({ role: 'system', content: note });
  }
  if (think) body.reasoning_effort = 'medium';

  // Give up on a service that doesn't start answering, so we can move to the next one.
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal.reason);
  signal && signal.addEventListener('abort', onAbort);
  let timer = setTimeout(() => ctrl.abort(new Error('timeout')), firstByteTimeoutMs);

  try {
    let res;
    try {
      res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (signal && signal.aborted) throw e;
      throw new ProviderError(ctrl.signal.aborted ? 'No response (timed out)' : `Network error: ${e.message}`, 0);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Some services reject json_object; try once more without it.
      if (format && !noResponseFormat && res.status === 400 && /response_format|json/i.test(text)) {
        clearTimeout(timer); timer = null;
        return chat({ ...args, noResponseFormat: true });
      }
      const ra = parseFloat(res.headers.get('retry-after') || '') || undefined;
      throw new ProviderError(`${res.status}: ${text.slice(0, 300)}`, res.status, ra);
    }

    let content = '';
    let thinking = '';
    const calls = []; // by index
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
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let part;
        try { part = JSON.parse(data); } catch { continue; }
        if (part.error) throw new ProviderError(part.error.message || JSON.stringify(part.error), part.error.code || 500);
        const d = part.choices?.[0]?.delta || {};
        const r = d.reasoning_content || d.reasoning;
        if (r) { thinking += r; onThinking && onThinking(r); }
        if (d.content) { content += d.content; onToken && onToken(d.content); }
        for (const tc of d.tool_calls || []) {
          const i = tc.index ?? calls.length;
          const cur = calls[i] || (calls[i] = { raw: {}, id: '', name: '', args: '' });
          const { function: f, index, ...rest } = tc;
          Object.assign(cur.raw, rest);
          if (tc.id) cur.id = tc.id;
          if (f?.name) cur.name += f.name;
          if (f?.arguments) cur.args += typeof f.arguments === 'string' ? f.arguments : JSON.stringify(f.arguments);
        }
      }
    }
    const tool_calls = calls.filter(Boolean).map((c, i) => {
      const { id, type, ...extras } = c.raw;
      return { id: c.id || `call_${Date.now()}_${i}`, raw: extras, function: { name: c.name, arguments: parseArgs(c.args) } };
    });
    return { role: 'assistant', content, thinking, tool_calls };
  } finally {
    if (timer) clearTimeout(timer);
    signal && signal.removeEventListener('abort', onAbort);
  }
}

module.exports = { chat, listModels, ProviderError };
