/* 自動登入（261226b 試作版）
   ------------------------------------------------------------
   網頁不能操作別的網站，所以填帳密、按登入登出由自己做的 Chrome 擴充功能（extension/）代勞。
   這裡只負責：設定對應的 TOTP、驗主密碼、把當下需要的那一份交給擴充功能。
   - 只有加密的連結收藏能用
   - 帳密與驗證碼等擴充功能開口要才給，TOTP 金鑰永遠不給，只給算好的驗證碼
   - 登入成功就把卡片鎖上 */
(function () {
  'use strict';

  var EXT_ID = 'iloillamjcdbaoamejnimajpeicgcacl';   // 由 extension/manifest.json 的 key 決定，不會變
  var ui = null;       // app.js 注入
  var current = null;  // 進行中的那一次 { port, totp }

  function setUI(x) { ui = x; }

  function runtime() {
    var c = window.chrome;
    return c && c.runtime && c.runtime.connect ? c.runtime : null;
  }

  /** 卡片上要不要出現「自動登入」那一列 */
  function canUse(tab, item) {
    var url = item.urls && item.urls[0] && item.urls[0].url;
    return tab.encrypted === true && /^https?:/i.test(url || '') && !!item.user && !!item.pass;
  }
  function ready(item) {
    var f = item.auto && item.auto.f;
    return !!(f && f.user && f.pass && f.login);
  }
  function canLogout(item) { return ready(item) && !!item.auto.f.logout; }

  /** 接上登入助手。這個網頁碰不到擴充功能時回 null */
  function connect() {
    var rt = runtime();
    if (!rt) return null;
    try { return rt.connect(EXT_ID, { name: 'login-helper' }); } catch (e) { return null; }
  }

  /** 有沒有裝。用別的名字連，助手會直接掛斷，不會開視窗；沒裝的話瀏覽器會回報錯誤 */
  function installed() {
    return new Promise(function (ok) {
      var rt = runtime(), port;
      if (!rt) { ok(false); return; }
      try { port = rt.connect(EXT_ID, { name: 'probe' }); } catch (e) { ok(false); return; }
      port.onDisconnect.addListener(function () { ok(!rt.lastError); });
      setTimeout(function () { ok(false); }, 5000);
    });
  }

  function installSteps(lastStep) {
    var box = document.createElement('div');
    box.style.cssText = 'line-height:1.85;color:var(--text-dim);font-size:13px';
    box.innerHTML =
      '自動登入要靠一個自己做的 Chrome 擴充功能，這個設定檔還沒裝（或剛裝好還沒重新整理）。<br><br>' +
      '1. <a href="extension/login-helper.zip" download>下載登入助手</a><br>' +
      '2. 開一個新分頁，在網址列貼上 <b>chrome://extensions</b> ' +
      '<button type="button" class="link-mini al-path">複製路徑</button>，按 Enter<br>' +
      '3. 打開右上角的「開發人員模式」<br>' +
      '4. 把下載的 zip 拖進那一頁；沒反應的話，先解壓縮，再按「載入未封裝項目」選那個資料夾<br>' +
      '5. ' + lastStep;
    // Chrome 不讓一般網頁開 chrome:// 開頭的頁面，只能幫忙複製
    box.querySelector('.al-path').addEventListener('click', function (e) {
      Clip.copy('chrome://extensions', e.currentTarget, '路徑');
    });
    return box;
  }

  function showInstall() {
    ui.show({
      title: '要先裝登入助手',
      body: installSteps('回到這裡<b>重新整理</b>，再按一次'),
      buttons: [
        { text: '網站要開在別的設定檔', onClick: RemoteLink.dialog },
        { text: '知道了', cls: 'btn-primary', onClick: ui.close }
      ]
    });
  }

  /** 現在資料裡的那一筆。鎖著或已經刪掉回 null */
  function live(tabId, itemId) {
    var tab = DB.findTab(tabId);
    var list = tab && ui.entries(tab);
    var item = (list || []).filter(function (x) { return x.id === itemId; })[0];
    return item ? { tab: tab, item: item, list: list } : null;
  }

  /** @param {Object|null} totp 這一次要用的 TOTP 帳號（只留在記憶體，成功或關掉就丟） */
  function start(mode, tab, item, totp) {
    // 連著另一個設定檔時，一律交給那一邊；這裡只換了傳話的路，能給什麼仍由下面的 answer 決定
    var remote = RemoteLink.connected();
    var port = remote ? RemoteLink.open() : connect();
    if (!port) { showInstall(); return; }
    if (remote) Clip.toast('已送到另一個設定檔');
    var run = current = { port: port, totp: totp };
    var tabId = tab.id, itemId = item.id;

    port.onDisconnect.addListener(function () {
      var err = !remote && runtime().lastError;      // 讀一次，不然主控台會多一行紅字
      run.totp = null;
      if (current === run) current = null;
      if (err) showInstall();
    });

    port.onMessage.addListener(function (m) {
      if (!m) return;
      if (m.type === 'busy') { Clip.toast((remote ? '另一個設定檔的' : '') + '登入助手視窗還開著，先處理完或關掉它', true); return; }
      if (m.type === 'done') {
        if (!m.ok) return;         // 失敗時可以在助手視窗再試一次，先不收
        run.totp = null;
        if (mode === 'login' && Vault.isCardUnlocked(tabId)) { Vault.lockCard(tabId); DB.refresh(); }
        return;
      }
      if (m.type !== 'ask') return;
      answer(m.what).then(function (v) {
        port.postMessage({ type: 'answer', id: m.id, value: v });
      }, function (e) {
        port.postMessage({ type: 'answer', id: m.id, error: e.message });
      });
    });

    function answer(what) {
      var now = live(tabId, itemId);
      if (!now) return Promise.reject(new Error('卡片已經鎖定。請回便籤工具解鎖，再重來一次'));
      if (mode === 'login' && what === 'cred') {
        return Promise.resolve({ user: now.item.user, pass: now.item.pass });
      }
      if (mode === 'login' && what === 'code' && run.totp) {
        var t = run.totp, ms = Date.now();
        return DB.totpCode(t.secret, DB.totpCounter(ms, t.period), t.digits, t.algo).then(function (c) {
          return { code: c, left: t.period - Math.floor(ms / 1000) % t.period };
        });
      }
      if (mode === 'setup' && what && what.save) {
        var auto = DB.normalizeAuto({ totp: now.item.auto && now.item.auto.totp, f: what.save });
        now.item.auto = auto;
        ui.setEntries(now.tab, now.list);
        return ui.save(now.tab).then(function () { return true; });
      }
      return Promise.reject(new Error('這個動作不支援'));
    }

    port.postMessage({ type: 'start', mode: mode, item: {
      id: itemId, name: item.name, url: item.urls[0].url,
      f: (item.auto && item.auto.f) || {}, hasOtp: !!totp
    } });
  }

  function totpCards() {
    return DB.raw().tabs.filter(function (t) { return t.type === 'totp'; });
  }

  /** 設定：先選對應的 TOTP 帳號，再到網頁上點選位置 */
  function setup(tab, item) {
    var wrap = document.createElement('div');
    var l = document.createElement('label');
    l.textContent = '對應的 TOTP 帳號（好幾個網站可以選同一個）';
    l.htmlFor = 'alTotp';
    var sel = document.createElement('select');
    sel.id = 'alTotp';
    sel.className = 'al-select';
    var cur = (item.auto && item.auto.totp) || null;
    var hasCur = false, locked = 0;

    function opt(value, text) {
      var o = document.createElement('option');
      o.value = value;
      o.textContent = text;
      sel.appendChild(o);
      if (cur && value === cur.tab + '|' + cur.id) { o.selected = true; hasCur = true; }
    }
    opt('', '不使用');
    totpCards().forEach(function (t) {
      var list = ui.entries(t);
      if (!list) { locked++; return; }
      list.forEach(function (x) { opt(t.id + '|' + x.id, (x.name || '未命名') + '（' + t.title + '）'); });
    });
    if (cur && !hasCur) opt(cur.tab + '|' + cur.id, locked ? '維持原本的設定（TOTP 卡鎖著，看不到名稱）' : '原本的帳號已經找不到，請重選');
    wrap.appendChild(l);
    wrap.appendChild(sel);

    var hint = document.createElement('div');
    hint.className = 'field-hint al-hint';
    hint.textContent = (locked ? '有 TOTP 卡還鎖著。要選裡面的帳號，先取消、解鎖那張卡再回來。' : '') +
      '接著會打開這一筆的第一條網址，照登入助手的指示，在網頁上點選帳號欄、密碼欄與登入鈕。';
    wrap.appendChild(hint);

    ui.show({
      title: '自動登入設定：' + (item.name || '未命名'),
      body: wrap,
      noEscape: true,
      buttons: [
        { text: '取消', onClick: ui.close },
        { text: '存檔並設定位置', cls: 'btn-primary', onClick: function () {
          var now = live(tab.id, item.id);
          if (!now) { Clip.toast('卡片已經鎖定，請先解鎖', true); return; }
          var v = sel.value.split('|');
          now.item.auto = DB.normalizeAuto({
            totp: sel.value ? { tab: v[0], id: v[1] } : null,
            f: now.item.auto && now.item.auto.f
          });
          ui.setEntries(now.tab, now.list);
          ui.close();
          ui.save(now.tab).then(function () { start('setup', now.tab, now.item, null); });
        } }
      ]
    });
  }

  /** 登入：每次都要主密碼。TOTP 卡只在記憶體打開那一次，不改變它的鎖定狀態 */
  function login(tab, item) {
    if (!runtime() && !RemoteLink.connected()) { showInstall(); return; }
    var wrap = document.createElement('div');
    var pw = ui.input(wrap, '主密碼', 'password', '');
    var err = document.createElement('div');
    err.className = 'key-err';
    err.hidden = true;
    wrap.appendChild(err);
    var busy = false;

    function fail(text) { busy = false; err.textContent = text; err.hidden = false; pw.select(); }

    function go() {
      if (busy) return;
      if (!pw.value) { fail('請先輸入主密碼'); return; }
      busy = true;
      err.hidden = true;
      Vault.verifyCard(tab.vault, pw.value).then(function () {
        var link = item.auto.totp;
        if (!link) return null;
        var card = DB.findTab(link.tab);
        if (!card || card.type !== 'totp') throw new Error('totp');
        return Vault.openOnce(card.vault, card.enc, pw.value).then(function (list) {
          var hit = (list || []).filter(function (x) { return x && x.id === link.id; })[0];
          var t = hit && DB.totpNormalizeEntry(hit);
          if (!t) throw new Error('totp');
          return t;
        });
      }).then(function (t) {
        var now = live(tab.id, item.id);
        if (!now) { fail('卡片已經鎖定，請先取消並解鎖'); return; }
        ui.close();
        start('login', now.tab, now.item, t);
      }, function (e) {
        fail(e && e.message === 'totp' ? '找不到對應的 TOTP 帳號，請按「設定」重選' : '主密碼不正確');
      });
    }

    pw.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
    ui.show({
      title: '登入：' + (item.name || '未命名'),
      body: wrap,
      noEscape: true,
      buttons: [
        { text: '取消', onClick: ui.close },
        { text: '登入', cls: 'btn-primary', onClick: go }
      ]
    });
  }

  function logout(tab, item) { start('logout', tab, item, null); }

  window.AutoLogin = {
    setUI: setUI, canUse: canUse, ready: ready, canLogout: canLogout,
    setup: setup, login: login, logout: logout, EXT_ID: EXT_ID,
    connect: connect, installed: installed, installSteps: installSteps
  };
})();
