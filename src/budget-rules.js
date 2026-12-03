// 預算書／公文結構與一致性檢查（純前端確定性規則）：
//   1. 年度提醒：偵測內文出現非目標預算年度（例如指定 115 年度時出現 114 年度）的民國年寫法
//   2. 括號混用／未成對：半形 () 與全形 （） 混用或未成對
//   3. 金額／單位格式提醒：數字後接「元」但千分位逗號不齊或全半形混用（輕量提醒，不自動改）

const ROC_YEAR_RE = /(?<![\d.])(1[0-2]\d)\s*(年度|年(?![度月])|年第)/g;

/**
 * 掃描單段純文字中的預算書格式／年度提醒，切分成 [{text}] 與 [{from, to, kind, note, cands}]。
 * kind='notice' 代表提醒性質（藍底），不納入「全部接受」自動替換。
 */
export function checkBudgetNotices(text, { targetYear = '', checkParens = true } = {}) {
  const alerts = [];
  const tgt = String(targetYear || '').trim();

  if (/^1\d{2}$/.test(tgt)) {
    for (const m of text.matchAll(ROC_YEAR_RE)) {
      const yr = m[1];
      if (yr === tgt) continue;
      // 略過明顯為法規公布日期或歷史比較語境（如「113年至115年」「114年決算」）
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
    // 偵測單行內混用半形與全形括號，例如「（說明)」或「(說明）」
    let offset = 0;
    for (const line of text.split('\n')) {
      const stack = [];
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '（' || ch === '(') {
          stack.push({ ch, i });
        } else if (ch === '）' || ch === ')') {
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

  if (!alerts.length) return [{ text }];
  alerts.sort((a, b) => a.start - b.start);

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
