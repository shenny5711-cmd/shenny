// 三門經咒（藥師咒、心經、準提咒）：
//   法本頁：經文（直式注音、字體大小）＋計數器＋經文尾兩個大按鈕＋今日回向備註
//   統計頁：目前選的佛號/咒語的月曆（點日期看當天、補填遍數）、累計總遍數、連續天數、里程碑
// 遍數一律寫成 sessions（見 db.js 的 commitDelta），每日目標／備註／完成紀錄寫在 chantDays，每日遍數設定寫在 chantSettings

const SUTRA_DEFS = [
  { key: 'ys', id: 'sutra-yaoshi', name: '藥師咒', color: '#3d6a96', mark: '藥', aliases: ['藥師咒', '藥師灌頂真言', '藥師如來灌頂真言', '藥師真言'] },
  { key: 'xj', id: 'sutra-xinjing', name: '心經', color: '#b0623a', mark: '心', aliases: ['心經', '般若心經', '般若波羅蜜多心經', '般若波羅密多心經'] },
  { key: 'zt', id: 'sutra-zhunti', name: '準提咒', color: '#7d5592', mark: '準', aliases: ['準提咒', '準提神咒', '准提咒', '准提神咒'] }
];
const SUTRA_DEFAULT_TARGET = 7;
const MILESTONES = [100000]; // 里程碑：十萬遍（要加別的就寫進這個清單，例如 [10000, 50000, 100000]）
const SUTRA_FS = { s: 24, m: 30, l: 38, xl: 48 };
const SUTRA_VIEW_KEY = 'chant_sutra_view'; // 注音開關、字體大小（這台裝置記住，三門共用）

let practiceSettings = {}; // mantraId -> { id, mantraId, dailyTarget, updatedAt }
let readerKey = null;      // 目前打開的經咒（ys / xj / zt）
let calMonth = null;       // 統計頁月曆目前顯示的月份 'YYYY-MM'
let calSel = null;         // 統計頁月曆選中的日期
let calForMantra = null;
let practiceOps = Promise.resolve();

// ---------- 小工具 ----------
function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// 所有寫入排隊一個一個做，連點「念完一遍」也不會算錯
function practiceQueue(fn) {
  const p = practiceOps.then(fn);
  practiceOps = p.catch((e) => console.warn(e));
  return p;
}
function shiftDate(key, n) {
  const [y, m, d] = key.split('-').map(Number);
  return todayStr(new Date(y, m - 1, d + n));
}
function prettyDate(key) {
  const [y, m, d] = key.split('-').map(Number);
  return `${y} 年 ${m} 月 ${d} 日`;
}
function timeForDate(dateKey) {
  return dateKey === todayStr() ? Date.now() : new Date(dateKey + 'T12:00:00').getTime();
}
function normName(s) { return String(s || '').replace(/\s+/g, ''); }
function sutraDef(key) { return SUTRA_DEFS.find(d => d.key === key); }

// 經咒對應到哪一個佛號/咒語：先找固定 id，再找使用者自己建過的同名項目，都沒有才用固定 id
function sutraMantraId(key) {
  const d = sutraDef(key);
  if (mantras.find(m => m.id === d.id)) return d.id;
  const hit = mantras.find(m => d.aliases.includes(normName(m.name)));
  return hit ? hit.id : d.id;
}
function sutraKeyOfMantra(mantraId) {
  const d = SUTRA_DEFS.find(x => sutraMantraId(x.key) === mantraId);
  return d ? d.key : null;
}
function sutraName(key) {
  const m = mantras.find(x => x.id === sutraMantraId(key));
  return m ? m.name : sutraDef(key).name;
}
function mantraName(id) {
  const m = mantras.find(x => x.id === id);
  return m ? m.name : '';
}

// ---------- 加入三門經咒（每台裝置只自動加一次；已經有同名的就不重複加）----------
async function ensureSutraMantras() {
  const seeded = localStorage.getItem('chant_sutras_seeded') === '1';
  let added = false;
  if (!seeded) {
    for (const d of SUTRA_DEFS) {
      const id = sutraMantraId(d.key);
      if (mantras.find(m => m.id === id)) continue;
      await createSutraMantra(d);
      added = true;
    }
    localStorage.setItem('chant_sutras_seeded', '1');
  }
  return added;
}
async function createSutraMantra(d) {
  const m = (await DB.get('mantras', d.id)) || { id: d.id, name: d.name, target: 0, color: d.color, createdAt: Date.now() };
  await DB.put('mantras', m);
  if (!mantras.find(x => x.id === m.id)) mantras.push(m);
  // 已登入就上雲端（先比對雲端有沒有同名的，避免新裝置上出現兩個藥師咒）
  if (typeof syncPushSutraMantras === 'function') syncPushSutraMantras();
  return m;
}
// 這個自動加的經咒佛號是不是還沒念過、也沒寫過備註（給 sync.js 判斷能不能拿掉重複的）
async function sutraMantraUnused(id) {
  const [ss, ds] = await Promise.all([DB.getAllByIndex('sessions', 'by_mantra', id), DB.getAllByIndex('chantDays', 'by_mantra', id)]);
  return ss.length === 0 && ds.length === 0;
}
// 打開經咒時，萬一對應的佛號被刪掉了，就重新加回來（舊紀錄還在，會重新接上）
async function ensureSutraMantra(key) {
  const id = sutraMantraId(key);
  if (mantras.find(m => m.id === id)) return id;
  await createSutraMantra(sutraDef(key));
  renderMantraChips();
  renderMantraList();
  return sutraDef(key).id;
}

// ---------- 每日遍數設定 ----------
async function loadPracticeSettings() {
  const all = await DB.getAll('chantSettings');
  practiceSettings = {};
  all.forEach(s => { practiceSettings[s.id] = s; });
}
// 三門經咒預設每天 7 遍；其他佛號沒有每日目標（月曆上「有念」就標記）
function dailyTarget(mantraId) {
  const s = practiceSettings[mantraId];
  if (s && s.dailyTarget > 0) return s.dailyTarget;
  return sutraKeyOfMantra(mantraId) ? SUTRA_DEFAULT_TARGET : 0;
}
async function setDailyTarget(mantraId, v) {
  const rec = { id: mantraId, mantraId, dailyTarget: v, updatedAt: Date.now() };
  await DB.put('chantSettings', rec);
  practiceSettings[mantraId] = rec;
  if (typeof syncPushChantSetting === 'function') syncPushChantSetting(rec);
  const today = todayStr();
  const old = await DB.get('chantDays', `${mantraId}_${today}`);
  if (old || (await dayCount(mantraId, today)) > 0) await refreshDayRecord(mantraId, today, { target: v });
}

// ---------- 讀取 ----------
async function dayCount(mantraId, date) {
  const s = await DB.get('dailySummaries', `${mantraId}_${date}`);
  return s ? s.totalCount : 0;
}
async function practiceData(mantraId) {
  const [summaries, days] = await Promise.all([DB.getAll('dailySummaries'), DB.getAllByIndex('chantDays', 'by_mantra', mantraId)]);
  const counts = {};
  summaries.forEach(s => { if (s.mantraId === mantraId) counts[s.date] = s.totalCount; });
  const recs = {};
  days.forEach(r => { recs[r.date] = r; });
  return { mantraId, counts, recs, target: dailyTarget(mantraId) };
}
function dayTargetOf(data, date) {
  const r = data.recs[date];
  return (r && r.target) || data.target;
}
// 有每日目標：念滿才算完成；沒有每日目標的佛號：那天有念就算
function isDoneOn(data, date) {
  const c = data.counts[date] || 0;
  if (c <= 0) return false;
  const t = dayTargetOf(data, date);
  return t > 0 ? c >= t : true;
}
function streakOf(data) {
  let k = todayStr(), n = 0;
  if (!isDoneOn(data, k)) k = shiftDate(k, -1);
  while (isDoneOn(data, k)) { n++; k = shiftDate(k, -1); }
  return n;
}
function totalOf(data) {
  return Object.values(data.counts).reduce((a, c) => a + c, 0);
}
function milestoneDates(data) {
  const out = {};
  let acc = 0;
  for (const k of Object.keys(data.counts).sort()) {
    const next = acc + data.counts[k];
    for (const m of MILESTONES) if (acc < m && next >= m && !out[m]) out[m] = k;
    acc = next;
  }
  return out;
}

// ---------- 寫入 ----------
// 每天一筆：當天的目標遍數、回向備註、完成時間（念滿每日遍數時自動記錄）
async function refreshDayRecord(mantraId, date, patch) {
  const id = `${mantraId}_${date}`;
  const old = await DB.get('chantDays', id);
  const count = await dayCount(mantraId, date);
  const rec = Object.assign({ id, mantraId, date, target: 0, note: '', doneAt: null }, old || {}, patch || {});
  if (!rec.target) rec.target = dailyTarget(mantraId);
  const done = rec.target > 0 && count > 0 && count >= rec.target;
  rec.doneAt = done ? (rec.doneAt || Date.now()) : null;
  if (old) {
    if (old.target === rec.target && (old.note || '') === (rec.note || '') && (old.doneAt || null) === rec.doneAt) return old;
  } else if (!(rec.target > 0 && count !== 0) && !rec.note) {
    return null;
  }
  rec.updatedAt = Date.now();
  await DB.put('chantDays', rec);
  if (typeof syncPushChantDay === 'function') syncPushChantDay(rec);
  return rec;
}
// 計數頁、手動補登寫入後（db.js commitSession 呼叫）：順便記錄有沒有念滿
function onLocalCountChanged(mantraId, date) {
  if (!dailyTarget(mantraId)) return;
  practiceQueue(() => refreshDayRecord(mantraId, date)).then(() => refreshSutraViews());
}
// 把某天的遍數加減 delta
function addCount(mantraId, date, delta, source) {
  return practiceQueue(async () => {
    if (delta) await commitDelta(mantraId, delta, timeForDate(date), source);
    await refreshDayRecord(mantraId, date);
    return dayCount(mantraId, date);
  });
}
// 把某天的遍數直接改成 value
function setCount(mantraId, date, value) {
  return practiceQueue(async () => {
    const cur = await dayCount(mantraId, date);
    if (value !== cur) await commitDelta(mantraId, value - cur, timeForDate(date), 'adjust');
    await refreshDayRecord(mantraId, date);
    return dayCount(mantraId, date);
  });
}

// ---------- 提示 ----------
let practiceToastTimer = null;
function practiceToast(msg) {
  const t = $('#practiceToast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(practiceToastTimer);
  practiceToastTimer = setTimeout(() => t.classList.remove('on'), 2400);
}

// ---------- 法本頁：經咒清單 ----------
async function renderSutraList() {
  const list = $('#sutraList');
  if (!list) return;
  const today = todayStr();
  const rows = await Promise.all(SUTRA_DEFS.map(async d => {
    const mid = sutraMantraId(d.key);
    const c = await dayCount(mid, today);
    const t = dailyTarget(mid);
    const m = mantras.find(x => x.id === mid);
    return { d, c, t, color: m ? m.color : d.color, done: c > 0 && c >= t };
  }));
  list.innerHTML = rows.map(({ d, c, t, color, done }) => `
    <div class="mantra-item sutra-item${done ? ' done' : ''}" data-key="${d.key}" role="button" tabindex="0">
      <div class="sutra-item-icon" style="--c:${escHtml(color)}">${d.mark}</div>
      <div class="text-item-info">
        <div class="text-item-name">${escHtml(sutraName(d.key))}</div>
        <div class="text-item-sub">今日 ${c}／${t} 遍${done ? '・圓滿' : ''}</div>
      </div>
      ${ICON_CHEVRON}
    </div>
  `).join('');
}

// ---------- 經文 ----------
function zhuyinHtml(z) {
  if (!z) return '';
  let q = '', s = z, tone = '';
  if (s[0] === '˙') { q = '<i class="q">˙</i>'; s = s.slice(1); }
  if (/[ˊˇˋ]$/.test(s)) { tone = s.slice(-1); s = s.slice(0, -1); }
  const chars = [...s];
  return '<span class="zy" aria-hidden="true">' + q + chars.map((c, i) => '<i>' + c + (i === chars.length - 1 && tone ? '<b>' + tone + '</b>' : '') + '</i>').join('') + '</span>';
}
const sutraHtmlCache = {};
function sutraTextHtml(key) {
  if (sutraHtmlCache[key]) return sutraHtmlCache[key];
  const data = SUTRA_TEXTS[key];
  return sutraHtmlCache[key] = data.sections.map(s =>
    '<details class="sutra-sec" open><summary>' + escHtml(s.title) + (s.sub ? '<span class="sb">' + escHtml(s.sub) + '</span>' : '') + '</summary>' +
    s.lines.map(l => l.k === 'n' ? '<p class="note">' + escHtml(l.t) + '</p>' : l.k === 'h' ? '<p class="sh">' + escHtml(l.t) + '</p>' :
      '<p class="l">' + l.u.map(([c, z, pu]) => z
        ? '<span class="u"><span class="h">' + c + '</span>' + zhuyinHtml(z) + (pu ? '<span class="pu">' + pu + '</span>' : '') + '</span>'
        : '<span class="u"><span class="h">' + (c.trim() ? c : '&nbsp;') + '</span></span>').join('') + '</p>'
    ).join('') + '</details>').join('');
}

function sutraView() {
  try { return Object.assign({ fs: 'm', zy: true }, JSON.parse(localStorage.getItem(SUTRA_VIEW_KEY) || '{}')); }
  catch (e) { return { fs: 'm', zy: true }; }
}
function applySutraView() {
  const v = sutraView();
  if (!(v.fs in SUTRA_FS)) v.fs = 'm';
  const r = $('#sutraReader');
  r.style.setProperty('--sfs', SUTRA_FS[v.fs] + 'px');
  r.classList.toggle('nozy', !v.zy);
  $('#sutraZy').setAttribute('aria-pressed', v.zy ? 'true' : 'false');
  $('#sutraZy').textContent = v.zy ? '注音 開' : '注音 關';
  $$('#sutraFs button').forEach(b => b.setAttribute('aria-pressed', b.dataset.fs === v.fs ? 'true' : 'false'));
}
function saveSutraView(patch) {
  const v = Object.assign(sutraView(), patch);
  try { localStorage.setItem(SUTRA_VIEW_KEY, JSON.stringify(v)); } catch (e) {}
  applySutraView();
}

// ---------- 經咒閱讀＋計數 ----------
async function openSutraReader(key) {
  // 計數頁若還有沒結束的這一段，先把已念的存起來，兩邊的今日遍數才會一致
  if (typeof session !== 'undefined' && session && typeof saveSessionProgress === 'function') await saveSessionProgress(session);
  await ensureSutraMantra(key);
  readerKey = key;
  const reader = $('#sutraReader');
  const m = mantras.find(x => x.id === sutraMantraId(key));
  reader.style.setProperty('--acc', m ? m.color : sutraDef(key).color);
  $('#sutraTitle').textContent = sutraName(key);
  $('#sutraText').innerHTML = sutraTextHtml(key);
  $('#sutraText').setAttribute('aria-label', sutraName(key) + '經文');
  $('#sutraManual').value = '';
  toggleSutraMore(false);
  applySutraView();
  keepAwake();
  reader.classList.remove('hidden');
  document.body.classList.add('reader-open');
  $('#sutraScroll').scrollTop = 0;
  await renderReader(true);
}
// 每日遍數、改今天遍數、歸零平常收起來，經文才不會被擠到下面
function toggleSutraMore(open) {
  $('#sutraMorePanel').classList.toggle('hidden', !open);
  $('#sutraMore').setAttribute('aria-expanded', open ? 'true' : 'false');
  $('#sutraMore').textContent = open ? '收起' : '更多';
}
function closeSutraReader() {
  readerKey = null;
  $('#sutraReader').classList.add('hidden');
  document.body.classList.remove('reader-open');
  renderSutraList();
  renderStats();
}

async function renderReader(fillNote) {
  if (!readerKey) return;
  const mid = sutraMantraId(readerKey);
  const today = todayStr();
  const data = await practiceData(mid);
  const c = data.counts[today] || 0;
  const t = data.target;
  const done = isDoneOn(data, today);
  const note = (data.recs[today] && data.recs[today].note) || '';
  $('#sutraCount').textContent = c;
  $('#sutraOf').textContent = '／' + t + ' 遍';
  const st = $('#sutraStatus');
  st.textContent = done ? '今日已圓滿，已記錄完成' : c > 0 ? `還差 ${t - c} 遍` : '今天還沒開始';
  st.classList.toggle('ok', done);
  $('#sutraStreak').textContent = `連續 ${streakOf(data)} 天・累計 ${totalOf(data).toLocaleString()} 遍`;
  $('#sutraUndo').disabled = c <= 0;
  $('#sutraReset').disabled = c <= 0;
  $('#sutraPlus2Sub').textContent = `目前 ${c}／${t} 遍`;
  if (document.activeElement !== $('#sutraTarget')) $('#sutraTarget').value = t;
  $('#sutraSaved').textContent = note ? '今日回向：' + note : '';
  $('#sutraDelNote').disabled = !note;
  $('#sutraSaveNote').textContent = note ? '修改' : '儲存';
  if (fillNote || document.activeElement !== $('#sutraNote')) $('#sutraNote').value = note;
}

async function readerPlus() {
  const key = readerKey, mid = sutraMantraId(key), today = todayStr();
  const before = isDoneOn(await practiceData(mid), today);
  const c = await addCount(mid, today, 1, 'sutra');
  vibrate(30);
  await renderReader();
  const t = dailyTarget(mid);
  if (!before && c >= t) practiceToast(`${sutraName(key)}今日 ${t} 遍圓滿，已記錄`);
  else practiceToast(`第 ${c} 遍`);
}

function bindSutra() {
  $('#sutraList').addEventListener('click', (e) => {
    const item = e.target.closest('.sutra-item');
    if (item) openSutraReader(item.dataset.key);
  });
  $('#sutraList').addEventListener('keydown', (e) => {
    const item = e.target.closest('.sutra-item');
    if (item && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openSutraReader(item.dataset.key); }
  });
  $('#sutraClose').addEventListener('click', closeSutraReader);
  $('#sutraScroll').addEventListener('scroll', keepAwake, { passive: true });
  $('#sutraZy').addEventListener('click', () => saveSutraView({ zy: !sutraView().zy }));
  $('#sutraFs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-fs]');
    if (b) saveSutraView({ fs: b.dataset.fs });
  });

  $('#sutraReader').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || !readerKey) return;
    const key = readerKey, mid = sutraMantraId(key), today = todayStr();
    switch (b.id) {
      case 'sutraPlus1':
      case 'sutraPlus2':
        await readerPlus();
        break;
      case 'sutraMore':
        toggleSutraMore($('#sutraMorePanel').classList.contains('hidden'));
        break;
      case 'sutraUndo': {
        const c = await dayCount(mid, today);
        if (c <= 0) return;
        const n = await addCount(mid, today, -1, 'adjust');
        await renderReader();
        practiceToast(`已退一遍，目前 ${n} 遍`);
        break;
      }
      case 'sutraReset': {
        const c = await dayCount(mid, today);
        if (c <= 0) return;
        if (!confirm(`把今天的${sutraName(key)}遍數歸零嗎？回向備註會留著。`)) return;
        await setCount(mid, today, 0);
        await renderReader();
        practiceToast('今天的遍數已歸零');
        break;
      }
      case 'sutraSetManual': {
        const el = $('#sutraManual');
        const v = Math.round(Number(el.value));
        if (el.value === '' || !(v >= 0 && v <= 9999)) { el.focus(); practiceToast('請輸入 0 到 9999 的遍數'); return; }
        const before = isDoneOn(await practiceData(mid), today);
        await setCount(mid, today, v);
        el.value = '';
        await renderReader();
        const t = dailyTarget(mid);
        practiceToast(!before && v >= t && v > 0 ? `${sutraName(key)}今日 ${t} 遍圓滿，已記錄` : `今天的${sutraName(key)}改為 ${v} 遍`);
        break;
      }
      case 'sutraToTop':
        $('#sutraTextTop').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
        break;
      case 'sutraSaveNote': {
        const v = $('#sutraNote').value.trim();
        if (!v) { $('#sutraNote').focus(); return; }
        await practiceQueue(() => refreshDayRecord(mid, today, { note: v }));
        $('#sutraNote').blur();
        await renderReader(true);
        practiceToast('回向備註已儲存');
        break;
      }
      case 'sutraDelNote':
        if (!confirm('刪除今天的回向備註嗎？')) return;
        await practiceQueue(() => refreshDayRecord(mid, today, { note: '' }));
        await renderReader(true);
        practiceToast('已刪除');
        break;
    }
  });

  $('#sutraTarget').addEventListener('change', async (e) => {
    if (!readerKey) return;
    const mid = sutraMantraId(readerKey);
    const v = Math.round(Number(e.target.value));
    if (!(v >= 1 && v <= 9999)) { e.target.value = dailyTarget(mid); return; }
    await practiceQueue(() => setDailyTarget(mid, v));
    await renderReader();
    practiceToast(`${sutraName(readerKey)}每日遍數改為 ${v} 遍`);
  });
  $('#sutraReader').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (e.target.id === 'sutraNote') { e.preventDefault(); $('#sutraSaveNote').click(); }
    else if (e.target.id === 'sutraTarget') e.target.blur();
    else if (e.target.id === 'sutraManual') { e.preventDefault(); $('#sutraSetManual').click(); }
  });

  // 統計頁的月曆
  $('#practiceCal').addEventListener('click', onCalendarClick);
  $('#practiceCal').addEventListener('keydown', (e) => {
    if (e.target.id === 'calSetN' && e.key === 'Enter') { e.preventDefault(); $('#calSetBtn').click(); }
  });

  // 過了午夜、或切回 App 時刷新今天
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshSutraViews();
  });
}

// ---------- 統計頁：月曆＋累計＋里程碑（跟著統計頁上方選的佛號/咒語）----------
async function renderPractice() {
  const cal = $('#practiceCal');
  if (!cal) return;
  const mid = statsMantraId; // 統計頁正在看的佛號（跟計數頁選的分開）
  if (!mid) return;
  const today = todayStr();
  if (calForMantra !== mid) { calForMantra = mid; calSel = today; }
  if (!calMonth) calMonth = today.slice(0, 7);
  if (!calSel) calSel = today;
  const data = await practiceData(mid);
  if (statsMantraId !== mid) return; // 中途又切換了
  const m = mantras.find(x => x.id === mid);
  const color = m ? m.color : 'var(--gold)';
  const hasTarget = data.target > 0;

  const [y, mo] = calMonth.split('-').map(Number);
  const first = new Date(y, mo - 1, 1).getDay();
  const dim = new Date(y, mo, 0).getDate();
  let grid = '日一二三四五六'.split('').map(w => `<div class="cal-wd">${w}</div>`).join('');
  for (let i = 0; i < first; i++) grid += '<div></div>';
  for (let d = 1; d <= dim; d++) {
    const k = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const c = data.counts[k] || 0;
    const done = isDoneOn(data, k);
    const note = data.recs[k] && data.recs[k].note;
    const cls = ['cal-day', k === today ? 'today' : '', k === calSel ? 'sel' : '', k > today ? 'future' : ''].filter(Boolean).join(' ');
    const label = `${k}：${done ? (hasTarget ? '完成' : c + ' 遍') : c ? c + ' 遍' : '沒有紀錄'}${note ? '，有回向備註' : ''}`;
    grid += `<button class="${cls}" data-k="${k}" aria-label="${label}">${d}<i class="cal-mark ${done ? 'f' : c ? 'p' : 'n'}"></i>${note ? '<i class="cal-note"></i>' : ''}</button>`;
  }

  cal.style.setProperty('--c', color);
  cal.innerHTML = `
    <div class="cal-head">
      <button class="cal-nav" data-nav="-1" aria-label="上個月">‹</button>
      <b>${y} 年 ${mo} 月</b>
      <button class="cal-nav" data-nav="1" aria-label="下個月"${calMonth >= today.slice(0, 7) ? ' disabled' : ''}>›</button>
    </div>
    <div class="cal-grid">${grid}</div>
    <div class="cal-legend">
      <span><i class="cal-mark f"></i>${hasTarget ? `念滿每日 ${data.target} 遍` : '有念'}</span>
      ${hasTarget ? '<span><i class="cal-mark p"></i>有念未滿</span>' : ''}
      <span><i class="cal-note"></i>有回向備註</span>
    </div>
    <div class="cal-detail">${calDetailHtml(data, today)}</div>
  `;

  const total = totalOf(data);
  const md = milestoneDates(data);
  const doneDays = Object.keys(data.counts).filter(k => isDoneOn(data, k)).length;
  $('#practiceMilestones').innerHTML = `
    <div class="pm-days">連續 <b>${streakOf(data)}</b> 天<span>・</span>${hasTarget ? '圓滿' : '有念'} <b>${doneDays}</b> 天</div>
    <div class="pm-list">
      ${MILESTONES.map(ms => {
        const ok = total >= ms;
        const pct = Math.max(0, Math.min(100, total / ms * 100));
        return `<div class="pm-row${ok ? ' done' : ''}"><div class="pm-head"><b>里程碑 ${ms.toLocaleString()} 遍</b><span>${ok ? '已達成' + (md[ms] ? '・' + md[ms].replace(/-/g, '/') : '') : '還差 ' + (ms - total).toLocaleString() + ' 遍'}</span></div><div class="pm-bar"><i style="width:${pct.toFixed(1)}%"></i></div></div>`;
      }).join('')}
    </div>
  `;
}

function calDetailHtml(data, today) {
  const k = calSel;
  const c = data.counts[k] || 0;
  const t = dayTargetOf(data, k);
  const rec = data.recs[k];
  const name = escHtml(mantraName(data.mantraId));
  let line;
  if (!c) line = '沒有紀錄';
  else if (t > 0) line = `${c.toLocaleString()}／${t} 遍${isDoneOn(data, k) ? '　圓滿' : ''}`;
  else line = `${c.toLocaleString()} 遍`;
  let h = `<div class="cd-date">${prettyDate(k)}${k === today ? '（今天）' : ''}</div>
    <div class="cd-row"><b>${name}</b><span>${line}</span></div>`;
  if (rec && rec.note) h += `<div class="cd-note">回向：${escHtml(rec.note)}</div>`;
  if (k <= today) {
    h += `<div class="cd-set"><label for="calSetN">${k === today ? '把今天' : '補填這天'}的遍數改成</label>
      <input id="calSetN" type="number" inputmode="numeric" min="0" max="999999" value="${c}">
      <span>遍</span><button class="btn btn-secondary" id="calSetBtn">儲存</button></div>`;
  } else {
    h += '<p class="cd-future">未來的日期還不能填</p>';
  }
  return h;
}

async function onCalendarClick(e) {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.nav) {
    const [y, m] = calMonth.split('-').map(Number);
    const d = new Date(y, m - 1 + Number(b.dataset.nav), 1);
    calMonth = todayStr(d).slice(0, 7);
    renderPractice();
  } else if (b.dataset.k) {
    calSel = b.dataset.k;
    renderPractice();
  } else if (b.id === 'calSetBtn') {
    const mid = statsMantraId, k = calSel, today = todayStr();
    const el = $('#calSetN');
    const v = Math.round(Number(el.value));
    if (k > today) return;
    if (el.value === '' || !(v >= 0 && v <= 999999)) { el.focus(); practiceToast('請輸入 0 以上的遍數'); return; }
    const cur = await dayCount(mid, k);
    if (v === cur) { practiceToast('遍數沒有變'); return; }
    if (v < cur && !confirm(`${prettyDate(k)}的${mantraName(mid)}會從 ${cur.toLocaleString()} 遍改成 ${v.toLocaleString()} 遍，確定嗎？`)) return;
    await setCount(mid, k, v);
    renderStats();
    renderSutraList();
    practiceToast(`${prettyDate(k)}的${mantraName(mid)}記為 ${v.toLocaleString()} 遍`);
  }
}

// ---------- 其他裝置同步下來、或過了午夜時刷新 ----------
function refreshSutraViews() {
  renderSutraList();
  if (readerKey) renderReader();
  renderStats(); // 計數頁上方數字、今日總覽、月曆一起更新
}
async function onPracticeChangedExternally(name) {
  if (name === 'chantSettings') await loadPracticeSettings();
  refreshSutraViews();
}
