// Decides which AI model answers each request.
//
//   1. Cloud services first (free NVIDIA / Google / Groq / OpenRouter / Cerebras GPUs),
//      in the order you list them.
//   2. If a service is rate-limited, out of free quota, down or too slow, it's put on a
//      cool-down and the next one is tried, until every cloud option is used up.
//   3. Then this PC's own GPU through Ollama.
//
// Every model is either "fast" (easy work, routing, memory) or "power" (hard work).
// A "power" request goes to the strongest model still available.

const openai = require('./openai');
const ollama = require('../ollama');
const { guessPower } = require('./presets');

const MIN = 60 * 1000;

class Router {
  constructor(getSettings, getKey) {
    this.getSettings = getSettings;
    this.getKey = getKey;
    this.cooldowns = new Map(); // "provider|model" or "provider|*" -> { until, reason }
    this.usage = {};            // providerId -> { day, requests }
  }

  // ---------- the pool of models ----------
  entries({ localOnly = false } = {}) {
    const s = this.getSettings();
    const out = [];
    if (!localOnly) {
      for (const p of s.providers || []) {
        if (!p.enabled || !p.baseUrl) continue;
        if (p.preset !== 'custom' && !this.getKey(p.id)) continue;
        const seen = new Set();
        for (const tier of ['fast', 'power']) {
          const model = p[`${tier}Model`];
          if (!model || seen.has(model)) continue;
          seen.add(model);
          out.push({ kind: 'cloud', providerId: p.id, providerName: p.name, baseUrl: p.baseUrl, model, tier, power: Number(p[`${tier}Power`]) || guessPower(model) });
        }
      }
    }
    const local = [];
    if (s.leadModel) local.push({ tier: 'power', model: s.leadModel });
    if (s.workerModel && s.workerModel !== s.leadModel) local.push({ tier: 'fast', model: s.workerModel });
    for (const l of local) out.push({ kind: 'local', providerId: 'local', providerName: 'This PC', baseUrl: s.ollamaUrl, model: l.model, tier: l.tier, power: guessPower(l.model) });
    return out;
  }

  order(need, opts) {
    const all = this.entries(opts);
    const cloud = all.filter((e) => e.kind === 'cloud');
    const local = all.filter((e) => e.kind === 'local');
    const byPower = (a, b) => b.power - a.power;
    if (need === 'power') {
      // Strongest cloud model first, all cloud before this PC.
      return [...[...cloud].sort(byPower), ...[...local].sort(byPower)];
    }
    // Fast work: cloud "fast" models, then cloud "power", then this PC (fast first).
    const t = (arr, tier) => arr.filter((e) => e.tier === tier);
    return [...t(cloud, 'fast'), ...t(cloud, 'power'), ...t(local, 'fast'), ...t(local, 'power')];
  }

  coolingDown(e) {
    const now = Date.now();
    for (const k of [`${e.providerId}|${e.model}`, `${e.providerId}|*`]) {
      const c = this.cooldowns.get(k);
      if (c && c.until > now) return c;
    }
    return null;
  }

  _cool(e, err) {
    const msg = String(err.message || err);
    const st = err.status;
    let scope = 'model', ms = 2 * MIN, reason = 'Error';
    if (e.kind === 'local') { scope = 'provider'; ms = 0.5 * MIN; reason = 'Ollama not reachable'; }
    else if (st === 401 || (st === 403 && /key|auth|permission|credential/i.test(msg))) { scope = 'provider'; ms = 60 * MIN; reason = 'API key rejected'; }
    else if (st === 402 || /credit|billing|payment/i.test(msg)) { scope = 'provider'; ms = 6 * 60 * MIN; reason = 'Out of free credits'; }
    else if (st === 429) {
      const daily = /day|daily|quota|exhaust|RPD|TPD/i.test(msg);
      ms = err.retryAfterSec ? Math.max(err.retryAfterSec * 1000, 10000) : daily ? 60 * MIN : 1 * MIN;
      reason = daily ? 'Daily free limit reached' : 'Rate limited';
    }
    else if (st === 404) { ms = 24 * 60 * MIN; reason = 'Model not available'; }
    else if (st === 400 || st === 422) { ms = 10 * MIN; reason = 'Request not supported by this model'; }
    else if (st === 0) { scope = 'provider'; ms = 2 * MIN; reason = /timed out/.test(msg) ? 'Too slow to respond' : 'Network error'; }
    else if (st >= 500) { ms = 2 * MIN; reason = 'Service error'; }
    const key = scope === 'provider' ? `${e.providerId}|*` : `${e.providerId}|${e.model}`;
    this.cooldowns.set(key, { until: Date.now() + ms, reason, detail: msg.slice(0, 200) });
    return { reason, minutes: Math.round(ms / MIN * 10) / 10 };
  }

  resetCooldowns() { this.cooldowns.clear(); }

  _count(providerId) {
    const day = new Date().toISOString().slice(0, 10);
    const u = this.usage[providerId];
    if (!u || u.day !== day) this.usage[providerId] = { day, requests: 0 };
    this.usage[providerId].requests++;
  }

  // ---------- one chat request, with fail-over ----------
  /**
   * @param need 'fast' | 'power'
   * @param onPick(entry, info) – called when a model is chosen (info.after = reason the previous one failed)
   * @param onReset() – called when a model failed part-way, so partial text can be cleared
   */
  async chat({ need = 'fast', localOnly = false, onPick, onReset, ...req }) {
    const s = this.getSettings();
    const list = this.order(need, { localOnly });
    if (!list.length) {
      throw new Error(localOnly
        ? 'Private mode needs a model on this PC: pick one under "This PC" in the left panel.'
        : 'No AI models are set up. Add a free cloud service (Manage cloud GPUs) or pick a model under "This PC".');
    }
    const failures = [];
    let after = null;
    for (const e of list) {
      if (req.signal && req.signal.aborted) throw new Error('Stopped');
      const cd = this.coolingDown(e);
      if (cd) { failures.push(`${e.providerName} · ${e.model}: ${cd.reason}`); continue; }
      onPick && onPick(e, { after });
      let streamed = false;
      const wrap = (fn) => fn && ((t) => { streamed = true; fn(t); });
      try {
        this._count(e.providerId);
        const reply = e.kind === 'local'
          ? await ollama.chat({ ...req, baseUrl: e.baseUrl, model: e.model, numCtx: s.numCtx, onToken: wrap(req.onToken), onThinking: wrap(req.onThinking) })
          : await openai.chat({ ...req, baseUrl: e.baseUrl, apiKey: this.getKey(e.providerId), model: e.model, onToken: wrap(req.onToken), onThinking: wrap(req.onThinking) });
        return { ...reply, entry: e };
      } catch (err) {
        if (req.signal && req.signal.aborted) throw err;
        if (e.kind === 'local' && /Ollama error 4\d\d/.test(err.message)) {
          // A real error from the local model (e.g. it doesn't support tools) – not worth cooling the whole PC down.
          this.cooldowns.set(`local|${e.model}`, { until: Date.now() + 5 * MIN, reason: 'Model refused the request', detail: err.message.slice(0, 200) });
          after = 'Model refused the request';
        } else {
          after = this._cool(e, err).reason;
        }
        failures.push(`${e.providerName} · ${e.model}: ${after}`);
        if (streamed && onReset) onReset();
      }
    }
    throw new Error(`Every AI option is unavailable right now:\n- ${failures.join('\n- ')}`);
  }

  // ---------- for the interface ----------
  status() {
    const s = this.getSettings();
    const now = Date.now();
    const rows = (s.providers || []).map((p) => {
      const hasKey = p.preset === 'custom' || !!this.getKey(p.id);
      const cds = [...this.cooldowns.entries()].filter(([k, v]) => k.startsWith(`${p.id}|`) && v.until > now)
        .map(([k, v]) => ({ model: k.split('|')[1], reason: v.reason, minutesLeft: Math.ceil((v.until - now) / MIN), detail: v.detail }));
      let state = 'ready';
      if (!p.enabled) state = 'off';
      else if (!hasKey) state = 'no key';
      else if (!p.fastModel && !p.powerModel) state = 'no model';
      else if (cds.some((c) => c.model === '*') || (cds.length && cds.length >= [p.fastModel, p.powerModel].filter(Boolean).length)) state = 'cooling';
      else if (cds.length) state = 'partial';
      return { id: p.id, name: p.name, state, cooldowns: cds, requestsToday: this.usage[p.id]?.day === new Date().toISOString().slice(0, 10) ? this.usage[p.id].requests : 0 };
    });
    const lcd = [...this.cooldowns.entries()].filter(([k, v]) => k.startsWith('local|') && v.until > now)
      .map(([k, v]) => ({ model: k.split('|')[1], reason: v.reason, minutesLeft: Math.ceil((v.until - now) / MIN) }));
    rows.push({ id: 'local', name: 'This PC', state: !s.leadModel ? 'no model' : lcd.length ? 'cooling' : 'ready', cooldowns: lcd, requestsToday: this.usage.local?.requests || 0 });
    return rows;
  }
}

module.exports = { Router };
