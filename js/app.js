let mantras = [];
let activeMantraId = null; // 計數頁正在念的佛號
let statsMantraId = null;  // 統計頁正在看的佛號（null＝今日總覽）；跟計數頁分開，看統計不會換掉正在念的
let session = null; // { mantraId, startTime, count, savedCount, savedAt }
let counterBase = { today: 0, total: 0, target: 0 }; // 已存檔的數字；畫面上再加本次還沒存的
let reorderIds = null; // 調整順序中的佛號 id 清單（null＝沒有在調整）
let currentTapCircleUrl = null; // 目前套用在大圓上的法照 object URL
let currentPreviewUrl = null; // 佛號設定 modal 內預覽圖的 object URL
let reloadWhenIdle = false; // 新版已就緒但正在念，等按「結束本次」後再換

// 版本號直接讀 index.html 裡 app.js?v=N 的 N，改版時不用多改一個地方
const APP_VERSION = (() => {
  try { return new URL(document.currentScript.src).searchParams.get('v') || ''; } catch (e) { return ''; }
})();

const $ = sel => document.querySelector(sel);
const $$ = sel => Array.from(document.querySelectorAll(sel));

const ICON_CHEVRON = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';

// ---------- 初始化 ----------
async function init() {
  mantras = await loadMantras();
  if (mantras.length === 0) {
    const seed = { id: uuid(), name: '南無阿彌陀佛', target: 0, color: '#c99a4a', createdAt: Date.now() };
    await DB.put('mantras', seed);
    mantras = [seed];
  }
  // v16：加入藥師咒、心經、準提咒（已有同名的就不重複加；固定 id 排在原有佛號後面，預設選的還是原本第一個）
  await loadPracticeSettings();
  if (await ensureSutraMantras()) mantras = await loadMantras();
  activeMantraId = pickActiveMantra();

  renderMantraChips(true);
  renderMantraList();
  applyTapCircleBackground();
  bindTabs();
  bindStatsRange();
  bindStatsViews();
  bindReorder();
  bindCounter();
  bindLockMode();
  bindManualModal();
  bindMantraModal();
  bindTexts();
  bindSutra();
  bindExportPdf();
  renderStats();
  renderTextList();
  renderSutraList();

  $('#appVersion').textContent = APP_VERSION ? `目前版本：${APP_VERSION}` : '';
  registerServiceWorker();
}

// ---------- 佛號順序、上次念的佛號 ----------
const LAST_MANTRA_KEY = 'chant_last_mantra'; // 這台裝置上次念的佛號

// 有排過順序的照順序，沒排過的維持原本順序、排在後面
function sortMantras(list) {
  const rank = m => (typeof m.order === 'number' ? m.order : Infinity);
  return list.map((m, i) => [m, i]).sort(([a, i], [b, j]) => (rank(a) === rank(b) ? i - j : rank(a) - rank(b))).map(([m]) => m);
}
async function loadMantras() {
  return sortMantras(await DB.getAll('mantras'));
}
function pickActiveMantra() {
  let last = null;
  try { last = localStorage.getItem(LAST_MANTRA_KEY); } catch (e) {}
  return mantras.find(m => m.id === last) ? last : mantras[0].id;
}

// ---------- 念的時候螢幕不自動變暗 ----------
// 最後一次點或滑之後 10 分鐘沒動作就放掉，避免忘了關一直耗電；不支援的手機就維持原樣
let wakeLockObj = null;
let wakeLockPending = false;
let wakeTimer = null;
function keepAwake() {
  if (!('wakeLock' in navigator)) return;
  clearTimeout(wakeTimer);
  wakeTimer = setTimeout(releaseAwake, 10 * 60 * 1000);
  if (wakeLockObj || wakeLockPending || document.visibilityState !== 'visible') return;
  wakeLockPending = true;
  navigator.wakeLock.request('screen').then(l => {
    wakeLockObj = l;
    l.addEventListener('release', () => { if (wakeLockObj === l) wakeLockObj = null; });
  }).catch(() => {}).finally(() => { wakeLockPending = false; });
}
function releaseAwake() {
  clearTimeout(wakeTimer);
  if (wakeLockObj) { wakeLockObj.release().catch(() => {}); wakeLockObj = null; }
}

// ---------- 自動更新 ----------
// 每次打開或切回 App 都檢查有沒有新版；新版裝好就自動重新載入，
// 正在念的話等按「結束本次」再換，不會打斷計數
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller; // 第一次安裝不算更新，不用重新載入
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(reg => {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    if (session) reloadWhenIdle = true;
    else location.reload();
  });
}

// ---------- Tabs ----------
function bindTabs() {
  $$('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  // 右上角的登入狀態：點了直接到「設定」頁看帳號
  $('#syncBadge').addEventListener('click', () => switchTab('mantras'));
}

function switchTab(tab) {
  if (reorderIds) finishReorder(); // 調到一半就離開設定頁：把排好的存起來
  $$('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tab}`));
  window.scrollTo(0, 0);
  if (tab === 'counter') centerActiveChip();
  if (tab === 'stats') {
    statsMantraId = null; // 每次進統計頁都先看今日總覽
    // 正在念的先存起來，總覽的今日遍數才會包含剛剛念的
    (session ? saveSessionProgress(session) : Promise.resolve()).then(renderStats);
  }
  if (tab === 'texts') renderSutraList();
}

// ---------- 佛號選擇 chips ----------
// center：選了別的佛號時，把選中的捲到看得見的地方；其他時候維持使用者捲到的位置
function renderMantraChips(center) {
  const container = $('#mantraChips');
  const keep = container.scrollLeft;
  container.innerHTML = '';
  mantras.forEach(m => {
    const chip = document.createElement('button');
    chip.className = 'mantra-chip' + (m.id === activeMantraId ? ' active' : '');
    chip.textContent = m.name;
    chip.style.setProperty('--chip', m.color);
    chip.addEventListener('click', () => {
      if (m.id === activeMantraId) return;
      if (session && session.count === 0 && session.savedCount === 0) { session = null; paintCounter(); } // 開了鎖定模式但還沒念
      if (session) { alert('請先按「結束本次」再切換佛號'); return; }
      selectMantra(m.id);
    });
    container.appendChild(chip);
  });
  container.scrollLeft = keep;
  if (center) centerActiveChip();
}

function selectMantra(id) {
  activeMantraId = id;
  try { localStorage.setItem(LAST_MANTRA_KEY, id); } catch (e) {}
  renderMantraChips(true);
  applyTapCircleBackground();
  renderStats();
}

function centerActiveChip() {
  const box = $('#mantraChips');
  const chip = box.querySelector('.active');
  if (!chip || !box.clientWidth) return;
  const b = box.getBoundingClientRect(), c = chip.getBoundingClientRect();
  box.scrollLeft += (c.left - b.left) - (b.width - c.width) / 2;
}

// 依目前選中的佛號，把法照套到計數大圓上（沒有法照就用原本的漸層色）
function applyTapCircleBackground() {
  const circle = $('#tapCircle');
  if (currentTapCircleUrl) { URL.revokeObjectURL(currentTapCircleUrl); currentTapCircleUrl = null; }
  const mantra = mantras.find(m => m.id === activeMantraId);
  if (mantra) $('#tapWrap').style.setProperty('--ring', mantra.color); // 大圓外圈用佛號顏色
  $('#tapName').textContent = mantra ? mantra.name : ''; // 大圓裡直接寫正在念哪一個
  if (mantra && mantra.image) {
    currentTapCircleUrl = URL.createObjectURL(mantra.image);
    circle.style.backgroundImage = `linear-gradient(rgba(0,0,0,0.35), rgba(0,0,0,0.35)), url("${currentTapCircleUrl}")`;
    circle.style.backgroundSize = 'cover';
    circle.style.backgroundPosition = 'center';
    circle.classList.add('has-image');
  } else {
    circle.style.backgroundImage = '';
    circle.style.backgroundSize = '';
    circle.style.backgroundPosition = '';
    circle.classList.remove('has-image');
  }
}

// ---------- 計數 ----------
function vibrate(ms) {
  if (navigator.vibrate) navigator.vibrate(ms);
}

function startSession() {
  session = { mantraId: activeMantraId, startTime: Date.now(), count: 0, savedCount: 0 };
}
function countOne() {
  if (!session) startSession();
  session.count++;
  vibrate(30);
  keepAwake();
  paintCounter();
}

// 大圓數字、按鈕、上方今日／累積／發願進度：本次還沒存檔的也先加進去，邊念邊跳
function paintCounter() {
  const n = session ? session.count : 0;
  const unsaved = session && session.mantraId === activeMantraId ? session.count - session.savedCount : 0;
  $('#countDisplay').textContent = n;
  $('#lockCount').textContent = n;
  $('#sessionHint').textContent = session ? '本次・持誦中' : '輕觸開始';
  $('#btnEndSession').disabled = !session;
  $('#btnUndoTap').disabled = n <= 0;

  const total = counterBase.total + unsaved;
  const target = counterBase.target;
  const pct = target > 0 ? Math.max(0, Math.min(100, total / target * 100)) : 0;
  $('#metaToday').textContent = (counterBase.today + unsaved).toLocaleString();
  $('#metaTotal').textContent = total.toLocaleString();
  $('#metaTarget').textContent = target > 0 ? pct.toFixed(1) + '%' : '未設定';
  $('#tapWrap').style.setProperty('--p', pct);
  $('#tapWrap').classList.toggle('no-target', target === 0);
}

function bindCounter() {
  $('#tapCircle').addEventListener('click', countOne);
  $('#btnEndSession').addEventListener('click', endSession);

  // 多按了就退一遍；退到 0 等於還沒開始
  $('#btnUndoTap').addEventListener('click', () => {
    if (!session || session.count <= 0) return;
    session.count--;
    if (session.count === 0 && session.savedCount === 0) session = null;
    paintCounter();
    if (!session && reloadWhenIdle) location.reload();
  });

  $('#btnLock').addEventListener('click', () => {
    if (!session) startSession();
    paintCounter();
    keepAwake();
    $('#lockMantra').textContent = $('#tapName').textContent;
    $('#lockOverlay').classList.remove('hidden');
  });

  // 離開頁面前（關螢幕、切到別的 App）若有未結束的 session，先保存，避免資料遺失
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (reorderIds) finishReorder();
      if (session) saveSessionProgress(session).then(renderStats);
    } else if (session || readerKey) {
      keepAwake(); // 切回來時系統已經放掉，重新要一次
    }
  });
}

// 只存「上次存檔之後」新念的部分：離開畫面時先存一次，
// 回來繼續念、按結束時只補存剩下的，同一段就不會被算兩次。
// 存過之後又退掉的（變成負數）就補一筆負的，跟經咒頁的「退一遍」同一種做法
async function saveSessionProgress(s) {
  const unsaved = s.count - s.savedCount;
  if (unsaved === 0) return;
  const from = s.savedAt || s.startTime;
  const now = Date.now();
  s.savedCount = s.count;
  s.savedAt = now;
  if (s.mantraId === activeMantraId) { counterBase.today += unsaved; counterBase.total += unsaved; }
  if (unsaved > 0) {
    await commitSession(s.mantraId, unsaved, from, now, 'auto');
  } else {
    await commitDelta(s.mantraId, unsaved, now, 'adjust');
    onLocalCountChanged(s.mantraId, todayStr(new Date(now)));
  }
}

async function endSession() {
  if (!session) return;
  const s = session;
  const saving = saveSessionProgress(s);
  session = null;
  paintCounter();
  releaseAwake();
  await saving;
  if (s.count > 0) practiceToast(`${mantraName(s.mantraId)}本次 ${s.count.toLocaleString()} 遍，已記錄`);
  await renderStats();
  if (reloadWhenIdle && !session) location.reload(); // 又馬上開始念了就等下一次
}

// ---------- 鎖定模式（防誤觸）----------
function bindLockMode() {
  const overlay = $('#lockOverlay');
  overlay.addEventListener('click', (e) => {
    if (e.target.id === 'lockExit') return;
    countOne();
  });

  let pressTimer = null;
  const exitBtn = $('#lockExit');
  const startPress = (e) => {
    e.stopPropagation();
    exitBtn.classList.add('pressing'); // 按鈕慢慢填滿，讓人知道要繼續按住
    pressTimer = setTimeout(() => {
      exitBtn.classList.remove('pressing');
      overlay.classList.add('hidden');
    }, 2000);
  };
  const cancelPress = (e) => {
    e.stopPropagation();
    exitBtn.classList.remove('pressing');
    clearTimeout(pressTimer);
  };
  exitBtn.addEventListener('touchstart', startPress);
  exitBtn.addEventListener('mousedown', startPress);
  exitBtn.addEventListener('touchend', cancelPress);
  exitBtn.addEventListener('touchcancel', cancelPress);
  exitBtn.addEventListener('mouseup', cancelPress);
  exitBtn.addEventListener('mouseleave', cancelPress);
}

// ---------- 手動輸入 ----------
function bindManualModal() {
  $('#btnManual').addEventListener('click', () => {
    const sel = $('#manualMantra');
    sel.innerHTML = mantras.map(m => `<option value="${escHtml(m.id)}">${escHtml(m.name)}</option>`).join('');
    sel.value = activeMantraId;
    $('#manualCount').value = 1;
    $('#manualDate').value = todayStr();
    $('#manualModal').classList.remove('hidden');
  });
  $('#manualCancel').addEventListener('click', () => $('#manualModal').classList.add('hidden'));
  $('#manualSave').addEventListener('click', async () => {
    const mantraId = $('#manualMantra').value;
    const count = parseInt($('#manualCount').value, 10) || 0;
    const dateVal = $('#manualDate').value || todayStr();
    if (count <= 0) { alert('請輸入大於 0 的次數'); return; }
    const t = new Date(dateVal + 'T12:00:00').getTime();
    await commitSession(mantraId, count, t, t, 'manual');
    $('#manualModal').classList.add('hidden');
    renderStats();
    renderSutraList();
    practiceToast(`${mantraName(mantraId)}已補上 ${count.toLocaleString()} 遍`);
  });
}

// ---------- 佛號設定 ----------
function renderMantraList() {
  const list = $('#mantraList');
  const ordering = !!reorderIds;
  const shown = ordering ? reorderIds.map(id => mantras.find(m => m.id === id)).filter(Boolean) : mantras;
  $('#btnReorder').textContent = ordering ? '完成' : '調整順序';
  $('#btnReorder').classList.toggle('btn-primary', ordering);
  $('#btnReorder').classList.toggle('btn-secondary', !ordering);
  $('#btnReorder').classList.toggle('hidden', mantras.length < 2);
  $('#btnAddMantra').classList.toggle('hidden', ordering);
  $('#mantraListDesc').textContent = ordering ? '把常念的移到前面，排好按「完成」' : '點一下可以修改名稱、發願數、顏色和法照';
  list.innerHTML = '';
  shown.forEach((m, i) => {
    const item = document.createElement('div');
    item.className = 'mantra-item' + (ordering ? ' ordering' : '');
    item.innerHTML = `
      <div class="mantra-swatch" style="background:${escHtml(m.color)}"></div>
      <div class="mantra-item-info">
        <div class="mantra-item-name">${escHtml(m.name)}</div>
        ${ordering ? '' : `<div class="mantra-item-target">${m.target > 0 ? '發願 ' + m.target.toLocaleString() + ' 遍' : '未設定發願數'}</div>`}
      </div>
      ${ordering ? `
        <div class="order-btns">
          <button class="btn btn-secondary" data-move="top" type="button"${i === 0 ? ' disabled' : ''}>最前</button>
          <button class="btn btn-secondary" data-move="up" type="button" aria-label="往上移"${i === 0 ? ' disabled' : ''}>↑</button>
          <button class="btn btn-secondary" data-move="down" type="button" aria-label="往下移"${i === shown.length - 1 ? ' disabled' : ''}>↓</button>
        </div>` : ICON_CHEVRON}
    `;
    item.addEventListener('click', (e) => {
      if (!reorderIds) { openMantraModal(m); return; }
      const b = e.target.closest('button[data-move]');
      if (b) moveMantra(m.id, b.dataset.move);
    });
    list.appendChild(item);
  });
}

// ---------- 調整佛號順序 ----------
function bindReorder() {
  $('#btnReorder').addEventListener('click', () => {
    if (reorderIds) { finishReorder(); return; }
    reorderIds = mantras.map(m => m.id);
    renderMantraList();
  });
}
function moveMantra(id, how) {
  const from = reorderIds.indexOf(id);
  const to = how === 'top' ? 0 : how === 'up' ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= reorderIds.length) return;
  reorderIds.splice(to, 0, reorderIds.splice(from, 1)[0]);
  renderMantraList();
}
// 按「完成」才一次存檔、同步到其他裝置；順序沒變就什麼都不寫
async function finishReorder() {
  const ids = reorderIds;
  reorderIds = null;
  const changed = ids.join() !== mantras.map(m => m.id).filter(id => ids.includes(id)).join();
  if (changed) {
    const rest = mantras.filter(m => !ids.includes(m.id)); // 調整途中從別台同步進來的，排最後
    const next = ids.map(id => mantras.find(m => m.id === id)).filter(Boolean).concat(rest);
    const touched = [];
    next.forEach((m, i) => { if (m.order !== i) { m.order = i; touched.push(m); } });
    mantras = next;
    renderMantraList();
    renderMantraChips(true);
    renderStats();
    for (const m of touched) await DB.put('mantras', m);
    if (typeof syncPushMantra === 'function') touched.forEach(syncPushMantra);
    practiceToast('順序已儲存');
  } else {
    renderMantraList();
  }
}

let editingMantraId = null;
let pendingImage = 'unchanged'; // 'unchanged' | File | 'removed'

function showImagePreview(blob) {
  if (currentPreviewUrl) { URL.revokeObjectURL(currentPreviewUrl); currentPreviewUrl = null; }
  const preview = $('#mantraImagePreview');
  if (blob) {
    currentPreviewUrl = URL.createObjectURL(blob);
    preview.src = currentPreviewUrl;
    preview.classList.remove('hidden');
    $('#mantraImageRemove').classList.remove('hidden');
  } else {
    preview.src = '';
    preview.classList.add('hidden');
    $('#mantraImageRemove').classList.add('hidden');
  }
}

function openMantraModal(m) {
  editingMantraId = m ? m.id : null;
  pendingImage = 'unchanged';
  $('#mantraModalTitle').textContent = m ? '編輯佛號' : '新增佛號';
  $('#mantraName').value = m ? m.name : '';
  $('#mantraTarget').value = m ? m.target : 0;
  $('#mantraColor').value = m ? m.color : '#c99a4a';
  $('#mantraImage').value = '';
  showImagePreview(m ? m.image : null);
  $('#mantraDelete').classList.toggle('hidden', !m);
  $('#mantraModal').classList.remove('hidden');
}

function bindMantraModal() {
  $('#btnAddMantra').addEventListener('click', () => openMantraModal(null));
  $('#mantraCancel').addEventListener('click', () => $('#mantraModal').classList.add('hidden'));

  $('#mantraImage').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    pendingImage = file;
    showImagePreview(file);
  });

  $('#mantraImageRemove').addEventListener('click', () => {
    pendingImage = 'removed';
    $('#mantraImage').value = '';
    showImagePreview(null);
  });

  $('#mantraSave').addEventListener('click', async () => {
    const name = $('#mantraName').value.trim();
    if (!name) { alert('請輸入名稱'); return; }
    const target = parseInt($('#mantraTarget').value, 10) || 0;
    const color = $('#mantraColor').value;
    let savedMantra;
    if (editingMantraId) {
      const m = mantras.find(x => x.id === editingMantraId);
      m.name = name; m.target = target; m.color = color;
      if (pendingImage instanceof File) m.image = pendingImage;
      else if (pendingImage === 'removed') m.image = null;
      await DB.put('mantras', m);
      savedMantra = m;
    } else {
      const image = pendingImage instanceof File ? pendingImage : null;
      const m = { id: uuid(), name, target, color, image, createdAt: Date.now() };
      const orders = mantras.map(x => x.order).filter(o => typeof o === 'number');
      if (orders.length) m.order = Math.max(...orders) + 1; // 排過順序的話，新的接在最後
      await DB.put('mantras', m);
      mantras.push(m);
      savedMantra = m;
    }
    if (typeof syncPushMantra === 'function') syncPushMantra(savedMantra);
    $('#mantraModal').classList.add('hidden');
    renderMantraChips();
    renderMantraList();
    applyTapCircleBackground();
    renderStats();
    renderSutraList();
  });

  $('#mantraDelete').addEventListener('click', async () => {
    if (!editingMantraId) return;
    if (mantras.length <= 1) { alert('至少要保留一個佛號'); return; }
    if (session && session.mantraId === editingMantraId) { alert('這個佛號正在念，請先按「結束本次」再刪除'); return; }
    if (!confirm('確定刪除這個佛號？歷史紀錄不會被刪除，但將無法在畫面上選取。')) return;
    await DB.delete('mantras', editingMantraId);
    if (typeof syncDeleteMantra === 'function') syncDeleteMantra(editingMantraId);
    mantras = mantras.filter(x => x.id !== editingMantraId);
    if (activeMantraId === editingMantraId) activeMantraId = mantras[0].id;
    $('#mantraModal').classList.add('hidden');
    renderMantraChips(true);
    renderMantraList();
    applyTapCircleBackground();
    renderStats();
    renderSutraList();
  });
}

// ---------- 統計 ----------
function weekKey(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  const day = (d.getDay() + 6) % 7; // 週一為 0
  d.setDate(d.getDate() - day);
  return todayStr(d) + ' 那週';
}
function monthKey(dateStr) {
  return dateStr.slice(0, 7);
}

async function renderStats() {
  const summaries = await DB.getAll('dailySummaries');
  const today = todayStr();

  // 計數頁上方的小統計，和大圓外圈的發願進度
  const sums = {};
  summaries.forEach(s => {
    const r = sums[s.mantraId] || (sums[s.mantraId] = { today: 0, total: 0 });
    r.total += s.totalCount;
    if (s.date === today) r.today += s.totalCount;
  });
  const active = mantras.find(m => m.id === activeMantraId);
  counterBase = Object.assign({ today: 0, total: 0 }, sums[activeMantraId], { target: active ? active.target : 0 });
  paintCounter();

  if (statsMantraId && !mantras.find(m => m.id === statsMantraId)) statsMantraId = null; // 正在看的被刪掉了
  $('#statsOverview').classList.toggle('hidden', !!statsMantraId);
  $('#statsDetail').classList.toggle('hidden', !statsMantraId);
  if (!statsMantraId) { renderOverview(sums); return; }

  const mantra = mantras.find(m => m.id === statsMantraId);
  const mine = summaries.filter(s => s.mantraId === statsMantraId).sort((a, b) => b.date.localeCompare(a.date));
  const { today: todayCount, total } = sums[statsMantraId] || { today: 0, total: 0 };
  const target = mantra.target;
  const pct = target > 0 ? Math.max(0, Math.min(100, total / target * 100)) : 0;

  const weekly = {};
  mine.forEach(s => { weekly[weekKey(s.date)] = (weekly[weekKey(s.date)] || 0) + s.totalCount; });
  const monthly = {};
  mine.forEach(s => { monthly[monthKey(s.date)] = (monthly[monthKey(s.date)] || 0) + s.totalCount; });

  $('#statsSummary').innerHTML = `
    <div class="summary-name">${escHtml(mantra.name)}</div>
    <div class="summary-label">累積總數</div>
    <div class="big-total">${total.toLocaleString()}<small>遍</small></div>
    ${target > 0 ? `
      <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
      <div class="progress-text">發願 ${target.toLocaleString()} 遍，已完成 ${pct.toFixed(1)}%</div>
    ` : `<div class="progress-text">還沒設定發願數，可以到「設定」頁加上</div>`}
    <div class="stat-tiles">
      <div class="stat-tile"><b>${todayCount.toLocaleString()}</b><span>今日</span></div>
      <div class="stat-tile"><b>${(weekly[weekKey(today)] || 0).toLocaleString()}</b><span>本週</span></div>
      <div class="stat-tile"><b>${(monthly[monthKey(today)] || 0).toLocaleString()}</b><span>本月</span></div>
    </div>
  `;

  // 退一遍／重置後那天可能變成 0 遍，列表就不顯示那一天
  $('#dailyList').innerHTML = statsRows(mine.filter(s => s.totalCount !== 0).slice(0, 14).map(s => [s.date, s.totalCount]));
  $('#weeklyList').innerHTML = statsRows(Object.entries(weekly).slice(0, 12));
  $('#monthlyList').innerHTML = statsRows(Object.entries(monthly).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 12));

  // v16：月曆、累計、里程碑（js/sutra.js）
  if (typeof renderPractice === 'function') renderPractice();
}

// 今日總覽：每個佛號一列，今天念了幾遍、發願走到哪裡，一眼看完
function renderOverview(sums) {
  const now = new Date();
  const practiced = mantras.filter(m => (sums[m.id] || {}).today > 0).length;
  $('#overviewSub').textContent = `${now.getMonth() + 1} 月 ${now.getDate()} 日（${'日一二三四五六'[now.getDay()]}）・` +
    (practiced ? `今天念了 ${practiced} 種` : '今天還沒開始念');
  $('#overviewList').innerHTML = mantras.map(m => {
    const { today, total } = sums[m.id] || { today: 0, total: 0 };
    const daily = dailyTarget(m.id); // 有每日遍數的（三門經咒）顯示 3／7
    const full = daily > 0 && today >= daily;
    const pct = m.target > 0 ? Math.max(0, Math.min(100, total / m.target * 100)) : 0;
    return `
      <button class="ov-row${today > 0 ? ' on' : ''}" data-id="${escHtml(m.id)}" type="button" style="--c:${escHtml(m.color)}">
        <i class="ov-dot"></i>
        <span class="ov-main">
          <span class="ov-name">${escHtml(m.name)}</span>
          <span class="ov-sub">累積 ${total.toLocaleString()}${m.target > 0 ? `・發願 ${pct.toFixed(1)}%` : ''}</span>
          ${m.target > 0 ? `<span class="ov-bar"><i style="width:${pct.toFixed(1)}%"></i></span>` : ''}
        </span>
        <span class="ov-today"><b>${today.toLocaleString()}${daily > 0 ? `<small>／${daily}</small>` : ''}</b><small>${full ? '圓滿' : today > 0 ? '今日' : '還沒念'}</small></span>
        ${ICON_CHEVRON}
      </button>`;
  }).join('');
}

function bindStatsViews() {
  $('#overviewList').addEventListener('click', async (e) => {
    const row = e.target.closest('.ov-row');
    if (!row) return;
    statsMantraId = row.dataset.id;
    await renderStats();
    window.scrollTo(0, 0);
  });
  $('#statsBack').addEventListener('click', async () => {
    statsMantraId = null;
    await renderStats();
    window.scrollTo(0, 0);
  });
}

// 每一列後面墊一條淺色長條，一眼看出哪天念得多
function statsRows(entries) {
  if (entries.length === 0) return emptyRow();
  const max = Math.max(...entries.map(([, v]) => v));
  return entries.map(([k, v]) =>
    `<div class="stats-row"><i class="bar" style="width:${max > 0 ? v / max * 100 : 0}%"></i><span>${k}</span><span class="count">${v.toLocaleString()}</span></div>`
  ).join('');
}

function emptyRow() {
  return `<div class="stats-row empty"><span>尚無紀錄</span></div>`;
}

// 統計頁「每日／每週／每月」切換
function bindStatsRange() {
  $$('.seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      $$('.seg-btn').forEach(b => b.classList.toggle('active', b === btn));
      $$('.stats-group').forEach(g => g.classList.toggle('active', g.dataset.range === btn.dataset.range));
    });
  });
}

// ---------- 匯出累積總數 PDF（用瀏覽器內建列印，選「另存為 PDF」）----------
function bindExportPdf() {
  $('#btnExportPdf').addEventListener('click', exportStatsPdf);
}

async function exportStatsPdf() {
  const summaries = await DB.getAll('dailySummaries');
  const rows = mantras.map((m) => {
    const total = summaries.filter(s => s.mantraId === m.id).reduce((sum, s) => sum + s.totalCount, 0);
    return { name: m.name, total, target: m.target };
  });
  const grandTotal = rows.reduce((sum, r) => sum + r.total, 0);
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  const rowsHtml = rows.map(r => `
    <tr>
      <td>${escHtml(r.name)}</td>
      <td style="text-align:right">${r.total.toLocaleString()}</td>
      <td>${r.target > 0 ? `發願 ${r.target.toLocaleString()} 遍，已完成 ${Math.min(100, r.total / r.target * 100).toFixed(1)}%` : ''}</td>
    </tr>
  `).join('');

  $('#printReport').innerHTML = `
    <h1>念佛計數 累積總數報表</h1>
    <p class="print-meta">匯出時間：${dateStr}</p>
    <table>
      <thead><tr><th>佛號 / 咒語</th><th>累積次數</th><th>發願進度</th></tr></thead>
      <tbody>${rowsHtml}</tbody>
      <tfoot><tr><td>總計</td><td style="text-align:right">${grandTotal.toLocaleString()}</td><td></td></tr></tfoot>
    </table>
  `;
  window.print();
}

// ---------- 法本 (PDF，靜態庫，見 js/text-library.js) ----------
function renderTextList() {
  const list = $('#textList');
  $('#publicTextsBlock').classList.toggle('hidden', TEXT_LIBRARY.length === 0); // 沒有公開法本就整區不顯示
  list.innerHTML = TEXT_LIBRARY.map((t, i) => `
    <div class="mantra-item text-item" data-index="${i}">
      <div class="text-item-icon">PDF</div>
      <div class="text-item-info">
        <div class="text-item-name">${t.name}</div>
        <div class="text-item-sub">點開閱讀</div>
      </div>
      ${ICON_CHEVRON}
    </div>
  `).join('') || `<div class="list-empty">尚無法本</div>`;
}

function bindTexts() {
  $('#textList').addEventListener('click', (e) => {
    const item = e.target.closest('.text-item');
    if (item) openPdfViewer(TEXT_LIBRARY[item.dataset.index]);
  });

  $('#pdfViewerClose').addEventListener('click', closePdfViewer);
}

function openPdfViewer(text) {
  $('#pdfViewerTitle').textContent = text.name;
  $('#pdfViewerFrame').src = text.file;
  $('#pdfViewer').classList.remove('hidden');
}

function closePdfViewer() {
  $('#pdfViewer').classList.add('hidden');
  $('#pdfViewerFrame').src = '';
}

// ---------- 給 js/sync.js 呼叫：其他裝置的變更同步下來後刷新畫面 ----------
async function onMantrasChangedExternally() {
  const next = await loadMantras();
  if (next.length === 0) return; // 理論上不會發生（至少會保留一個），保守起見不刷新
  mantras = next;
  const moved = !mantras.find(m => m.id === activeMantraId);
  if (moved) activeMantraId = pickActiveMantra();
  renderMantraChips(moved);
  renderMantraList();
  applyTapCircleBackground();
  renderStats();
  renderSutraList();
}

function onStatsChangedExternally() {
  refreshSutraViews(); // 裡面會一起更新統計
}

init();
