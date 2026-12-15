// Pulls plain text out of documents you add to the knowledge base.

const fs = require('fs');
const path = require('path');

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log', '.yaml', '.yml', '.xml',
  '.js', '.ts', '.py', '.java', '.c', '.cpp', '.cs', '.go', '.rs', '.sql', '.sh', '.ini', '.cfg', '.toml']);
const SUPPORTED = [...TEXT_EXT, '.html', '.htm', '.pdf', '.docx', '.xlsx', '.xls'];

async function extractText(file) {
  const ext = path.extname(file).toLowerCase();
  if (TEXT_EXT.has(ext)) return fs.readFileSync(file, 'utf8');
  if (ext === '.html' || ext === '.htm') return require('../tools').htmlToText(fs.readFileSync(file, 'utf8'));
  if (ext === '.pdf') {
    const { PDFParse } = require('pdf-parse');
    const parser = new PDFParse({ data: fs.readFileSync(file) });
    try {
      const r = await parser.getText();
      return r.text.replace(/\n-- \d+ of \d+ --\n?/g, '\n');
    } finally {
      await parser.destroy();
    }
  }
  if (ext === '.docx') {
    const mammoth = require('mammoth');
    const r = await mammoth.extractRawText({ path: file });
    return r.value;
  }
  if (ext === '.xlsx' || ext === '.xls') {
    const XLSX = require('xlsx');
    const wb = XLSX.read(fs.readFileSync(file), { type: 'buffer' });
    return wb.SheetNames.map((n) => `## Sheet: ${n}\n${XLSX.utils.sheet_to_csv(wb.Sheets[n])}`).join('\n\n');
  }
  throw new Error(`Can't read ${ext} files yet. Supported: ${SUPPORTED.join(' ')}`);
}

// Split into overlapping pieces (~1200 characters) on paragraph or line breaks where possible.
function chunk(text, size = 1200, overlap = 200) {
  const clean = text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!clean) return [];
  const chunks = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + size, clean.length);
    if (end < clean.length) {
      const para = clean.lastIndexOf('\n\n', end);
      const line = clean.lastIndexOf('\n', end);
      const sent = clean.lastIndexOf('. ', end);
      const cut = [para, line, sent].find((p) => p > start + size * 0.5);
      if (cut) end = cut + 1;
    }
    chunks.push(clean.slice(start, end).trim());
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks.filter(Boolean);
}

module.exports = { extractText, chunk, SUPPORTED };
