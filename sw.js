'use strict';

const CACHE = 'doc-proofread-v2';
const ASSETS = [
  './',
  './index.html',
  './bert-worker.js',
  './src/app.js',
  './src/checker.js',
  './src/budget-rules.js',
  './src/file-import.js',
  './src/homophone.js',
  './src/replace.js',
  './src/bert-tokenizer.js',
  './dict/official-rules.txt',
  './dict/edu-rules.txt',
  './dict/homophones.tsv',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('doc-proofread-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function withCrossOriginIsolation(resp) {
  if (!resp || resp.status === 0 || resp.type === 'opaque') return resp;
  const headers = new Headers(resp.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers });
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  // ponytail: 全部 network-first（GitHub Pages 有 ETag，重驗只回 304）；離線才用快取。
  // 原本 .txt/.tsv 走 cache-first 且快取名永不變，字典更新永遠到不了舊使用者。
  // 導覽請求加上 COOP/COEP，讓靜態託管也能啟用 crossOriginIsolated 多執行緒 WASM。
  // worker 腳本也要帶 COEP，否則隔離頁面建立 worker 會被 ERR_BLOCKED_BY_RESPONSE 擋下
  const isNav = e.request.mode === 'navigate' || e.request.destination === 'worker';
  e.respondWith(
    fetch(e.request).then(r => {
      if (r.ok) { const cl = r.clone(); caches.open(CACHE).then(c => c.put(e.request, cl)); }
      return isNav ? withCrossOriginIsolation(r) : r;
    }).catch(async () => {
      const cached = await caches.match(e.request);
      return isNav ? withCrossOriginIsolation(cached) : cached;
    })
  );
});
