// 私人法本：需要灌頂或傳承才能看的法本，不放公開網站，只存在自己帳號的雲端
//
// 雲端位置（只有登入的本人讀得到，靠 Firestore 規則 users/{uid}/... 保護）：
//   users/{uid}/privateTexts/{id}            → { name, size, chunkCount, ready, createdAt }
//   users/{uid}/privateTexts/{id}/chunks/{n} → { data: 一段 PDF 原始資料（每段最多約 900KB）}
// 用 Firestore 分段存，不用 Firebase Storage：免費方案就能用，不用綁信用卡。
//
// 手機本機快取：另一個 IndexedDB「chant-private」，看過一次之後不用再下載、沒網路也能看；
// 登出時整個清掉，換人用這台裝置也看不到。

const PT_CHUNK_BYTES = 900 * 1024;      // Firestore 一筆資料上限 1MB，留一點空間
const PT_MAX_BYTES = 40 * 1024 * 1024;  // 單一法本最大 40MB
const PT_CACHE_DB = 'chant-private';

let ptUid = null;
let ptUnsub = null;
let ptItems = [];          // 雲端清單（已上傳完成的）
let ptBusy = '';           // 上傳/刪除中的提示文字
let ptViewing = null;      // 目前打開的私人法本 { id, name, url }

function ptEl(sel) { return document.querySelector(sel); }

function ptEsc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function ptSizeText(n) {
  return n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
}

function ptCol() { return fbStore.collection(`users/${ptUid}/privateTexts`); }

// ---------- 本機快取 ----------
function ptCacheOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(PT_CACHE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function ptCache(mode, fn) {
  const db = await ptCacheOpen();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction('files', mode);
      const r = fn(t.objectStore('files'));
      t.oncomplete = () => resolve(r && r.result);
      t.onerror = () => reject(t.error);
    });
  } finally { db.close(); }
}

const ptCacheGet = (id) => ptCache('readonly', s => s.get(id));
const ptCachePut = (rec) => ptCache('readwrite', s => s.put(rec));
const ptCacheDel = (id) => ptCache('readwrite', s => s.delete(id));
const ptCacheClear = () => ptCache('readwrite', s => s.clear());

// ---------- 清單 ----------
function renderPrivateTexts() {
  const list = ptEl('#privateTextList');
  const btn = ptEl('#btnAddPrivateText');
  if (!list) return;
  if (!ptUid) {
    list.innerHTML = `<div class="list-empty">登入後才會顯示私人法本</div>`;
    btn.classList.add('hidden');
    return;
  }
  btn.classList.remove('hidden');
  btn.disabled = !!ptBusy;
  const rows = ptItems.map(t => `
    <div class="mantra-item text-item pt-item" data-id="${ptEsc(t.id)}">
      <div class="text-item-icon pt-icon">PDF</div>
      <div class="text-item-info">
        <div class="text-item-name">${ptEsc(t.name)}</div>
        <div class="text-item-sub">${ptSizeText(t.size || 0)}・點開閱讀</div>
      </div>
      <svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
    </div>`).join('');
  list.innerHTML = (ptBusy ? `<div class="pt-busy">${ptEsc(ptBusy)}</div>` : '') +
    (rows || (ptBusy ? '' : `<div class="list-empty">還沒有私人法本，按下面的按鈕上傳 PDF</div>`));
}

function ptStartWatch() {
  ptStopWatch();
  ptUnsub = ptCol().onSnapshot((snap) => {
    ptItems = snap.docs
      .map(d => Object.assign({ id: d.id }, d.data()))
      .filter(t => t.ready)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    renderPrivateTexts();
  }, (err) => console.warn('私人法本清單讀取失敗：', err.code));
}

function ptStopWatch() {
  if (ptUnsub) { ptUnsub(); ptUnsub = null; }
}

// ---------- 上傳 ----------
async function ptUpload(file) {
  if (!ptUid) { alert('請先登入'); return; }
  if (file.size > PT_MAX_BYTES) { alert(`檔案太大（${ptSizeText(file.size)}），一份法本最大 40 MB。可以先把 PDF 拆成幾份再上傳。`); return; }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const head = String.fromCharCode(...bytes.slice(0, 5));
  if (head !== '%PDF-') { alert('這個檔案不是 PDF，請選 PDF 檔。'); return; }

  const defName = file.name.replace(/\.pdf$/i, '');
  const name = (prompt('法本名稱：', defName) || '').trim();
  if (!name) return;

  const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
  const chunkCount = Math.ceil(bytes.length / PT_CHUNK_BYTES);
  const docRef = ptCol().doc(id);
  try {
    // 先放「還沒完成」的標記，分段傳完才改成 ready，清單只顯示完成的
    await docRef.set({ name, size: bytes.length, chunkCount, ready: false, createdAt: Date.now() });
    for (let i = 0; i < chunkCount; i++) {
      ptBusy = `「${name}」上傳中… ${Math.round(i / chunkCount * 100)}%（請不要關閉）`;
      renderPrivateTexts();
      const part = bytes.slice(i * PT_CHUNK_BYTES, (i + 1) * PT_CHUNK_BYTES);
      await docRef.collection('chunks').doc(String(i)).set({ data: firebase.firestore.Blob.fromUint8Array(part) });
    }
    await docRef.update({ ready: true });
    await ptCachePut({ id, uid: ptUid, blob: new Blob([bytes], { type: 'application/pdf' }) });
    ptBusy = '';
    renderPrivateTexts();
    alert(`「${name}」上傳完成。其他登入同一個帳號的裝置也看得到。`);
  } catch (e) {
    ptBusy = '';
    renderPrivateTexts();
    alert('上傳失敗，請確認網路後再試一次。\n（' + (e.code || e.message) + '）');
    ptDeleteCloud(id, chunkCount).catch(() => {}); // 清掉傳一半的
  }
}

// ---------- 打開 ----------
async function ptLoadBlob(t) {
  const cached = await ptCacheGet(t.id).catch(() => null);
  if (cached && cached.uid === ptUid && cached.blob && cached.blob.size === t.size) return cached.blob;
  const parts = [];
  for (let i = 0; i < t.chunkCount; i++) {
    ptBusy = `「${t.name}」下載中… ${Math.round(i / t.chunkCount * 100)}%`;
    renderPrivateTexts();
    const snap = await ptCol().doc(t.id).collection('chunks').doc(String(i)).get({ source: 'server' });
    if (!snap.exists) throw new Error('缺少第 ' + (i + 1) + ' 段');
    parts.push(snap.data().data.toUint8Array());
  }
  const blob = new Blob(parts, { type: 'application/pdf' });
  if (blob.size !== t.size) throw new Error('檔案大小不符');
  await ptCachePut({ id: t.id, uid: ptUid, blob }).catch(() => {});
  return blob;
}

async function ptOpen(id) {
  const t = ptItems.find(x => x.id === id);
  if (!t || ptBusy) return;
  let blob;
  try {
    blob = await ptLoadBlob(t);
  } catch (e) {
    alert('打不開這份法本，請確認網路後再試一次。\n（' + (e.code || e.message) + '）');
    return;
  } finally {
    ptBusy = '';
    renderPrivateTexts();
  }
  ptCloseViewerExtras();
  const url = URL.createObjectURL(blob);
  ptViewing = { id: t.id, name: t.name, url };
  ptEl('#pdfViewerTitle').textContent = t.name;
  ptEl('#pdfViewerFrame').src = url;
  ptEl('#pdfViewerOpenNew').classList.remove('hidden');
  ptEl('#pdfViewerDelete').classList.remove('hidden');
  ptEl('#pdfViewer').classList.remove('hidden');
}

function ptCloseViewerExtras() {
  ptEl('#pdfViewerOpenNew').classList.add('hidden');
  ptEl('#pdfViewerDelete').classList.add('hidden');
  if (ptViewing) { URL.revokeObjectURL(ptViewing.url); ptViewing = null; }
}

// ---------- 刪除 ----------
async function ptDeleteCloud(id, chunkCount) {
  const docRef = ptCol().doc(id);
  for (let i = 0; i < chunkCount; i++) await docRef.collection('chunks').doc(String(i)).delete();
  await docRef.delete(); // 分段都刪完才刪清單那筆：中途失敗的話清單還在，可以再刪一次
}

async function ptDelete() {
  if (!ptViewing) return;
  const t = ptItems.find(x => x.id === ptViewing.id);
  if (!t) return;
  if (!confirm(`確定要刪除「${t.name}」嗎？\n所有裝置上都會一起刪除，無法復原。`)) return;
  ptEl('#pdfViewerClose').click();
  ptBusy = `正在刪除「${t.name}」…`;
  renderPrivateTexts();
  try {
    await ptDeleteCloud(t.id, t.chunkCount);
    await ptCacheDel(t.id).catch(() => {});
  } catch (e) {
    alert('刪除沒有完成，請確認網路後再刪一次。\n（' + (e.code || e.message) + '）');
  }
  ptBusy = '';
  renderPrivateTexts();
}

// ---------- 綁定 ----------
function bindPrivateTexts() {
  const input = ptEl('#privateTextFile');
  ptEl('#btnAddPrivateText').addEventListener('click', () => { if (!ptBusy) input.click(); });
  input.addEventListener('change', () => {
    const f = input.files && input.files[0];
    input.value = '';
    if (f) ptUpload(f);
  });
  ptEl('#privateTextList').addEventListener('click', (e) => {
    const item = e.target.closest('.pt-item');
    if (item) ptOpen(item.dataset.id);
  });
  ptEl('#pdfViewerClose').addEventListener('click', ptCloseViewerExtras);
  ptEl('#pdfViewerOpenNew').addEventListener('click', () => { if (ptViewing) window.open(ptViewing.url, '_blank'); });
  ptEl('#pdfViewerDelete').addEventListener('click', ptDelete);
  renderPrivateTexts();
}

fbAuth.onAuthStateChanged(async (user) => {
  if (user) {
    ptUid = user.uid;
    ptStartWatch();
  } else {
    const wasSignedIn = !!ptUid;
    ptUid = null;
    ptItems = [];
    ptStopWatch();
    if (wasSignedIn) await ptCacheClear().catch(() => {}); // 登出：清掉手機裡的私人法本
  }
  renderPrivateTexts();
});

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindPrivateTexts);
else bindPrivateTexts();
