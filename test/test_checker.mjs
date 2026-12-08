import assert from 'assert';
import fs from 'fs';
import zlib from 'zlib';
import {
  buildIndex,
  parseRules,
  findSuggestions,
  joinPieces,
  candidates,
  collectSemanticTasks,
  applySemanticScores,
  collectDetectSentences,
  applyDetections,
} from '../src/checker.js';
import { checkBudgetNotices } from '../src/budget-rules.js';
import { extractDocx, extractDocxXmlText } from '../src/file-import.js';

const ROOT = new URL('..', import.meta.url).pathname;
const rules = parseRules(['official-rules.txt', 'edu-rules.txt'].map(f => fs.readFileSync(`${ROOT}/dict/${f}`, 'utf8')).join('\n'));
const idx = buildIndex(fs.readFileSync(`${ROOT}/dict/homophones.tsv`, 'utf8'));

// 1. 公文用字統一 + 確定錯字
const s1 = '本計劃部份內容尚未公佈，且佔比偏高；另依主決意辦理，台北市政府應儘速處理。';
const p1 = findSuggestions(s1, rules, idx, { useOfficialRules: true, checkHomophones: true, budgetMode: false });
const sugg = ps => ps.filter(p => p.text == null).map(p => `${p.kind}:${p.from}→${p.to}`);
assert.deepStrictEqual(sugg(p1), [
  'replace:計劃→計畫',
  'replace:部份→部分',
  'replace:公佈→公布',
  'replace:佔比→占比',
  'replace:主決意→主決議',
  'replace:台北→臺北',
  'replace:儘速→盡速',
]);
assert.strictEqual(joinPieces(p1), s1);

// 教育局常用國字正誤用詞
const pEdu = findSuggestions('他走頭無路，只好按步就班，由其負責。', rules, idx, { checkHomophones: false, budgetMode: false });
assert.deepStrictEqual(sugg(pEdu), ['replace:走頭無路→走投無路', 'replace:按步就班→按部就班']);

// 法律統一用字／文書處理手冊規範（tw-formal-writing）
const pOfficial = findSuggestions('請攜帶身份證及乙份文件粘貼收據，新台幣500元，鑒核示遵。', rules, idx, { checkHomophones: false, budgetMode: false });
assert.deepStrictEqual(sugg(pOfficial), [
  'replace:身份證→身分證',
  'replace:乙份→1份',
  'replace:粘貼→黏貼',
  'replace:新台幣→新臺幣',
  'replace:鑒核示遵→請鑒核',
]);

// 公文過時用語與格式提醒
const pStyle = checkBudgetNotices('惠請貴局於下午13時前函復，為荷。請 鑒核，至紉公誼。', { checkNumbering: false, checkFormat: false, checkParens: false });
assert.deepStrictEqual(sugg(pStyle), [
  'notice:惠請→請惠予',
  'notice:下午13時→下午13時',
  'notice:，為荷→',
  'notice:請 鑒核→請鑒核',
  'notice:至紉公誼→',
]);

// 通用模式關閉公文規則時不改「計劃」「公佈」
const pGen = findSuggestions('本計劃尚未公佈', rules, idx, { useOfficialRules: false, checkHomophones: false, budgetMode: false });
assert.deepStrictEqual(sugg(pGen), []);

// 2. 預算書年度、括號混用、千分位逗號、標點與條列編號提醒（略過歷史比較語境與西元年份）
const n1 = checkBudgetNotices('本案為114年度預算（含人事費)，較113年決算增加12345元。。完成率50%。\n2026年計畫', { targetYear: '115' });
assert.deepStrictEqual(sugg(n1), [
  'notice:114年度→115年度',
  'notice:（含人事費)→（含人事費）',
  'notice:12345→12,345',
  'notice:。。→。',
  'notice:%→％',
]);

// 條列編號跳號與層級樣式檢查
const numBad = checkBudgetNotices('一、總說明\n　（二）細項\n三、結語', { checkFormat: false, checkParens: false });
assert.deepStrictEqual(sugg(numBad), ['notice:（二）→（一）', 'notice:三、→二、']);
const numGood = checkBudgetNotices('一、總說明\n　（一）細項\n二、結語', { checkFormat: false, checkParens: false });
assert.deepStrictEqual(sugg(numGood), []);
// 無縮排（.docx 匯入）不誤報；重新從「一」開始視為新清單
const numFlat = checkBudgetNotices('一、甲\n（一）乙\n（二）丙\n二、丁\n一、新清單', { checkFormat: false, checkParens: false });
assert.deepStrictEqual(sugg(numFlat), []);
// 文號、電話、型號、前導零代碼不報千分位；超長整數精確補逗號
const numIds = checkBudgetNotices('字第1140012345號，電話02-2345-6789，ISO 9001，代碼0050', { checkNumbering: false });
assert.deepStrictEqual(sugg(numIds), []);
const bigIntNotice = checkBudgetNotices('總計12345678901234567890元', { checkNumbering: false });
assert.deepStrictEqual(sugg(bigIntNotice), ['notice:12345678901234567890→12,345,678,901,234,567,890']);

// 單字同音候選查詢（索引查表）
const singleCands = candidates(idx, '縱', null, 6, '追', '進度');
assert.ok(singleCands.includes('蹤'), '單字同音候選應包含「蹤」');

// 3. 書面易混字 BERT 任務收集與評分
const semText = '我們必須在三確認，這筆經費已經編例完成。';
const { pieces: cPieces, tasks } = collectSemanticTasks(semText, rules, idx, { budgetMode: false });
const zaiTask = tasks.find(t => t.from === '在');
const bianTask = tasks.find(t => t.from === '編例');
assert.ok(zaiTask && zaiTask.cands.includes('再'), '應收集單字虛詞 在→再');
assert.ok(bianTask && bianTask.cands.includes('編列'), '應收集公文錯詞 編例→編列');
const scored = applySemanticScores(cPieces, [
  { id: zaiTask.id, scores: { 在: -11.0, 再: -4.0 } },
  { id: bianTask.id, scores: { 編例: -15.0, 編列: -5.0 } },
]);
assert.deepStrictEqual(sugg(scored), ['semantic:在→再', 'semantic:編例→編列']);

// 3b. 逐字偵測：切句位置、同音字表、結果疊回且不覆蓋既有標記
const dText = '計劃追縱進度。\n配和辦理';
const det = collectDetectSentences(dText, idx);
assert.deepStrictEqual(det.sentences.map(s => [s.start, s.text]), [[0, '計劃追縱進度。'], [8, '配和辦理']]);
assert.ok(det.sounds['縱'].includes('蹤') && det.sounds['和'].includes('合'));
const base = findSuggestions(dText, rules, idx, { budgetMode: false, checkHomophones: false });
const detSkip = collectDetectSentences(dText, idx, base);
assert.deepStrictEqual(detSkip.sentences[0].skip, [0, 1, 4, 5], '已標記為 replace 的「計劃」與高頻詞「進度」應在逐字偵測時跳過');
assert.deepStrictEqual(detSkip.sentences[1].skip, [2, 3], '高頻詞「辦理」應在逐字偵測時跳過，僅保留未成詞「配和」');
const dOut = applyDetections(base, [{ pos: 1, to: '畫', cands: ['畫'] }, { pos: 3, to: '蹤', cands: ['蹤'] }, { pos: 9, to: '合', cands: ['合'] }]);
assert.deepStrictEqual(sugg(dOut), ['replace:計劃→計畫', 'semantic:縱→蹤', 'semantic:和→合']);
assert.strictEqual(joinPieces(dOut), dText);

// 4. .docx XML 與最小 ZIP 解壓測試（含自閉合 <w:p/> 與數值 XML 實體）
const xml = '<w:document><w:body><w:p/><w:p><w:r><w:t>115年度總預算</w:t></w:r></w:p><w:p><w:r><w:t>歲出&#x8A08;&#30059;說明</w:t></w:r></w:p></w:body></w:document>';
assert.strictEqual(extractDocxXmlText(xml), '115年度總預算\n歲出計畫說明');

// 構造最小 Deflate ZIP（含 word/document.xml）測 extractDocx
function buildMinimalZip(name, content) {
  const nameBuf = Buffer.from(name, 'utf8');
  const raw = Buffer.from(content, 'utf8');
  const comp = zlib.deflateRawSync(raw);
  const lh = Buffer.alloc(30 + nameBuf.length);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(8, 8);
  lh.writeUInt32LE(comp.length, 18);
  lh.writeUInt32LE(raw.length, 22);
  lh.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(lh, 30);

  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(comp.length, 20);
  cd.writeUInt32LE(raw.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);
  nameBuf.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(lh.length + comp.length, 16);

  const full = Buffer.concat([lh, comp, cd, eocd]);
  return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
}
const docxBuf = buildMinimalZip('word/document.xml', xml);
const extracted = await extractDocx(docxBuf);
assert.strictEqual(extracted, '115年度總預算\n歲出計畫說明');

console.log('doc_proofread: all unit checks passed');
