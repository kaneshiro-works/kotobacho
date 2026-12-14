/*
  入口(合言葉と名前)
  - この端末で初めて開いたときだけ、合言葉と名前を入れます。
  - 一度入ると、この端末では次から何も入れずにそのまま開きます。
  - 記録は名前ごとに分かれます(同じ名前を入れると、その人の記録に入ります)。
  - インターネットにつながっていなくても動きます。

  合言葉を変えたいとき:PASS_HASH を、新しい合言葉の
  「kotobacho:新しい合言葉」の SHA-256 の値に書きかえてください。
  ※ ページの中で確かめているだけなので、本格的な鍵ではありません。
*/
(() => {
  'use strict';
  const PASS_HASH = '8b735e130b028095fd808447eed4379f4bb4eaae078fda9b58c27abfac8e398c';
  const PKEY = 'kotobacho_profiles';
  const KKEY = 'kotobacho_key';      // 鍵をかけた単語データを開く鍵(合言葉から作る)

  // ── 鍵をかけた単語データ(公開サイト用) ──
  // window.KOTOBA_ENCRYPTED = { salt, iter, decks: [{ iv, data }] } (base64)
  const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const toB64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
  async function keyFromPass(pass) {
    const enc = window.KOTOBA_ENCRYPTED;
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: b64(enc.salt), iterations: enc.iter, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, true, ['decrypt']);
  }
  async function openDecks(key) {
    const enc = window.KOTOBA_ENCRYPTED;
    if (!enc || window.__kotobaDecksOpened) return true;   // 2回開いて同じ単語帳が2つ並ばないように
    window.KOTOBA_DECKS = window.KOTOBA_DECKS || [];
    const opened = [];
    for (const d of enc.decks) {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(d.iv) }, key, b64(d.data));
      opened.push(JSON.parse(new TextDecoder().decode(plain)));
    }
    // 鍵つきデッキを先頭に(英単語が最初に来るように)
    if (window.__kotobaDecksOpened) return true;
    window.__kotobaDecksOpened = true;
    window.KOTOBA_DECKS = opened.concat(window.KOTOBA_DECKS);
    return true;
  }
  async function storedKey() {
    try {
      const raw = localStorage.getItem(KKEY);
      if (!raw) return null;
      return await crypto.subtle.importKey('raw', b64(raw), 'AES-GCM', false, ['decrypt']);
    } catch (e) { return null; }
  }

  // 小さな SHA-256(ファイルを直接開いたときも動くように自前で計算)
  function sha256(str) {
    const bytes = Array.from(new TextEncoder().encode(str));
    const K = [], H = [];
    const isPrime = n => { for (let i = 2; i * i <= n; i++) if (n % i === 0) return false; return true; };
    for (let n = 2, c = 0; c < 64; n++) if (isPrime(n)) {
      if (c < 8) H[c] = (Math.pow(n, 1 / 2) % 1) * 4294967296 | 0;
      K[c++] = (Math.pow(n, 1 / 3) % 1) * 4294967296 | 0;
    }
    const len = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    for (let i = 7; i >= 0; i--) bytes.push(i > 3 ? 0 : (len >>> (i * 8)) & 255);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let o = 0; o < bytes.length; o += 64) {
      const w = [];
      for (let i = 0; i < 16; i++) w[i] = (bytes[o + i * 4] << 24) | (bytes[o + i * 4 + 1] << 16) | (bytes[o + i * 4 + 2] << 8) | bytes[o + i * 4 + 3];
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
        const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    return H.map(x => (x >>> 0).toString(16).padStart(8, '0')).join('');
  }

  function loadP() {
    try { return Object.assign({ unlocked: false, current: null, names: [] }, JSON.parse(localStorage.getItem(PKEY)) || {}); }
    catch (e) { return { unlocked: false, current: null, names: [] }; }
  }
  function saveP(p) { try { localStorage.setItem(PKEY, JSON.stringify(p)); } catch (e) {} }

  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const cleanName = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 20);

  function start(name) {
    if (window.__kotobaStarted) return;   // 「はじめる」を2回押しても1回だけ動かす
    window.__kotobaStarted = true;
    const g = document.getElementById('gate');
    if (g) g.remove();
    window.KOTOBA_PROFILE = name;
    window.KOTOBA_START();
  }
  function enter(name) {
    const p = loadP();
    p.unlocked = true;
    p.current = name;
    if (!p.names.includes(name)) p.names.push(name);
    saveP(p);
    start(name);
  }

  // ほかの画面から呼ぶ:名前の切り替え
  window.KOTOBA_SWITCH = () => {
    const p = loadP();
    p.current = null;
    saveP(p);
    location.reload();
  };

  function showGate(p) {
    const app = document.getElementById('app');
    app.innerHTML = '';
    const el = document.createElement('div');
    el.id = 'gate';
    el.innerHTML = `
      <form class="gate-card" autocomplete="off">
        <div class="gate-logo">ことば帳</div>
        ${p.unlocked ? `
          <h1>だれが使いますか?</h1>
          ${p.names.length ? `<div class="gate-names">${p.names.map(n => `<button type="button" class="gate-name" data-name="${esc(n)}">${esc(n)}</button>`).join('')}</div>
          <p class="gate-or">または新しい名前で始める</p>` : ''}
        ` : `
          <h1>はじめに</h1>
          <p class="gate-lead">この端末で使うのは初めてです。合言葉と名前を入れてください。次からは入力なしで開きます。</p>
          <label>合言葉<input type="password" name="pass" required></label>
        `}
        <label>名前<input type="text" name="name" maxlength="20" placeholder="記録は名前ごとに分かれます" ${p.unlocked && p.names.length ? '' : 'required'}></label>
        <p class="gate-err" hidden></p>
        <button class="gate-go" type="submit">はじめる</button>
        <p class="gate-note">同じ名前を入れると、その名前の記録の続きから始まります。</p>
      </form>`;
    document.body.appendChild(el);
    const form = el.querySelector('form');
    const err = el.querySelector('.gate-err');
    const showErr = m => { err.textContent = m; err.hidden = false; };
    const ready = () => window.__kotobaOpening || Promise.resolve();
    el.querySelectorAll('.gate-name').forEach(b => b.addEventListener('click', async () => { if (b.disabled) return; b.disabled = true; await ready(); enter(b.dataset.name); }));
    // 名前を選ぶだけのとき(合言葉は入力済み)は、鍵つきデータを先に開いておく
    if (p.unlocked && window.KOTOBA_ENCRYPTED && !window.__kotobaOpened) {
      window.__kotobaOpened = true;
      window.__kotobaOpening = storedKey().then(k => k ? openDecks(k) : Promise.reject()).catch(() => relock());
    }
    let busy = false;
    const go = el.querySelector('.gate-go');
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (busy) return;
      busy = true; go.disabled = true; go.textContent = '開いています…';
      try { await submit(); } finally { busy = false; go.disabled = false; go.textContent = 'はじめる'; }
    });
    async function submit() {
      const pass = p.unlocked ? null : form.pass.value.trim();
      if (pass !== null && sha256('kotobacho:' + pass) !== PASS_HASH) { showErr('合言葉がちがいます'); return; }
      const name = cleanName(form.name.value);
      if (!name) { showErr('名前を入れてください'); return; }
      if (window.KOTOBA_ENCRYPTED && pass !== null) {
        try {
          const key = await keyFromPass(pass);
          await openDecks(key);
          localStorage.setItem(KKEY, toB64(await crypto.subtle.exportKey('raw', key)));
        } catch (err) { showErr('単語データを開けませんでした。合言葉を確かめてください'); return; }
      }
      await ready();
      enter(name);
    }
    const first = el.querySelector('input');
    if (first) first.focus();
  }

  // 合言葉が変わったなど、鍵が合わないときは最初の画面に戻す
  function relock() {
    const p = loadP();
    p.unlocked = false; p.current = null;
    saveP(p);
    try { localStorage.removeItem(KKEY); } catch (e) {}
    const g = document.getElementById('gate');
    if (g) g.remove();
    showGate(p);
  }

  window.addEventListener('DOMContentLoaded', async () => {
    const p = loadP();
    if (!(p.unlocked && p.current)) { showGate(p); return; }
    if (window.KOTOBA_ENCRYPTED) {
      if (!window.crypto || !crypto.subtle) { document.getElementById('app').textContent = 'このブラウザでは開けません。https のページで開いてください。'; return; }
      try {
        const k = await storedKey();
        if (!k) throw new Error('no key');
        await openDecks(k);
        window.__kotobaOpened = true;
      } catch (e) { relock(); return; }
    }
    start(p.current);
  });
})();
