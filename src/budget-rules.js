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
// 排除文號（第…號）、電話（-）、型號（ISO9001）、年份
const INT_NO_COMMA_RE = /(?<![\d.,\-A-Za-z第] ?)(\d{4,})(?![\d年號\-])/g;
// 公文過時用語與格式提醒（參考《文書處理手冊》及 tw-formal-writing）
const OBSOLETE_END_RE = /[，,]?(?:為要|為荷|為禱)(?=[。；！？\s]|$)/g;
const OBSOLETE_PHRASE_RE = /實紉公誼|至紉公誼|無任感荷|毋任感荷|實感德便/g;
const HUI_QING_RE = /惠請/g;
const NUOTAI_RE = /(?:請|鈞|大)[ \u3000]+(?:鑒核|核示|查照|長|鑒)/g;
const TIME_24H_MERIDIEM_RE = /(?:上午|下午)\s*(?:1[3-9]|2[0-3])\s*[時點]/g;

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

// ponytail: 層級看編號樣式本身，不看縮排 —— .docx 匯入與一般貼上都沒有縮排資訊
function checkNumberingLines(text) {
  const alerts = [];
  const order = [0, 0, 0, 0, 0];
  let cur = -1;
  let offset = 0;

  for (const line of text.split('\n')) {
    const rest = line.trimStart();
    const start = offset + line.length - rest.length;
    offset += line.length + 1;
    const lv = LEVEL_SPECS.findIndex(sp => sp.re.test(rest));
    if (lv < 0) continue;
    const spec = LEVEL_SPECS[lv];
    const [prefix, val] = rest.match(spec.re);
    const end = start + prefix.length;

    if (lv > cur + 1) {
      alerts.push({ start, end, from: prefix, to: prefix, kind: 'notice', note: `跳層：上層缺少「${LEVEL_SPECS[cur + 1].name}」`, cands: [] });
    } else if (val !== spec.list[0]) {   // 回到「一」視為新清單，不報
      const expVal = spec.list[order[lv]];
      if (expVal && val !== expVal) {
        const exp = spec.fmt(expVal);
        alerts.push({ start, end, from: prefix, to: exp, kind: 'notice', note: `條列序號應為「${exp}」`, cands: [exp] });
      }
    }
    order[lv] = val === spec.list[0] ? 1 : order[lv] + 1;
    order.fill(0, lv + 1);
    cur = lv;
  }
  return alerts;
}

export function checkBudgetNotices(text, { targetYear = '', checkParens = true, checkFormat = true, checkNumbering = true, checkOfficialStyle = true } = {}) {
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
      if (/^(19|20)\d{2}$/.test(n) || /^0\d+$/.test(n)) continue;
      const fixed = n.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      if (fixed !== n) {
        alerts.push({ start: m.index, end: m.index + n.length, from: n, to: fixed, kind: 'notice', note: '4 位以上數字缺千分位逗號', cands: [fixed] });
      }
    }
  }

  if (checkNumbering) {
    alerts.push(...checkNumberingLines(text));
  }

  if (checkOfficialStyle) {
    for (const m of text.matchAll(OBSOLETE_END_RE)) {
      alerts.push({ start: m.index, end: m.index + m[0].length, from: m[0], to: '', kind: 'notice', note: '公文已取消「為要／為荷／為禱」等舊式結尾語', cands: [''] });
    }
    for (const m of text.matchAll(OBSOLETE_PHRASE_RE)) {
      alerts.push({ start: m.index, end: m.index + m[0].length, from: m[0], to: '', kind: 'notice', note: '公文（函、書函）應避免使用舊式情面感謝詞', cands: [''] });
    }
    for (const m of text.matchAll(HUI_QING_RE)) {
      alerts.push({ start: m.index, end: m.index + m[0].length, from: m[0], to: '請惠予', kind: 'notice', note: '「惠」字應放「請」字之後（如：請惠予協助）', cands: ['請惠予'] });
    }
    for (const m of text.matchAll(NUOTAI_RE)) {
      const compact = m[0].replace(/[ \u3000]+/g, '');
      alerts.push({ start: m.index, end: m.index + m[0].length, from: m[0], to: compact, kind: 'notice', note: '行政院已廢止公文挪抬，無須空格', cands: [compact] });
    }
    for (const m of text.matchAll(TIME_24H_MERIDIEM_RE)) {
      alerts.push({ start: m.index, end: m.index + m[0].length, from: m[0], to: m[0], kind: 'notice', note: '冠用「上午／下午」時應採 12 小時制', cands: [] });
    }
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
