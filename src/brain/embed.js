// Turning text into numbers (embeddings) for meaning-based search, plus a
// keyword fallback so search still works without an embedding model.

async function embed(baseUrl, model, texts, kind = 'document') {
  if (!model || !texts.length) return null;
  // nomic-embed-text works best with these prefixes; other models ignore them harmlessly.
  const prefix = /nomic/i.test(model) ? (kind === 'query' ? 'search_query: ' : 'search_document: ') : '';
  const out = [];
  for (let i = 0; i < texts.length; i += 32) {
    const batch = texts.slice(i, i + 32).map((t) => prefix + t.slice(0, 6000));
    const res = await fetch(`${baseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: batch }),
    });
    if (!res.ok) throw new Error(`Embedding failed (${res.status}): ${await res.text().catch(() => '')}`);
    const data = await res.json();
    out.push(...data.embeddings);
  }
  return out;
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const STOP = new Set('a an the and or but of to in on for with at by from is are was were be been it this that these those i you we they he she my our your their me us them as if so do does did not no yes can will would should could about into over than then there here what which who whom how when where why all any some just also'.split(' '));
function tokens(text) {
  return (text.toLowerCase().match(/[a-z0-9$.%-]+/g) || [])
    .map((t) => t.replace(/^[.-]+|[.-]+$/g, ''))
    .filter((t) => t.length > 1 && !STOP.has(t));
}

// Simple keyword score: how many of the query's words appear, weighted by rarity across the items.
function keywordScores(query, items, getText) {
  const q = [...new Set(tokens(query))];
  if (!q.length) return items.map(() => 0);
  const docs = items.map((it) => new Set(tokens(getText(it))));
  const df = Object.fromEntries(q.map((w) => [w, docs.filter((d) => d.has(w)).length]));
  const N = docs.length || 1;
  // Only words that appear somewhere count towards the maximum, so filler words
  // in a long question ("please check…") don't drag every score down.
  const present = q.filter((w) => df[w] > 0);
  return docs.map((d) => {
    let s = 0, max = 0;
    for (const w of present) {
      const idf = Math.log(1 + N / (1 + df[w]));
      max += idf;
      if (d.has(w)) s += idf;
    }
    const coverage = q.length ? present.length / q.length : 0;
    return max ? (s / max) * (0.5 + 0.5 * coverage) : 0; // 0..1
  });
}

module.exports = { embed, cosine, keywordScores, tokens };
