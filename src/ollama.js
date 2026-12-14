// Thin client for the local Ollama server (default http://127.0.0.1:11434).
// Streams tokens back through onToken / onThinking and returns the full
// assistant message, including any tool calls the model made.

async function listModels(baseUrl) {
  const res = await fetch(`${baseUrl}/api/tags`);
  if (!res.ok) throw new Error(`Ollama returned ${res.status} on /api/tags`);
  const data = await res.json();
  return (data.models || []).map((m) => m.name).sort();
}

async function chat({ baseUrl, model, messages, tools, format, think, numCtx, temperature, signal, onToken, onThinking }) {
  const body = {
    model,
    messages,
    stream: true,
    options: { num_ctx: numCtx || 16384, temperature: temperature ?? 0.6 },
  };
  if (tools && tools.length) body.tools = tools;
  if (format) body.format = format;
  if (think) body.think = true;

  const res = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Ollama error ${res.status}: ${text || res.statusText}`);
  }

  let content = '';
  let thinking = '';
  const toolCalls = [];
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let part;
      try { part = JSON.parse(line); } catch { continue; }
      if (part.error) throw new Error(`Ollama: ${part.error}`);
      const msg = part.message || {};
      if (msg.thinking) { thinking += msg.thinking; onThinking && onThinking(msg.thinking); }
      if (msg.content) { content += msg.content; onToken && onToken(msg.content); }
      if (Array.isArray(msg.tool_calls)) toolCalls.push(...msg.tool_calls);
    }
  }

  return { role: 'assistant', content, thinking, tool_calls: toolCalls };
}

module.exports = { listModels, chat };
