// The three ways the agents work together:
//   team    – a Planner splits the job, specialists do each step, a Reviewer checks, the Planner writes the answer
//   debate  – debaters argue from different angles over several rounds, a Judge decides
//   review  – a Maker drafts, a Critic finds problems, the Maker fixes them, until the Critic approves
//   direct  – one Assistant answers on a fast model (simple questions)
//   deep    – one Expert answers on the strongest model available
//   auto    – the front-desk Assistant reads everything, handles easy tasks itself,
//             and escalates hard ones to deep / team / debate / review on the strongest models

const { runAgent, extractJSON } = require('./agent');

const COLORS = {
  expert: '#f5d547', assistant: '#7c9cff', planner: '#7c9cff', researcher: '#3fc1a5', coder: '#f2a541', writer: '#e86fa8', analyst: '#b48cf2',
  reviewer: '#ef6b5b', judge: '#f5d547', maker: '#3fc1a5', critic: '#ef6b5b',
  debaters: ['#5fb0f5', '#f2845c', '#8fd16a', '#c58cf2'],
};

const SPECIALISTS = {
  researcher: { toolset: 'research', brief: 'You research facts on the web and in workspace files, and report findings with sources (URLs).' },
  coder: { toolset: 'all', brief: 'You write, run and fix code. Save code to workspace files and test it with run_code before reporting.' },
  writer: { toolset: 'files', brief: 'You write clear documents, emails and reports, and save longer pieces to workspace files.' },
  analyst: { toolset: 'all', brief: 'You work with numbers and data: read files, calculate with code, and explain the results plainly.' },
};

const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + '\n...[shortened]' : s || '');

function memoryBlock(previous) {
  if (!previous || !previous.length) return '';
  return '\n\nEarlier in this session (for context):\n' +
    previous.slice(-3).map((p, i) => `#${i + 1} Task: ${clip(p.task, 400)}\nAnswer: ${clip(p.answer, 1200)}`).join('\n\n');
}

const BASE = (ctx) =>
  `You are part of a team of AI agents running locally on the user's PC. ` +
  `Today is ${new Date().toDateString()}. ` +
  (ctx.settings.workspace ? `A workspace folder is available for files; use relative paths. ` : `No workspace folder is set, so file tools will fail. `) +
  `Be accurate and concise. If you are unsure, say so instead of guessing.` +
  (ctx.brain ? ` You have a long-term memory (recall / remember tools) and the user's knowledge base (search_knowledge tool); check them when the task involves the user's own business, people, documents or past work.` : '') +
  (ctx.brainContext ? `\n\n${ctx.brainContext}` : '');

// ------------------------------------------------------------------ TEAM
async function team(task, ctx, previous) {
  const { settings, emit } = ctx;
  const planSchema = {
    type: 'object',
    properties: {
      goal: { type: 'string' },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          properties: { role: { type: 'string', enum: Object.keys(SPECIALISTS) }, task: { type: 'string' } },
          required: ['role', 'task'],
        },
      },
    },
    required: ['goal', 'steps'],
  };

  const planText = await runAgent({
    name: 'Planner', role: 'planner', color: COLORS.planner, tier: 'power', ctx,
    system: `${BASE(ctx)}\nYou are the Planner. Break the user's task into 1-${settings.maxSteps || 5} concrete steps, ` +
      `each handled by one specialist: ${Object.entries(SPECIALISTS).map(([k, v]) => `${k} (${v.brief})`).join('; ')}. ` +
      `Steps run in order and each specialist sees earlier results. Use as few steps as the task needs; a simple question needs one. ` +
      `Reply with JSON only.`,
    history: [{ role: 'user', content: task + memoryBlock(previous) }],
    format: planSchema,
    quiet: true,
  });

  let plan;
  plan = extractJSON(planText);
  if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) {
    plan = { goal: task, steps: [{ role: 'analyst', task }] };
  }
  plan.steps = plan.steps.slice(0, settings.maxSteps || 5).map((s) => ({ role: SPECIALISTS[s.role] ? s.role : 'analyst', task: s.task }));
  emit({ type: 'plan', goal: plan.goal, steps: plan.steps });

  const results = [];
  for (let i = 0; i < plan.steps.length; i++) {
    const s = plan.steps[i];
    const earlier = results.map((r, j) => `Step ${j + 1} (${r.role}): ${r.task}\nResult:\n${clip(r.output, 3000)}`).join('\n\n');
    const out = await runAgent({
      name: `${s.role[0].toUpperCase()}${s.role.slice(1)}`, role: s.role, color: COLORS[s.role],
      tier: 'power', toolset: SPECIALISTS[s.role].toolset, ctx,
      system: `${BASE(ctx)}\nYou are the ${s.role}. ${SPECIALISTS[s.role].brief} ` +
        `Do only your step, then give a complete report of what you found or made.`,
      history: [{
        role: 'user',
        content: `Overall goal: ${plan.goal}\nOriginal request: ${task}\n\n` +
          (earlier ? `Work done so far:\n${earlier}\n\n` : '') + `YOUR STEP (${i + 1}/${plan.steps.length}): ${s.task}`,
      }],
    });
    results.push({ ...s, output: out });
  }

  const allWork = results.map((r, j) => `Step ${j + 1} (${r.role}): ${r.task}\n${clip(r.output, 4000)}`).join('\n\n');

  let review = '';
  if (settings.teamReview !== false) {
    review = await runAgent({
      name: 'Reviewer', role: 'reviewer', color: COLORS.reviewer, tier: 'power', toolset: 'readonly', ctx,
      system: `${BASE(ctx)}\nYou are the Reviewer. Check the team's work for mistakes, gaps, or claims without support. ` +
        `You can open workspace files to check them. List concrete problems, or say "No problems found."`,
      history: [{ role: 'user', content: `Request: ${task}\n\nTeam's work:\n${allWork}` }],
    });
  }

  return await runAgent({
    name: 'Planner', role: 'planner', color: COLORS.planner, tier: 'power', ctx,
    system: `${BASE(ctx)}\nYou are the Planner writing the final answer for the user. Combine the team's results into one clear, ` +
      `complete answer. Fix anything the Reviewer flagged where you can, and say plainly what is still uncertain. ` +
      `Mention any files the team saved.`,
    history: [{ role: 'user', content: `Request: ${task}\n\nTeam's work:\n${allWork}\n\nReviewer notes:\n${review || '(none)'}` }],
  });
}

// ------------------------------------------------------------------ DEBATE
const PERSONAS = [
  { name: 'Advocate', view: 'Argue for the strongest case in favour, and point out the opportunities.' },
  { name: 'Skeptic', view: 'Challenge assumptions, find risks, weaknesses and missing evidence.' },
  { name: 'Pragmatist', view: 'Focus on what is practical, the cost, effort and what to actually do first.' },
  { name: 'Outsider', view: 'Bring an unusual angle or option the others are missing.' },
];

async function debate(task, ctx, previous) {
  const { settings } = ctx;
  const n = Math.min(Math.max(settings.debaters || 3, 2), 4);
  const rounds = Math.min(Math.max(settings.debateRounds || 2, 1), 4);
  const people = PERSONAS.slice(0, n);
  const transcript = [];

  for (let r = 1; r <= rounds; r++) {
    for (let i = 0; i < people.length; i++) {
      const p = people[i];
      const sofar = transcript.map((t) => `[${t.name}, round ${t.round}]: ${clip(t.text, 1500)}`).join('\n\n');
      const text = await runAgent({
        name: p.name, role: 'debater', color: COLORS.debaters[i], tier: 'power',
        toolset: settings.debateWebSearch === false ? 'none' : 'research', ctx,
        system: `${BASE(ctx)}\nYou are the ${p.name} in a structured discussion. ${p.view} ` +
          `Round ${r} of ${rounds}. ${r === 1 ? 'Give your opening position.' : 'Respond directly to the points others made; concede where they are right.'} ` +
          `Keep it under 200 words. Use web_search if a fact matters.`,
        history: [{ role: 'user', content: `Question: ${task}${memoryBlock(previous)}\n\n${sofar ? `Discussion so far:\n${sofar}` : ''}` }],
      });
      transcript.push({ name: p.name, round: r, text });
    }
  }

  return await runAgent({
    name: 'Judge', role: 'judge', color: COLORS.judge, tier: 'power', ctx,
    system: `${BASE(ctx)}\nYou are the Judge. Read the whole discussion, weigh the arguments fairly, and give the user ` +
      `a clear conclusion: what is agreed, where they disagree and why, and your recommendation with next steps.`,
    history: [{ role: 'user', content: `Question: ${task}\n\nDiscussion:\n${transcript.map((t) => `[${t.name}, round ${t.round}]: ${t.text}`).join('\n\n')}` }],
  });
}

// ------------------------------------------------------------------ REVIEW LOOP
async function reviewLoop(task, ctx, previous) {
  const { settings } = ctx;
  const maxRounds = Math.min(Math.max(settings.reviewRounds || 3, 1), 6);
  let draft = '';
  let feedback = '';

  for (let r = 1; r <= maxRounds; r++) {
    draft = await runAgent({
      name: 'Maker', role: 'maker', color: COLORS.maker, tier: 'power', toolset: 'all', ctx,
      system: `${BASE(ctx)}\nYou are the Maker. Complete the task fully. You can use every tool. ` +
        (r > 1 ? 'Fix every point the Critic raised, then give the full updated result (not just the changes).' : ''),
      history: [{
        role: 'user',
        content: `Task: ${task}${memoryBlock(previous)}` + (r > 1 ? `\n\nYour previous version:\n${clip(draft, 6000)}\n\nCritic's feedback:\n${feedback}` : ''),
      }],
    });

    feedback = await runAgent({
      name: 'Critic', role: 'critic', color: COLORS.critic, tier: 'power', toolset: 'readonly', ctx,
      system: `${BASE(ctx)}\nYou are the Critic. Check the Maker's work strictly against the task: correctness, completeness, clarity. ` +
        `You may open workspace files to check them. If it is good enough to hand to the user, reply with the single word APPROVED on the first line, ` +
        `then optional minor notes. Otherwise list the specific fixes needed.`,
      history: [{ role: 'user', content: `Task: ${task}\n\nMaker's work (round ${r}):\n${clip(draft, 8000)}` }],
    });

    if (/^\W*APPROVED/i.test(feedback)) break;
  }
  return draft;
}

// ------------------------------------------------------------------ DIRECT (fast model)
async function direct(task, ctx, previous) {
  return await runAgent({
    name: 'Assistant', role: 'assistant', color: COLORS.assistant, tier: 'fast', toolset: 'all', ctx,
    system: `${BASE(ctx)}\nYou are the Assistant. Answer the user's request directly and completely, using tools only when they help.`,
    history: [{ role: 'user', content: task + memoryBlock(previous) }],
  });
}

// ------------------------------------------------------------------ DEEP (strongest model, one expert)
async function deep(task, ctx, previous) {
  return await runAgent({
    name: 'Expert', role: 'expert', color: COLORS.expert, tier: 'power', toolset: 'all', ctx,
    system: `${BASE(ctx)}\nYou are the Expert, the strongest model on the team, given this task because it needs careful thinking. ` +
      `Work step by step, check your reasoning and any numbers, use tools to verify facts, and give a complete, well-organised answer.`,
    history: [{ role: 'user', content: task + memoryBlock(previous) }],
  });
}

// ------------------------------------------------------------------ AUTO (front-desk Assistant decides)
const ESCALATE = {
  type: 'function',
  function: {
    name: 'escalate',
    description: 'Hand this task to stronger agents because it needs deep thinking or heavy processing. Call it INSTEAD of answering.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string', enum: ['deep', 'team', 'debate', 'review'],
          description: 'deep = one expert on the strongest model (hard reasoning, maths, analysis, long writing); ' +
            'team = several specialists for a multi-part job (research + calculations + saved report); ' +
            'debate = a decision or judgement that benefits from several viewpoints; ' +
            'review = one piece of work that must be right (code, contract wording, formal letter).',
        },
        reason: { type: 'string', description: 'One sentence: why this needs escalating.' },
      },
      required: ['mode', 'reason'],
    },
  },
};

async function auto(task, ctx, previous) {
  const { emit } = ctx;
  ctx.escalation = null;
  const answer = await runAgent({
    name: 'Assistant', role: 'assistant', color: COLORS.assistant, tier: 'fast', toolset: 'all', extraTools: [ESCALATE], ctx,
    system: `${BASE(ctx)}\nYou are the front-desk Assistant. First read ALL of the user's instructions carefully, including any earlier context and the brain's notes above.\n` +
      `Then decide:\n` +
      `- EASY (a quick question, a lookup, a short message or summary, a simple calculation, a follow-up): handle it yourself now, completely. You may use tools.\n` +
      `- HARD (needs deep reasoning, multi-step analysis or planning, large or careful calculations, comparing many options, long documents, important decisions, code that must work): ` +
      `do NOT attempt it. Call the escalate tool with the best mode, and the strongest available agents will take over.\n` +
      `If you are unsure, prefer escalating.`,
    history: [{ role: 'user', content: task + memoryBlock(previous) }],
  });
  if (!ctx.escalation) {
    emit({ type: 'route', mode: 'self', reason: 'The Assistant handled it directly on a fast model.' });
    ctx.chosenMode = 'direct';
    return answer;
  }
  const mode = ['deep', 'team', 'debate', 'review'].includes(ctx.escalation.mode) ? ctx.escalation.mode : 'deep';
  emit({ type: 'route', mode, reason: ctx.escalation.reason || '' });
  ctx.chosenMode = mode;
  return await MODES[mode](task, ctx, previous);
}

const MODES = { direct, deep, team, debate, review: reviewLoop, auto };

async function run(mode, task, ctx, previous = []) {
  const fn = MODES[mode];
  if (!fn) throw new Error(`Unknown mode ${mode}`);
  ctx.chosenMode = mode;
  if (ctx.brain) {
    try {
      const c = await ctx.brain.buildContext(task);
      ctx.brainContext = c.text;
      const n = c.summary.memories.length + c.summary.lessons.length + c.summary.passages.length;
      if (n) ctx.emit({ type: 'brain_context', ...c.summary });
    } catch (e) {
      ctx.emit({ type: 'notice', text: `Brain unavailable for this task: ${e.message}` });
    }
  }
  return await fn(task, ctx, previous);
}

module.exports = { run };
