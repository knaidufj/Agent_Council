// The three ways the agents work together:
//   team    – a Planner splits the job, specialists do each step, a Reviewer checks, the Planner writes the answer
//   debate  – debaters argue from different angles over several rounds, a Judge decides
//   review  – a Maker drafts, a Critic finds problems, the Maker fixes them, until the Critic approves
//   direct  – one Assistant answers (for simple questions)
//   auto    – the Coordinator reads the task and picks one of the above

const { runAgent } = require('./agent');

const COLORS = {
  coordinator: '#ffffff', assistant: '#7c9cff', planner: '#7c9cff', researcher: '#3fc1a5', coder: '#f2a541', writer: '#e86fa8', analyst: '#b48cf2',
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
    name: 'Planner', role: 'planner', color: COLORS.planner, model: settings.leadModel, ctx,
    system: `${BASE(ctx)}\nYou are the Planner. Break the user's task into 1-${settings.maxSteps || 5} concrete steps, ` +
      `each handled by one specialist: ${Object.entries(SPECIALISTS).map(([k, v]) => `${k} (${v.brief})`).join('; ')}. ` +
      `Steps run in order and each specialist sees earlier results. Use as few steps as the task needs; a simple question needs one. ` +
      `Reply with JSON only.`,
    history: [{ role: 'user', content: task + memoryBlock(previous) }],
    format: planSchema,
    quiet: true,
  });

  let plan;
  try { plan = JSON.parse(planText); } catch { plan = null; }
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
      model: settings.workerModel || settings.leadModel, toolset: SPECIALISTS[s.role].toolset, ctx,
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
      name: 'Reviewer', role: 'reviewer', color: COLORS.reviewer, model: settings.leadModel, toolset: 'readonly', ctx,
      system: `${BASE(ctx)}\nYou are the Reviewer. Check the team's work for mistakes, gaps, or claims without support. ` +
        `You can open workspace files to check them. List concrete problems, or say "No problems found."`,
      history: [{ role: 'user', content: `Request: ${task}\n\nTeam's work:\n${allWork}` }],
    });
  }

  return await runAgent({
    name: 'Planner', role: 'planner', color: COLORS.planner, model: settings.leadModel, ctx,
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
        name: p.name, role: 'debater', color: COLORS.debaters[i], model: settings.workerModel || settings.leadModel,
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
    name: 'Judge', role: 'judge', color: COLORS.judge, model: settings.leadModel, ctx,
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
      name: 'Maker', role: 'maker', color: COLORS.maker, model: settings.workerModel || settings.leadModel, toolset: 'all', ctx,
      system: `${BASE(ctx)}\nYou are the Maker. Complete the task fully. You can use every tool. ` +
        (r > 1 ? 'Fix every point the Critic raised, then give the full updated result (not just the changes).' : ''),
      history: [{
        role: 'user',
        content: `Task: ${task}${memoryBlock(previous)}` + (r > 1 ? `\n\nYour previous version:\n${clip(draft, 6000)}\n\nCritic's feedback:\n${feedback}` : ''),
      }],
    });

    feedback = await runAgent({
      name: 'Critic', role: 'critic', color: COLORS.critic, model: settings.leadModel, toolset: 'readonly', ctx,
      system: `${BASE(ctx)}\nYou are the Critic. Check the Maker's work strictly against the task: correctness, completeness, clarity. ` +
        `You may open workspace files to check them. If it is good enough to hand to the user, reply with the single word APPROVED on the first line, ` +
        `then optional minor notes. Otherwise list the specific fixes needed.`,
      history: [{ role: 'user', content: `Task: ${task}\n\nMaker's work (round ${r}):\n${clip(draft, 8000)}` }],
    });

    if (/^\W*APPROVED/i.test(feedback)) break;
  }
  return draft;
}

// ------------------------------------------------------------------ DIRECT
async function direct(task, ctx, previous) {
  return await runAgent({
    name: 'Assistant', role: 'assistant', color: COLORS.assistant, model: ctx.settings.leadModel, toolset: 'all', ctx,
    system: `${BASE(ctx)}\nYou are the Assistant. Answer the user's request directly and completely, using tools only when they help.`,
    history: [{ role: 'user', content: task + memoryBlock(previous) }],
  });
}

// ------------------------------------------------------------------ AUTO (the Coordinator)
async function auto(task, ctx, previous) {
  const { settings, emit } = ctx;
  const schema = {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['direct', 'team', 'debate', 'review'] },
      reason: { type: 'string' },
      debaters: { type: 'integer', minimum: 2, maximum: 4 },
      rounds: { type: 'integer', minimum: 1, maximum: 3 },
    },
    required: ['mode', 'reason'],
  };
  const text = await runAgent({
    name: 'Coordinator', role: 'coordinator', color: COLORS.coordinator, model: settings.leadModel, quiet: true, format: schema, ctx,
    system: `${BASE(ctx)}\nYou are the Coordinator, the brain that decides how the team should handle a request. Choose ONE mode:\n` +
      `- direct: a simple question, quick fact, short piece of writing, or a follow-up. One assistant answers. (Fastest; choose this whenever it is enough.)\n` +
      `- team: a multi-part job needing different skills, e.g. research + calculations + a saved report.\n` +
      `- debate: a decision, judgement or open question where different viewpoints help ("should we…", "which is better…").\n` +
      `- review: one piece of work that must be right, e.g. code, a formal letter, a contract clause, a calculation.\n` +
      `For debate you may set debaters (2-4) and rounds (1-3). Give a one-sentence reason. Reply with JSON only.`,
    history: [{ role: 'user', content: task + memoryBlock(previous) }],
  });
  let pick;
  try { pick = JSON.parse(text); } catch { pick = null; }
  if (!pick || !MODES[pick.mode] || pick.mode === 'auto') pick = { mode: 'team', reason: 'Could not read the Coordinator\'s choice, so using Team.' };
  if (pick.mode === 'debate') {
    if (pick.debaters) ctx.settings.debaters = pick.debaters;
    if (pick.rounds) ctx.settings.debateRounds = pick.rounds;
  }
  emit({ type: 'route', mode: pick.mode, reason: pick.reason || '' });
  ctx.chosenMode = pick.mode;
  return await MODES[pick.mode](task, ctx, previous);
}

const MODES = { direct, team, debate, review: reviewLoop, auto };

async function run(mode, task, ctx, previous = []) {
  if (!ctx.settings.leadModel) throw new Error('Pick a model in Settings first.');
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
