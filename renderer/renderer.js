/* global api */
const $ = (id) => document.getElementById(id);
const feed = $('feed');
let mode = 'team';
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
const boolFields = ['autoApproveCode', 'teamReview', 'debateWebSearch', 'think'];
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
  if ($('leadModel').value !== settings.leadModel) save({ leadModel: $('leadModel').value });
}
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
  add(div('mode-tag', { team: 'Team', debate: 'Debate', review: 'Review loop' }[mode]));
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
  switch (ev.type) {
    case 'agent_start': {
      const el = add(div('agent'));
      el.style.setProperty('--c', ev.color);
      el.innerHTML = `<div class="who"><span class="spinner"></span><span class="name"></span><span class="model"></span></div>
        <div class="thinking" hidden></div><div class="body md"></div>`;
      el.querySelector('.name').textContent = ev.name;
      el.querySelector('.model').textContent = ev.model;
      if (ev.quiet) { el.querySelector('.body').hidden = true; el.querySelector('.model').textContent += ' · making a plan…'; }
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

loadSettings();
