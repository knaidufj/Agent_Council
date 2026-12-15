// One agent = a model + a persona + a toolset. runAgent() lets it think,
// call tools, read the results, and keep going until it gives a final answer.

const ollama = require('./ollama');
const tools = require('./tools');

let counter = 0;

function parseArgs(a) {
  if (a == null) return {};
  if (typeof a === 'string') { try { return JSON.parse(a); } catch { return { input: a }; } }
  return a;
}

/**
 * @param {object} p
 *   name, role, color, model, system, history (messages), toolset,
 *   format (optional JSON schema), ctx { settings, signal, emit, requestApproval }
 * @returns {Promise<string>} the agent's final text
 */
async function runAgent({ name, role, color, model, system, history, toolset = 'none', format, quiet = false, ctx }) {
  const { settings, signal, emit } = ctx;
  const id = `a${++counter}`;
  const toolSchemas = tools.schemasFor(toolset, settings.enabledTools || {}, !!ctx.brain);
  const messages = [{ role: 'system', content: system }, ...history];
  const maxSteps = settings.maxToolSteps || 8;

  emit({ type: 'agent_start', id, name, role, color, model, quiet });
  let finalText = '';

  try {
    for (let step = 0; step <= maxSteps; step++) {
      if (signal.aborted) throw new Error('Stopped');
      const lastStep = step === maxSteps;
      const reply = await ollama.chat({
        baseUrl: settings.ollamaUrl,
        model,
        messages,
        tools: lastStep ? undefined : toolSchemas,
        format,
        think: settings.think,
        numCtx: settings.numCtx,
        temperature: settings.temperature,
        signal,
        onToken: (t) => emit({ type: 'token', id, text: t }),
        onThinking: (t) => emit({ type: 'thinking', id, text: t }),
      });

      messages.push({ role: 'assistant', content: reply.content, tool_calls: reply.tool_calls.length ? reply.tool_calls : undefined });

      if (!reply.tool_calls.length) { finalText = reply.content; break; }

      for (const call of reply.tool_calls) {
        const fname = call.function?.name;
        const args = parseArgs(call.function?.arguments);
        const callId = `${id}_t${Math.random().toString(36).slice(2, 8)}`;
        emit({ type: 'tool_call', id, callId, tool: fname, args });
        let result;
        try {
          result = await tools.execute(fname, args, ctx, name);
        } catch (e) {
          result = `ERROR: ${e.message}`;
        }
        emit({ type: 'tool_result', id, callId, tool: fname, result });
        messages.push({ role: 'tool', tool_name: fname, content: String(result) });
      }
      // Start a new visible paragraph for the next round of text.
      emit({ type: 'token', id, text: '\n\n' });
      if (lastStep) finalText = reply.content;
    }
  } finally {
    emit({ type: 'agent_end', id });
  }
  // Some models put their reasoning inside <think> tags; keep only the answer.
  return (finalText || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

module.exports = { runAgent };
