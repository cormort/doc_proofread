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

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  // ponytail: 全部 network-first（GitHub Pages 有 ETag，重驗只回 304）；離線才用快取。
  // 原本 .txt/.tsv 走 cache-first 且快取名永不變，字典更新永遠到不了舊使用者。
  e.respondWith(
    fetch(e.request).then(r => {
      if (r.ok) { const cl = r.clone(); caches.open(CACHE).then(c => c.put(e.request, cl)); }
      return r;
    }).catch(() => caches.match(e.request))
  );
});
