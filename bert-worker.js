// 文字檢誤頁（proofread.html）的可選語意複核 worker。
//
// 以 onnxruntime-web（WASM）執行量化後的台灣繁中 Masked-LM（ckiplab/bert-base-chinese，int8 約 120 MB），
// 僅在同音／近音候選集內以 [MASK] 對數機率差（logP(cand) - logP(orig)）重新排序與過濾誤標，
// 不做全詞表自由替換。
//
// 模型來源支援三種方式（優先序）：
//   1. 本機匯入（存進 Cache Storage `https://local.invalid/bert-proofread/`，完全離線）
//   2. 指定 baseUrl（例如測試用 ?bertUrl=data/bert-base-chinese-onnx/）
//   3. 預設遠端 HF（https://huggingface.co/cormort/ckiplab-bert-base-chinese-onnx/resolve/main/）
'use strict';

import { buildVocab, encode, buildMaskInput } from './src/bert-tokenizer.js';

let ort = null;
async function ensureOrt() {
  if (ort) return ort;
  ort = await import('https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/ort.wasm.min.mjs');
  ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/';
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.logLevel = 'error';
  return ort;
}

const CACHE = 'bert-proofread-v1';
const LOCAL_BASE = 'https://local.invalid/bert-proofread/';
const DEFAULT_BASE = 'https://huggingface.co/cormort/ckiplab-bert-base-chinese-onnx/resolve/main/';
const MODEL_FILE = 'model_int8.onnx';
const VOCAB_FILE = 'vocab.txt';
const BATCH = 16;

const state = {
  session: null,
  vocab: null,
  source: null,
  threads: 1,
};

let chain = Promise.resolve();
let cancelledJob = 0;

function send(msg) {
  self.postMessage(msg);
}

function pickThreads() {
  if (!self.crossOriginIsolated) return 1;
  const hc = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2;
  return Math.max(1, Math.min(4, hc));
}

async function openCache() {
  try {
    return await Promise.race([
      caches.open(CACHE),
      new Promise(r => setTimeout(() => r(null), 1500)),
    ]);
  } catch {
    return null;
  }
}

async function fetchWithProgress(url, cache, onProgress) {
  if (cache) {
    const hit = await cache.match(url);
    if (hit) {
      const buf = new Uint8Array(await hit.arrayBuffer());
      onProgress(buf.byteLength, buf.byteLength, true);
      return buf;
    }
  }
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`下載失敗（HTTP ${resp.status}）：${url}`);
  const total = Number(resp.headers.get('content-length')) || 0;
  let bytes;
  if (resp.body && resp.body.getReader) {
    const reader = resp.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, total, false);
    }
    bytes = new Uint8Array(loaded);
    let offset = 0;
    for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
  } else {
    bytes = new Uint8Array(await resp.arrayBuffer());
    onProgress(bytes.byteLength, bytes.byteLength, false);
  }
  if (cache) {
    try {
      await cache.put(url, new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }));
    } catch { /* 快取配額滿不阻斷推論 */ }
  }
  return bytes;
}

async function initSession(modelBytes, vocabText, source) {
  send({ type: 'progress', phase: 'init', message: '載入 ONNX Runtime…' });
  const o = await ensureOrt();
  const threads = pickThreads();
  o.env.wasm.numThreads = threads;
  send({ type: 'progress', phase: 'init', message: `初始化語意模型（${threads} 執行緒）…` });
  if (state.session) {
    try { await state.session.release?.(); } catch {}
    state.session = null;
  }
  try {
    state.session = await o.InferenceSession.create(modelBytes, {
      executionProviders: ['webgpu', 'wasm'],
      graphOptimizationLevel: 'all',
    });
  } catch {
    state.session = await o.InferenceSession.create(modelBytes, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
  }
  state.vocab = buildVocab(vocabText);
  state.source = source;
  state.threads = threads;
  send({ type: 'ready', source, threads });
}

async function load(baseUrl) {
  if (state.session && state.vocab && !baseUrl) {
    send({ type: 'ready', source: state.source, threads: state.threads });
    return;
  }
  const cache = await openCache();
  // 未指定自訂網址時，先檢查本機匯入的模型快取
  if (!baseUrl && cache) {
    const [mHit, vHit] = await Promise.all([
      cache.match(LOCAL_BASE + MODEL_FILE),
      cache.match(LOCAL_BASE + VOCAB_FILE),
    ]);
    if (mHit && vHit) {
      const [mBuf, vText] = await Promise.all([mHit.arrayBuffer(), vHit.text()]);
      await initSession(new Uint8Array(mBuf), vText, 'local');
      return;
    }
  }
  const base = (baseUrl || DEFAULT_BASE).replace(/\/?$/, '/');
  send({ type: 'progress', phase: 'download', file: VOCAB_FILE, loaded: 0, total: 0 });
  const vocabBytes = await fetchWithProgress(base + VOCAB_FILE, cache, () => {});
  const vocabText = new TextDecoder('utf-8').decode(vocabBytes);
  const modelBytes = await fetchWithProgress(base + MODEL_FILE, cache, (loaded, total, cached) => {
    send({ type: 'progress', phase: 'download', file: MODEL_FILE, loaded, total, cached });
  });
  await initSession(modelBytes, vocabText, baseUrl ? 'custom' : 'remote');
}

async function importLocal(modelBuf, vocabText) {
  const bytes = new Uint8Array(modelBuf);
  const cache = await openCache();
  if (cache) {
    try {
      await cache.put(LOCAL_BASE + MODEL_FILE, new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }));
      await cache.put(LOCAL_BASE + VOCAB_FILE, new Response(vocabText, { headers: { 'Content-Type': 'text/plain;charset=utf-8' } }));
    } catch { /* 快取配額滿仍可在本次工作階段使用 */ }
  }
  await initSession(bytes, vocabText, 'local');
}

// 逐字偵測：每句每個中文字輪流 [MASK]，同音字中最佳者比原字高 threshold 以上就回報。
// 每字 1 token（BERT 中文詞表是字級）；句內位置以 UTF-16 為準（中文常用字皆 BMP）。
async function detectChars(jobId, { sentences, sounds, threshold }, done, total) {
  const vocab = state.vocab;
  const tokOf = c => vocab.map.get(c.toLowerCase()) ?? vocab.unk;
  const soundToks = Object.create(null);
  for (const [ch, list] of Object.entries(sounds)) {
    const mapped = [];
    for (const c of list) {
      const t = vocab.map.get(c);
      if (t !== undefined) mapped.push([c, t]);
    }
    if (mapped.length) soundToks[ch] = mapped;
  }
  const work = [];
  const DBATCH = 16;
  const MASK_GAP = 12;
  const MAX_MASKS_PER_ROW = 8;
  for (const s of sentences) {
    const chars = [...s.text];
    if (chars.length !== s.text.length) continue;   // ponytail: 含 BMP 外字的句子略過，位置對不上
    const base = [vocab.cls, ...chars.map(tokOf), vocab.sep];
    const skipSet = s.skip?.length ? new Set(s.skip) : null;
    const pos = chars.map((c, i) => i).filter(i => soundToks[chars[i]] && !(skipSet && skipSet.has(i)));
    if (!pos.length) continue;

    // 同一句內相距 >= MASK_GAP 的位置合併到同一列多點 [MASK]
    const remaining = [...pos];
    while (remaining.length) {
      const row = [];
      let last = -MASK_GAP;
      for (let i = 0; i < remaining.length; ) {
        if (remaining[i] - last >= MASK_GAP && row.length < MAX_MASKS_PER_ROW) {
          last = remaining[i];
          row.push(remaining.splice(i, 1)[0]);
        } else {
          i++;
        }
      }
      work.push({ start: s.start, chars, base, row });
    }
  }

  // 跨句合併為 DBATCH 批次，避免短句各自呼叫 session.run 造成大量開銷
  const out = [];
  const padId = BigInt(vocab.pad);
  for (let b = 0; b < work.length; b += DBATCH) {
    if (cancelledJob === jobId) { send({ type: 'cancelled', jobId }); return null; }
    const sub = work.slice(b, b + DBATCH);
    const B = sub.length;
    let maxLen = 0;
    for (const w of sub) if (w.base.length > maxLen) maxLen = w.base.length;

    const ids = new BigInt64Array(B * maxLen);
    const mask = new BigInt64Array(B * maxLen);
    const tti = new BigInt64Array(B * maxLen);
    for (let i = 0; i < B; i++) {
      const { base, row } = sub[i];
      const rowBase = i * maxLen;
      for (let j = 0; j < maxLen; j++) {
        if (j < base.length) {
          ids[rowBase + j] = BigInt(base[j]);
          mask[rowBase + j] = 1n;
        } else {
          ids[rowBase + j] = padId;
          mask[rowBase + j] = 0n;
        }
      }
      for (const p of row) ids[rowBase + p + 1] = BigInt(vocab.mask);
    }

    const res = await state.session.run({
      input_ids: new ort.Tensor('int64', ids, [B, maxLen]),
      attention_mask: new ort.Tensor('int64', mask, [B, maxLen]),
      token_type_ids: new ort.Tensor('int64', tti, [B, maxLen]),
    });
    const V = res.logits.dims[2];
    const logitsData = res.logits.data;
    let batchCount = 0;
    for (let i = 0; i < B; i++) {
      const { start, chars, base, row } = sub[i];
      for (const p of row) {
        batchCount++;
        const rowOffset = (i * maxLen + p + 1) * V;
        const lse = logSumExp(logitsData, rowOffset, V);
        const orig = logitsData[rowOffset + base[p + 1]] - lse;
        const ranked = soundToks[chars[p]]
          .map(([c, t]) => [c, logitsData[rowOffset + t] - lse]).sort((x, y) => y[1] - x[1]);
        if (ranked.length && ranked[0][1] - orig >= threshold) {
          out.push({ pos: start + p, to: ranked[0][0], cands: ranked.slice(0, 6).map(x => x[0]) });
        }
      }
    }
    res.logits.dispose?.();
    done += batchCount;
    send({ type: 'progress', phase: 'score', jobId, done, total });
  }
  return out;
}

function logSumExp(data, offset, size) {
  let max = -Infinity;
  for (let i = 0; i < size; i++) {
    const v = data[offset + i];
    if (v > max) max = v;
  }
  let sum = 0;
  for (let i = 0; i < size; i++) sum += Math.exp(data[offset + i] - max);
  return max + Math.log(sum);
}

async function scoreTasks(jobId, tasks, detect) {
  if (!state.session || !state.vocab) throw new Error('語意模型尚未載入');
  const vocab = state.vocab;
  const prepared = [];
  for (const t of tasks) {
    const ln = [...t.from].length;
    const { inputIds, maskPos } = buildMaskInput(vocab, t.left, ln, t.right, 40);
    const candToks = [];
    for (const c of t.cands) {
      const toks = encode(vocab, c);
      if (toks.length === ln) candToks.push([c, toks]);
    }
    if (candToks.length) prepared.push({ id: t.id, inputIds, maskPos, ln, candToks });
  }

  const results = [];
  const detectTotal = detect ? detect.sentences.reduce((n, s) => {
    const sk = s.skip?.length ? new Set(s.skip) : null;
    let cnt = 0;
    for (let i = 0; i < s.text.length; i++) if (detect.sounds[s.text[i]]?.some(c => state.vocab.map.has(c)) && !(sk && sk.has(i))) cnt++;   // 與 detectChars 的 soundToks 同條件，進度才會走到底
    return n + cnt;
  }, 0) : 0;
  const total = prepared.length + detectTotal;
  for (let b = 0; b < prepared.length; b += BATCH) {
    if (cancelledJob === jobId) {
      send({ type: 'cancelled', jobId });
      return;
    }
    const sub = prepared.slice(b, b + BATCH);
    const bSize = sub.length;
    let maxLen = 0;
    for (const s of sub) if (s.inputIds.length > maxLen) maxLen = s.inputIds.length;

    const idsArr = new BigInt64Array(bSize * maxLen);
    const maskArr = new BigInt64Array(bSize * maxLen);
    const ttiArr = new BigInt64Array(bSize * maxLen);
    const padId = BigInt(vocab.pad);
    for (let i = 0; i < bSize; i++) {
      const seq = sub[i].inputIds;
      const base = i * maxLen;
      for (let j = 0; j < maxLen; j++) {
        if (j < seq.length) {
          idsArr[base + j] = BigInt(seq[j]);
          maskArr[base + j] = 1n;
        } else {
          idsArr[base + j] = padId;
          maskArr[base + j] = 0n;
        }
      }
    }

    const feeds = {
      input_ids: new ort.Tensor('int64', idsArr, [bSize, maxLen]),
      attention_mask: new ort.Tensor('int64', maskArr, [bSize, maxLen]),
      token_type_ids: new ort.Tensor('int64', ttiArr, [bSize, maxLen]),
    };
    const out = await state.session.run(feeds);
    const logits = out.logits;
    const data = logits.data;
    const vocabSize = logits.dims[2];

    for (let i = 0; i < bSize; i++) {
      const item = sub[i];
      const rowOffsets = [];
      const rowLse = [];
      for (let k = 0; k < item.ln; k++) {
        const rowOffset = (i * maxLen + item.maskPos + k) * vocabSize;
        rowOffsets.push(rowOffset);
        rowLse.push(logSumExp(data, rowOffset, vocabSize));
      }
      const scores = {};
      for (const [c, toks] of item.candToks) {
        let sum = 0;
        for (let k = 0; k < item.ln; k++) sum += data[rowOffsets[k] + toks[k]] - rowLse[k];
        scores[c] = sum;
      }
      results.push({ id: item.id, scores });
    }
    logits.dispose?.();
    send({ type: 'progress', phase: 'score', jobId, done: Math.min(b + bSize, total), total });
  }
  const detections = detect ? await detectChars(jobId, detect, prepared.length, total) : [];
  if (detections === null) return;
  send({ type: 'result', jobId, scores: results, detections });
}

self.onmessage = event => {
  const msg = event.data || {};
  if (msg.type === 'cancel') {
    cancelledJob = msg.jobId || 0;
    return;
  }
  if (msg.type === 'load') {
    chain = chain.then(() => load(msg.baseUrl)).catch(err => {
      send({ type: 'error', phase: 'load', message: String((err && err.message) || err) });
    });
    return;
  }
  if (msg.type === 'import') {
    chain = chain.then(() => importLocal(msg.modelBuf, msg.vocabText)).catch(err => {
      send({ type: 'error', phase: 'import', message: String((err && err.message) || err) });
    });
    return;
  }
  if (msg.type === 'score') {
    const jobId = msg.jobId;
    chain = chain.then(() => scoreTasks(jobId, msg.tasks || [], msg.detect)).catch(err => {
      send({ type: 'error', phase: 'score', jobId, message: String((err && err.message) || err) });
    });
  }
};
