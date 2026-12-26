/* 自動登入（261226b 試作版）
   ------------------------------------------------------------
   網頁不能操作別的網站，所以填帳密、按登入登出由自己做的 Chrome 擴充功能（extension/）代勞。
   這裡只負責：設定對應的 TOTP、把當下需要的那一份交給擴充功能。
   - 只有加密的連結收藏能用
   - 帳密與驗證碼等擴充功能開口要才給，TOTP 金鑰永遠不給，只給算好的驗證碼
   - 卡片解鎖著就能按登入，不再問主密碼；何時上鎖照卡片自己的規則（261226f） */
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
    var who = '「' + (item.name || '未命名') + '」';
    if (remote) Clip.toast(who + '已送到另一個設定檔');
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
      if (m.type === 'busy') { Clip.toast((remote ? '另一個設定檔的' : '') + '登入助手還在忙上一個，' + who + '這次沒有執行。等它完成再按', true); return; }
      if (m.type === 'done') {
        if (m.text) Clip.toast(who + String(m.text).split('\n')[0], !m.ok);
        if (!m.ok) return;         // 失敗時可以在助手視窗再試一次，先不收
        run.totp = null;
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

  /** 已經設好位置、可以拿來比照的其他筆。鎖著的卡片讀不到，只回報有幾張 */
  function samples(itemId) {
    var out = { list: [], locked: 0 };
    DB.raw().tabs.forEach(function (t) {
      if (t.type === 'totp' || t.encrypted !== true) return;
      var list = ui.entries(t);
      if (!list) { out.locked++; return; }
      list.forEach(function (x) { if (x.id !== itemId && canUse(t, x) && ready(x)) out.list.push({ tab: t, item: x }); });
    });
    return out;
  }

  /** 照抄別筆的位置，只把網址換成這一筆的。登入頁在別的主機上的（例如共用的登入網站）維持原樣 */
  function copyFields(src, item) {
    var from = new URL(src.urls[0].url), to = new URL(item.urls[0].url), out = {};
    Object.keys(src.auto.f).forEach(function (k) {
      var v = src.auto.f[k], u = new URL(v.o), o = v.o;
      if (u.origin === from.origin) o = to.origin;
      // 網址寫 http、網站自己轉到 https 這種：主機換掉，其他照記下來的
      else if (u.hostname === from.hostname) o = u.protocol + '//' + to.hostname + (u.port ? ':' + u.port : '');
      out[k] = { s: v.s, o: o, p: v.p, x: v.x };
    });
    return out;
  }

  /** 設定：先選對應的 TOTP 帳號，再比照別筆，或到網頁上點選位置 */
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

    var from = samples(item.id), pick = document.createElement('select');
    pick.id = 'alFrom';
    pick.className = 'al-select';
    var pl = document.createElement('label');
    pl.textContent = '欄位與按鈕的位置';
    pl.htmlFor = 'alFrom';
    [ready(item) ? '用這一筆目前的，再到網頁上調整' : '自己到網頁上點選'].concat(from.list.map(function (s) {
      return '比照「' + (s.item.name || '未命名') + '」（' + (s.tab.title || '未命名') + '）';
    })).forEach(function (text, i) {
      var o = document.createElement('option');
      o.value = i ? String(i - 1) : '';
      o.textContent = text;
      pick.appendChild(o);
    });
    if (from.list.length) { wrap.appendChild(pl); wrap.appendChild(pick); }

    var hint = document.createElement('div');
    hint.className = 'field-hint al-hint';
    wrap.appendChild(hint);
    var save = null;
    function explain() {
      hint.textContent = (locked ? '有 TOTP 卡還鎖著。要選裡面的帳號，先取消、解鎖那張卡再回來。' : '') +
        (pick.value
          ? '同一套系統、只有網址不同時用。只抄位置，網址和帳號密碼用這一筆自己的' +
            (ready(item) ? '；這一筆原本的位置會換掉。' : '。')
          : '接著會打開這一筆的第一條網址，照登入助手的指示，在網頁上點選帳號欄、密碼欄與登入鈕。' +
            (from.locked ? '要比照鎖著的卡片裡的網站，先解鎖那張卡。' : ''));
      if (save) save.textContent = pick.value ? '套用' : '存檔並設定位置';
    }
    pick.addEventListener('change', explain);
    explain();

    ui.show({
      title: '自動登入設定：' + (item.name || '未命名'),
      body: wrap,
      noEscape: true,
      buttons: [
        { text: '取消', onClick: ui.close },
        { text: '存檔並設定位置', cls: 'btn-primary', onClick: function () {
          var now = live(tab.id, item.id);
          if (!now) { Clip.toast('卡片已經鎖定，請先解鎖', true); return; }
          var s = pick.value ? from.list[+pick.value] : null;
          var src = s && live(s.tab.id, s.item.id);
          if (s && !(src && ready(src.item))) { Clip.toast('要比照的那一筆已經鎖定或改掉了，請重新按設定', true); return; }
          var v = sel.value.split('|');
          var f = src ? copyFields(src.item, now.item) : now.item.auto && now.item.auto.f;
          now.item.auto = DB.normalizeAuto({ totp: sel.value ? { tab: v[0], id: v[1] } : null, f: f });
          ui.setEntries(now.tab, now.list);
          ui.close();
          ui.save(now.tab).then(function () {
            if (!src) { start('setup', now.tab, now.item, null); return; }
            DB.refresh();
            Clip.toast('已比照「' + (src.item.name || '未命名') + '」，可以直接按登入' +
              (f.otp && !sel.value ? '。還沒選 TOTP 帳號，驗證碼要自己輸入' : ''));
          });
        } }
      ]
    });
    save = document.querySelector('#modalFooter .btn-primary');
  }

  /** 登入：卡片解鎖著就直接做。TOTP 卡鎖著時算不出驗證碼，請使用者解鎖那一張，之後就不用再輸入 */
  function login(tab, item) {
    if (!runtime() && !RemoteLink.connected()) { showInstall(); return; }
    var link = item.auto.totp;
    if (!link) { go(null); return; }
    var card = DB.findTab(link.tab);
    if (!card || card.type !== 'totp') { lost(); return; }
    if (DB.isVaultTab(card) && !Vault.isCardUnlocked(card.id)) {
      ui.open(card, read, '驗證碼在「' + (card.title || '未命名') + '」，那張卡片還鎖著。解鎖一次就好，之後登入不會再問。');
      return;
    }
    read();

    function lost() { Clip.toast('找不到對應的 TOTP 帳號，請按「設定」重選', true); }

    function read() {
      // 剛解鎖時畫面用的明文可能還沒解回來，所以直接解這一次要用的
      var now = DB.findTab(link.tab);
      if (!now) { lost(); return; }
      (DB.isVaultTab(now) ? Vault.decryptFor(now.id, now.enc) : Promise.resolve(ui.entries(now))).then(function (list) {
        var hit = (list || []).filter(function (x) { return x && x.id === link.id; })[0];
        var t = hit && DB.totpNormalizeEntry(hit);
        if (t) go(t); else lost();
      }, lost);
    }

    function go(t) {
      var now = live(tab.id, item.id);
      if (!now) { Clip.toast('卡片已經鎖定，請先解鎖', true); return; }
      start('login', now.tab, now.item, t);
    }
  }

  function logout(tab, item) { start('logout', tab, item, null); }

  window.AutoLogin = {
    setUI: setUI, canUse: canUse, ready: ready, canLogout: canLogout,
    setup: setup, login: login, logout: logout, EXT_ID: EXT_ID,
    connect: connect, installed: installed, installSteps: installSteps
  };
})();
