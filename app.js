/*
  ことば帳 本体
  - 単語データは decks/*.js にあります(このファイルには入っていません)
  - 学習の記録はブラウザ(localStorage)に保存されます
*/
window.KOTOBA_START = () => {
  'use strict';
  if (window.__kotobaAppRunning) return;   // 二重に動かない
  window.__kotobaAppRunning = true;
  const PROFILE = window.KOTOBA_PROFILE || 'ゲスト';
  const profileHex = Array.from(new TextEncoder().encode(PROFILE)).map(b => b.toString(16).padStart(2, '0')).join('');

  // ───────── デッキ(単語データ)の準備 ─────────
  const DECKS = (window.KOTOBA_DECKS || []).map(d => ({
    ...d,
    items: d.cards.map((c, i) => ({
      id: i + 1,
      word: c[0] || '',
      reading: c[1] || '',
      meaning: c[2] || '',
      example: c[3] || '',
      exampleNote: c[4] || '',
      label: c[5] || ''          // 番号の代わりに出す名前(例: 「+α 12」)
    }))
  }));
  const app = document.getElementById('app');
  if (!DECKS.length) {
    app.innerHTML = '<p style="padding:2rem">単語データが見つかりません。decks フォルダを確認してください。</p>';
    return;
  }

  // ───────── 保存データ ─────────
  const LEGACY_KEY = 'kotobacho_v1';                 // 名前を分ける前の記録
  const KEY = 'kotobacho_v1:' + profileHex;          // この名前の記録
  const MAX_BACKUPS = 10;
  const MAX_LOG = 200;
  const KEEP_DAYS = 120;

  const pad = n => String(n).padStart(2, '0');
  const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const fmtTime = ts => {
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const clone = o => JSON.parse(JSON.stringify(o));

  let db;
  try {
    let raw = localStorage.getItem(KEY);
    // 名前を分ける前に使っていた記録は、最初に入った名前に引き継ぐ
    if (!raw && localStorage.getItem(LEGACY_KEY)) { raw = localStorage.getItem(LEGACY_KEY); localStorage.removeItem(LEGACY_KEY); }
    db = JSON.parse(raw) || {};
  } catch (e) { db = {}; }
  db.decks = db.decks || {};
  db.backups = db.backups || [];
  db.log = db.log || [];
  db.settings = Object.assign({ rateEn: 0.9, rateJa: 1.2, dir: 'front', ranges: {} }, db.settings || {});
  // 前の版の「1つの速さ」「カードを出したら読み上げ」から移行
  if (db.settings.rate !== undefined) { db.settings.rateEn = db.settings.rate; delete db.settings.rate; }
  delete db.settings.speakOnShow;

  function save() {
    stampChanges();
    try { localStorage.setItem(KEY, JSON.stringify(db)); }
    catch (e) { toast('保存に失敗しました(ブラウザの容量がいっぱいかもしれません)'); }
    cloudSchedule();
  }
  const emptyDeckData = () => ({ stars: [], learned: [], days: {}, miss: {}, ok: {} });
  function dataOf(deckId) {
    let d = db.decks[deckId];
    if (!d || !d.miss || !d.ok || !d.days || !d.stars || !d.learned) d = db.decks[deckId] = Object.assign(emptyDeckData(), d || {});
    return d;
  }
  function dayOf(deckId, key = dayKey()) {
    const days = dataOf(deckId).days;
    days[key] = Object.assign({ seen: [], learned: 0, ok: 0, miss: 0 }, days[key] || {});
    return days[key];
  }
  function pruneDays(deckId) {
    const days = dataOf(deckId).days;
    const limit = new Date(); limit.setDate(limit.getDate() - KEEP_DAYS);
    const limitKey = dayKey(limit);
    Object.keys(days).forEach(k => { if (k < limitKey) delete days[k]; });
  }

  // ───────── クラウド保存(Claude のアカウントごと) ─────────
  // 記録は「data/users/<その人のid>/」に保存され、本人にしか見えません。
  // 通信できないときも、この端末(localStorage)の記録でそのまま使えます。
  //  文書: meta(設定・操作の記録) / deck-<id>(単語帳ごとの記録) / backup-<id>(保存された状態)
  const CP = 'p' + profileHex.slice(0, 120) + '__';   // アカウントの中で名前ごとに分ける
  const cloud = { store: null, uid: null, status: 'local', lastSent: {}, writing: false, timer: null, pulledOnce: false };
  const prevBody = {};   // 変更があった文書にだけ updatedAt を付けるため

  function docBodies() {
    const out = { meta: { activeDeck: db.activeDeck || null, settings: db.settings, log: db.log, updatedAt: db.metaUpdatedAt || 0 } };
    Object.keys(db.decks).forEach(id => { const { base, ...rest } = db.decks[id]; out['deck-' + id] = rest; });
    db.backups.forEach(b => { out['backup-' + b.id] = b; });
    return out;
  }
  const bodyKey = o => JSON.stringify(Object.assign({}, o, { updatedAt: 0, base: 0 }));

  // 2つの記録を合わせる(両方の端末で別々に学習したとき用)
  function mergeDeck(a, b) {
    const u = (x, y) => [...new Set([...(x || []), ...(y || [])])];
    const pick = (x, y) => {
      const out = Object.assign({}, x || {});
      Object.keys(y || {}).forEach(id => {
        const p = out[id], q = y[id];
        if (!p) out[id] = q;
        else out[id] = Object.assign({}, (q.last || 0) > (p.last || 0) ? q : p, { count: Math.max(p.count || 0, q.count || 0) });
      });
      return out;
    };
    const days = Object.assign({}, a.days || {});
    Object.keys(b.days || {}).forEach(k => {
      const p = days[k], q = b.days[k];
      days[k] = !p ? q : {
        seen: u(p.seen, q.seen),
        learned: Math.max(p.learned || 0, q.learned || 0),
        ok: Math.max(p.ok || 0, q.ok || 0),
        miss: Math.max(p.miss || 0, q.miss || 0)
      };
      if (p && (p.res || q.res)) {
        const res = Object.assign({}, p.res || {}, q.res || {});
        const vals = Object.values(res);
        Object.assign(days[k], { res, ok: vals.filter(v => v === 'ok').length, miss: vals.filter(v => v === 'miss').length });
      }
    });
    return { stars: u(a.stars, b.stars), learned: u(a.learned, b.learned), miss: pick(a.miss, b.miss), ok: pick(a.ok, b.ok), days, updatedAt: Date.now() };
  }
  const hasData = d => d && (d.stars.length || d.learned.length || Object.keys(d.miss || {}).length || Object.keys(d.days || {}).length);
  function stampChanges(init) {
    const now = Date.now();
    Object.keys(db.decks).forEach(id => {
      const k = bodyKey(db.decks[id]);
      if (!init && prevBody['deck-' + id] !== undefined && prevBody['deck-' + id] !== k) db.decks[id].updatedAt = now;
      if (!init && prevBody['deck-' + id] === undefined && !db.decks[id].updatedAt) db.decks[id].updatedAt = now;
      prevBody['deck-' + id] = k;
    });
    const mk = JSON.stringify([db.activeDeck, db.settings, db.log]);
    if (!init && prevBody.meta !== undefined && prevBody.meta !== mk) db.metaUpdatedAt = now;
    prevBody.meta = mk;
  }

  function setCloudStatus(st) {
    cloud.status = st;
    const el = document.querySelector('.sync');
    if (el) { el.dataset.st = st; el.title = SYNC_LABEL[st]; el.querySelector('span').textContent = SYNC_SHORT[st]; }
  }
  const SYNC_SHORT = { local: 'この端末', connecting: '接続中', synced: '保存済み', saving: '保存中', offline: 'オフライン', error: 'この端末' };
  const SYNC_LABEL = {
    local: '記録はこの端末の中だけに保存されています',
    connecting: 'Web上の記録を読み込んでいます',
    synced: 'Web上に保存済み。別の端末でも同じ名前で続きから使えます',
    saving: 'Web上に保存しています',
    offline: '通信できないので、この端末に保存しています。つながったら自動で送ります',
    error: 'Web上に保存できない状態です。記録はこの端末に保存されています'
  };

  function cloudSchedule() {
    if (!cloud.store || !cloud.pulledOnce) return;
    clearTimeout(cloud.timer);
    // 送る前に必ず最新を読み直して合わせる(スマホとPCで同時に使っても消し合わないように)
    cloud.timer = setTimeout(cloudPull, 1200);
  }

  async function cloudFlush() {
    if (!cloud.store || !cloud.pulledOnce || cloud.writing) return;
    const bodies = docBodies();
    const col = cloud.store.collection('data/users/' + cloud.uid);
    const jobs = [];
    Object.keys(bodies).forEach(k => {
      const j = JSON.stringify(bodies[k]);
      if (cloud.lastSent[k] !== j) jobs.push(['set', k, j]);
    });
    Object.keys(cloud.lastSent).forEach(k => { if (!(k in bodies)) jobs.push(['delete', k]); });
    if (!jobs.length) { setCloudStatus('synced'); return; }
    cloud.writing = true;
    setCloudStatus('saving');
    let failed = null;
    for (const [op, k, j] of jobs) {
      try {
        if (op === 'set') {
          const body = JSON.parse(j);
          await col.doc(CP + k).set(body);
          cloud.lastSent[k] = j;
          if (k.startsWith('deck-') && db.decks[k.slice(5)]) db.decks[k.slice(5)].base = body.updatedAt || 0;
          if (k === 'meta') db.metaBase = body.updatedAt || 0;
        }
        else { await col.doc(CP + k).delete(); delete cloud.lastSent[k]; }
      } catch (e) { failed = e; break; }
    }
    cloud.writing = false;
    try { localStorage.setItem(KEY, JSON.stringify(db)); } catch (e) {}
    if (failed) {
      const code = failed && failed.code;
      if (code === 'invalid_argument' || code === 'quota_exceeded') {
        setCloudStatus('error');
        toast('Web上への保存ができませんでした。記録はこの端末に残っています');
      } else {
        setCloudStatus('offline');
        clearTimeout(cloud.timer);
        cloud.timer = setTimeout(cloudFlush, 15000);
      }
      return;
    }
    // 送っている間に変わったものがあれば、もう一度
    const again = docBodies();
    if (Object.keys(again).some(k => cloud.lastSent[k] !== JSON.stringify(again[k]))) cloudSchedule();
    else setCloudStatus('synced');
  }

  // アカウントの記録を読み込み、この端末の記録と合わせる(新しいほうを使う)
  async function cloudPull() {
    if (!cloud.store || cloud.pulling || cloud.writing) return;
    cloud.pulling = true;
    try { await cloudPullInner(); } finally { cloud.pulling = false; }
    if (cloud.pulledOnce) cloudFlush();   // この端末にしかない新しい記録を送る
  }
  async function cloudPullInner() {
    if (!cloud.pulledOnce) setCloudStatus('connecting');
    let snap;
    try {
      snap = await Promise.race([
        cloud.store.collection('data/users/' + cloud.uid).get(),
        new Promise((_, rej) => setTimeout(() => rej({ code: 'timeout' }), 10000))
      ]);
    } catch (e) {
      setCloudStatus('offline');
      setTimeout(cloudPull, 20000);
      return;
    }
    if (snap.metadata && snap.metadata.fromCache) {
      // まだ確かな答えではない:上書きも初回アップロードもしない
      setCloudStatus('offline');
      setTimeout(cloudPull, 15000);
      return;
    }
    const remote = {};
    snap.docs.forEach(d => { if (d.exists && d.id.startsWith(CP)) remote[d.id.slice(CP.length)] = clone(d.data()); });
    if (!Object.keys(remote).length) {
      // 名前を分ける前の版でアカウントに保存した記録があれば引き継ぐ
      snap.docs.forEach(d => { if (d.exists && /^(meta|deck-|backup-)/.test(d.id)) remote[d.id] = clone(d.data()); });
      Object.keys(remote).forEach(k => { cloud.lastSent[k] = '(legacy)'; });
    }
    Object.keys(remote).forEach(k => { cloud.lastSent[k] = JSON.stringify(remote[k]); });
    const sameOwner = db.owner === cloud.uid;
    const unowned = !db.owner;
    let changed = false;

    if (!sameOwner && !unowned) {
      // この端末に別の人の記録が残っている → その人の記録は使わない
      db.decks = {}; db.backups = []; db.log = [];
      db.settings = { rateEn: 0.9, rateJa: 1.2, dir: 'front', ranges: {} };
      changed = true;
    }
    // 単語帳ごとの記録
    //  ・アカウント側だけ変わった → アカウント側を使う
    //  ・この端末だけ変わった → この端末のを使う(あとで送る)
    //  ・両方変わった(別の端末とオフラインで並行して使った等) → 両方を合わせる
    Object.keys(remote).filter(k => k.startsWith('deck-')).forEach(k => {
      const id = k.slice(5);
      const r = remote[k], l = db.decks[id];
      const base = l ? (l.base || 0) : 0;
      const remoteChanged = (r.updatedAt || 0) > base;
      const localChanged = l && (l.base === undefined ? hasData(l) : (l.updatedAt || 0) > base);
      if (!l || (remoteChanged && !localChanged)) { db.decks[id] = Object.assign(r, { base: r.updatedAt || 0 }); changed = true; }
      else if (remoteChanged && localChanged) { db.decks[id] = Object.assign(mergeDeck(dataOf(id), r), { base: r.updatedAt || 0 }); changed = true; }
    });
    // 設定・操作の記録(新しいほう)
    const localMetaChanged = (db.metaUpdatedAt || 0) > (db.metaBase || 0) && db.metaBase !== undefined;
    if (remote.meta && (remote.meta.updatedAt || 0) > (db.metaBase || 0) && !localMetaChanged) {
      if (remote.meta.settings) db.settings = Object.assign(db.settings, remote.meta.settings);
      if (Array.isArray(remote.meta.log)) db.log = remote.meta.log;
      if (remote.meta.activeDeck) db.activeDeck = remote.meta.activeDeck;
      db.metaUpdatedAt = db.metaBase = remote.meta.updatedAt;
      changed = true;
    }
    // 保存された状態は両方を合わせて新しい順に
    const byId = {};
    db.backups.concat(Object.keys(remote).filter(k => k.startsWith('backup-')).map(k => remote[k]))
      .forEach(b => { if (b && b.id) byId[b.id] = b; });
    const merged = Object.values(byId).sort((a, b) => b.at - a.at).slice(0, MAX_BACKUPS);
    if (merged.map(b => b.id).join() !== db.backups.map(b => b.id).join()) { db.backups = merged; changed = true; }

    db.owner = cloud.uid;
    const firstPull = !cloud.pulledOnce;
    // アカウントの記録と合わせたあとで、1周の記録の修復を1回だけ(別の端末の記録も入った状態で)
    const repaired = firstPull && repairLapOnce();
    if (repaired) changed = true;
    cloud.pulledOnce = true;
    stampChanges(true);
    if (repaired) db.metaUpdatedAt = Date.now();   // 直した記録をWebにも送る
    try { localStorage.setItem(KEY, JSON.stringify(db)); } catch (e) {}
    if (changed) {
      if (firstPull) {
        ui.session = {};
        if (DECKS.some(d => d.id === db.activeDeck)) ui.deckId = db.activeDeck;
        restorePlace();
      }
      // 使っている途中なら、今のカードと並び順はそのまま(印や記録だけ新しくする)
      render();
    }
  }

  // Firebase(Firestore)に保存する場合の窓口。Claude の db と同じ形で使えるようにしてある。
  // 文書は kotobacho コレクションに「p<名前>__…」の名前で置き、owner 欄で名前ごとに探す。
  function firestoreStore(cfg) {
    const base = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/(default)/documents`;
    const key = '?key=' + encodeURIComponent(cfg.apiKey);
    const call = async (url, opt) => {
      const res = await fetch(url, opt);
      if (!res.ok) { const e = new Error('firestore ' + res.status); e.code = res.status === 400 ? 'invalid_argument' : 'unavailable'; throw e; }
      return res.status === 204 ? null : res.json();
    };
    return {
      collection: () => ({
        get: async () => {
          const rows = await call(`${base}:runQuery${key}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ structuredQuery: {
              from: [{ collectionId: 'kotobacho' }],
              where: { fieldFilter: { field: { fieldPath: 'owner' }, op: 'EQUAL', value: { stringValue: profileHex } } }
            } })
          });
          const docs = (rows || []).filter(r => r.document).map(r => {
            const id = r.document.name.split('/').pop();
            let body = {};
            try { body = JSON.parse(r.document.fields.body.stringValue); } catch (e) {}
            return { id, exists: true, data: () => body };
          });
          return { metadata: { fromCache: false }, docs };
        },
        doc: id => ({
          set: body => call(`${base}/kotobacho/${encodeURIComponent(id)}${key}`, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fields: {
              owner: { stringValue: profileHex },
              name: { stringValue: PROFILE },
              body: { stringValue: JSON.stringify(body) },
              updatedAt: { integerValue: String(body.updatedAt || Date.now()) }
            } })
          }),
          delete: () => call(`${base}/kotobacho/${encodeURIComponent(id)}${key}`, { method: 'DELETE' })
        })
      })
    };
  }

  async function cloudStart() {
    const fb = window.KOTOBA_CONFIG && window.KOTOBA_CONFIG.firebase;
    const inClaude = window.claude && typeof window.claude.use === 'function';
    if (!inClaude && fb && fb.apiKey && fb.projectId) {
      cloud.store = firestoreStore(fb); cloud.uid = 'web'; cloud.kind = 'web';
      await cloudPull();
      return;
    }
    if (!inClaude) return;
    try {
      const [store, user] = await Promise.all([window.claude.use('db'), window.claude.use('user')]);
      if (!store || !user) return;
      const uid = await user.id();
      if (!uid) return;
      cloud.store = store; cloud.uid = uid;
      await cloudPull();
    } catch (e) { setCloudStatus('local'); }
  }
  // 開いている間は30秒ごとに、別の端末の記録を取り込む
  setInterval(() => {
    if (document.visibilityState === 'visible' && cloud.store && cloud.pulledOnce) cloudPull();
  }, 30000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && cloud.pulledOnce && !cloud.writing) cloudPull();
  });
  window.addEventListener('online', () => { if (cloud.store) (cloud.pulledOnce ? cloudFlush() : cloudPull()); });

  // ───────── 画面の状態 ─────────
  const ui = {
    deckId: DECKS.some(d => d.id === db.activeDeck) ? db.activeDeck : DECKS[0].id,
    tab: 'card',            // card | stats | settings
    filter: 'all',
    shuffle: false,
    order: [],
    index: 0,
    flipped: false,
    peek: null,             // 検索から別で開いている単語 { id, flipped: 元のカードがめくってあったか }
    searchOpen: false,
    query: '',
    searchFilter: 'all',
    modal: null,
    session: {},            // 今回の判定 { id: { result, prevMiss, prevOk, day } }  ← 戻ったときのやり直し用
    importOpen: false
  };

  const HOUR = 3600 * 1000, DAY = 24 * HOUR;
  const FILTER_GROUPS = [
    ['印で絞る', [
      ['all', 'すべて'],
      ['notLearned', 'まだ覚えてない'],
      ['learned', '覚えたものだけ']
    ]],
    ['★ 苦手の復習', [
      ['star', '★ 苦手をすべて'],
      ['starNotLearned', '★ 苦手で、まだ覚えてない']
    ]],
    ['復習(最後に「わからない」を押した時から)', [
      ['miss24h', '24時間以内に間違えた'],
      ['miss1d', '間違えてから24時間以上'],
      ['miss7d', '間違えてから7日以上'],
      ['miss30d', '間違えてから30日以上'],
      ['missAll', '間違えた単語すべて']
    ]]
  ];
  const FILTERS = FILTER_GROUPS.flatMap(g => g[1]);
  const filterName = id => (FILTERS.find(f => f[0] === id) || ['', ''])[1];

  const deck = () => DECKS.find(d => d.id === ui.deckId);
  const data = () => dataOf(ui.deckId);
  const isStar = id => data().stars.includes(id);
  const isLearned = id => data().learned.includes(id);
  // 項目(本編・合格への+α など)があるデッキでは、範囲は1つの項目の中だけ(混ぜない)
  const secIndexOf = id => { const sc = deck().sections || []; const i = sc.findIndex(x => id >= x.s && id <= x.e); return i < 0 ? 0 : i; };
  const range = () => {
    const r = db.settings.ranges[ui.deckId];
    const n = deck().items.length;
    const sc = deck().sections;
    if (sc) {
      const sec = sc[r ? secIndexOf(Math.max(1, Math.min(r.start, n))) : 0];
      if (!r) return { start: sec.s, end: sec.e };
      const c = v => Math.max(sec.s, Math.min(v, sec.e));
      return { start: c(r.start), end: c(r.end) };
    }
    if (!r) return { start: 1, end: n };
    return { start: Math.max(1, Math.min(r.start, n)), end: Math.max(1, Math.min(r.end, n)) };
  };
  // 範囲を「全部」に戻す(項目があるデッキでは、id のある項目(なければ今の項目)の全部)
  const resetRange = id => {
    const sc = deck().sections;
    if (!sc) { delete db.settings.ranges[ui.deckId]; return; }
    const sec = sc[secIndexOf(id != null ? id : range().start)];
    db.settings.ranges[ui.deckId] = { start: sec.s, end: sec.e };
  };
  // 今の項目の単語(項目がなければ全部)
  const secItems = () => {
    const sc = deck().sections;
    if (!sc) return deck().items;
    const sec = sc[secIndexOf(range().start)];
    return deck().items.filter(it => it.id >= sec.s && it.id <= sec.e);
  };
  // 並び順・1周の記録をしまう場所(項目ごとに別。最初の項目は前からの場所のまま)
  const placeKey = (id = range().start) => {
    const i = deck().sections ? secIndexOf(id) : 0;
    return i ? ui.deckId + ':' + i : ui.deckId;
  };
  const missOf = id => data().miss[id];
  const passes = (item, f) => {
    const m = f.startsWith('miss') ? missOf(item.id) : null;
    const age = m ? Date.now() - m.last : 0;
    switch (f) {
      case 'miss24h': return !!m && age < DAY;
      case 'miss1d': return !!m && age >= DAY;
      case 'miss7d': return !!m && age >= 7 * DAY;
      case 'miss30d': return !!m && age >= 30 * DAY;
      case 'missAll': return !!m;
      case 'star': return isStar(item.id);
      case 'notLearned': return !isLearned(item.id);
      case 'starNotLearned': return isStar(item.id) && !isLearned(item.id);
      case 'learned': return isLearned(item.id);
      default: return true;
    }
  };

  // 1周の中で、もう出た単語(シャッフルで次へ進んだ単語)。閉じても別の端末でも続く
  function placeOf(id) {
    db.settings.place = db.settings.place || {};
    const k = placeKey(id);
    return db.settings.place[k] = db.settings.place[k] || {};
  }
  const rangeTag = () => { const r = range(); return r.start + '-' + r.end; };
  // 絞り込み(間違えた単語・★苦手など)の中だけの周。絞り込みか範囲が変わったら1周目から
  function subLap() {
    const p = placeOf();
    const tag = ui.filter + '|' + rangeTag();
    if (!p.sub || p.sub.tag !== tag) p.sub = { tag, lap: 1, done: [] };
    return p.sub;
  }
  const lapDone = () => new Set(ui.filter !== 'all' ? subLap().done : (placeOf().done || []));
  // 今が何周目か
  function lapNo() {
    if (ui.filter !== 'all') return subLap().lap || 1;
    return ((placeOf().laps || {})[rangeTag()]) || 1;
  }
  function eligibleIds() {
    const { start, end } = range();
    return deck().items
      .filter(it => it.id >= start && it.id <= end && passes(it, ui.filter))
      .map(it => it.id);
  }
  const shuffled = a => {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  };

  function buildOrder(keepId) {
    ui.peek = null;
    let ids = eligibleIds();
    if (ui.shuffle === 'free') {
      // ランダム:1周は関係なく、全部を混ぜる
      ids = shuffled(ids);
      keepId = null;
    } else if (ui.shuffle) {
      // 1周シャッフル:まだ出ていない単語だけを混ぜる。全部出たら新しい周
      const done = lapDone();
      let rest = ids.filter(id => !done.has(id));
      if (!rest.length && ids.length) {
        let n;
        if (ui.filter !== 'all') {
          // 絞り込みの単語が全部出た → 絞り込みの中だけ次の周へ(全体の周の記録は消さない)
          const sub = subLap();
          sub.done = [];
          n = sub.lap = (sub.lap || 1) + 1;
        } else {
          // 今の範囲の単語が全部出た → その範囲の分だけ次の周に(範囲の外の記録は残す)
          const inRange = new Set(ids);
          const p = placeOf();
          p.done = (p.done || []).filter(id => !inRange.has(id));
          p.laps = p.laps || {};
          n = p.laps[rangeTag()] = (p.laps[rangeTag()] || 1) + 1;
        }
        rest = ids.slice();
        if (done.size) setTimeout(() => toast(`${n - 1}周目が終わりました！${n}周目に入ります`), 0);
      }
      ids = shuffled(rest);
      keepId = null;
    }
    ui.order = ids;
    const keep = keepId != null ? ids.indexOf(keepId) : -1;
    ui.index = keep >= 0 ? keep : 0;
    ui.flipped = false;
    savePlace();
  }
  // シャッフル中、次へ進んだ単語を「出た」にする
  function markDone(id) {
    if (ui.shuffle !== 'lap' || id == null) return;
    const p = placeOf();
    if (p.back && p.back.includes(id)) { p.back = p.back.filter(x => x !== id); return; }
    p.done = p.done || [];
    if (!p.done.includes(id)) p.done.push(id);
    if (ui.filter !== 'all') { const sub = subLap(); if (!sub.done.includes(id)) sub.done.push(id); }
  }
  // 周の進み具合(出た数+今のカード / 全体)
  function lapCount() {
    const ids = eligibleIds();
    const done = lapDone();
    const n = ids.filter(id => done.has(id)).length;
    const cur = ui.order[ui.index];
    return { pos: Math.min(ids.length, n + (cur != null && !done.has(cur) ? 1 : 0)), total: ids.length };
  }

  // 今の並び順と位置を単語帳ごとに保存(閉じても・別の端末でも続きから)
  function savePlace() {
    Object.assign(placeOf(), {
      filter: ui.filter,
      shuffle: ui.shuffle,
      order: ui.shuffle ? ui.order.slice() : null,
      id: ui.order[ui.index] || null
    });
    save();
  }
  // 2026-12-18 修正前の不具合(復習の絞り込みで1周の記録が消えた)の分を、今までに出た単語から1回だけ戻す
  function repairLapOnce() {
    db.settings.lapRepair = db.settings.lapRepair || {};
    if (db.settings.lapRepair.english) return false;
    const d = db.decks.english;
    if (!d || !d.days) return false;
    const seen = new Set();
    Object.values(d.days).forEach(day => (day.seen || []).forEach(id => seen.add(id)));
    db.settings.place = db.settings.place || {};
    const p = db.settings.place.english = db.settings.place.english || {};
    const done = new Set(p.done || []);
    seen.forEach(id => done.add(id));
    p.done = [...done];
    if (Array.isArray(p.order)) p.order = p.order.filter(id => !seen.has(id) || id === p.id);
    db.settings.lapRepair.english = Date.now();
    return true;
  }
  function restorePlace() {
    ui.peek = null;
    const p = (db.settings.place || {})[placeKey()];
    if (!p || !p.filter && p.shuffle === undefined) { ui.filter = 'all'; ui.shuffle = false; buildOrder(); return; }
    ui.filter = p.filter || 'all';
    ui.shuffle = p.shuffle === true ? 'lap' : (p.shuffle || false);
    if (p.sub === undefined && ui.filter !== 'all' && ui.shuffle === 'lap') {
      // 絞り込みの周を入れる前から絞り込み中だった人は、今までの続き(全体の周で出た単語)から
      const ids = new Set(eligibleIds());
      p.sub = { tag: ui.filter + '|' + rangeTag(), lap: 1, done: (p.done || []).filter(id => ids.has(id)) };
    }
    if (ui.shuffle && Array.isArray(p.order)) {
      const ok = new Set(eligibleIds());
      const done = ui.shuffle === 'lap' ? lapDone() : new Set();
      const order = p.order.filter(id => ok.has(id));
      // 保存後に増えた単語・周に戻した単語があれば後ろに足す
      const inOrder = new Set(order);
      const extra = shuffled([...ok].filter(id => !inOrder.has(id) && !done.has(id)));
      order.push(...extra);
      const idx = order.indexOf(p.id);
      if (order.length && idx >= 0) {
        ui.order = order;
        ui.index = idx;
        ui.flipped = false;
        return;
      }
      buildOrder();
      return;
    }
    buildOrder(p.id);
  }
  const current = () => {
    const id = ui.peek ? ui.peek.id : ui.order[ui.index];
    return id ? deck().items[id - 1] : null;
  };

  // ───────── 操作の記録 ─────────
  function addLog(entry) {
    db.log.unshift({ at: Date.now(), deckId: ui.deckId, ...entry });
    if (db.log.length > MAX_LOG) db.log.length = MAX_LOG;
  }

  function setMark(kind, id, on, opts = {}) {
    const list = kind === 'star' ? data().stars : data().learned;
    const has = list.includes(id);
    if (on === has) return;
    if (on) list.push(id); else list.splice(list.indexOf(id), 1);
    if (kind === 'learned' && on) dayOf(ui.deckId).learned++;
    if (!opts.silentLog) {
      const item = deck().items[id - 1];
      const name = kind === 'star' ? '★ 苦手' : '覚えた';
      addLog({ type: kind, id, on, text: `${item.word} に「${name}」を${on ? '付けた' : '外した'}` });
    }
    save();
  }

  // ───────── 判定(わかった / わからない) ─────────
  // ・押さなくても次へ進める
  // ・同じカードに戻って押し直すと、前の判定は取り消されて置き換わる(成績も元に戻る)
  // ・「わかった」を押しても間違い記録は消さない。また「わからない」を押すと回数と日時を更新
  function judge(id, result) {
    const dd = data();
    const prev = ui.session[id];
    if (prev) {
      if (prev.prevMiss) dd.miss[id] = prev.prevMiss; else delete dd.miss[id];
      if (prev.prevOk) dd.ok[id] = prev.prevOk; else delete dd.ok[id];
      const day = dayOf(ui.deckId, prev.day);
      day[prev.result] = Math.max(0, day[prev.result] - 1);
      day.res = day.res || {};
      if (prev.prevRes) { day.res[id] = prev.prevRes; day[prev.prevRes] = (day[prev.prevRes] || 0) + 1; }
      else delete day.res[id];
      delete ui.session[id];
      if (prev.result === result) { save(); return false; }  // 同じボタン = 判定の取り消し
    }
    const now = Date.now();
    const entry = {
      result,
      prevMiss: dd.miss[id] ? clone(dd.miss[id]) : null,
      prevOk: dd.ok[id] ? clone(dd.ok[id]) : null,
      day: dayKey()
    };
    if (result === 'miss') {
      const m = dd.miss[id] || { count: 0, first: now };
      m.count++; m.last = now;
      dd.miss[id] = m;
    } else {
      const o = dd.ok[id] || { count: 0 };
      o.count++; o.last = now;
      dd.ok[id] = o;
    }
    // 今日の○×は「単語ごとに今日最後に押した結果」で数える(同じ単語を2回数えない)
    const day = dayOf(ui.deckId);
    day.res = day.res || {};
    entry.prevRes = day.res[id] || null;
    if (entry.prevRes) day[entry.prevRes] = Math.max(0, (day[entry.prevRes] || 0) - 1);
    day.res[id] = result;
    day[result] = (day[result] || 0) + 1;
    ui.session[id] = entry;
    save();
    return true;
  }

  // 復習から外した単語は、今の周にもう一度出す
  // (今の並びの最後まで行って混ぜ直すとき、まだ出ていない単語と一緒にもう一度出る)
  function returnToLap(id) {
    const p = placeOf(id);   // 検索から開いた単語は、今と別の項目のことがある
    if (p.done) p.done = p.done.filter(x => x !== id);
    if (p.sub && p.sub.done) p.sub.done = p.sub.done.filter(x => x !== id);
    if (ui.order[ui.index] === id) {
      // 今見ているカードなら、次へ進んでも「出た」にしない
      p.back = (p.back || []).filter(x => x !== id).concat(id);
    }
    save();
  }
  function removeMiss(id) {
    const dd = data();
    const m = dd.miss[id];
    if (!m) return;
    delete dd.miss[id];
    if (ui.session[id]) ui.session[id].prevMiss = null;
    returnToLap(id);
    const item = deck().items[id - 1];
    addLog({ type: 'unmiss', id, prev: m, text: `${item.word} を復習から外した(間違い${m.count}回)` });
    save();
  }

  const ago = ts => {
    const d = Date.now() - ts;
    if (d < HOUR) return `${Math.max(1, Math.round(d / 60000))}分前`;
    if (d < DAY) return `${Math.round(d / HOUR)}時間前`;
    return `${Math.floor(d / DAY)}日前`;
  };

  function markSeen(item) {
    if (!item) return;
    const day = dayOf(ui.deckId);
    if (!day.seen.includes(item.id)) { day.seen.push(item.id); save(); }
  }

  // ───────── 読み上げ ─────────
  const synth = window.speechSynthesis;
  const cleanForSpeech = s => String(s)
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[①-⑳]/g, '、')
    .replace(/[（(][^）)]*[）)]/g, '').replace(/〈[^〉]*〉/g, '')
    .replace(/～/g, '')
    .trim();

  function pickVoice(lang) {
    if (!synth) return null;
    const voices = synth.getVoices();
    return voices.find(v => v.lang === lang) || voices.find(v => v.lang && v.lang.startsWith(lang.slice(0, 2))) || null;
  }

  function speak(text, lang, onEnd) {
    let done = false;
    const finish = () => { if (done) return; done = true; if (onEnd) onEnd(); };
    if (!synth || !text) { setTimeout(finish, 600); return; }
    synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang;
    const v = pickVoice(lang);
    if (v) u.voice = v;
    const rate = lang.startsWith('ja') ? db.settings.rateJa : db.settings.rateEn;
    u.rate = rate;
    u.onend = finish;
    u.onerror = finish;
    // 読み上げが終わった合図が来ないブラウザ対策
    setTimeout(finish, Math.max(2500, (text.length * 180) / rate + 1500));
    synth.speak(u);
  }

  function showsWord(isBack) { return (db.settings.dir === 'front') !== isBack; }
  function speakWord(item, cb) { speak(item[deck().speakFrom] || item.word, deck().frontLang, cb); }
  function speakMeaning(item, cb) { speak(cleanForSpeech(item.meaning), deck().backLang, cb); }
  function speakSide(item, isBack, cb) { showsWord(isBack) ? speakWord(item, cb) : speakMeaning(item, cb); }

  // 読み上げを止める(タブや絞り込みを変えたとき)
  function stopSpeech() { stopAuto(); }

  // ───────── 自動読み上げ ─────────
  // 今の向き(英→日 / 日→英)の順に「表を読む → めくる → 裏を読む → 表をもう一度読む → 次へ」をくり返す
  let autoToken = 0;
  let autoTimer = null;
  function stopAuto() {
    const was = ui.auto;
    ui.auto = false; autoToken++;
    clearTimeout(autoTimer);
    if (synth) synth.cancel();
    if (was) { const b = app.querySelector('[data-action=auto]'); if (b) render(); }
  }
  function runAuto() {
    const t = ++autoToken;
    clearTimeout(autoTimer);
    const item = current();
    if (!item) { stopAuto(); return; }
    const alive = () => t === autoToken && ui.auto;
    const next = () => {
      if (!alive()) return;
      autoTimer = setTimeout(() => { if (alive()) go(1); }, 1000);
    };
    const readBack = () => speakSide(item, true, () => {
      if (!alive()) return;
      autoTimer = setTimeout(() => { if (alive()) speakSide(item, false, next); }, 700);
    });
    if (ui.flipped) { readBack(); return; }
    speakSide(item, false, () => {
      if (!alive()) return;
      autoTimer = setTimeout(() => {
        if (!alive()) return;
        setFlipped(true);
        readBack();
      }, 700);
    });
  }


  // ───────── カード操作 ─────────
  function setFlipped(v) {
    ui.flipped = v;
    const el = app.querySelector('.card');
    if (el) el.classList.toggle('flipped', v);
  }
  function onCardShown() {
    const item = current();
    markSeen(item);
    if (!item) return;
    if (ui.auto) runAuto();
  }
  function go(delta) {
    if (ui.peek) { closePeek(); return; }   // 別で開いた単語の次は、元のカード
    if (!ui.order.length) return;
    if (ui.shuffle === 'lap' && delta > 0) markDone(ui.order[ui.index]);
    if (ui.shuffle && delta > 0 && ui.index + delta >= ui.order.length) {
      // 並びの最後まで来たら、まだ出ていない単語で混ぜ直す(全部出ていたら新しい周)
      buildOrder();
    } else {
      ui.index = (ui.index + delta + ui.order.length) % ui.order.length;
      ui.flipped = false;
      savePlace();
    }
    render();
    onCardShown();
  }
  // 検索で選んだ単語を、今の並び(シャッフル・位置・範囲・絞り込み)に触らずに別で開く
  function openPeek(id) {
    const same = ui.order[ui.index] === id;
    ui.peek = same ? null : { id, flipped: ui.peek ? ui.peek.flipped : ui.flipped };
    ui.flipped = false;
    ui.searchOpen = false;
    ui.tab = 'card';
    render();
    onCardShown();
  }
  // 別で開いた単語を閉じて、元のカードに戻る(めくってあったら、めくったまま)
  function closePeek() {
    ui.flipped = ui.peek.flipped;
    ui.peek = null;
    render();
    onCardShown();
  }
  // 番号順のとき:別で開いた単語の所へ移って、そこから続ける
  function continueFrom(id) {
    ui.peek = null;
    if (!ui.order.includes(id)) {
      ui.filter = 'all';
      const before = placeKey();
      resetRange(id);
      save();
      if (placeKey() !== before) { restorePlace(); if (ui.order.includes(id)) ui.index = ui.order.indexOf(id); else buildOrder(id); }
      else buildOrder(id);
    }
    if (ui.order[ui.index] !== id) {
      // 移った先の項目(合格への+α など)がシャッフル中だと、選んだ単語が先頭にならない・並びに入っていないことがある
      // → 今の位置に差し込んで、必ずその単語を出す
      const i = ui.order.indexOf(id);
      if (i >= 0) ui.index = i; else ui.order.splice(ui.index, 0, id);
    }
    ui.flipped = false;
    savePlace();
    render();
    onCardShown();
  }

  // ───────── 小物 ─────────
  // 発音記号:品詞で発音が変わる語は「名 /…/ ・ 動 /…/」の形で入っている
  const ipaText = r => r.includes('/') ? r : '/' + r + '/';
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let toastTimer;
  function toast(msg) {
    let el = document.querySelector('.toast');
    if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  const ICON = {
    search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>',
    card: '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 3h12a2 2 0 0 1 2 2v10"/></svg>',
    stats: '<svg viewBox="0 0 24 24"><path d="M5 20V11M12 20V5M19 20v-6"/></svg>',
    settings: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/></svg>',
    speaker: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/></svg>',
    prev: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
    next: '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>',
    close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    play: '<svg viewBox="0 0 24 24"><path d="M7 5l12 7-12 7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>',
    flame: '<svg viewBox="0 0 24 24"><path d="M12 3c1 4 5 5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 0 2 1 3 2 3 0-3-1-6 1-9z"/></svg>',
    eye: '<svg viewBox="0 0 24 24"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    shuffle: '<svg viewBox="0 0 24 24"><path d="M3 7h4l10 10h4M3 17h4l3-3M14 10l3-3h4M18 4l3 3-3 3M18 14l3 3-3 3"/></svg>',
  };

  // ───────── 描画 ─────────
  function render() {
    const d = deck();
    document.documentElement.style.setProperty('--accent', d.color || '#3b5bdb');
    document.body.dataset.deck = d.id;

    app.innerHTML = `
      <header class="top">
        <div class="brand">ことば帳</div>
        <button class="who" data-action="tab" data-id="settings" title="名前の切り替えは設定から">${esc(PROFILE)}</button>
        <span class="sync" data-st="${cloud.status}" title="${SYNC_LABEL[cloud.status]}"><i></i><span>${SYNC_SHORT[cloud.status]}</span></span>
        <div class="deck-switch" role="tablist">
          ${DECKS.map(x => `<button data-action="deck" data-id="${x.id}" class="${x.id === d.id ? 'on' : ''}" style="--c:${x.color}">${esc(x.name)}</button>`).join('')}
        </div>
        <button class="icon-btn" data-action="open-search" title="単語をさがす">${ICON.search}<span>さがす</span></button>
      </header>
      <main class="view">${ui.tab === 'card' ? viewCard() : ui.tab === 'stats' ? viewStats() : viewSettings()}</main>
      <nav class="tabs">
        ${[['card', 'カード', ICON.card], ['stats', '記録', ICON.stats], ['settings', '設定', ICON.settings]]
          .map(([id, label, ic]) => `<button data-action="tab" data-id="${id}" class="${ui.tab === id ? 'on' : ''}">${ic}<span>${label}</span></button>`).join('')}
      </nav>
      ${ui.searchOpen ? viewSearch() : ''}
      ${ui.modal ? viewModal() : ''}
    `;
    ui.flash = null;
    if (ui.searchOpen) {
      const input = app.querySelector('#search-input');
      if (input && document.activeElement !== input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
    }
  }

  function viewCard() {
    const d = deck();
    const { start, end } = range();
    const item = current();
    const dir = db.settings.dir;
    const L = d.labels;

    // 検索から別で開いているときは、並びを変えるボタンの代わりに「戻る」を出す
    const controls = ui.peek ? `
      <section class="peek">
        <p>さがした単語を別で開いています。元の${ui.shuffle ? 'シャッフル' : '並び'}はそのままです。</p>
        <div class="peek-btns">
          <button class="btn on" data-action="peek-back">${ICON.prev}元のカードに戻る</button>
          ${ui.shuffle ? '' : '<button class="btn ghost" data-action="peek-continue">ここから番号順で続ける</button>'}
        </div>
      </section>` : `
      <section class="controls">
        <div class="row">
          <label class="range">範囲
            <input type="number" inputmode="numeric" min="1" max="${d.items.length}" value="${start}" data-input="range-start">
            〜
            <input type="number" inputmode="numeric" min="1" max="${d.items.length}" value="${end}" data-input="range-end">
            <small>/ 全${d.items.length}</small>
          </label>
          <button class="chip ${!ui.shuffle ? 'on' : ''}" data-action="unshuffle">番号順</button>
          <button class="chip ${ui.shuffle === 'lap' ? 'on' : ''}" data-action="shuffle">${ICON.shuffle}${ui.shuffle === 'lap' ? '残りをシャッフル' : '1周シャッフル'}</button>
          <button class="chip ${ui.shuffle === 'free' ? 'on' : ''}" data-action="random">${ICON.shuffle}${ui.shuffle === 'free' ? 'もう一度、完全ランダム' : 'ランダム'}</button>
          ${ui.shuffle === 'lap' ? '<button class="chip" data-action="new-lap">1周をリセット</button>' : ''}
          <button class="chip" data-action="dir">${dir === 'front' ? `${L.word}→${L.meaning}` : `${L.meaning}→${L.word}`}</button>
        </div>
        ${d.sections ? `<div class="row sections">${d.sections.map(sc => `<button class="chip ${start >= sc.s && end <= sc.e ? 'on' : ''}" data-action="section" data-s="${sc.s}" data-e="${sc.e}">${esc(sc.name)}</button>`).join('')}</div>` : ''}
        <label class="filter">絞り込み ${filterSelect(ui.filter, 'filter')}</label>
      </section>`;

    if (!item) {
      return controls + `
        <section class="empty">
          <p class="big">この条件に合う単語がありません</p>
          <p>範囲や絞り込みを変えてみてください。</p>
          <button class="btn" data-action="reset-filter">すべての単語に戻す</button>
        </section>`;
    }

    const star = isStar(item.id), learned = isLearned(item.id), miss = missOf(item.id);
    const wordFace = `
      <div class="face-label">${esc(L.word)}</div>
      <div class="word">${esc(item.word)}</div>
      ${item.reading ? `<div class="reading">${d.id === 'english' ? esc(ipaText(item.reading)) : esc(item.reading)}</div>` : ''}`;
    const meaningFace = `
      <div class="face-label">${esc(L.meaning)}</div>
      <div class="meaning">${esc(item.meaning)}</div>`;
    const exampleBlock = item.example ? `
      <div class="example">
        <div class="ex-head">${esc(L.example)} <button class="mini" data-action="speak-example">${ICON.speaker}</button></div>
        <div class="ex-text">${esc(item.example)}</div>
        ${item.exampleNote ? `<div class="ex-note">${esc(item.exampleNote)}</div>` : ''}
      </div>` : '';

    const front = dir === 'front' ? wordFace : meaningFace;
    const back = dir === 'front'
      ? `${meaningFace}${exampleBlock}`
      : `${wordFace}<div class="meaning small">${esc(item.meaning)}</div>${exampleBlock}`;

    const badges = `<div class="badges">
        <span class="no">${item.label ? esc(item.label) : 'No.' + item.id}</span>
        ${star ? '<span class="b-star">★ 苦手</span>' : ''}
        ${learned ? '<span class="b-learned">✓ 覚えた</span>' : ''}
        ${miss ? `<span class="b-miss">× ${miss.count}回</span>` : ''}
      </div>`;
    const judged = ui.session[item.id] && ui.session[item.id].result;
    const td = data().days[dayKey()] || {};
    const sOk = td.ok || 0, sMiss = td.miss || 0;

    const score = sOk + sMiss ? `<span class="score">今日 <b class="ok">○${sOk}</b> <b class="ng">×${sMiss}</b></span>` : '';

    return controls + `
      <section class="stage">
        <div class="today">
          <span>${ICON.eye}今日 <b>${(data().days[dayKey()] || { seen: [] }).seen.length}</b>語</span>
          <span class="streak">${ICON.flame}<b>${streakDays(d.id)}</b>日連続</span>
        </div>
        ${ui.peek ? (score ? `<div class="counter">${score}</div>` : '') : `<div class="pos" title="${ui.shuffle === 'lap' ? 'この周の進み具合' : '今の並びの中の位置'}"><i style="width:${ui.shuffle === 'lap' ? (lc => Math.round(lc.pos / Math.max(1, lc.total) * 100))(lapCount()) : Math.round((ui.index + 1) / ui.order.length * 100)}%"></i></div>
        <div class="counter">${ui.shuffle === 'lap' ? (lc => `<span class="lap">${lapNo()}周目</span> ${lc.pos} / ${lc.total}`)(lapCount()) : `${ui.index + 1} / ${ui.order.length}`}${score}</div>`}
        <div class="card ${ui.flipped ? 'flipped' : ''} ${ui.flash ? 'flash-' + ui.flash : ''}" data-action="flip">
          <div class="face front"><div class="watermark" aria-hidden="true">${esc(markChar(item, dir))}</div>${badges}${front}<div class="hint">タップでめくる</div></div>
          <div class="face back">${badges}${back}</div>
        </div>
        <div class="judge">
          <button class="jb ng ${judged === 'miss' ? 'on' : ''}" data-action="judge" data-r="miss">× わからない</button>
          <button class="jb ok ${judged === 'ok' ? 'on' : ''}" data-action="judge" data-r="ok">○ わかった</button>
        </div>
        <p class="judge-note">${judged ? 'もう一度押すと判定を取り消せます' : ui.peek ? '判定を押すと、元のカードに戻ります' : '判定は押さなくても「次へ」で進めます'}</p>
        ${miss ? `<div class="miss-info">復習リストに入っています(間違い${miss.count}回・最後は${ago(miss.last)})
          <button class="btn small ghost" data-action="unmiss">復習から外す</button></div>` : ''}
        <div class="marks">
          <button class="mark star ${star ? 'on' : ''}" data-action="star">★ 苦手</button>
          <button class="mark learned ${learned ? 'on' : ''}" data-action="learned">✓ 覚えた</button>
        </div>
        <div class="nav">
          ${ui.peek ? '' : `<button class="round" data-action="prev" title="前へ">${ICON.prev}</button>`}
          <button class="round" data-action="speak" title="読み上げ">${ICON.speaker}</button>
          ${ui.peek ? `<button class="btn on" data-action="peek-back">${ICON.prev}元のカードに戻る</button>` : `<button class="round primary" data-action="next" title="次へ">${ICON.next}</button>`}
        </div>
        <div class="auto">
          <button class="btn ${ui.auto ? 'on' : ''}" data-action="auto">${ui.auto ? ICON.pause + '自動読み上げを止める' : ICON.play + '自動読み上げ'}</button>
          ${rateSliders()}
        </div>
      </section>`;
  }

  function filterSelect(value, name) {
    const count = f => secItems().filter(it => passes(it, f)).length;
    return `<select data-input="${name}">
      ${FILTER_GROUPS.map(([g, list]) => `<optgroup label="${esc(g)}">
        ${list.map(([id, label]) => `<option value="${id}" ${value === id ? 'selected' : ''}>${label}(${count(id)})</option>`).join('')}
      </optgroup>`).join('')}
    </select>`;
  }

  function rateSliders() {
    const one = (key, label) => `<label class="rate">${label}
      <input type="range" min="0.5" max="2" step="0.1" value="${db.settings[key]}" data-input="${key}">
      <span>${db.settings[key].toFixed(1)}x</span></label>`;
    return `<div class="rates">${one('rateEn', '英語の速さ')}${one('rateJa', '日本語の速さ')}</div>`;
  }

  // 表の面にうすく大きく出す1文字(英単語は頭文字、古語は最初の1字、意味のときは「意」)
  function markChar(item, dir) {
    if (dir !== 'front') return '意';
    const c = (item.word || '').trim().charAt(0);
    return deck().id === 'english' ? c.toUpperCase() : c;
  }

  // ×で閉じたら、次に開くときは何も入っていない状態から
  function closeSearch() {
    ui.searchOpen = false;
    ui.query = '';
    ui.searchFilter = 'all';
    render();
  }

  function viewSearch() {
    const d = deck();
    const q = ui.query.trim().toLowerCase();
    const hits = d.items.filter(it =>
      passes(it, ui.searchFilter) &&
      (!q || [it.word, it.reading, it.meaning, it.example, it.exampleNote].some(s => s.toLowerCase().includes(q)))
    );
    return `
      <div class="sheet-backdrop" data-action="close-search"></div>
      <section class="sheet" aria-label="単語をさがす">
        <div class="sheet-head">
          <input id="search-input" type="search" placeholder="${esc(d.name)}をさがす(単語・意味・例文)" value="${esc(ui.query)}" data-input="query" autocomplete="off">
          <button class="icon-btn" data-action="close-search" title="閉じる">${ICON.close}</button>
        </div>
        <label class="filter">絞り込み ${filterSelect(ui.searchFilter, 'search-filter')}</label>
        <div class="results-wrap">${resultsHTML(hits)}</div>
      </section>`;
  }

  function resultsHTML(hits) {
    const LIMIT = 300;
    if (!hits.length) return '<p class="muted pad">見つかりませんでした</p>';
    return `<p class="muted count">${hits.length}件${hits.length > LIMIT ? `(先頭${LIMIT}件を表示)` : ''}・タップで別に開く(今の並びはそのまま)</p>
      <ul class="results">
        ${hits.slice(0, LIMIT).map(it => `
          <li>
            <button class="res-main" data-action="jump" data-id="${it.id}">
              <span class="res-no">${it.label ? esc(it.label) : it.id}</span>
              <span class="res-word">${esc(it.word)}${deck().id === 'english' && it.reading ? `<small class="res-ipa">${esc(ipaText(it.reading))}</small>` : ''}</span>
              <span class="res-meaning">${missOf(it.id) ? `<em class="res-miss">×${missOf(it.id).count}</em>` : ''}${esc(it.meaning)}</span>
            </button>
            <button class="res-mark star ${isStar(it.id) ? 'on' : ''}" data-action="res-star" data-id="${it.id}" title="★ 苦手">★</button>
            <button class="res-mark learned ${isLearned(it.id) ? 'on' : ''}" data-action="res-learned" data-id="${it.id}" title="覚えた">✓</button>
          </li>`).join('')}
      </ul>`;
  }

  function refreshResults() {
    const wrap = app.querySelector('.results-wrap');
    if (!wrap) return;
    const q = ui.query.trim().toLowerCase();
    const hits = deck().items.filter(it =>
      passes(it, ui.searchFilter) &&
      (!q || [it.word, it.reading, it.meaning, it.example, it.exampleNote].some(s => s.toLowerCase().includes(q)))
    );
    wrap.innerHTML = resultsHTML(hits);
  }

  function streakDays(deckId) {
    const days = dataOf(deckId).days;
    const has = k => days[k] && days[k].seen.length > 0;
    const d = new Date();
    if (!has(dayKey(d))) d.setDate(d.getDate() - 1);
    let n = 0;
    while (has(dayKey(d))) { n++; d.setDate(d.getDate() - 1); }
    return n;
  }

  function viewStats() {
    const d = deck();
    const dd = data();
    const total = d.items.length;
    const learned = dd.learned.length;
    const stars = dd.stars.length;
    const pct = total ? Math.round(learned / total * 100) : 0;
    const todayDay = dd.days[dayKey()];
    const todaySeen = todayDay ? todayDay.seen.length : 0;
    const todayLearned = todayDay ? todayDay.learned : 0;

    // 最近14日
    const recent = [];
    for (let i = 13; i >= 0; i--) {
      const dt = new Date(); dt.setDate(dt.getDate() - i);
      const k = dayKey(dt);
      recent.push({ label: `${dt.getMonth() + 1}/${dt.getDate()}`, n: dd.days[k] ? dd.days[k].seen.length : 0, today: i === 0 });
    }
    const maxN = Math.max(1, ...recent.map(r => r.n));

    // ブロックごとの進み具合
    const size = (total <= 300 || d.sections) ? 20 : 100;
    const blocks = [];
    const secs = d.sections || [{ s: 1, e: total }];   // 項目(本編・+αなど)があれば、その中で区切る
    for (const sec of secs) for (let s = sec.s; s <= sec.e; s += size) {
      const e = Math.min(sec.e, s + size - 1);
      const cnt = e - s + 1;
      const l = dd.learned.filter(id => id >= s && id <= e).length;
      const st = dd.stars.filter(id => id >= s && id <= e).length;
      blocks.push({ s, e, cnt, l, st });
    }

    return `
      <section class="panel">
        <h2>${esc(d.name)}の記録</h2>
        <div class="tiles">
          <div class="tile"><span>単語数</span><b>${total}</b></div>
          <div class="tile t-learned"><span>覚えた</span><b>${learned}</b></div>
          <div class="tile t-star"><span>★ 苦手</span><b>${stars}</b></div>
          <div class="tile"><span>まだ</span><b>${total - learned}</b></div>
        </div>
        <div class="progress"><div style="width:${pct}%"></div></div>
        <p class="muted">覚えた割合 <b>${pct}%</b></p>
      </section>

      <section class="panel">
        <h2>復習</h2>
        ${d.sections ? `<div class="row sections">${d.sections.map(sc => { const r = range(); return `<button class="chip ${r.start >= sc.s && r.end <= sc.e ? 'on' : ''}" data-action="section" data-stay="1" data-s="${sc.s}" data-e="${sc.e}">${esc(sc.name)}</button>`; }).join('')}</div>
        <p class="muted small">本編と「${esc(d.sections[d.sections.length - 1].name)}」は別々に復習します。上で切り替えてください。</p>` : ''}
        <p class="muted small">タップするとその単語でカード学習を始めます。</p>
        <h3 class="sub">★ 苦手を付けた単語</h3>
        <ul class="review">
          ${FILTER_GROUPS[1][1].map(([id, label]) => {
            const n = secItems().filter(it => passes(it, id)).length;
            return `<li><button data-action="filter-go" data-id="${id}" ${n ? '' : 'disabled'}><span>${label}</span><b class="b-starn">${n}</b></button></li>`;
          }).join('')}
        </ul>
        <h3 class="sub">「わからない」を押した単語(最後に押した時から)</h3>
        <ul class="review">
          ${FILTER_GROUPS[2][1].map(([id, label]) => {
            const n = secItems().filter(it => passes(it, id)).length;
            return `<li><button data-action="filter-go" data-id="${id}" ${n ? '' : 'disabled'}><span>${label}</span><b>${n}</b></button></li>`;
          }).join('')}
        </ul>
      </section>

      <section class="panel">
        <h2>毎日の学習</h2>
        <div class="tiles">
          <div class="tile"><span>今日見た単語</span><b>${todaySeen}</b></div>
          <div class="tile t-ok"><span>今日の ○</span><b>${todayDay ? todayDay.ok || 0 : 0}</b></div>
          <div class="tile t-ng"><span>今日の ×</span><b>${todayDay ? todayDay.miss || 0 : 0}</b></div>
          <div class="tile"><span>連続学習</span><b>${streakDays(d.id)}<small>日</small></b></div>
        </div>
        ${todayLearned ? `<p class="muted small">今日「覚えた」にした単語: ${todayLearned}</p>` : ''}
        <div class="bars" aria-label="最近14日に見た単語の数">
          ${recent.map(r => `<div class="bar ${r.today ? 'today' : ''}" title="${r.label}: ${r.n}語">
              <i style="height:${Math.round(r.n / maxN * 100)}%"></i>
              <em>${r.n || ''}</em>
              <span>${r.label}</span>
            </div>`).join('')}
        </div>
        <p class="muted small">最近14日にカードで見た単語の数(同じ日に同じ単語は1回と数えます)</p>
      </section>

      <section class="panel">
        <h2>${size}語ごとの進み具合</h2>
        <p class="muted small">タップすると、その範囲でカード学習を始めます</p>
        <ul class="blocks">
          ${blocks.map(b => `
            <li><button data-action="block" data-s="${b.s}" data-e="${b.e}">
              <span class="blk-range">${b.s === b.e ? b.s : b.s + "〜" + b.e}</span>
              <span class="blk-bar"><i style="width:${Math.round(b.l / b.cnt * 100)}%"></i></span>
              <span class="blk-num">${b.l}/${b.cnt}</span>
              <span class="blk-star">${b.st ? '★' + b.st : ''}</span>
            </button></li>`).join('')}
        </ul>
      </section>`;
  }

  function viewSettings() {
    const d = deck();
    const deckName = id => (DECKS.find(x => x.id === id) || {}).name || id;
    const logs = db.log.slice(0, 50);
    return `
      <section class="panel">
        <h2>名前</h2>
        <div class="row"><p style="margin:0;margin-right:auto">今は <b>${esc(PROFILE)}</b> の記録を使っています</p>
          <button class="btn small ghost" data-action="switch-profile">名前を切り替える</button></div>
        <p class="muted small">記録は名前ごとに分かれています。切り替えても、それぞれの記録はそのまま残ります。</p>
      </section>

      <section class="panel">
        <h2>記録の保存先</h2>
        <p><span class="sync" data-st="${cloud.status}"><i></i><span>${SYNC_SHORT[cloud.status]}</span></span> ${SYNC_LABEL[cloud.status]}</p>
        <p class="muted small">${cloud.kind === 'web'
          ? '記録はこの端末とWeb上の両方に、名前ごとに保存されます。どの端末でも同じ名前を入れれば続きから使えます。'
          : cloud.store
          ? 'Claude のアカウントで開いているので、記録はこの端末とアカウントの両方に保存されます。別の端末でも同じアカウントで開き、同じ名前を入れれば続きから使えます。'
          : 'インターネットなしで動いています。記録はこの端末の中だけに保存されます。'}</p>
      </section>

      <section class="panel">
        <h2>読み上げ</h2>
        <p class="muted small">読み上げは音声ボタンを押したときと、「自動読み上げ」のときだけです。</p>
        ${rateSliders()}
      </section>

      <section class="panel">
        <h2>学習データのリセット</h2>
        <p class="muted">「${esc(d.name)}」の ★苦手・覚えた・わかった/わからないの判定・毎日の記録 を消します。消す前の状態は下の「保存された状態」に自動で残るので、あとから戻せます。</p>
        <button class="btn danger" data-action="ask-reset">「${esc(d.name)}」をリセットする</button>
      </section>

      <section class="panel">
        <h2>保存された状態</h2>
        ${db.backups.length ? `<ul class="list">
          ${db.backups.map(b => `<li>
            <div><b>${fmtTime(b.at)}</b> ${esc(deckName(b.deckId))}<br>
              <small class="muted">${esc(b.label)}・覚えた ${b.data.learned.length}・★ ${b.data.stars.length}</small></div>
            <button class="btn small" data-action="ask-restore" data-id="${b.id}">この状態に戻す</button>
          </li>`).join('')}
        </ul>` : '<p class="muted">まだありません。リセットすると、その直前の状態がここに残ります。</p>'}
      </section>

      <section class="panel">
        <h2>操作の記録</h2>
        ${logs.length ? `<ul class="list log">
          ${logs.map((l, i) => `<li>
            <div><small class="muted">${fmtTime(l.at)}・${esc(deckName(l.deckId))}</small><br>${esc(l.text)}</div>
            ${['star', 'learned', 'unmiss'].includes(l.type) || (l.type === 'reset' && l.backupId) ? `<button class="btn small ghost" data-action="undo" data-i="${i}">元に戻す</button>` : ''}
          </li>`).join('')}
        </ul>` : '<p class="muted">まだ操作はありません。</p>'}
      </section>

      <section class="panel">
        <h2>記録の書き出し・読み込み</h2>
        <p class="muted small">学習の記録はこのブラウザの中だけに保存されます。ブラウザの履歴やデータを消すと記録も消え、別のスマホやパソコンには引き継がれません。ときどき「記録をコピー」して、メモ帳などに貼って残しておくと安心です。</p>
        <div class="row">
          <button class="btn small" data-action="export">記録をコピー</button>
          <button class="btn small ghost" data-action="toggle-import">${ui.importOpen ? '閉じる' : 'コピーした記録を読み込む'}</button>
        </div>
        <textarea id="export-box" class="io" readonly hidden></textarea>
        ${ui.importOpen ? `<textarea id="import-box" class="io" placeholder="ここに「記録をコピー」で写した文字を貼り付け"></textarea>
          <button class="btn small" data-action="import">読み込む</button>
          <p class="muted small">読み込む前の状態は「保存された状態」に残るので、あとから戻せます。</p>` : ''}
      </section>

      <section class="panel">
        <h2>入っている単語帳</h2>
        <ul class="list">
          ${DECKS.map(x => `<li><div><b>${esc(x.name)}</b></div><span class="muted">${x.items.length}語</span></li>`).join('')}
        </ul>
      </section>`;
  }

  function viewModal() {
    const m = ui.modal;
    return `
      <div class="modal-backdrop">
        <div class="modal" role="dialog" aria-modal="true">
          <h3>${esc(m.title)}</h3>
          <p>${esc(m.body)}</p>
          <div class="modal-actions">
            <button class="btn ghost" data-action="modal-cancel">キャンセル</button>
            <button class="btn ${m.danger ? 'danger' : ''}" data-action="modal-ok">${esc(m.ok)}</button>
          </div>
        </div>
      </div>`;
  }

  // ───────── リセットと復元 ─────────
  function makeBackup(deckId, label) {
    const b = { id: Date.now() + Math.floor(Math.random() * 1000), at: Date.now(), deckId, label, data: clone(dataOf(deckId)) };
    db.backups.unshift(b);
    if (db.backups.length > MAX_BACKUPS) db.backups.length = MAX_BACKUPS;
    return b;
  }
  function doReset() {
    const d = deck();
    const b = makeBackup(d.id, 'リセット前の状態');
    db.decks[d.id] = emptyDeckData();
    ui.session = {};
    addLog({ type: 'reset', backupId: b.id, text: `「${d.name}」をリセットした` });
    save();
    buildOrder();
    toast('リセットしました。設定画面から元に戻せます');
  }
  function doRestore(backupId) {
    const b = db.backups.find(x => x.id === backupId);
    if (!b) { toast('保存された状態が見つかりません'); return; }
    makeBackup(b.deckId, '復元する前の状態');
    db.decks[b.deckId] = clone(b.data);
    ui.session = {};
    addLog({ type: 'restore', deckId: b.deckId, text: `${fmtTime(b.at)} の状態に戻した` });
    save();
    if (b.deckId === ui.deckId) buildOrder();
    toast('元に戻しました');
  }
  function undoLog(i) {
    const l = db.log[i];
    if (!l) return;
    if (l.type === 'reset') {
      ui.modal = { title: 'リセットを取り消しますか?', body: 'リセットする直前の状態に戻します。今の状態も自動で保存されます。', ok: '戻す', action: () => doRestore(l.backupId) };
      return;
    }
    const prevDeck = ui.deckId;
    ui.deckId = l.deckId;
    if (l.type === 'unmiss') {
      if (l.prev && !data().miss[l.id]) data().miss[l.id] = l.prev;
    } else {
      setMark(l.type, l.id, !l.on, { silentLog: true });
    }
    ui.deckId = prevDeck;
    const item = (DECKS.find(x => x.id === l.deckId) || deck()).items[l.id - 1];
    addLog({ type: 'undo', deckId: l.deckId, text: `取り消し: ${l.text}` });
    db.log.splice(i + 1, 1); // 取り消した元の記録を消す
    save();
    toast(`${item ? item.word : ''} を元に戻しました`);
  }

  // ───────── イベント ─────────
  app.addEventListener('click', e => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const a = el.dataset.action;
    const item = current();

    switch (a) {
      case 'flip':
        setFlipped(!ui.flipped);
        if (ui.auto) runAuto();
        return;
      case 'next': go(1); return;
      case 'prev': go(-1); return;
      case 'speak': if (item) speakSide(item, ui.flipped); return;
      case 'speak-example':
        e.stopPropagation();
        if (item) speak(item.example, deck().frontLang);
        return;
      case 'star':
        if (!item) return;
        {
          const on = !isStar(item.id);
          setMark('star', item.id, on);
          // ★苦手を付けたら「わからない」も押したことにする
          if (on && !(ui.session[item.id] && ui.session[item.id].result === 'miss')) judge(item.id, 'miss');
          if (on) ui.flash = 'miss';
          render();
          if (ui.flipped) setFlipped(true);
          // 付けたときは次のカードへ(外したときはそのまま)
          if (on) setTimeout(() => { if (current() === item) go(1); }, 350);
        }
        return;
      case 'learned': {
        if (!item) return;
        const on = !isLearned(item.id);
        setMark('learned', item.id, on);
        if (on) ui.flash = 'ok';
        render();
        if (ui.flipped) setFlipped(true);
        if (on) setTimeout(() => { if (current() === item) go(1); }, 350);
        return;
      }
      case 'shuffle':
        // まだ出ていない単語だけを混ぜ直す(出た単語は復習で)
        { const was = ui.shuffle === 'lap'; ui.shuffle = 'lap'; stopSpeech(); buildOrder(); render(); onCardShown();
          toast(`まだ出ていない${ui.order.length}語を${was ? '混ぜ直しました' : 'シャッフルしました'}`); }
        return;
      case 'random':
        { const was = ui.shuffle === 'free'; ui.shuffle = 'free'; stopSpeech(); buildOrder(); render(); onCardShown();
          toast(was ? '全部をもう一度混ぜました' : 'ランダム(1周とは関係なく全部から出します)'); }
        return;
      case 'new-lap':
        ui.modal = { title: '1周をリセットしますか?', body: 'この周で「出た」記録を消して、全部の単語を混ぜ直します。★苦手・覚えた・復習の記録はそのままです。', ok: 'リセットする',
          action: () => { placeOf().done = []; placeOf().back = []; placeOf().laps = {}; if (placeOf().sub) placeOf().sub = { tag: '', lap: 1, done: [] }; ui.shuffle = 'lap'; buildOrder(); onCardShown(); toast('1周をリセットしました。最初からです'); } };
        render(); return;
      case 'unshuffle':
        if (!ui.shuffle) return;
        ui.shuffle = false; stopSpeech(); buildOrder(item && item.id); render(); toast('番号順にしました'); return;
      case 'dir':
        db.settings.dir = db.settings.dir === 'front' ? 'back' : 'front';
        save(); ui.flipped = false; render(); onCardShown(); return;
      case 'filter-go':
        ui.filter = el.dataset.id; resetRange(); save();
        ui.tab = 'card'; buildOrder(); render(); onCardShown(); return;
      case 'auto':
        if (ui.auto) { stopAuto(); render(); }
        else { ui.auto = true; render(); runAuto(); }
        return;
      case 'judge': {
        if (!item) return;
        const recorded = judge(item.id, el.dataset.r);
        if (recorded) ui.flash = el.dataset.r;
        // 押したら(表でも裏でも)すぐ次のカードへ
        render();
        if (ui.flipped) setFlipped(true);
        if (recorded) setTimeout(() => { if (current() === item) go(1); }, 350);
        return;
      }
      case 'unmiss': if (item) { removeMiss(item.id); render(); if (ui.flipped) setFlipped(true); toast('復習から外しました(設定の「操作の記録」から戻せます)'); } return;
      case 'reset-filter':
        ui.filter = 'all'; resetRange(); save(); buildOrder(); render(); return;
      case 'deck':
        if (el.dataset.id === ui.deckId) return;
        stopSpeech();
        ui.deckId = el.dataset.id; db.activeDeck = ui.deckId; save();
        ui.query = '';
        restorePlace(); render();
        if (ui.tab === 'card') onCardShown();
        return;
      case 'tab':
        if (ui.tab === el.dataset.id) return;
        stopSpeech(); ui.tab = el.dataset.id; render();
        if (ui.tab === 'card') markSeen(current());
        return;
      case 'open-search': stopSpeech(); ui.query = ''; ui.searchFilter = 'all'; ui.searchOpen = true; render(); return;   // 毎回まっさらな状態で開く
      case 'close-search': closeSearch(); return;
      case 'jump': openPeek(Number(el.dataset.id)); return;
      case 'peek-back': if (ui.peek) { stopSpeech(); closePeek(); } return;
      case 'peek-continue': if (ui.peek) { stopSpeech(); continueFrom(ui.peek.id); } return;
      case 'res-star': {
        const id = Number(el.dataset.id); const on = !isStar(id);
        setMark('star', id, on);
        if (on && !(ui.session[id] && ui.session[id].result === 'miss')) judge(id, 'miss');
        el.classList.toggle('on'); return;
      }
      case 'res-learned': { const id = Number(el.dataset.id); setMark('learned', id, !isLearned(id)); el.classList.toggle('on'); return; }
      case 'section':
        // 項目を切り替える:その項目の続き(並び・1周の進み具合)から
        stopSpeech();
        db.settings.ranges[ui.deckId] = { start: Number(el.dataset.s), end: Number(el.dataset.e) };
        save(); if (!el.dataset.stay) ui.tab = 'card'; restorePlace(); render(); if (ui.tab === 'card') onCardShown(); return;
      case 'block': {
        const before = placeKey();
        db.settings.ranges[ui.deckId] = { start: Number(el.dataset.s), end: Number(el.dataset.e) };
        if (placeKey() !== before) restorePlace();
        save(); ui.filter = 'all'; ui.tab = 'card'; buildOrder(); render(); onCardShown(); return;
      }
      case 'ask-reset':
        ui.modal = { title: `「${deck().name}」をリセットしますか?`, body: '★苦手・覚えた・判定・毎日の記録を消します。今の状態は自動で保存され、あとから戻せます。', ok: 'リセットする', danger: true, action: doReset };
        render(); return;
      case 'ask-restore': {
        const id = Number(el.dataset.id);
        ui.modal = { title: 'この状態に戻しますか?', body: '今の状態も自動で保存されるので、また戻すこともできます。', ok: '戻す', action: () => doRestore(id) };
        render(); return;
      }
      case 'export': {
        const text = JSON.stringify({ app: 'kotobacho', v: 1, at: Date.now(), decks: db.decks, settings: db.settings, log: db.log });
        const box = app.querySelector('#export-box');
        const fallback = () => { box.hidden = false; box.value = text; box.select(); toast('自動でコピーできなかったので、下の文字を選んでコピーしてください'); };
        try { navigator.clipboard.writeText(text).then(() => toast('記録をコピーしました。メモ帳などに貼って残してください'), fallback); }
        catch (err) { fallback(); }
        return;
      }
      case 'switch-profile': stopSpeech(); if (window.KOTOBA_SWITCH) window.KOTOBA_SWITCH(); return;
      case 'toggle-import': ui.importOpen = !ui.importOpen; render(); return;
      case 'import': {
        let obj;
        try { obj = JSON.parse(app.querySelector('#import-box').value); } catch (err) { obj = null; }
        if (!obj || obj.app !== 'kotobacho' || typeof obj.decks !== 'object') { toast('読み込めませんでした。コピーした文字をそのまま貼ってください'); return; }
        ui.modal = {
          title: '記録を読み込みますか?', body: '今の記録は「保存された状態」に残してから、貼り付けた記録に置き換えます。', ok: '読み込む',
          action: () => {
            Object.keys(db.decks).forEach(id => makeBackup(id, '読み込む前の状態'));
            db.decks = obj.decks;
            if (obj.settings) db.settings = Object.assign(db.settings, obj.settings);
            if (Array.isArray(obj.log)) db.log = obj.log;
            addLog({ type: 'import', text: '記録を読み込んだ' });
            ui.session = {}; ui.importOpen = false;
            save(); buildOrder(); toast('記録を読み込みました');
          }
        };
        render(); return;
      }
      case 'undo': undoLog(Number(el.dataset.i)); render(); return;
      case 'modal-cancel': ui.modal = null; render(); return;
      case 'modal-ok': { const fn = ui.modal && ui.modal.action; ui.modal = null; if (fn) fn(); render(); return; }
    }
  });

  app.addEventListener('input', e => {
    const k = e.target.dataset.input;
    if (k === 'query') { ui.query = e.target.value; refreshResults(); }
    if (k === 'rateEn' || k === 'rateJa') {
      db.settings[k] = Number(e.target.value); save();
      const span = e.target.parentElement.querySelector('span');
      if (span) span.textContent = db.settings[k].toFixed(1) + 'x';
    }
  });

  app.addEventListener('change', e => {
    const k = e.target.dataset.input;
    if (k === 'range-start' || k === 'range-end') {
      const d0 = deck();
      const n = d0.items.length;
      const r = range();
      let v = Math.round(Number(e.target.value)) || 1;
      v = Math.max(1, Math.min(n, v));
      const before = placeKey();
      const other = k === 'range-start' ? r.end : r.start;   // 動かしていない側
      if (k === 'range-start') r.start = v; else r.end = v;
      if (r.start > r.end) [r.start, r.end] = [r.end, r.start];
      if (d0.sections && secIndexOf(r.start) !== secIndexOf(r.end)) {   // 項目をまたぐ範囲は、今の項目の中に収める(混ぜない)
        const sec = d0.sections[secIndexOf(other)];
        r.start = Math.max(sec.s, Math.min(r.start, sec.e)); r.end = Math.max(sec.s, Math.min(r.end, sec.e));
      }
      db.settings.ranges[ui.deckId] = r;
      save(); stopSpeech();
      if (placeKey() !== before) restorePlace(); else buildOrder();
      render(); onCardShown();
    }
    if (k === 'filter') { ui.filter = e.target.value; stopSpeech(); buildOrder(); render(); onCardShown(); }
    if (k === 'search-filter') { ui.searchFilter = e.target.value; render(); }
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (ui.modal) { ui.modal = null; render(); }
      else if (ui.searchOpen) closeSearch();
    }
  });

  // 声の一覧は遅れて読み込まれることがある
  if (synth && synth.onvoiceschanged !== undefined) synth.onvoiceschanged = () => {};

  // ───────── 起動 ─────────
  DECKS.forEach(x => pruneDays(x.id));
  stampChanges(true);
  save();
  restorePlace();
  render();
  markSeen(current());
  cloudStart();
};
