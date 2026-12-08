// 純文本／預算書／公文檢誤核心引擎：
//   Layer 1：確定性規則（公文統一用字＋錯別字，replace）
//   Layer 2：書面高頻易混字（打字選字／形近字）＋ 可選同音字掃描 → BERT 語意雙向評分（semantic）
//   Layer 3：預算書年度與全半形括號提醒（notice，預算書模式啟用）
import { buildIndex, correctHomophones } from './homophone.js';
import { parseRules } from './replace.js';
import { checkBudgetNotices } from './budget-rules.js';

const CJK = /[一-鿿]+/g;
const TONES = /[ˊˇˋ˙]/g;

// 書面校對高頻易混字／詞（打字選字、形近與公文常見誤用），僅在文章出現時送 BERT 判斷：
// 每組以「觸發字詞 -> 候選字詞（不含自身，會自動加上自身比較）」表示。
const WRITTEN_CONFUSION = new Map([
  // 單字虛詞／高頻錯別字（BERT 對前後 64 字語境極敏感）
  ['再', ['在']],
  ['在', ['再']],
  ['得', ['的', '地']],
  ['做', ['作']],
  ['作', ['做']],
  ['已', ['以']],
  ['以', ['已']],
  ['須', ['需']],
  ['需', ['須']],
  ['賬', ['帳']],
  ['隻', ['只']],
  ['即', ['既']],
  ['既', ['即']],
  // 雙字書面／公文／預算書易混詞
  ['制定', ['訂定']],
  ['訂定', ['制定']],
  ['反應', ['反映']],
  ['反映', ['反應']],
  ['權利', ['權力']],
  ['權力', ['權利']],
  ['紀錄', ['記錄']],
  ['記錄', ['紀錄']],
  ['決意', ['決議']],
  ['編例', ['編列']],
  ['減例', ['減列']],
  ['檢列', ['減列']],
  ['稽覈', ['稽核']],
  ['什核', ['審核']],
  ['報道', ['報導']],
  ['隻有', ['只有']],
  ['隻要', ['只要']],
  ['隻是', ['只是']],
  ['接露', ['揭露']],
  ['知持', ['支持']],
  ['但然', ['當然']],
  ['該念', ['概念']],
  ['調文', ['條文']],
  ['任列', ['認列']],
  ['輸失', ['疏失']],
  ['延但', ['延宕']],
  ['時層', ['時程']],
  ['示辦', ['試辦']],
]);

// 先排長詞（2 字優先於 1 字），避免 2 字詞被 1 字規則先切斷
const CONFUSION_KEYS = [...WRITTEN_CONFUSION.keys()].sort((a, b) => b.length - a.length);
const CONFUSION_RE = new RegExp(CONFUSION_KEYS.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');

function mergePieces(ps) {
  const out = [];
  for (const p of ps) {
    if (p.text != null && out.length && out[out.length - 1].text != null) {
      out[out.length - 1] = { text: out[out.length - 1].text + p.text };
    } else if (p.text !== '') {
      out.push(p);
    }
  }
  return out;
}

const joinPieces = pieces => pieces.map(p => p.text ?? p.from).join('');

function homophonePieces(idx, text, kind = 'homophone', change = undefined) {
  const out = [];
  let last = 0;
  const plain = s => { if (s) out.push({ text: s }); };
  for (const m of text.matchAll(CJK)) {
    const run = m[0];
    const fixed = correctHomophones(idx, run, change);
    if (fixed === run) continue;
    plain(text.slice(last, m.index));
    if (fixed.length !== run.length) out.push({ from: run, to: fixed, kind });
    else {
      let i = 0;
      while (i < run.length) {
        let j = i;
        while (j < run.length && run[j] !== fixed[j]) j++;
        if (j > i) { out.push({ from: run.slice(i, j), to: fixed.slice(i, j), kind }); i = j; continue; }
        while (j < run.length && run[j] === fixed[j]) j++;
        plain(run.slice(i, j));
        i = j;
      }
    }
    last = m.index + run.length;
  }
  plain(text.slice(last));
  return out;
}

function contextWord(idx, w, before = '', after = '') {
  let best = '';
  for (let b = 0; b <= Math.min(3, before.length); b++) {
    for (let a = 0; a <= Math.min(3, after.length); a++) {
      const str = before.slice(before.length - b) + w + after.slice(0, a);
      if (str.length >= 2 && str.length <= 4 && str.length > best.length && idx.freq.get(str) > 0 && idx.words.has(str)) best = str;
    }
  }
  return best;
}

function candidates(idx, s, first, limit = 6, before = '', after = '') {
  const chars = [...s];
  let keys = [''];
  for (const c of chars) {
    const rs = idx.chars.get(c);
    if (!rs) return first ? [first] : [];
    keys = keys.flatMap(k => rs.map(r => (k ? `${k} ` : '') + r)).slice(0, 32);
  }
  const loose = keys.map(k => k.replace(TONES, ''));
  const found = new Map();
  if (chars.length === 1) {
    const keySet = new Set(keys);
    const sMap = getSoundMap(idx);
    for (const lk of new Set(loose)) {
      for (const c of sMap.get(lk) || []) {
        const rs = idx.chars.get(c);
        found.set(c, found.get(c) || Boolean(rs && rs.some(r => keySet.has(r))));
      }
    }
  } else {
    for (const k of loose) for (const w of idx.loose.get(k) || []) found.set(w, false);
    for (const k of keys) for (const w of idx.exact.get(k) || []) found.set(w, true);
  }
  found.delete(s);
  found.delete(first);
  const rest = [...found.keys()]
    .filter(w => idx.freq.get(w) > 0)
    .map(w => [w, (idx.freq.get(w) || 0) * (found.get(w) ? 20 : 1) * (contextWord(idx, w, before, after).length > w.length ? 1000 : 1)])
    .sort((a, b) => b[1] - a[1])
    .map(([w]) => w);
  return (first ? [first, ...rest] : rest).slice(0, limit);
}

/**
 * 基礎規則＋同音字＋預算書提醒掃描（免 BERT 即時執行）。
 */
function findSuggestions(text, rules, idx, {
  useOfficialRules = true,
  checkHomophones = true,
  budgetMode = true,
  targetYear = '',
  checkNumbering = true,
  checkFormat = true,
} = {}) {
  // 先對整份全文跑條列編號與預算格式檢查，避免後續規則切段後破壞行首縮排與跨行序號追蹤
  let out = budgetMode
    ? checkBudgetNotices(text, { targetYear, checkParens: true, checkFormat, checkNumbering })
    : [{ text }];
  if (useOfficialRules && rules) {
    const next = [];
    for (const p of out) {
      if (p.text == null) { next.push(p); continue; }
      let last = 0;
      for (const m of p.text.matchAll(rules.re)) {
        const to = rules.map.get(m[0]) ?? rules.map.get(m[0].toLowerCase());
        if (!to || to === m[0]) continue;
        if (m.index > last) next.push({ text: p.text.slice(last, m.index) });
        next.push({ from: m[0], to, kind: 'replace' });
        last = m.index + m[0].length;
      }
      if (last < p.text.length) next.push({ text: p.text.slice(last) });
    }
    out = next;
  }
  if (checkHomophones && idx) {
    out = out.flatMap(p => (p.text != null ? homophonePieces(idx, p.text, 'homophone') : [p]));
  }
  return mergePieces(out);
}

function confusionPieces(text, idx) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(CONFUSION_RE)) {
    const w = m[0];
    // 1 字虛詞若與鄰字已組成高頻字典詞（例如「再次」「現在」「取得」「作為」「已經」「以上」「計畫」），通常不是打字錯字，跳過以大幅加速並降誤標
    if (w.length === 1 && idx) {
      const prev2 = text.slice(Math.max(0, m.index - 1), m.index + 1);
      const next2 = text.slice(m.index, m.index + 2);
      if ((prev2.length === 2 && idx.words.has(prev2) && (idx.freq.get(prev2) || 0) >= 50)
        || (next2.length === 2 && idx.words.has(next2) && (idx.freq.get(next2) || 0) >= 50)) {
        continue;
      }
    }
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    const cands = WRITTEN_CONFUSION.get(w);
    out.push({ from: w, to: cands[0], kind: 'confusion', cands });
    last = m.index + w.length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/**
 * 收集要送進 BERT 語意檢查的候選片段：
 * 保留 replace 與 notice 不動，對剩餘純文字掃描「書面易混字詞」與寬鬆同音字（CHANGE=4）。
 */
function collectSemanticTasks(text, rules, idx, opts = {}) {
  const base = findSuggestions(text, rules, idx, { ...opts, checkHomophones: true });
  const withMaybe = idx
    ? base.flatMap(p => (p.text != null ? homophonePieces(idx, p.text, 'maybe', 4) : [p]))
    : base;
  const candPieces = withMaybe.flatMap(p => (p.text != null ? confusionPieces(p.text, idx) : [p]));

  const texts = candPieces.map(p => p.text ?? p.from);
  const tasks = [];
  for (let i = 0; i < candPieces.length; i++) {
    const p = candPieces[i];
    if (p.text != null || p.kind === 'replace' || p.kind === 'notice') continue;
    let left = '';
    for (let j = i - 1; j >= 0 && left.length < 64; j--) left = texts[j] + left;
    if (left.length > 64) left = left.slice(left.length - 64);
    let right = '';
    for (let j = i + 1; j < texts.length && right.length < 64; j++) right += texts[j];
    if (right.length > 64) right = right.slice(0, 64);

    const ln = [...p.from].length;
    const seen = new Set([p.from]);
    const cands = [p.from];
    const addCand = w => {
      if (!w || seen.has(w) || [...w].length !== ln) return;
      seen.add(w);
      cands.push(w);
    };
    addCand(p.to);
    if (p.cands) for (const w of p.cands) addCand(w);
    if (idx && p.kind !== 'confusion') {
      for (const w of candidates(idx, p.from, p.to, 6, left, right)) addCand(w);
    }
    if (cands.length > 1) tasks.push({ id: i, left, from: p.from, right, cands: cands.slice(0, 8) });
  }
  return { pieces: candPieces, tasks };
}

/**
 * 依 BERT 對數機率差過濾誤標並重排候選。
 * 書面合法字（confusion）採較嚴格門檻 semanticDiff=5.0（1 字與 2 字易混詞在實際錯誤時差距通常 > 5）。
 */
function applySemanticScores(candPieces, scoreList, { semanticDiff = 5.0, maybeDiff = 2.0 } = {}) {
  const scoreMap = new Map(scoreList.map(r => [r.id, r.scores]));
  const out = candPieces.map((p, i) => {
    if (p.text != null || p.kind === 'replace' || p.kind === 'notice') return p;
    const sc = scoreMap.get(i);
    if (!sc || sc[p.from] == null) return p.kind === 'confusion' ? { text: p.from } : p;
    const origSc = sc[p.from];
    const ranked = Object.keys(sc).filter(c => c !== p.from).sort((a, b) => sc[b] - sc[a]);
    if (!ranked.length) return { text: p.from };
    const best = ranked[0];
    const diff = sc[best] - origSc;
    if (diff >= semanticDiff) return { from: p.from, to: best, kind: 'semantic', cands: ranked.slice(0, 6) };
    if (p.kind === 'homophone' && diff >= 0) return { from: p.from, to: best, kind: 'homophone', cands: ranked.slice(0, 6) };
    if (p.kind !== 'confusion' && diff >= maybeDiff) return { from: p.from, to: best, kind: 'maybe', cands: ranked.slice(0, 6) };
    return { text: p.from };
  });
  return mergePieces(out);
}

// ── 逐字語意偵測（BERT 逐字 [MASK]）：不限易混清單，只接受「同音（不計聲調）」的替換字 ──
const DETECT_T = 6;   // logP(最佳同音字) - logP(原字)；40 組測試：38/40 抓到、真實預算書 0 誤報
const SENT_MAX = 64;   // 120→64：單執行緒 1000 字 3.8s→3.0s，40 組測試召回不變

let soundIdx = null;   // 去聲調讀音 → [字]（第一次用時建，供 1 字 candidates 與逐字偵測共用）
function getSoundMap(idx) {
  if (!soundIdx || soundIdx.idx !== idx) {
    const m = new Map();
    for (const [c, rs] of idx.looseChars) for (const r of new Set(rs)) (m.get(r) || m.set(r, []).get(r)).push(c);
    soundIdx = { idx, m };
  }
  return soundIdx.m;
}

function sameSoundChars(idx, ch) {
  const m = getSoundMap(idx);
  const out = new Set();
  for (const r of idx.looseChars.get(ch) || []) for (const c of m.get(r) || []) if (c !== ch) out.add(c);
  return [...out];
}

/**
 * 切句供逐字偵測：[{ start, text, skip? }]，另附每個出現過的中文字的同音字表。
 * 若傳入 pieces，會標記已由 replace / notice 覆蓋的字元位置供 worker 跳過遮罩。
 */
function collectDetectSentences(text, idx, pieces = null) {
  let skipMap = null;
  if (pieces) {
    skipMap = new Uint8Array(text.length);
    let pos = 0;
    for (const p of pieces) {
      const len = (p.text ?? p.from).length;
      if (p.kind === 'replace' || p.kind === 'notice') skipMap.fill(1, pos, pos + len);
      pos += len;
    }
  }
  const sentences = [];
  const sounds = Object.create(null);
  for (const m of text.matchAll(/[^。；！？\n]+[。；！？]?/g)) {
    const seg = m[0];
    const nChunks = Math.max(1, Math.ceil(seg.length / SENT_MAX));
    const step = Math.ceil(seg.length / nChunks);
    for (let k = 0; k < seg.length; k += step) {
      const t = seg.slice(k, k + step);
      if (!/[一-鿿]/.test(t)) continue;
      const start = m.index + k;
      const entry = { start, text: t };
      if (skipMap) {
        // 標記高頻字典詞（2–4 字且詞頻 >= 50）涵蓋的位置，僅對可疑／未成詞字元跑 BERT 遮罩
        const known = new Uint8Array(t.length);
        for (let i = 0; i < t.length; i++) {
          for (let l = 2; l <= 4 && i + l <= t.length; l++) {
            const sub = t.slice(i, i + l);
            if (idx.words.has(sub) && (idx.freq.get(sub) || 0) >= 50) known.fill(1, i, i + l);
          }
        }
        const skip = [];
        for (let i = 0; i < t.length; i++) if (skipMap[start + i] || known[i]) skip.push(i);
        if (skip.length) entry.skip = skip;
      }
      sentences.push(entry);
      for (const ch of t) if (/[一-鿿]/.test(ch) && !(ch in sounds)) sounds[ch] = sameSoundChars(idx, ch);
    }
  }
  return { sentences, sounds, threshold: DETECT_T };
}

/**
 * 把逐字偵測結果（[{ pos, to, cands }]，pos 為全文 UTF-16 位置）疊到尚未標記的純文字上。
 */
function applyDetections(pieces, detections) {
  const byPos = new Map(detections.map(d => [d.pos, d]));
  const out = [];
  let pos = 0;
  for (const p of pieces) {
    if (p.text == null) { out.push(p); pos += p.from.length; continue; }
    let last = 0;
    for (let i = 0; i < p.text.length; i++) {
      const d = byPos.get(pos + i);
      if (!d) continue;
      if (i > last) out.push({ text: p.text.slice(last, i) });
      out.push({ from: p.text[i], to: d.to, kind: 'semantic', note: '逐字語意偵測', cands: d.cands });
      last = i + 1;
    }
    if (last < p.text.length) out.push({ text: p.text.slice(last) });
    pos += p.text.length;
  }
  return mergePieces(out);
}

export { collectDetectSentences, applyDetections, sameSoundChars };
export { buildIndex, parseRules, findSuggestions, joinPieces, candidates, contextWord, mergePieces, collectSemanticTasks, applySemanticScores };
