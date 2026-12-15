// The agents' brain. Everything is saved as JSON files in one folder on your PC:
//   memories.json  – facts, preferences and past tasks (long-term memory)
//   lessons.json   – lessons learned from your feedback
//   feedback.json  – every rating you gave
//   kb/docs.json + kb/chunks.json – the knowledge base (your documents, split into searchable pieces)

const fs = require('fs');
const path = require('path');
const { extractJSON } = require('../agent');
const { embed, cosine, keywordScores, tokens } = require('./embed');
const { extractText, chunk, SUPPORTED } = require('./extract');

const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + '…' : s || '');

class Brain {
  constructor(dir, getSettings, onProgress = () => {}) {
    this.dir = dir;
    this.getSettings = getSettings;
    this.onProgress = onProgress;
    this.lastEmbedError = null;
    fs.mkdirSync(path.join(dir, 'kb'), { recursive: true });
    this.memories = this._load('memories.json', []);
    this.lessons = this._load('lessons.json', []);
    this.feedback = this._load('feedback.json', []);
    this.docs = this._load('kb/docs.json', []);
    this.chunks = this._load('kb/chunks.json', []);
  }

  // ---------- storage ----------
  _load(name, fallback) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')); } catch { return fallback; }
  }
  _save(name, data) {
    const file = path.join(this.dir, name);
    fs.writeFileSync(file + '.tmp', JSON.stringify(data));
    fs.renameSync(file + '.tmp', file); // write-then-rename so a crash can't leave half a file
  }
  saveAll() {
    this._save('memories.json', this.memories);
    this._save('lessons.json', this.lessons);
    this._save('feedback.json', this.feedback);
    this._save('kb/docs.json', this.docs);
    this._save('kb/chunks.json', this.chunks);
  }

  // ---------- embeddings ----------
  async _embed(texts, kind) {
    const s = this.getSettings();
    if (!s.embedModel) return null;
    try {
      const v = await embed(s.ollamaUrl, s.embedModel, texts, kind);
      this.lastEmbedError = null;
      return v;
    } catch (e) {
      this.lastEmbedError = e.message;
      return null; // fall back to keyword search
    }
  }

  // Give vectors to any items that don't have one for the current embedding model.
  async _ensureEmbedded(items, getText) {
    const model = this.getSettings().embedModel;
    if (!model) return false;
    const missing = items.filter((it) => it.embModel !== model || !it.emb);
    if (!missing.length) return true;
    const vecs = await this._embed(missing.map(getText), 'document');
    if (!vecs) return false;
    missing.forEach((it, i) => { it.emb = vecs[i]; it.embModel = model; });
    return true;
  }

  // Minimum scores differ: meaning-based scores run higher than keyword ones.
  // Tune these if the brain recalls too much (raise) or too little (lower).
  async _search(items, query, getText, k, { minSem = 0.3, minKw = 0.15 } = {}) {
    if (!items.length || !query.trim()) return [];
    const kw = keywordScores(query, items, getText);
    const haveEmb = await this._ensureEmbedded(items, getText);
    const qv = haveEmb ? (await this._embed([query], 'query'))?.[0] : null;
    const scored = items.map((it, i) => {
      const sem = qv ? cosine(qv, it.emb) : null;
      // Meaning match matters most; keywords help with names, codes and numbers.
      const score = sem == null ? kw[i] : 0.75 * sem + 0.25 * kw[i];
      return { item: it, score };
    });
    const min = qv ? minSem : minKw;
    return scored.filter((x) => x.score >= min).sort((a, b) => b.score - a.score).slice(0, k);
  }

  status() {
    return {
      memories: this.memories.length,
      lessons: this.lessons.length,
      docs: this.docs.length,
      chunks: this.chunks.length,
      embedModel: this.getSettings().embedModel,
      embedError: this.lastEmbedError,
      supported: SUPPORTED,
    };
  }

  // ---------- memories ----------
  listMemories() { return this.memories.map(({ emb, embModel, ...m }) => m).sort((a, b) => b.updated - a.updated); }

  async addMemory(text, type = 'fact', source = 'you') {
    text = String(text || '').trim();
    if (!text) throw new Error('Memory is empty');
    // If an almost identical memory is already stored, update it instead of duplicating.
    if (type !== 'task') {
      const twin = await this._findTwin(text);
      if (twin) {
        Object.assign(twin, { text, type, updated: Date.now(), emb: null });
        await this._ensureEmbedded([twin], (x) => x.text);
        this._save('memories.json', this.memories);
        return { updated: true, id: twin.id };
      }
    }
    const m = { id: uid(), text, type, source, created: Date.now(), updated: Date.now() };
    this.memories.push(m);
    await this._ensureEmbedded([m], (x) => x.text);
    this._save('memories.json', this.memories);
    return { updated: false, id: m.id };
  }

  // Near-duplicate check: very high meaning similarity, or almost the same words.
  async _findTwin(text) {
    const pool = this.memories.filter((m) => m.type !== 'task');
    if (!pool.length) return null;
    const a = new Set(tokens(text));
    const jac = (m) => { const b = new Set(tokens(m.text)); const inter = [...a].filter((w) => b.has(w)).length; return inter / (a.size + b.size - inter || 1); };
    let best = null, bestScore = 0;
    if (await this._ensureEmbedded(pool, (m) => m.text)) {
      const v = (await this._embed([text], 'document'))?.[0];
      if (v) for (const m of pool) { const c = cosine(v, m.emb); if (c > bestScore) { bestScore = c; best = m; } }
      if (best && bestScore >= 0.95 && jac(best) >= 0.5) return best;
    }
    for (const m of pool) if (jac(m) >= 0.85) return m;
    return null;
  }

  editMemory(id, patch) {
    const m = this.memories.find((x) => x.id === id);
    if (!m) throw new Error('Memory not found');
    if (patch.text != null) { m.text = String(patch.text).trim(); m.emb = null; }
    if (patch.type) m.type = patch.type;
    m.updated = Date.now();
    this._save('memories.json', this.memories);
  }

  deleteMemory(id) { this.memories = this.memories.filter((m) => m.id !== id); this._save('memories.json', this.memories); }

  async recall(query, k = 6, limits) {
    return (await this._search(this.memories, query, (m) => m.text, k, limits)).map((x) => x.item);
  }

  // ---------- lessons ----------
  listLessons() { return this.lessons.map(({ emb, embModel, ...l }) => l).sort((a, b) => b.created - a.created); }
  async addLesson(text, source = 'you') {
    const l = { id: uid(), text: String(text).trim(), source, created: Date.now() };
    if (!l.text) throw new Error('Lesson is empty');
    this.lessons.push(l);
    await this._ensureEmbedded([l], (x) => x.text);
    this._save('lessons.json', this.lessons);
    return l.id;
  }
  editLesson(id, text) {
    const l = this.lessons.find((x) => x.id === id);
    if (!l) throw new Error('Lesson not found');
    l.text = String(text).trim(); l.emb = null;
    this._save('lessons.json', this.lessons);
  }
  deleteLesson(id) { this.lessons = this.lessons.filter((l) => l.id !== id); this._save('lessons.json', this.lessons); }

  // ---------- knowledge base ----------
  listDocs() { return [...this.docs].sort((a, b) => b.addedAt - a.addedAt); }

  async addDocument(file) {
    const name = path.basename(file);
    this.onProgress({ stage: 'reading', name });
    const text = await extractText(file);
    const pieces = chunk(text).slice(0, 3000);
    if (!pieces.length) throw new Error(`${name} has no readable text (scanned PDFs need OCR first).`);
    // Replace an earlier copy of the same file.
    const old = this.docs.find((d) => d.path === file);
    if (old) this.removeDocument(old.id, false);
    const doc = { id: uid(), name, path: file, addedAt: Date.now(), chars: text.length, chunks: pieces.length };
    const newChunks = pieces.map((t, i) => ({ docId: doc.id, i, text: t }));
    for (let i = 0; i < newChunks.length; i += 64) {
      this.onProgress({ stage: 'indexing', name, done: i, total: newChunks.length });
      await this._ensureEmbedded(newChunks.slice(i, i + 64), (c) => `${name}\n${c.text}`);
    }
    this.docs.push(doc);
    this.chunks.push(...newChunks);
    this._save('kb/docs.json', this.docs);
    this._save('kb/chunks.json', this.chunks);
    this.onProgress({ stage: 'done', name });
    return { ...doc, embedded: !!newChunks[0].emb };
  }

  removeDocument(id, save = true) {
    this.docs = this.docs.filter((d) => d.id !== id);
    this.chunks = this.chunks.filter((c) => c.docId !== id);
    if (save) { this._save('kb/docs.json', this.docs); this._save('kb/chunks.json', this.chunks); }
  }

  async reindex() {
    this.chunks.forEach((c) => (c.emb = null));
    this.memories.forEach((m) => (m.emb = null));
    this.lessons.forEach((l) => (l.emb = null));
    const nameOf = Object.fromEntries(this.docs.map((d) => [d.id, d.name]));
    for (let i = 0; i < this.chunks.length; i += 64) {
      this.onProgress({ stage: 'indexing', name: 'all documents', done: i, total: this.chunks.length });
      await this._ensureEmbedded(this.chunks.slice(i, i + 64), (c) => `${nameOf[c.docId]}\n${c.text}`);
    }
    await this._ensureEmbedded(this.memories, (m) => m.text);
    await this._ensureEmbedded(this.lessons, (l) => l.text);
    this.saveAll();
    this.onProgress({ stage: 'done', name: 'all documents' });
  }

  async searchKnowledge(query, k = 5, limits = { minSem: 0.3, minKw: 0.15 }) {
    const nameOf = Object.fromEntries(this.docs.map((d) => [d.id, d.name]));
    const hits = await this._search(this.chunks, query, (c) => `${nameOf[c.docId]}\n${c.text}`, k, limits);
    if (hits.some((h) => h.item.emb)) this._save('kb/chunks.json', this.chunks); // keep any new vectors
    return hits.map((h) => ({ doc: nameOf[h.item.docId], part: h.item.i + 1, score: +h.score.toFixed(2), text: h.item.text }));
  }

  // ---------- what the agents get told before a task ----------
  async buildContext(task) {
    const s = this.getSettings();
    const parts = [];
    const used = { memories: [], lessons: [], passages: [] };

    if (s.memoryEnabled !== false && this.memories.length) {
      const prefs = this.memories.filter((m) => m.type === 'preference').slice(-10);
      const relevant = (await this.recall(task, s.memoryTopK || 8, { minSem: 0.3, minKw: 0.2 })).filter((m) => m.type !== 'preference');
      used.memories = [...prefs, ...relevant];
      if (used.memories.length) {
        parts.push('WHAT YOU KNOW (long-term memory; trust it unless the user says otherwise):\n' +
          used.memories.map((m) => `- [${m.type}] ${m.text}`).join('\n'));
      }
    }
    if (s.lessonsEnabled !== false && this.lessons.length) {
      used.lessons = (await this._search(this.lessons, task, (l) => l.text, 5, { minSem: 0.35, minKw: 0.25 })).map((x) => x.item);
      if (used.lessons.length) parts.push('LESSONS FROM THE USER\'S PAST FEEDBACK (follow these):\n' + used.lessons.map((l) => `- ${l.text}`).join('\n'));
    }
    if (this.docs.length) {
      used.passages = await this.searchKnowledge(task, 3, { minSem: 0.4, minKw: 0.25 });
      parts.push(`KNOWLEDGE BASE: ${this.docs.length} document(s) available via the search_knowledge tool: ` +
        this.docs.slice(0, 30).map((d) => d.name).join(', ') + (this.docs.length > 30 ? ', …' : ''));
      if (used.passages.length) {
        parts.push('Passages that may be relevant (cite the document name if you use them):\n' +
          used.passages.map((p) => `[${p.doc}, part ${p.part}]\n${clip(p.text, 700)}`).join('\n\n'));
      }
    }
    this.saveAll(); // keep any vectors made while searching
    return {
      text: parts.join('\n\n'),
      summary: {
        memories: used.memories.map((m) => m.text),
        lessons: used.lessons.map((l) => l.text),
        passages: used.passages.map((p) => `${p.doc} (part ${p.part})`),
      },
    };
  }

  // ---------- learning after a task ----------
  // Background jobs (Memory Keeper, Coach) use the fast tier: cloud first, then this PC.
  async _askJSON(system, user, schema, { localOnly = false } = {}) {
    if (!this.router) throw new Error('No AI models available for the brain.');
    const r = await this.router.chat({
      need: 'fast', localOnly, format: schema, temperature: 0.2,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    });
    return extractJSON(r.content);
  }

  // Memory keeper: pick out facts worth keeping from a finished task.
  async rememberFromTask(task, answer, { localOnly = false } = {}) {
    const s = this.getSettings();
    if (s.memoryEnabled === false || s.memoryAutoSave === false) return [];
    const known = (await this.recall(`${task}\n${clip(answer, 500)}`, 10)).map((m) => `- ${m.text}`).join('\n') || '(nothing yet)';
    const out = await this._askJSON(
      'You are the Memory Keeper for a team of AI agents. From the conversation, pick out facts worth remembering for FUTURE tasks: ' +
      'facts about the user, their business, people, suppliers, prices, decisions, and how they like work done (preferences). ' +
      'Do NOT save general knowledge anyone could look up, temporary details, or things already known. ' +
      'Write each memory as one short, standalone sentence. Return at most 5; return an empty list if nothing is worth keeping.',
      `Already known:\n${known}\n\nUSER'S TASK:\n${clip(task, 3000)}\n\nFINAL ANSWER:\n${clip(answer, 4000)}`,
      {
        type: 'object',
        properties: { memories: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, type: { type: 'string', enum: ['fact', 'preference'] } }, required: ['text', 'type'] } } },
        required: ['memories'],
      },
      { localOnly },
    );
    const saved = [];
    for (const m of (out?.memories || []).slice(0, 5)) {
      if (m.text && m.text.length > 8) { await this.addMemory(m.text, m.type === 'preference' ? 'preference' : 'fact', 'auto'); saved.push(m.text); }
    }
    // A short log entry of the task itself, so agents can recall "what did we do about X".
    if (s.logTasks !== false) {
      await this.addMemory(`Task done on ${new Date().toDateString()}: "${clip(task, 200)}" → ${clip(answer.replace(/\s+/g, ' '), 300)}`, 'task', 'auto');
    }
    return saved;
  }

  // Coach: turn a rating (and optional comment) into reusable lessons.
  async learnFromFeedback({ task, answer, mode, rating, comment, localOnly = false }) {
    this.feedback.push({ id: uid(), at: Date.now(), task: clip(task, 1000), mode, rating, comment: comment || '' });
    this._save('feedback.json', this.feedback);
    if (rating > 0 && !comment) return [];
    const out = await this._askJSON(
      'You are the Coach for a team of AI agents. The user rated the team\'s answer. Turn the feedback into 1-3 short, general LESSONS ' +
      'the agents should follow on similar tasks in future (e.g. "Always give prices in FJD and include freight."). ' +
      'Lessons must be specific enough to act on but not tied to this one task. If the user liked it, say what to keep doing.',
      `TASK (${mode} mode):\n${clip(task, 2000)}\n\nANSWER:\n${clip(answer, 3000)}\n\nRATING: ${rating > 0 ? 'good' : 'bad'}\nUSER'S COMMENT: ${comment || '(none)'}`,
      { type: 'object', properties: { lessons: { type: 'array', items: { type: 'string' } } }, required: ['lessons'] },
      { localOnly },
    );
    const saved = [];
    for (const l of (out?.lessons || []).slice(0, 3)) if (l && l.length > 8) { await this.addLesson(l, 'feedback'); saved.push(l); }
    return saved;
  }
}

module.exports = { Brain };
