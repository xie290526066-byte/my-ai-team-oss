// Zero-VRAM CJK + ASCII tokenizer for SQLite FTS5 using Intl.Segmenter('zh-CN') + CJK bigrams,
// preserving intact ASCII/code identifiers matching chunks_fts/claims_fts tokenchars '_.-'.
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const IDENT_RE = /[a-z0-9_]+(?:[._-][a-z0-9_]+)*/g;

function pushNonIdentSlice(slice, tokens) {
  if (!slice || !slice.trim()) return;
  for (const seg of segmenter.segment(slice)) {
    const word = seg.segment.trim();
    if (!word) continue;
    if (CJK_RE.test(word)) {
      const chars = [...word].filter(ch => CJK_RE.test(ch));
      if (chars.length >= 1) {
        tokens.push(chars.join(''));
      }
      if (chars.length >= 2) {
        for (let i = 0; i < chars.length - 1; i++) {
          tokens.push(chars[i] + chars[i + 1]);
        }
      }
    } else if (/[a-z0-9]/.test(word)) {
      const cleaned = word.replace(/[^a-z0-9_.-]+/g, ' ').trim();
      if (cleaned) {
        for (const piece of cleaned.split(/\s+/)) {
          if (piece.length >= 1 && /[a-z0-9]/.test(piece)) tokens.push(piece);
        }
      }
    }
  }
}

export function tokenizeForFts(text) {
  const input = String(text ?? '').normalize('NFKC').toLowerCase();
  if (!input.trim()) return '';
  const tokens = [];
  IDENT_RE.lastIndex = 0;
  let lastIdx = 0;
  let m;
  while ((m = IDENT_RE.exec(input)) !== null) {
    if (m.index > lastIdx) {
      pushNonIdentSlice(input.slice(lastIdx, m.index), tokens);
    }
    const ident = m[0];
    if (/[a-z0-9]/.test(ident)) {
      tokens.push(ident);
    }
    lastIdx = m.index + ident.length;
  }
  if (lastIdx < input.length) {
    pushNonIdentSlice(input.slice(lastIdx), tokens);
  }
  return tokens.join(' ');
}

export function buildFtsQuery(rawQuery) {
  const tokenized = tokenizeForFts(rawQuery);
  const terms = [...new Set(tokenized.split(/\s+/).filter(Boolean))].slice(0, 12);
  if (!terms.length) return null;
  return terms.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}
