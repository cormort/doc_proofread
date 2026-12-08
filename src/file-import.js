// 純前端文件匯入（.txt / .docx / .pdf）：全部在瀏覽器本機解析，不經過任何伺服器。
//   - .txt / .md / .csv：直接 UTF-8 讀取
//   - .docx：內建輕量 ZIP 解析器（DecompressionStream 'deflate-raw'）＋讀取 word/document.xml 段落與表格
//   - .pdf：選用 pdfjs-dist（僅在匯入 .pdf 時動態自 jsdelivr 載入）

const PDFJS_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.8.69/build/pdf.min.mjs';
const PDFJS_WORKER_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.8.69/build/pdf.worker.min.mjs';

async function inflateRaw(bytes) {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * 從 ZIP 二進位中找出指定檔名並解出位元組（支援 Store=0 與 Deflate=8）。
 */
async function unzipEntry(buffer, targetName) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  // 從檔尾找 End of Central Directory (0x06054b50)
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 .docx（ZIP）檔案');
  const cdOffset = view.getUint32(eocd + 16, true);
  const total = view.getUint16(eocd + 10, true);
  const dec = new TextDecoder('utf-8');

  let p = cdOffset;
  for (let idx = 0; idx < total; idx++) {
    if (view.getUint32(p, true) !== 0x02014b50) break;
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;

    if (name !== targetName) continue;
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error('ZIP 本機標頭損毀');
    }
    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > bytes.length) throw new Error('ZIP 檔案內容截斷');
    const comp = bytes.subarray(dataStart, dataStart + compSize);
    if (method === 0) return comp;
    if (method === 8) return inflateRaw(comp);
    throw new Error(`不支援的 ZIP 壓縮方法：${method}`);
  }
  throw new Error(`找不到 ${targetName}`);
}

function decodeXmlEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

function extractDocxXmlText(xml) {
  // 每個非空 <w:p ...> 視為一行，保留段落結構；先移除自閉合空段落避免吃掉後續內容
  const cleaned = xml.replace(/<w:p\b[^>]*\/>/g, '');
  const paras = [];
  for (const pm of cleaned.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const inner = pm[1].replace(/<w:tab\b[^>]*\/>/g, '\t').replace(/<w:br\b[^>]*\/>/g, '\n');
    const texts = [];
    for (const tm of inner.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
      texts.push(decodeXmlEntities(tm[1]));
    }
    const line = texts.join('').trim();
    if (line) paras.push(line);
  }
  return paras.join('\n');
}

async function extractDocx(buffer) {
  const xmlBytes = await unzipEntry(buffer, 'word/document.xml');
  const xml = new TextDecoder('utf-8').decode(xmlBytes);
  return extractDocxXmlText(xml);
}

async function extractPdf(buffer) {
  const pdfjs = await import(PDFJS_URL);
  pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let prevY = null;
    let buf = '';
    for (const item of content.items) {
      if (!('str' in item)) continue;
      const y = item.transform?.[5];
      if (prevY !== null && y !== undefined && Math.abs(y - prevY) > 4) buf += '\n';
      buf += item.str;
      prevY = y;
    }
    if (buf.trim()) pages.push(buf.trim());
  }
  return pages.join('\n\n');
}

async function readDocumentFile(file) {
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.docx')) return extractDocx(await file.arrayBuffer());
  if (name.endsWith('.pdf')) return extractPdf(await file.arrayBuffer());
  return file.text();
}

export { unzipEntry, extractDocxXmlText, extractDocx, extractPdf, readDocumentFile };
