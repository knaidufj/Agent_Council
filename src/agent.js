// One agent = a persona + a toolset + a compute tier ("fast" or "power").
// runAgent() lets it think, call tools, read the results, and keep going until it
// gives a final answer. The Router decides which cloud or local model runs it.

const tools = require('./tools');

let counter = 0;

function parseArgs(a) {
  if (a == null) return {};
  if (typeof a === 'string') { try { return JSON.parse(a); } catch { return { input: a }; } }
  return a;
}

/**
 * @param {object} p
 *   name, role, color, tier ('fast'|'power'), system, history (messages), toolset,
 *   format (optional JSON schema), quiet, extraTools (extra schemas, e.g. escalate),
 *   ctx { settings, signal, emit, requestApproval, router, brain }
 * @returns {Promise<string>} the agent's final text ('' if it escalated; see ctx.escalation)
 */
async function runAgent({ name, role, color, tier = 'power', system, history, toolset = 'none', format, quiet = false, extraTools = [], ctx }) {
  const { settings, signal, emit } = ctx;
  const id = `a${++counter}`;
  const toolSchemas = [...tools.schemasFor(toolset, settings.enabledTools || {}, !!ctx.brain), ...extraTools];
  const messages = [{ role: 'system', content: system }, ...history];
  const maxSteps = settings.maxToolSteps || 8;

  emit({ type: 'agent_start', id, name, role, color, tier, quiet });
  let finalText = '';

  try {
    for (let step = 0; step <= maxSteps; step++) {
      if (signal.aborted) throw new Error('Stopped');
      const lastStep = step === maxSteps;
      const reply = await ctx.router.chat({
        need: tier,
        localOnly: ctx.localOnly,
        messages,
        tools: lastStep ? undefined : toolSchemas,
        format,
        think: tier === 'power' ? settings.think : false,
        temperature: settings.temperature,
        signal,
        onToken: (t) => emit({ type: 'token', id, text: t }),
        onThinking: (t) => emit({ type: 'thinking', id, text: t }),
        onPick: (e, info) => emit({ type: 'agent_model', id, model: e.model, provider: e.providerName, kind: e.kind, after: info.after }),
        onReset: () => emit({ type: 'agent_reset', id }),
      });

      if (reply.cost) emit({ type: 'agent_cost', id, cost: reply.cost });
      const calls = (reply.tool_calls || []).map((c, i) => ({
        ...c,
        id: c.id || `call_${id}_${step}_${i}`,
        function: { name: c.function?.name, arguments: parseArgs(c.function?.arguments) },
      }));
      messages.push({ role: 'assistant', content: reply.content, tool_calls: calls.length ? calls : undefined,
        anthropicBlocks: reply.anthropicBlocks }); // Claude needs its own blocks (incl. thinking) sent back during tool use

      if (!calls.length) { finalText = reply.content; break; }

      // The front-desk Assistant hands the task to stronger agents.
      const esc = calls.find((c) => c.function.name === 'escalate');
      if (esc) {
        ctx.escalation = esc.function.arguments || {};
        break;
      }

      for (const call of calls) {
        const fname = call.function.name;
        const args = call.function.arguments;
        const callId = `${id}_t${Math.random().toString(36).slice(2, 8)}`;
        emit({ type: 'tool_call', id, callId, tool: fname, args });
        let result;
        try {
          result = await tools.execute(fname, args, ctx, name);
        } catch (e) {
          result = `ERROR: ${e.message}`;
        }
        emit({ type: 'tool_result', id, callId, tool: fname, result });
        messages.push({ role: 'tool', tool_call_id: call.id, tool_name: fname, content: String(result) });
      }
      emit({ type: 'token', id, text: '\n\n' });
      if (lastStep) finalText = reply.content;
    }
  } finally {
    emit({ type: 'agent_end', id });
  }
  // Some models put their reasoning inside <think> tags; keep only the answer.
  return (finalText || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

// Pull a JSON object out of a reply, even if the model wrapped it in ``` or added words.
function extractJSON(text) {
  if (!text) return null;
  const t = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/gi, '');
  try { return JSON.parse(t); } catch { /* fall through */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* ignore */ } }
  return null;
}

module.exports = { runAgent, extractJSON };
