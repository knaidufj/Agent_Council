/* global api */
const $ = (id) => document.getElementById(id);
const feed = $('feed');
let mode = 'auto';
let running = false;
const agents = {};      // id -> { el, bodyEl, thinkEl, text, thinking, name }
const toolEls = {};     // callId -> details element
const transcript = [];  // for "Save transcript"

// ---------------- tiny safe markdown ----------------
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank">$2</a>');
}
function md(src) {
  const parts = esc(src).split(/```/);
  let html = '';
  parts.forEach((part, i) => {
    if (i % 2 === 1) { html += `<pre><code>${part.replace(/^[\w+-]*\n/, '')}</code></pre>`; return; }
    const lines = part.split('\n');
    let list = null; let table = [];
    const flushTable = () => {
      if (!table.length) return;
      const rows = table.filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r));
      html += '<table>' + rows.map((r, ri) => '<tr>' + r.replace(/^\s*\||\|\s*$/g, '').split('|')
        .map((c) => (ri === 0 ? `<th>${inline(c.trim())}</th>` : `<td>${inline(c.trim())}</td>`)).join('') + '</tr>').join('') + '</table>';
      table = [];
    };
    const closeList = () => { if (list) { html += `</${list}>`; list = null; } };
    for (const line of lines) {
      if (/^\s*\|.*\|\s*$/.test(line)) { closeList(); table.push(line); continue; }
      flushTable();
      let m;
      if ((m = line.match(/^(#{1,4})\s+(.*)/))) { closeList(); html += `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`; }
      else if ((m = line.match(/^\s*[-*•]\s+(.*)/))) { if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; } html += `<li>${inline(m[1])}</li>`; }
      else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { if (list !== 'ol') { closeList(); html += '<ol>'; list = 'ol'; } html += `<li>${inline(m[1])}</li>`; }
      else if (line.trim() === '') { closeList(); }
      else { closeList(); html += `<p>${inline(line)}</p>`; }
    }
    flushTable(); closeList();
  });
  return html;
}

// ---------------- settings ----------------
const numFields = ['numCtx', 'temperature', 'maxSteps', 'maxToolSteps', 'debaters', 'debateRounds', 'reviewRounds', 'codeTimeoutSec'];
const textFields = ['ollamaUrl', 'searxngUrl'];
const boolFields = ['autoApproveCode', 'teamReview', 'debateWebSearch', 'think', 'memoryEnabled', 'memoryAutoSave', 'lessonsEnabled'];
let settings = {};

async function loadSettings() {
  settings = await api.getSettings();
  numFields.forEach((f) => ($(f).value = settings[f]));
  textFields.forEach((f) => ($(f).value = settings[f] || ''));
  boolFields.forEach((f) => ($(f).checked = !!settings[f]));
  document.querySelectorAll('[data-tool]').forEach((cb) => (cb.checked = settings.enabledTools[cb.dataset.tool] !== false));
  $('workspacePath').textContent = settings.workspace || 'Not set — file and code tools are off until you choose one';
  await refreshModels();
}

async function save(patch) { settings = await api.setSettings(patch); }

numFields.forEach((f) => $(f).addEventListener('change', () => save({ [f]: Number($(f).value) })));
textFields.forEach((f) => $(f).addEventListener('change', async () => { await save({ [f]: $(f).value.trim() }); if (f === 'ollamaUrl') refreshModels(); }));
boolFields.forEach((f) => $(f).addEventListener('change', () => save({ [f]: $(f).checked })));
document.querySelectorAll('[data-tool]').forEach((cb) => cb.addEventListener('change', () => {
  save({ enabledTools: { [cb.dataset.tool]: cb.checked } });
}));
$('autoApproveCode').addEventListener('change', (e) => {
  if (e.target.checked && !confirm('Agents will run code on your PC without asking you first. Only use this with a workspace folder you don\'t mind them changing. Continue?')) {
    e.target.checked = false; save({ autoApproveCode: false });
  }
});

async function refreshModels() {
  const st = $('ollamaStatus');
  const r = await api.listModels();
  const fill = (sel, value, allowSame) => {
    sel.innerHTML = '';
    if (allowSame) sel.add(new Option('Same as lead model', ''));
    (r.models || []).forEach((m) => sel.add(new Option(m, m)));
    sel.value = value || '';
    if (sel.value !== (value || '')) sel.value = allowSame ? '' : (r.models || [])[0] || '';
  };
  if (!r.ok) { st.textContent = r.error; st.className = 'status bad'; fill($('leadModel'), '', false); fill($('workerModel'), '', true); return; }
  if (!r.models.length) { st.textContent = 'Ollama is running but has no models. Run: ollama pull qwen3:14b'; st.className = 'status bad'; }
  else { st.textContent = `Ollama connected · ${r.models.length} model(s)`; st.className = 'status ok'; }
  fill($('leadModel'), settings.leadModel, false);
  fill($('workerModel'), settings.workerModel, true);
  const em = $('embedModel'); em.innerHTML = '';
  em.add(new Option('Off (keyword search only)', ''));
  const models = r.models || [];
  if (settings.embedModel && !models.includes(settings.embedModel) && !models.includes(settings.embedModel + ':latest')) {
    em.add(new Option(`${settings.embedModel} (not installed)`, settings.embedModel));
  }
  models.forEach((m) => em.add(new Option(m, m)));
  em.value = models.includes(settings.embedModel + ':latest') ? settings.embedModel + ':latest' : (settings.embedModel || '');
  updateBrainMini();
  if ($('leadModel').value !== settings.leadModel) save({ leadModel: $('leadModel').value });
}
$('embedModel').addEventListener('change', async (e) => {
  await save({ embedModel: e.target.value });
  updateBrainMini();
  if (e.target.value && confirm('Re-index memories and documents with the new search model now? (Recommended.)')) reindex();
});
$('leadModel').addEventListener('change', (e) => save({ leadModel: e.target.value }));
$('workerModel').addEventListener('change', (e) => save({ workerModel: e.target.value }));
$('refreshModels').addEventListener('click', refreshModels);
$('chooseWorkspace').addEventListener('click', async () => {
  const p = await api.chooseWorkspace(); settings.workspace = p;
  $('workspacePath').textContent = p || 'Not set';
});
$('openWorkspace').addEventListener('click', () => api.openWorkspace());

// ---------------- modes / run ----------------
document.querySelectorAll('#modes button').forEach((b) => b.addEventListener('click', () => {
  if (running) return;
  document.querySelectorAll('#modes button').forEach((x) => x.classList.remove('active'));
  b.classList.add('active'); mode = b.dataset.mode;
}));

function scrollDown() {
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 200;
  if (nearBottom) feed.scrollTop = feed.scrollHeight;
}
function add(el) { $('emptyState')?.remove(); feed.appendChild(el); feed.scrollTop = feed.scrollHeight; return el; }
function div(cls, html) { const d = document.createElement('div'); d.className = cls; if (html != null) d.innerHTML = html; return d; }

function setRunning(on) {
  running = on;
  $('run').disabled = on; $('stop').disabled = !on; $('task').disabled = on;
  $('runState').textContent = on ? 'Agents are working…' : '';
}

async function start() {
  const task = $('task').value.trim();
  if (!task || running) return;
  if (!settings.leadModel) { alert('Pick a lead model first (left panel).'); return; }
  add(div('user-msg')).textContent = task;
  add(div('mode-tag', { auto: 'Auto', direct: 'Direct', team: 'Team', debate: 'Debate', review: 'Review loop' }[mode]));
  showView('chat');
  transcript.push(`## You (${mode})\n\n${task}\n`);
  $('task').value = '';
  setRunning(true);
  await api.run(mode, task);
  setRunning(false);
  $('task').focus();
}
$('run').addEventListener('click', start);
$('task').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); start(); } });
$('stop').addEventListener('click', () => api.stop());
$('newSession').addEventListener('click', async () => {
  if (running) return;
  await api.clearSession(); transcript.length = 0;
  feed.innerHTML = ''; feed.appendChild(div('empty', '<h1>New session.</h1><p>The agents have forgotten earlier tasks.</p>')).id = 'emptyState';
});
$('saveTranscript').addEventListener('click', async () => {
  if (!transcript.length) return;
  const p = await api.saveTranscript(`# Agent Council session\n\n${transcript.join('\n')}`);
  if (p) $('runState').textContent = `Saved to ${p}`;
});

// ---------------- streaming events ----------------
let renderQueued = new Set();
function queueRender(id) {
  renderQueued.add(id);
  if (renderQueued.size === 1) requestAnimationFrame(() => {
    renderQueued.forEach((aid) => {
      const a = agents[aid]; if (!a) return;
      a.bodyEl.innerHTML = md(a.text);
      if (a.thinking) { a.thinkEl.hidden = false; a.thinkEl.textContent = a.thinking; a.thinkEl.scrollTop = a.thinkEl.scrollHeight; }
    });
    renderQueued = new Set();
    scrollDown();
  });
}

api.onEvent((ev) => {
  if (ev.type === 'final' || ev.type === 'error') $('approval').classList.add('hidden');
  if (ev.type !== 'notice') document.querySelectorAll('.transient').forEach((n) => n.remove());
  switch (ev.type) {
    case 'brain_context': {
      const d = add(document.createElement('details')); d.className = 'brainnote';
      const n = (a) => a.length;
      const bits = [n(ev.memories) && `${n(ev.memories)} memor${n(ev.memories) === 1 ? 'y' : 'ies'}`,
        n(ev.lessons) && `${n(ev.lessons)} lesson${n(ev.lessons) === 1 ? '' : 's'}`,
        n(ev.passages) && `${n(ev.passages)} document passage${n(ev.passages) === 1 ? '' : 's'}`].filter(Boolean);
      d.innerHTML = '<summary></summary><ul></ul>';
      d.querySelector('summary').textContent = `🧠 Brain recalled ${bits.join(', ')}`;
      const ul = d.querySelector('ul');
      [...ev.memories.map((t) => `Memory: ${t}`), ...ev.lessons.map((t) => `Lesson: ${t}`), ...ev.passages.map((t) => `Document: ${t}`)]
        .forEach((t) => { const li = document.createElement('li'); li.textContent = t; ul.appendChild(li); });
      break;
    }
    case 'route': {
      const el = add(div('route'));
      el.innerHTML = 'Coordinator chose <b></b>: <span></span>';
      el.querySelector('b').textContent = { direct: 'Direct answer', team: 'Team', debate: 'Debate', review: 'Review loop' }[ev.mode] || ev.mode;
      el.querySelector('span').textContent = ev.reason;
      transcript.push(`_Coordinator chose ${ev.mode}: ${ev.reason}_\n`);
      break;
    }
    case 'memory_saved': add(div('brainnote')).textContent = `🧠 ${ev.by} saved to memory: ${ev.text}`; break;
    case 'memories_saved': {
      if (ev.items && ev.items.length) {
        const d = add(document.createElement('details')); d.className = 'brainnote';
        d.innerHTML = '<summary></summary><ul></ul>';
        d.querySelector('summary').textContent = `🧠 Remembered ${ev.items.length} new thing${ev.items.length === 1 ? '' : 's'} from this task`;
        ev.items.forEach((t) => { const li = document.createElement('li'); li.textContent = t; d.querySelector('ul').appendChild(li); });
      }
      updateBrainMini();
      break;
    }
    case 'notice': { const n = add(div('brainnote' + (ev.transient ? ' transient' : ''))); n.textContent = ev.text; break; }
    case 'agent_start': {
      const el = add(div('agent'));
      el.style.setProperty('--c', ev.color);
      el.innerHTML = `<div class="who"><span class="spinner"></span><span class="name"></span><span class="model"></span></div>
        <div class="thinking" hidden></div><div class="body md"></div>`;
      el.querySelector('.name').textContent = ev.name;
      el.querySelector('.model').textContent = ev.model;
      if (ev.quiet) { el.querySelector('.body').hidden = true; el.querySelector('.model').textContent += ev.name === 'Coordinator' ? ' · deciding how to handle this…' : ' · making a plan…'; }
      agents[ev.id] = { el, name: ev.name, bodyEl: el.querySelector('.body'), thinkEl: el.querySelector('.thinking'), text: '', thinking: '' };
      break;
    }
    case 'token': agents[ev.id].text += ev.text; queueRender(ev.id); break;
    case 'thinking': agents[ev.id].thinking += ev.text; queueRender(ev.id); break;
    case 'tool_call': {
      const a = agents[ev.id];
      const d = document.createElement('details'); d.className = 'tool';
      const argText = ev.tool === 'write_file' ? `${ev.args.path} (${(ev.args.content || '').length} chars)`
        : ev.tool === 'run_code' ? ev.args.language : Object.values(ev.args || {}).join(', ');
      d.innerHTML = '<summary></summary><pre class="args"></pre><pre class="result">…running</pre>';
      d.querySelector('summary').textContent = `⚙ ${ev.tool}(${argText.slice(0, 120)})`;
      d.querySelector('.args').textContent = JSON.stringify(ev.args, null, 2);
      a.el.insertBefore(d, a.bodyEl.nextSibling);
      // keep later text below the tool call
      const newBody = div('body md'); a.el.appendChild(newBody);
      a.prevText = (a.prevText || '') + a.text; a.text = ''; a.bodyEl = newBody;
      toolEls[ev.callId] = d;
      transcript.push(`> **${a.name}** used \`${ev.tool}\` ${argText.slice(0, 200)}\n`);
      scrollDown();
      break;
    }
    case 'tool_result': {
      const d = toolEls[ev.callId];
      if (d) { const r = d.querySelector('.result'); r.textContent = ev.result; if (/^ERROR/.test(ev.result)) d.querySelector('summary').style.color = 'var(--danger)'; }
      break;
    }
    case 'agent_end': {
      const a = agents[ev.id]; a.el.classList.add('done');
      transcript.push(`### ${a.name}\n\n${((a.prevText || '') + a.text).trim()}\n`);
      break;
    }
    case 'plan': {
      const el = add(div('plan'));
      el.innerHTML = '<b>Plan:</b> <span class="goal"></span><ol></ol>';
      el.querySelector('.goal').textContent = ev.goal;
      ev.steps.forEach((s) => { const li = document.createElement('li'); li.innerHTML = '<span class="role"></span>: <span></span>'; li.children[0].textContent = s.role; li.children[1].textContent = s.task; el.querySelector('ol').appendChild(li); });
      break;
    }
    case 'final': {
      const el = add(div('final'));
      el.innerHTML = '<div class="label">Final answer</div><div class="md"></div>';
      el.querySelector('.md').innerHTML = md(ev.text);
      el.appendChild(feedbackBar(ev.runId));
      transcript.push(`## Final answer\n\n${ev.text}\n`);
      break;
    }
    case 'error': add(div('error')).textContent = ev.text; transcript.push(`**Error:** ${ev.text}\n`); break;
    case 'approval_request': {
      $('apAgent').textContent = ev.agent; $('apLang').textContent = ev.language; $('apCode').textContent = ev.code;
      $('approval').classList.remove('hidden');
      const done = (ok) => { $('approval').classList.add('hidden'); $('apAllow').onclick = $('apDeny').onclick = null; api.answerApproval(ev.approvalId, ok); };
      $('apAllow').onclick = () => done(true); $('apDeny').onclick = () => done(false);
      break;
    }
  }
});

// ---------------- feedback ----------------
function feedbackBar(runId) {
  const bar = div('feedback');
  bar.innerHTML = `<button class="thumb good" title="Good answer">👍</button><button class="thumb bad" title="Bad answer">👎</button>
    <input type="text" placeholder="What should the agents do differently? (optional, but teaches them most)" />
    <button class="ghost send">Teach</button><div class="fbmsg"></div>`;
  let rating = 0;
  const good = bar.querySelector('.good'), bad = bar.querySelector('.bad'), msg = bar.querySelector('.fbmsg');
  const pick = (r) => { rating = r; good.classList.toggle('on', r > 0); bad.classList.toggle('on', r < 0); };
  good.onclick = () => { pick(1); if (!bar.querySelector('input').value.trim()) send(); };
  bad.onclick = () => { pick(-1); msg.textContent = 'Tell the agents what was wrong, then click Teach.'; bar.querySelector('input').focus(); };
  const send = async () => {
    const comment = bar.querySelector('input').value.trim();
    if (!rating) pick(comment ? -1 : 1);
    bar.querySelectorAll('button, input').forEach((x) => (x.disabled = true));
    msg.textContent = comment || rating < 0 ? 'The Coach is turning this into lessons…' : 'Thanks, noted.';
    const r = await api.brain.feedback(runId, rating, comment);
    if (!r.ok) { msg.textContent = r.error; return; }
    msg.textContent = r.lessons.length ? `Learned: ${r.lessons.join(' • ')}` : 'Thanks, noted.';
    updateBrainMini();
  };
  bar.querySelector('.send').onclick = send;
  bar.querySelector('input').addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
  return bar;
}

// ---------------- brain view ----------------
const fmtDate = (t) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
let memTypeFilter = '';
let brainTab = 'memories';

function showView(v) {
  const brain = v === 'brain';
  $('brainView').hidden = !brain; $('chatView').hidden = brain;
  $('toggleBrain').textContent = brain ? '💬 Chat' : '🧠 Brain';
  if (brain) refreshBrain();
}
$('toggleBrain').addEventListener('click', () => showView($('brainView').hidden ? 'brain' : 'chat'));
document.querySelectorAll('#brainTabs button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#brainTabs button').forEach((x) => x.classList.toggle('active', x === b));
  brainTab = b.dataset.tab;
  document.querySelectorAll('.brain-tab').forEach((p) => (p.hidden = p.dataset.panel !== brainTab));
  refreshBrain();
}));
$('brainFolder').addEventListener('click', () => api.brain.openFolder());

async function updateBrainMini() {
  const st = await api.brain.status();
  const pl = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const line = `${pl(st.memories, 'memory', 'memories')} · ${pl(st.docs, 'document', 'documents')} · ${pl(st.lessons, 'lesson', 'lessons')}`;
  $('brainMini').textContent = st.embedError ? `${line}\n⚠ Search model problem, using keyword search. Run: ollama pull ${st.embedModel}` : line;
  $('brainMini').className = 'status' + (st.embedError ? ' bad' : '');
  $('brainMini').style.whiteSpace = 'pre-wrap';
  $('brainStatus').textContent = st.embedModel ? `Search model: ${st.embedModel}${st.embedError ? ' (not working, keyword search in use)' : ''}` : 'Keyword search only';
  return st;
}

function editable(item, text, onSave, onDelete, badge, meta) {
  const row = div('item');
  if (badge) { const b = div(`badge ${badge}`); b.textContent = badge === 'task' ? 'past task' : badge; row.appendChild(b); }
  const body = div('txt'); body.textContent = text;
  if (meta) { const m = div('meta'); m.textContent = meta; body.appendChild(m); }
  const acts = div('acts');
  acts.innerHTML = (onSave ? '<button class="ghost e">Edit</button>' : '') + '<button class="ghost d">Delete</button>';
  row.append(body, acts);
  if (onSave) acts.querySelector('.e').onclick = () => {
    const ta = document.createElement('textarea'); ta.value = text; ta.rows = 3;
    body.replaceWith(ta); ta.focus();
    acts.innerHTML = '<button class="primary s">Save</button><button class="ghost c">Cancel</button>';
    acts.querySelector('.s').onclick = async () => { await onSave(ta.value); refreshBrain(); };
    acts.querySelector('.c').onclick = () => refreshBrain();
  };
  acts.querySelector('.d').onclick = async () => { if (confirm('Delete this?')) { await onDelete(); refreshBrain(); } };
  return row;
}

async function refreshBrain() {
  await updateBrainMini();
  if (brainTab === 'memories') {
    const all = await api.brain.memories();
    const q = $('memFilter').value.toLowerCase();
    const list = all.filter((m) => (!memTypeFilter || m.type === memTypeFilter) && (!q || m.text.toLowerCase().includes(q)));
    $('memList').innerHTML = list.length ? '' : '<p class="muted">No memories yet. Run a task, or add one above.</p>';
    list.forEach((m) => $('memList').appendChild(editable(m, m.text, (t) => api.brain.editMemory(m.id, t), () => api.brain.deleteMemory(m.id),
      m.type, `${m.source === 'you' ? 'Added by you' : m.source === 'auto' ? 'Saved by Memory Keeper' : `Saved by ${m.source}`} · ${fmtDate(m.updated)}`)));
  } else if (brainTab === 'lessons') {
    const all = await api.brain.lessons();
    $('lessonList').innerHTML = all.length ? '' : '<p class="muted">No lessons yet. Rate an answer with 👍 or 👎 to teach the agents.</p>';
    all.forEach((l) => $('lessonList').appendChild(editable(l, l.text, (t) => api.brain.editLesson(l.id, t), () => api.brain.deleteLesson(l.id),
      null, `${l.source === 'feedback' ? 'From your feedback' : 'Added by you'} · ${fmtDate(l.created)}`)));
  } else {
    const docs = await api.brain.docs();
    $('kbList').innerHTML = docs.length ? '<h3>Documents</h3>' : '<p class="muted">No documents yet.</p>';
    docs.forEach((d) => $('kbList').appendChild(editable(d, `📄 ${d.name}`, null, () => api.brain.removeDoc(d.id), null,
      `${d.chunks} parts · ${(d.chars / 1000).toFixed(1)}k characters · added ${fmtDate(d.addedAt)} · ${d.path}`)));
  }
}

$('memFilter').addEventListener('input', refreshBrain);
document.querySelectorAll('#memTypes .chip').forEach((c) => c.addEventListener('click', () => {
  document.querySelectorAll('#memTypes .chip').forEach((x) => x.classList.toggle('active', x === c));
  memTypeFilter = c.dataset.t; refreshBrain();
}));
$('memAdd').addEventListener('click', async () => {
  const t = $('memText').value.trim(); if (!t) return;
  await api.brain.addMemory(t, $('memType').value); $('memText').value = ''; refreshBrain();
});
$('memText').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('memAdd').click(); });
$('lessonAdd').addEventListener('click', async () => {
  const t = $('lessonText').value.trim(); if (!t) return;
  await api.brain.addLesson(t); $('lessonText').value = ''; refreshBrain();
});
$('lessonText').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('lessonAdd').click(); });

$('kbAdd').addEventListener('click', async () => {
  $('kbAdd').disabled = true;
  const r = await api.brain.addDocs();
  $('kbAdd').disabled = false;
  const st = await updateBrainMini();
  const notes = [];
  if (r.added.length) notes.push(`Added ${r.added.length} document(s)${r.added.some((d) => !d.embedded) && st.embedModel ? ' (keyword search only: search model not available)' : ''}.`);
  if (r.errors.length) notes.push(`Problems: ${r.errors.join('; ')}`);
  $('kbProgress').textContent = notes.join(' ');
  refreshBrain();
});
async function reindex() {
  $('kbReindex').disabled = true;
  await api.brain.reindex();
  $('kbReindex').disabled = false;
  $('kbProgress').textContent = 'Re-indexed.';
  refreshBrain();
}
$('kbReindex').addEventListener('click', reindex);
api.brain.onProgress((p) => {
  $('kbProgress').textContent = p.stage === 'reading' ? `Reading ${p.name}…`
    : p.stage === 'indexing' ? `Indexing ${p.name}: ${p.done}/${p.total} parts…` : `Finished ${p.name}.`;
});
$('kbSearch').addEventListener('click', async () => {
  const q = $('kbQuery').value.trim(); if (!q) return;
  const hits = await api.brain.search(q);
  $('kbResults').innerHTML = hits.length ? '<h3>Search results</h3>' : '<p class="muted">No matches.</p>';
  hits.forEach((h) => {
    const r = div('item hit'); const t = div('txt');
    const head = document.createElement('b'); head.textContent = `${h.doc} · part ${h.part} · match ${h.score}`;
    t.append(head, document.createTextNode('\n' + h.text.slice(0, 600) + (h.text.length > 600 ? '…' : '')));
    r.appendChild(t); $('kbResults').appendChild(r);
  });
});
$('kbQuery').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('kbSearch').click(); });

loadSettings();
