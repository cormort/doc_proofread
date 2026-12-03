// 預算書／公文結構與格式檢查（整合原「Word 檔內容檢查工具」與「常見錯字文字檢查」之主計實務規則）：
//   1. 年度提醒：偵測內文出現非目標預算年度的民國年寫法（略過歷史比較語境）
//   2. 括號混用：半形 () 與全形 （） 混用
//   3. 數字千分位逗號：整數 4 位數以上未加逗號（排除西元/民國年份及小數點後數字）、[萬億]，多餘逗號
//   4. 標點與格式：重複標點（。。/，，/、、）、半形 % → ％、連續 2 個以上半形空白
//   5. 公文五層條列編號檢查（一、 → （一） → １、 → （１） → 甲、）

const ROC_YEAR_RE = /(?<![\d.])(1[0-2]\d)\s*(年度|年(?![度月])|年第)/g;
const DUP_PUNCT_RE = /([。，？！；：、])\1+/g;
const MULTI_SPACE_RE = / {2,}/g;
const WANYUAN_COMMA_RE = /([萬億])，/g;
const INT_NO_COMMA_RE = /(?<![\d.,])(\d{4,})(?![\d年])/g;

const ZH_NUMS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];
const FW_DIGITS = ['１', '２', '３', '４', '５', '６', '７', '８', '９', '１０', '１１', '１２'];
const ZH_STEMS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸', '子', '丑'];

const LEVEL_SPECS = [
  { re: /^(一|二|三|四|五|六|七|八|九|十|十一|十二)、/, name: '一、', list: ZH_NUMS, fmt: v => `${v}、` },
  { re: /^（(一|二|三|四|五|六|七|八|九|十|十一|十二)）/, name: '（一）', list: ZH_NUMS, fmt: v => `（${v}）` },
  { re: /^(１|２|３|４|５|６|７|８|９|１０|１１|１２)、/, name: '１、', list: FW_DIGITS, fmt: v => `${v}、` },
  { re: /^（(１|２|３|４|５|６|７|８|９|１０|１１|１２)）/, name: '（１）', list: FW_DIGITS, fmt: v => `（${v}）` },
  { re: /^(甲|乙|丙|丁|戊|己|庚|辛|壬|癸|子|丑)、/, name: '甲、', list: ZH_STEMS, fmt: v => `${v}、` },
];

function checkNumberingLines(text) {
  const alerts = [];
  const parents = ['', '', '', '', ''];
  const order = [0, 0, 0, 0, 0];
  const lastParent = ['', '', '', '', ''];
  let offset = 0;

  for (const line of text.split('\n')) {
    if (!line.trim()) { offset += line.length + 1; continue; }
    const ws = (line.match(/^(\s*)/) || ['', ''])[1];
    const rest = line.slice(ws.length);
    const indent = Math.min((ws.match(/　/g) || []).length, 4);

    let hit = null;
    for (let lv = 0; lv < LEVEL_SPECS.length; lv++) {
      const m = rest.match(LEVEL_SPECS[lv].re);
      if (m) { hit = { prefix: m[0], val: m[1], spec: LEVEL_SPECS[lv] }; break; }
    }

    if (!hit) {
      const parentPath = indent > 0 ? parents[indent - 1] : 'ROOT';
      for (let k = indent + 1; k < parents.length; k++) { parents[k] = ''; order[k] = 0; }
      lastParent[indent] = parentPath;
      offset += line.length + 1;
      continue;
    }

    const parentPath = indent > 0 ? parents[indent - 1] : 'ROOT';
    if (lastParent[indent] !== parentPath) {
      order[indent] = 0;
      lastParent[indent] = parentPath;
    }

    const start = offset + ws.length;
    const end = start + hit.prefix.length;
    const ideal = LEVEL_SPECS[indent];

    if (indent > 0 && !parents[indent - 1]) {
      alerts.push({ start, end, from: hit.prefix, to: hit.prefix, kind: 'notice', note: `縮排層級 ${indent + 1} 缺少上層編號`, cands: [] });
    } else if (hit.spec.name !== ideal.name) {
      const expVal = ideal.list[order[indent]];
      const exp = expVal ? ideal.fmt(expVal) : ideal.name;
      alerts.push({ start, end, from: hit.prefix, to: exp, kind: 'notice', note: `層級 ${indent + 1} 建議用「${ideal.name}」`, cands: expVal ? [exp] : [] });
    } else {
      const expVal = ideal.list[order[indent]];
      if (expVal && hit.val !== expVal) {
        const exp = ideal.fmt(expVal);
        alerts.push({ start, end, from: hit.prefix, to: exp, kind: 'notice', note: `條列序號應為「${exp}」`, cands: [exp] });
      }
    }

    parents[indent] = `${parentPath}>${hit.val}`;
    order[indent]++;
    for (let k = indent + 1; k < parents.length; k++) { parents[k] = ''; order[k] = 0; }
    offset += line.length + 1;
  }
  return alerts;
}

export function checkBudgetNotices(text, { targetYear = '', checkParens = true, checkFormat = true, checkNumbering = true } = {}) {
  const alerts = [];
  const tgt = String(targetYear || '').trim();

  if (/^1\d{2}$/.test(tgt)) {
    for (const m of text.matchAll(ROC_YEAR_RE)) {
      const yr = m[1];
      if (yr === tgt) continue;
      const after = text.slice(m.index + m[0].length, m.index + m[0].length + 6);
      const before = text.slice(Math.max(0, m.index - 4), m.index);
      if (/^(決算|實際|實支|執行|以前|前|至|～|~|-)/.test(after) || /(較|比|自|依)/.test(before)) continue;
      alerts.push({
        start: m.index,
        end: m.index + m[0].length,
        from: m[0],
        to: m[0].replace(yr, tgt),
        kind: 'notice',
        note: `非目標年度（目前設定 ${tgt}）`,
        cands: [m[0].replace(yr, tgt)],
      });
    }
  }

  if (checkParens) {
    let offset = 0;
    for (const line of text.split('\n')) {
      const stack = [];
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '（' || ch === '(') stack.push({ ch, i });
        else if (ch === '）' || ch === ')') {
          const expect = ch === '）' ? '（' : '(';
          if (stack.length && stack[stack.length - 1].ch !== expect) {
            const open = stack.pop();
            const fullSeg = line.slice(open.i, i + 1);
            const fixed = '（' + fullSeg.slice(1, -1) + '）';
            alerts.push({
              start: offset + open.i,
              end: offset + i + 1,
              from: fullSeg,
              to: fixed,
              kind: 'notice',
              note: '全形／半形括號混用',
              cands: [fixed],
            });
          } else if (stack.length) {
            stack.pop();
          }
        }
      }
      offset += line.length + 1;
    }
  }

  if (checkFormat) {
    for (const m of text.matchAll(DUP_PUNCT_RE)) {
      alerts.push({ start: m.index, end: m.index + m[0].length, from: m[0], to: m[1], kind: 'notice', note: '重複標點', cands: [m[1]] });
    }
    for (const m of text.matchAll(WANYUAN_COMMA_RE)) {
      alerts.push({ start: m.index, end: m.index + m[0].length, from: m[0], to: m[1], kind: 'notice', note: '「萬／億」後多餘逗號', cands: [m[1]] });
    }
    for (const m of text.matchAll(/%/g)) {
      alerts.push({ start: m.index, end: m.index + 1, from: '%', to: '％', kind: 'notice', note: '半形百分號', cands: ['％'] });
    }
    for (const m of text.matchAll(MULTI_SPACE_RE)) {
      if (m.index > 0 && text[m.index - 1] !== '\n') {
        alerts.push({ start: m.index, end: m.index + m[0].length, from: m[0], to: ' ', kind: 'notice', note: '連續半形空白', cands: [' ', ''] });
      }
    }
    for (const m of text.matchAll(INT_NO_COMMA_RE)) {
      const n = m[1];
      if (/^(19|20)\d{2}$/.test(n)) continue;
      const fixed = Number(n).toLocaleString('en-US');
      if (fixed !== n) {
        alerts.push({ start: m.index, end: m.index + n.length, from: n, to: fixed, kind: 'notice', note: '4 位以上數字缺千分位逗號', cands: [fixed] });
      }
    }
  }

  if (checkNumbering) {
    alerts.push(...checkNumberingLines(text));
  }

  if (!alerts.length) return [{ text }];
  alerts.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));

  const out = [];
  let last = 0;
  for (const a of alerts) {
    if (a.start < last) continue;
    if (a.start > last) out.push({ text: text.slice(last, a.start) });
    out.push({ from: a.from, to: a.to, kind: a.kind, note: a.note, cands: a.cands });
    last = a.end;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
