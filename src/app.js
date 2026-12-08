import {
  buildIndex,
  parseRules,
  findSuggestions,
  joinPieces,
  candidates,
  contextWord,
  mergePieces,
  collectSemanticTasks,
  applySemanticScores,
  collectDetectSentences,
  applyDetections,
} from './checker.js';
import { readDocumentFile } from './file-import.js';

const $ = id => document.getElementById(id);
const input = $('input'), view = $('view'), status = $('status'), pop = $('pop');

let pieces = [];
let dict = null;
const textIndex = new Map();

const loadText = url => fetch(url).then(r => {
  if (!r.ok) throw new Error(`${url} HTTP ${r.status}`);
  return r.text();
});

const ready = Promise.all(['dict/homophones.tsv', 'dict/official-rules.txt', 'dict/edu-rules.txt'].map(loadText))
  .then(([tsv, official, edu]) => ({ idx: buildIndex(tsv), baseRulesText: `${official}\n${edu}` }));

const CUSTOM_KEY = 'doc-proofread-custom-rules';
try { $('customRules').value = localStorage.getItem(CUSTOM_KEY) || ''; } catch {}
$('customRules').oninput = () => {
  try { localStorage.setItem(CUSTOM_KEY, $('customRules').value); } catch {}
};

let cachedCustomKey = null;
let cachedRules = null;
function currentRules(baseRulesText) {
  const custom = $('customRules').value || '';
  if (cachedRules && cachedCustomKey === custom) return cachedRules;
  cachedCustomKey = custom;
  cachedRules = parseRules(`${baseRulesText}\n${custom}`);
  return cachedRules;
}

status.textContent = '載入公文與台灣詞庫中…';
ready.then(d => {
  dict = d;
  status.textContent = '詞庫已載入（支援拖放或匯入 .txt / .docx / .pdf）';
  $('check').disabled = false;
  $('semantic').disabled = false;
}, e => {
  status.textContent = `詞庫載入失敗：${e.message}`;
});

function getOptions() {
  const budgetMode = $('budgetMode').checked;
  return {
    budgetMode,
    targetYear: budgetMode ? $('targetYear').value.trim() : '',
    checkNumbering: budgetMode && $('checkNumbering').checked,
    checkFormat: budgetMode && $('checkFormat').checked,
    useOfficialRules: $('officialRules').checked,
    checkHomophones: $('homophones').checked,
  };
}

$('budgetMode').onchange = () => {
  $('yearWrap').hidden = !$('budgetMode').checked;
  if (!view.hidden) $('check').click();
};
$('checkNumbering').onchange = () => { if (!view.hidden) $('check').click(); };
$('checkFormat').onchange = () => { if (!view.hidden) $('check').click(); };
$('officialRules').onchange = () => { if (!view.hidden) $('check').click(); };
$('homophones').onchange = () => { if (!view.hidden) $('check').click(); };

const neighbor = i => (pieces[i] ? pieces[i].text ?? pieces[i].from : '');
let onIgnore = null;

function openPop(r, label, opts, pick, ignore) {
  $('popKind').textContent = opts.length ? label : `${label}：沒有候選`;
  onIgnore = ignore;
  $('popCands').replaceChildren(...opts.map((w, k) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = w;
    if (!k) b.className = 'best';
    b.onclick = () => pick(w);
    return b;
  }));
  pop.hidden = false;
  const h = pop.offsetHeight;
  const top = (r.bottom + h + 8 > innerHeight && r.top - h - 4 >= 0) ? r.top - h - 4 : r.bottom + 4;
  pop.style.top = `${top + scrollY}px`;
  pop.style.left = `${Math.max(4, Math.min(r.left, innerWidth - pop.offsetWidth - 4)) + scrollX}px`;
  ($('popCands').firstChild || $('popIgnore')).focus();
}

function render() {
  pop.hidden = true;
  textIndex.clear();
  const labels = {
    replace: '公文規範／錯字',
    homophone: '同音錯字',
    semantic: 'BERT 語意建議',
    notice: '預算／格式提醒',
    maybe: '可能錯字',
  };
  view.replaceChildren(...pieces.map((p, i) => {
    if (p.text != null) {
      const t = document.createTextNode(p.text);
      textIndex.set(t, i);
      return t;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `err ${p.kind}`;
    b.textContent = p.from;
    b.title = p.note ? `${p.note}；建議：${p.to}` : `建議：${p.to}`;
    b.setAttribute('aria-label', `${p.from}，建議改為 ${p.to}`);
    b.onclick = () => {
      const lbl = p.note ? `${labels[p.kind]}（${p.note}）` : (labels[p.kind] || '建議');
      const opts = (p.kind === 'replace' || p.kind === 'notice')
        ? (p.cands?.length ? p.cands : [p.to])
        : (p.cands?.length ? p.cands : candidates(dict.idx, p.from, p.to, 6, neighbor(i - 1), neighbor(i + 1)));
      openPop(b.getBoundingClientRect(), lbl, opts, w => resolve(i, w), () => resolve(i, p.from));
    };
    return b;
  }));
  const left = pieces.filter(p => p.text == null).length;
  status.textContent = `${left ? `${left} 處待確認（點標色字詞查看建議）` : '沒有發現待處理項目'}；反白任意 1–4 個中文字可查同音字`;
  $('acceptAll').disabled = !pieces.some(p => p.kind === 'replace' || p.kind === 'homophone' || p.kind === 'semantic');
}

function resolve(i, value, focusNext = true) {
  const errBefore = pieces.slice(0, i).filter(p => p.text == null).length;
  pieces[i] = { text: value };
  pieces = mergePieces(pieces);
  render();
  if (!focusNext) return;
  const errs = view.querySelectorAll('.err');
  (errs[errBefore] || errs[errBefore - 1])?.focus();
}

// ── BERT Worker 管理 ──
let bertWorker = null;
let bertReady = false;
let bertLoadPromise = null;
let bertJobSeq = 0;
let activeBertJob = 0;
let pendingScore = null;

function resolveBertUrl() {
  const raw = new URLSearchParams(location.search).get('bertUrl');
  if (!raw) return null;
  try {
    const u = new URL(raw, location.href);
    if (u.protocol === 'https:' || u.origin === location.origin) return u.href;
  } catch {}
  return null;
}

function ensureBertWorker() {
  if (bertWorker) return bertWorker;
  bertWorker = new Worker('bert-worker.js', { type: 'module' });
  bertWorker.onerror = e => {
    const msg = e.message || '語意模型 worker 載入失敗（請檢查網路或改用「匯入 BERT」）';
    status.textContent = msg;
    $('semantic').disabled = false;
    bertWorker = null;
    bertReady = false;
    bertLoadPromise = null;
    if (pendingScore) { const { reject } = pendingScore; pendingScore = null; reject(new Error(msg)); }
  };
  bertWorker.onmessage = e => {
    const msg = e.data || {};
    if (msg.type === 'progress') {
      if (msg.phase === 'download') {
        const mb = (msg.loaded / 1e6).toFixed(1);
        const pct = msg.total ? `（${Math.round((msg.loaded / msg.total) * 100)}%）` : '';
        status.textContent = msg.cached ? '從本機快取載入 BERT 模型…' : `下載 BERT 模型：${mb} MB${pct}`;
      } else if (msg.phase === 'init') {
        status.textContent = msg.message || '初始化語意模型…';
      } else if (msg.phase === 'score' && msg.jobId === activeBertJob) {
        status.textContent = `語意分析中 ${msg.done} / ${msg.total}…`;
      }
    } else if (msg.type === 'result' && pendingScore && msg.jobId === pendingScore.jobId) {
      const { resolve: res } = pendingScore;
      pendingScore = null;
      res({ scores: msg.scores, detections: msg.detections || [] });
    } else if (msg.type === 'cancelled' && pendingScore && msg.jobId === pendingScore.jobId) {
      const { resolve: res } = pendingScore;
      pendingScore = null;
      res(null);
    } else if (msg.type === 'error' && msg.phase === 'score' && pendingScore && msg.jobId === pendingScore.jobId) {
      const { reject: rej } = pendingScore;
      pendingScore = null;
      rej(new Error(msg.message));
    }
  };
  return bertWorker;
}

function loadBertModel() {
  if (bertReady) return Promise.resolve();
  if (bertLoadPromise) return bertLoadPromise;
  const w = ensureBertWorker();
  bertLoadPromise = new Promise((res, rej) => {
    const onMsg = e => {
      const msg = e.data || {};
      if (msg.type === 'ready') {
        w.removeEventListener('message', onMsg);
        bertReady = true;
        res(msg);
      } else if (msg.type === 'error' && (msg.phase === 'load' || msg.phase === 'import')) {
        w.removeEventListener('message', onMsg);
        bertLoadPromise = null;
        rej(new Error(msg.message));
      }
    };
    w.addEventListener('message', onMsg);
    w.postMessage({ type: 'load', baseUrl: resolveBertUrl() });
  });
  return bertLoadPromise;
}

function cancelBertJob() {
  if (activeBertJob && bertWorker) {
    bertWorker.postMessage({ type: 'cancel', jobId: activeBertJob });
    activeBertJob = 0;
  }
}

$('check').onclick = async () => {
  cancelBertJob();
  const { idx, baseRulesText } = await ready;
  const srcText = view.hidden ? input.value : joinPieces(pieces);
  pieces = findSuggestions(srcText, currentRules(baseRulesText), idx, getOptions());
  input.hidden = true; view.hidden = false; $('edit').hidden = false; $('check').hidden = true;
  render();
};

$('semantic').onclick = async () => {
  const btn = $('semantic');
  btn.disabled = true;
  try {
    const { idx, baseRulesText } = await ready;
    const srcText = view.hidden ? input.value : joinPieces(pieces);
    if (!srcText.trim()) { status.textContent = '請先貼上或匯入要檢查的文字'; return; }
    await loadBertModel();
    const { pieces: candPieces, tasks } = collectSemanticTasks(srcText, currentRules(baseRulesText), idx, getOptions());
    input.hidden = true; view.hidden = false; $('edit').hidden = false; $('check').hidden = true;
    const detect = collectDetectSentences(srcText, idx, candPieces);
    cancelBertJob();
    const jobId = ++bertJobSeq;
    activeBertJob = jobId;
    status.textContent = '語意分析中…';
    const scores = await new Promise((res, rej) => {
      pendingScore = { jobId, resolve: res, reject: rej };
      ensureBertWorker().postMessage({ type: 'score', jobId, tasks, detect });
    });
    if (!scores || activeBertJob !== jobId) return;
    activeBertJob = 0;
    pieces = applyDetections(applySemanticScores(candPieces, scores.scores), scores.detections);
    render();
  } catch (err) {
    status.textContent = `語意檢誤失敗：${err.message}`;
  } finally {
    btn.disabled = false;
  }
};

$('edit').onclick = () => {
  cancelBertJob();
  input.value = joinPieces(pieces);
  input.hidden = false; view.hidden = true; $('edit').hidden = true; $('check').hidden = false; pop.hidden = true;
  $('acceptAll').disabled = true;
  status.textContent = '';
};

$('popIgnore').onclick = () => onIgnore && onIgnore();
$('acceptAll').onclick = () => {
  pieces = mergePieces(pieces.map(p => ((p.kind === 'maybe' || p.kind === 'notice') ? p : { text: p.text ?? p.to })));
  render();
};

function onSelect() {
  const sel = getSelection();
  if (sel.isCollapsed || sel.anchorNode !== sel.focusNode || !textIndex.has(sel.anchorNode)) return;
  const s = sel.toString();
  if (!/^[一-鿿]{1,4}$/.test(s)) return;
  const i = textIndex.get(sel.anchorNode);
  const start = Math.min(sel.anchorOffset, sel.focusOffset);
  const t = pieces[i].text;
  const before = neighbor(i - 1) + t.slice(0, start), after = t.slice(start + s.length) + neighbor(i + 1);
  const ok = contextWord(dict.idx, s, before, after);
  openPop(sel.getRangeAt(0).getBoundingClientRect(), ok ? `同音字（「${ok}」已是詞）` : '同音字',
    candidates(dict.idx, s, null, 6, before, after),
    w => resolve(i, t.slice(0, start) + w + t.slice(start + s.length), false), () => { pop.hidden = true; });
}
view.addEventListener('pointerup', () => setTimeout(onSelect));
view.addEventListener('keyup', e => { if (e.shiftKey) onSelect(); });

document.addEventListener('keydown', e => { if (e.key === 'Escape') pop.hidden = true; });
document.addEventListener('click', e => { if (!pop.contains(e.target) && !e.target.closest('.err') && getSelection().isCollapsed) pop.hidden = true; });

const result = () => (view.hidden ? input.value : joinPieces(pieces));
$('copy').onclick = () => navigator.clipboard.writeText(result()).then(
  () => { status.textContent = '已複製檢查結果'; },
  () => { status.textContent = '複製失敗，請手動選取複製'; }
);
$('download').onclick = () => {
  const a = document.createElement('a');
  const url = URL.createObjectURL(new Blob([result()], { type: 'text/plain;charset=utf-8' }));
  a.href = url;
  a.download = 'checked-doc.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

async function handleImportedFile(f) {
  if (!f) return;
  try {
    status.textContent = `正在讀取 ${f.name}…`;
    const txt = await readDocumentFile(f);
    if (input.hidden) $('edit').onclick();
    input.value = txt;
    status.textContent = `已匯入 ${f.name}（${txt.length} 字），請點「快速檢查」或「語意檢誤（BERT）」`;
  } catch (err) {
    status.textContent = `匯入失敗：${err.message}`;
  }
}

$('file').onchange = async e => {
  const f = e.target.files[0];
  e.target.value = '';
  await handleImportedFile(f);
};

input.addEventListener('dragover', e => { e.preventDefault(); });
input.addEventListener('drop', async e => {
  const f = e.dataTransfer?.files?.[0];
  if (!f) return;
  e.preventDefault();
  await handleImportedFile(f);
});

$('bertFiles').onchange = async e => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  const onnx = files.find(f => f.name.endsWith('.onnx'));
  const vocab = files.find(f => f.name.endsWith('.txt'));
  if (!onnx || !vocab) { status.textContent = '請同時選取 model_int8.onnx 與 vocab.txt 兩個檔案'; return; }
  const btn = $('semantic');
  btn.disabled = true;
  status.textContent = '正在讀取並快取本機 BERT 模型…';
  try {
    const [modelBuf, vocabText] = await Promise.all([onnx.arrayBuffer(), vocab.text()]);
    const w = ensureBertWorker();
    bertReady = false;
    bertLoadPromise = new Promise((res, rej) => {
      const onMsg = ev => {
        const msg = ev.data || {};
        if (msg.type === 'ready') { w.removeEventListener('message', onMsg); bertReady = true; res(msg); }
        else if (msg.type === 'error' && msg.phase === 'import') { w.removeEventListener('message', onMsg); bertLoadPromise = null; rej(new Error(msg.message)); }
      };
      w.addEventListener('message', onMsg);
      w.postMessage({ type: 'import', modelBuf, vocabText }, [modelBuf]);
    });
    await bertLoadPromise;
    status.textContent = '已匯入並快取本機 BERT 模型，可點「語意檢誤（BERT）」開始分析';
  } catch (err) {
    status.textContent = `匯入 BERT 模型失敗：${err.message}`;
  } finally {
    btn.disabled = false;
  }
};

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
