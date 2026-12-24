// Firebase 同步：帳號密碼登入 + Firestore 即時同步（mantras / sessions）
// v16 起也同步 chantDays（每日目標、回向備註、完成紀錄）和 chantSettings（每日遍數），一樣放在 users/{uid}/ 底下
// 法本 PDF、佛號法照是靜態庫（js/text-library.js），不經過這裡

firebase.initializeApp(firebaseConfig);
const fbAuth = firebase.auth();
const fbStore = firebase.firestore();
fbStore.enablePersistence({ synchronizeTabs: true }).catch(() => {});

let currentUid = null;
let unsubMantras = null;
let unsubSessions = null;
let unsubChantDays = null;
let unsubChantSettings = null;

function $sync(sel) { return document.querySelector(sel); }

function userCollectionPath(sub) {
  return `users/${currentUid}/${sub}`;
}

// ---------- 登入 / 註冊 UI ----------
function bindAuthUI() {
  $sync('#btnAuthOpen').addEventListener('click', () => {
    if (currentUid) {
      if (confirm('確定要登出嗎？')) fbAuth.signOut();
      return;
    }
    $sync('#authError').textContent = '';
    $sync('#authEmail').value = '';
    $sync('#authPassword').value = '';
    $sync('#authModal').classList.remove('hidden');
  });

  $sync('#authCancel').addEventListener('click', () => $sync('#authModal').classList.add('hidden'));

  $sync('#authSignIn').addEventListener('click', async () => {
    const email = $sync('#authEmail').value.trim();
    const password = $sync('#authPassword').value;
    try {
      await fbAuth.signInWithEmailAndPassword(email, password);
      $sync('#authModal').classList.add('hidden');
    } catch (e) {
      $sync('#authError').textContent = describeAuthError(e);
    }
  });

  $sync('#authSignUp').addEventListener('click', async () => {
    const email = $sync('#authEmail').value.trim();
    const password = $sync('#authPassword').value;
    try {
      await fbAuth.createUserWithEmailAndPassword(email, password);
      $sync('#authModal').classList.add('hidden');
    } catch (e) {
      $sync('#authError').textContent = describeAuthError(e);
    }
  });
}

function describeAuthError(e) {
  const map = {
    'auth/invalid-email': 'Email 格式不對',
    'auth/weak-password': '密碼至少要 6 碼',
    'auth/email-already-in-use': '這個帳號已經註冊過了，改用「登入」',
    'auth/wrong-password': '密碼錯誤',
    'auth/user-not-found': '帳號不存在，改用「註冊新帳號」',
    'auth/invalid-credential': '帳號或密碼錯誤'
  };
  return map[e.code] || ('發生錯誤：' + e.message);
}

fbAuth.onAuthStateChanged(async (user) => {
  document.body.classList.toggle('signed-in', !!user); // 右上角登入狀態的小圓點靠這個 class 變色
  if (user) {
    currentUid = user.uid;
    $sync('#authLabel').textContent = '已登入：' + user.email;
    $sync('#btnAuthOpen').textContent = '登出';
    await backfillLocalDataToCloud();
    await pushSutraMantrasOnce();
    startSync();
  } else {
    currentUid = null;
    $sync('#authLabel').textContent = '未登入';
    $sync('#btnAuthOpen').textContent = '登入';
    stopSync();
  }
});

// ---------- 補送：把這台裝置在「登入同步之前」就已經存在的本機資料推上雲端 ----------
// 只做一次（每台裝置/每個瀏覽器一次即可，之後的新資料都會透過 syncPush* 即時推送，不需要再補）
async function backfillLocalDataToCloud() {
  const flagKey = 'chant_backfilled_' + currentUid;
  if (localStorage.getItem(flagKey)) return;

  // v17：新裝置第一次開啟會自動建一個「南無阿彌陀佛」。登入時如果雲端已經有同名的佛號、
  // 而這台的那個一遍都還沒念過，就直接用雲端的，不再推上去變成兩個
  let cloudNames;
  try {
    const cloud = await fbStore.collection(userCollectionPath('mantras')).get({ source: 'server' });
    cloudNames = {};
    cloud.forEach(d => { cloudNames[String(d.data().name || '').replace(/\s+/g, '')] = d.id; });
  } catch (e) {
    return; // 連不上雲端：先不補送，下次登入或打開再做
  }
  const localSessions = await DB.getAll('sessions');
  let removedDup = false;
  for (const m of await DB.getAll('mantras')) {
    const twinId = cloudNames[String(m.name || '').replace(/\s+/g, '')];
    if (twinId && twinId !== m.id && !String(m.id).startsWith('sutra-') && !localSessions.some(s => s.mantraId === m.id)) {
      await DB.delete('mantras', m.id);
      removedDup = true;
    }
  }
  if (removedDup && typeof onMantrasChangedExternally === 'function') onMantrasChangedExternally();

  // v16 自動加的三門經咒（id 以 sutra- 開頭）不在這裡推，交給 pushSutraMantrasOnce 先比對雲端再推，避免新裝置上重複
  const mantras = (await DB.getAll('mantras')).filter(m => !String(m.id).startsWith('sutra-'));
  await Promise.all(mantras.map((m) => {
    return fbStore.doc(userCollectionPath('mantras') + '/' + m.id).set(mantraCloudDoc(m)).catch(() => {});
  }));

  const sessions = await DB.getAll('sessions');
  await Promise.all(sessions.map((s) =>
    fbStore.doc(userCollectionPath('sessions') + '/' + s.id).set(s).catch(() => {})
  ));

  localStorage.setItem(flagKey, '1');
}

// ---------- v16：三門經咒的佛號第一次上雲端 ----------
// 這三個是在各裝置自動建立的（固定 id：sutra-yaoshi / sutra-xinjing / sutra-zhunti，各裝置同一個 id，不會重複），
// 每個帳號、每台裝置做一次：先讀雲端的佛號清單，
//   雲端已經有同一個 id → 不動（不會蓋掉別台裝置改過的名稱或顏色）
//   雲端已經有同名的（例如自己建過「藥師咒」）、而這台自動加的還沒念過 → 把這台自動加的拿掉，改用雲端那個
//   其他情況 → 推上去
async function pushSutraMantrasOnce() {
  const flagKey = 'chant_sutras_pushed_' + currentUid;
  if (localStorage.getItem(flagKey)) return;
  if (await syncPushSutraMantras()) localStorage.setItem(flagKey, '1');
}

// 也給 js/sutra.js 在「自動加經咒佛號」當下呼叫（已登入時），一樣先比對雲端再推
async function syncPushSutraMantras() {
  if (!currentUid) return false;
  try {
    const cloud = await fbStore.collection(userCollectionPath('mantras')).get({ source: 'server' });
    const cloudById = {};
    cloud.forEach(d => { cloudById[d.id] = d.data(); });
    const all = await DB.getAll('mantras');
    let removed = false;
    for (const m of all.filter(x => String(x.id).startsWith('sutra-'))) {
      if (cloudById[m.id]) continue;
      const def = typeof SUTRA_DEFS !== 'undefined' ? SUTRA_DEFS.find(d => d.id === m.id) : null;
      const twin = def && Object.keys(cloudById).some(id => def.aliases.includes(String(cloudById[id].name || '').replace(/\s+/g, '')));
      if (twin && typeof sutraMantraUnused === 'function' && await sutraMantraUnused(m.id)) {
        await DB.delete('mantras', m.id);
        removed = true;
        continue;
      }
      await fbStore.doc(userCollectionPath('mantras') + '/' + m.id).set(mantraCloudDoc(m));
    }
    if (removed && typeof onMantrasChangedExternally === 'function') onMantrasChangedExternally();
    return true;
  } catch (e) {
    return false; // 離線或暫時連不上：下次登入/打開再試
  }
}

// ---------- 即時同步 ----------
function startSync() {
  unsubMantras = fbStore.collection(userCollectionPath('mantras')).onSnapshot(async (snap) => {
    for (const change of snap.docChanges()) {
      const id = change.doc.id;
      if (change.type === 'removed') {
        await DB.delete('mantras', id);
      } else {
        const data = change.doc.data();
        const existing = await DB.get('mantras', id);
        await DB.put('mantras', Object.assign({}, existing, data, { id }));
      }
    }
    if (typeof onMantrasChangedExternally === 'function') onMantrasChangedExternally();
  }, (err) => console.warn('佛號同步監聽中斷：', err.code));

  unsubSessions = fbStore.collection(userCollectionPath('sessions')).onSnapshot(async (snap) => {
    let changed = false;
    for (const change of snap.docChanges()) {
      if (change.type === 'removed') continue;
      const id = change.doc.id;
      const existing = await DB.get('sessions', id);
      if (existing) continue; // 已經有了（很可能是本機自己剛推上去、又監聽回來的那筆）
      const data = change.doc.data();
      await DB.put('sessions', Object.assign({ id }, data));
      await recomputeDailySummary(data.mantraId, todayStr(new Date(data.startTime)));
      changed = true;
    }
    if (changed && typeof onStatsChangedExternally === 'function') onStatsChangedExternally();
  }, (err) => console.warn('念佛紀錄同步監聽中斷：', err.code));

  unsubChantDays = watchPracticeCollection('chantDays');
  unsubChantSettings = watchPracticeCollection('chantSettings');
}

// chantDays / chantSettings：每筆都有 updatedAt，以「最後修改的那一次」為準。
// 第一次從伺服器拿到完整清單時，把這台裝置上「雲端沒有或比雲端新」的資料補推上去
// （包含沒登入時念的、或在新版之前就有的）
function watchPracticeCollection(name) {
  let reconciled = false;
  return fbStore.collection(userCollectionPath(name)).onSnapshot({ includeMetadataChanges: true }, async (snap) => {
    let changed = false;
    for (const change of snap.docChanges()) {
      if (change.type === 'removed') continue; // 這兩張表不刪資料（備註清空是存成空字串）
      const id = change.doc.id;
      const data = change.doc.data();
      const local = await DB.get(name, id);
      if (!local || (Number(data.updatedAt) || 0) > (Number(local.updatedAt) || 0)) {
        await DB.put(name, Object.assign({}, data, { id }));
        changed = true;
      }
    }
    if (!reconciled && !snap.metadata.fromCache) {
      reconciled = true;
      const remote = {};
      snap.docs.forEach(d => { remote[d.id] = d.data(); });
      const locals = await DB.getAll(name);
      for (const r of locals) {
        const rr = remote[r.id];
        if (!rr || (Number(r.updatedAt) || 0) > (Number(rr.updatedAt) || 0)) pushPracticeDoc(name, r);
      }
    }
    if (changed && typeof onPracticeChangedExternally === 'function') onPracticeChangedExternally(name);
  }, (err) => console.warn('經咒紀錄同步監聽中斷：', err.code));
}

function stopSync() {
  if (unsubMantras) { unsubMantras(); unsubMantras = null; }
  if (unsubSessions) { unsubSessions(); unsubSessions = null; }
  if (unsubChantDays) { unsubChantDays(); unsubChantDays = null; }
  if (unsubChantSettings) { unsubChantSettings(); unsubChantSettings = null; }
}

// ---------- 推上雲端（給 db.js / app.js 呼叫）----------
// 故意不同步 image（Blob 存不進 Firestore，且法照正在改走靜態庫）；order 是 v18 的自訂順序，沒排過就不帶
function mantraCloudDoc(m) {
  const doc = { name: m.name, target: m.target, color: m.color, createdAt: m.createdAt };
  if (typeof m.order === 'number') doc.order = m.order;
  return doc;
}
function syncPushMantra(m) {
  if (!currentUid) return;
  fbStore.doc(userCollectionPath('mantras') + '/' + m.id).set(mantraCloudDoc(m)).catch(() => {});
}

function syncDeleteMantra(id) {
  if (!currentUid) return;
  fbStore.doc(userCollectionPath('mantras') + '/' + id).delete().catch(() => {});
}

function syncPushSession(session) {
  if (!currentUid) return;
  fbStore.doc(userCollectionPath('sessions') + '/' + session.id).set(session).catch(() => {});
}

// v16：每日目標／回向備註／完成紀錄，和每日遍數設定
function pushPracticeDoc(name, obj) {
  if (!currentUid) return;
  const data = JSON.parse(JSON.stringify(obj)); // 去掉 undefined，Firestore 不收
  fbStore.doc(userCollectionPath(name) + '/' + obj.id).set(data).catch(() => {});
}
function syncPushChantDay(rec) { pushPracticeDoc('chantDays', rec); }
function syncPushChantSetting(s) { pushPracticeDoc('chantSettings', s); }

bindAuthUI();
