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
  var batch = null;    // 進行中的一鍵登入／登出

  function setUI(x) { ui = x; }

  function runtime() {
    var c = window.chrome;
    return c && c.runtime && c.runtime.connect ? c.runtime : null;
  }

  /** 卡片上要不要出現「自動登入」那一列 */
  function canUse(tab, item) {
    var url = item.urls && item.urls[0] && item.urls[0].url;
    return tab.encrypted === true && /^https?:/i.test(url || '');
  }
  /* 登入和登出各自獨立：只設其中一邊也可以用（261226o） */
  function hasCred(item) { return !!item.user && !!item.pass; }
  function ready(item) {
    var f = item.auto && item.auto.f;
    return hasCred(item) && !!(f && f.user && f.pass && f.login);
  }
  function canLogout(item) { return !!(item.auto && item.auto.f && item.auto.f.logout); }
  /** 登入或登出，至少有一邊能用 */
  function usable(item) { return ready(item) || canLogout(item); }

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

  /**
   * @param {Object|null} totp 這一次要用的 TOTP 帳號（只留在記憶體，成功或關掉就丟）
   * @param {Object} [job] 一鍵登入／登出的其中一筆 { remote, no, of, all, end(kind, text) }。
   *   all：這一筆和後面每一筆的網站（只有網址的主機），助手一次問完允不允許。
   *   kind：ok 成功、unsure 不能確定、fail 失敗；halt 做到一半要整批停、none 還沒做就要整批停
   */
  function start(mode, tab, item, totp, job) {
    // 連著另一個設定檔時，一律交給那一邊；這裡只換了傳話的路，能給什麼仍由下面的 answer 決定
    var remote = RemoteLink.connected();
    // 整批做到一半斷線，不能改成在這個設定檔登入
    if (job && job.remote !== remote) { job.end('none', '跟另一個設定檔的連線斷了'); return null; }
    var port = remote ? RemoteLink.open() : connect();
    if (!port) { if (job) job.end('none', '找不到登入助手'); else showInstall(); return null; }
    var who = '「' + (item.name || '未命名') + '」';
    if (remote && !job) Clip.toast(who + '已送到另一個設定檔');
    var run = current = { port: port, totp: totp };
    var tabId = tab.id, itemId = item.id, told = false;
    function tell(kind, text) { told = true; job.end(kind, text); }

    port.onDisconnect.addListener(function (why) {
      var err = !remote && runtime().lastError;      // 讀一次，不然主控台會多一行紅字
      run.totp = null;
      if (current === run) current = null;
      if (job) {
        if (told) return;
        if (err || why === 'none') tell('none', '找不到登入助手');
        else if (remote && !RemoteLink.connected()) tell('halt', '做到一半連線斷了，請看一眼網站');
        else if (run.asking) tell('none', '還沒允許網站，助手視窗就關掉了');
        else tell('halt', '助手視窗被關掉，做到一半，請看一眼網站');
        return;
      }
      if (err) showInstall();
    });

    port.onMessage.addListener(function (m) {
      if (!m) return;
      if (m.type === 'busy' && job) { tell('none', '登入助手還在忙別的，處理完或關掉它的視窗再做'); return; }
      if (m.type === 'busy') { Clip.toast((remote ? '另一個設定檔的' : '') + '登入助手還在忙上一個，' + who + '這次沒有執行。等它完成再按', true); return; }
      if (m.type === 'allow') { run.asking = !!m.on; return; }
      if (m.type === 'done') {
        if (m.none && job) { tell('none', String(m.text || '')); return; }
        if (m.ok) run.totp = null;         // 失敗時可以在助手視窗再試一次，先不收
        if (job) { tell(m.unsure ? 'unsure' : m.ok ? 'ok' : 'fail', String(m.text || '').split('\n')[0]); return; }
        if (m.text) Clip.toast(who + String(m.text).split('\n')[0], !m.ok);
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
      if (mode === 'login' && what === 'code' && run.totp) return codeOf(run.totp);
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
      f: (item.auto && item.auto.f) || {}, hasOtp: !!totp, hasCred: hasCred(item), no: job ? job.no : 0, of: job ? job.of : 0,
      all: job ? job.all : null
    } });
    return run;
  }

  /** 現在這一組驗證碼，和還剩幾秒 */
  function codeOf(t) {
    var ms = Date.now();
    return DB.totpCode(t.secret, DB.totpCounter(ms, t.period), t.digits, t.algo).then(function (c) {
      return { code: c, left: t.period - Math.floor(ms / 1000) % t.period };
    });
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
      list.forEach(function (x) { if (x.id !== itemId && canUse(t, x) && usable(x)) out.list.push({ tab: t, item: x }); });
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
    if (batch) { Clip.toast('一鍵' + batch.word + '還在進行', true); return; }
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
    // 沒有帳號密碼的只能設登出，用不到驗證碼
    if (hasCred(item) || cur) { wrap.appendChild(l); wrap.appendChild(sel); }

    var from = samples(item.id), pick = document.createElement('select');
    pick.id = 'alFrom';
    pick.className = 'al-select';
    var pl = document.createElement('label');
    pl.textContent = '欄位與按鈕的位置';
    pl.htmlFor = 'alFrom';
    [usable(item) ? '用這一筆目前的，再到網頁上調整' : '自己到網頁上點選'].concat(from.list.map(function (s) {
      return '比照「' + (s.item.name || '未命名') + '」（' + (s.tab.title || '未命名') + (!ready(s.item) ? '，只有登出' : !canLogout(s.item) ? '，只有登入' : '') + '）';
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
            (usable(item) ? '；這一筆原本的位置會換掉。' : '。')
          : '接著會打開這一筆的第一條網址，照登入助手的指示，在網頁上點選位置。登入和登出可以只設其中一邊。' +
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
          if (s && !(src && usable(src.item))) { Clip.toast('要比照的那一筆已經鎖定或改掉了，請重新按設定', true); return; }
          var v = sel.value.split('|');
          var f = src ? copyFields(src.item, now.item) : now.item.auto && now.item.auto.f;
          now.item.auto = DB.normalizeAuto({ totp: sel.value ? { tab: v[0], id: v[1] } : null, f: f });
          ui.setEntries(now.tab, now.list);
          ui.close();
          ui.save(now.tab).then(function () {
            if (!src) { start('setup', now.tab, now.item, null); return; }
            DB.refresh();
            Clip.toast('已比照「' + (src.item.name || '未命名') + '」，' + (ready(now.item) ? '可以直接按登入' : canLogout(now.item) ? '可以直接按登出' : '填好帳號密碼就能登入') +
              (ready(now.item) && f.otp && !sel.value ? '。還沒選 TOTP 帳號，驗證碼要自己輸入' : ''));
          });
        } }
      ]
    });
    save = document.querySelector('#modalFooter .btn-primary');
  }

  /** 讀出對應的 TOTP 帳號，找不到回 null。剛解鎖時畫面用的明文可能還沒解回來，所以直接解這一次要用的 */
  function readTotp(link) {
    var now = DB.findTab(link.tab);
    if (!now || now.type !== 'totp') return Promise.resolve(null);
    return (DB.isVaultTab(now) ? Vault.decryptFor(now.id, now.enc) : Promise.resolve(ui.entries(now))).then(function (list) {
      var hit = (list || []).filter(function (x) { return x && x.id === link.id; })[0];
      return (hit && DB.totpNormalizeEntry(hit)) || null;
    }, function () { return null; });
  }

  /** 登入：卡片解鎖著就直接做。TOTP 卡鎖著時算不出驗證碼，請使用者解鎖那一張，之後就不用再輸入 */
  function login(tab, item) {
    if (batch) { Clip.toast('一鍵' + batch.word + '還在進行', true); return; }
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
      readTotp(link).then(function (t) { if (t) go(t); else lost(); });
    }

    function go(t) {
      var now = live(tab.id, item.id);
      if (!now) { Clip.toast('卡片已經鎖定，請先解鎖', true); return; }
      start('login', now.tab, now.item, t);
    }
  }

  function logout(tab, item) {
    if (batch) { Clip.toast('一鍵' + batch.word + '還在進行', true); return; }
    start('logout', tab, item, null);
  }

  /* ---------- 一鍵登入／登出（261226m） ----------
     助手 0.1.12 起在背景同時進行（together），輪到哪一筆才交出哪一筆，登出不交出帳密；
     舊版助手維持一筆一筆做（next）。失敗的記下來繼續做；連線斷了、助手被關掉、卡片鎖起來就整批停，
     不會自動重試 */

  function picked(tab, mode) {
    return (ui.entries(tab) || []).filter(function (x) {
      return x.off !== true && canUse(tab, x) && (mode === 'login' ? ready(x) : canLogout(x));
    });
  }

  function runAll(mode, tab, onlyIds) {
    if (batch) { Clip.toast('一鍵' + batch.word + '還在進行', true); return; }
    if (!runtime() && !RemoteLink.connected()) { showInstall(); return; }
    var list = ui.entries(tab);
    if (!list) { Clip.toast('卡片已經鎖定，請先解鎖', true); return; }
    var word = mode === 'login' ? '登入' : '登出';
    /* 只有網址、不需要登入的不列；有帳密但還沒設好的列出來，才不會以為全部做完了。
       只設登出的，一鍵登入直接略過；只設登入的，一鍵登出要列出來提醒，因為它可能還登入著 */
    var rows = list.filter(function (x) {
      return canUse(tab, x) && (onlyIds ? onlyIds.indexOf(x.id) >= 0 : x.off !== true) &&
        (mode === 'login' ? ready(x) || (hasCred(x) && !canLogout(x)) : canLogout(x) || hasCred(x));
    }).map(function (x) {
      var can = mode === 'login' ? ready(x) : canLogout(x);
      return { id: x.id, name: x.name || '未命名', can: can, link: (x.auto && x.auto.totp) || null, totp: null,
        kind: 'todo', text: can ? '' : ready(x) ? '沒有設定登出，要登出請自己到網站' : '還沒設定位置' };
    });
    var jobs = rows.filter(function (r) { return r.can; });
    if (!jobs.length) return;

    // 會用到的 TOTP 卡先解鎖好，中途就不會再停下來問
    var cards = [];
    if (mode === 'login') jobs.forEach(function (r) { if (r.link && cards.indexOf(r.link.tab) < 0) cards.push(r.link.tab); });
    (function unlock() {
      var c = cards.map(function (id) { return DB.findTab(id); }).filter(function (t) {
        return t && t.type === 'totp' && DB.isVaultTab(t) && !Vault.isCardUnlocked(t.id);
      })[0];
      if (c) {
        ui.open(c, unlock, '一鍵登入會用到「' + (c.title || '未命名') + '」裡的驗證碼，那張卡片還鎖著。先解鎖一次，中途就不會再問。');
        return;
      }
      if (batch) return;
      var b = batch = { word: word, run: null, stop: false, at: -1 };
      Promise.all(jobs.map(function (r) {
        return mode === 'login' && r.link ? readTotp(r.link).then(function (t) { r.totp = t; }) : null;
      })).then(function () { return RemoteLink.connected() || installed(); }).then(function (has) {
        if (has) { go(b); return; }
        batch = null;
        showInstall();
      });
    })();

    var wrap, head, box, stopBtn;

    function go(b) {
      var remote = RemoteLink.connected();
      wrap = document.createElement('div');
      head = document.createElement('p');
      head.className = 'dv-p';
      head.setAttribute('role', 'status');
      box = document.createElement('div');
      box.className = 'al-list';
      wrap.appendChild(head);
      wrap.appendChild(box);
      ui.show({ title: '一鍵' + word, body: wrap, noEscape: true, buttons: [{ text: '停止', onClick: halt }] });
      stopBtn = document.querySelector('#modalFooter button');

      /* 第一下：做完這一個就停；第二下：馬上停（例如正在等圖文驗證） */
      function halt() {
        if (batch !== b) return;
        if (!b.stop) {
          b.stop = true;
          stopBtn.textContent = '不等了，馬上停';
          if (b.port) b.port.postMessage({ type: 'stop' });
          draw();
          return;
        }
        if (b.port) { try { b.port.disconnect(); } catch (e) { /* 已經斷了 */ } b.quit('做到一半停下來，請看一眼網站'); return; }
        var r = jobs[b.at];
        if (b.run) try { b.run.port.disconnect(); } catch (e) { /* 已經斷了 */ }
        if (b.run && b.run.asking) r.end('none', '還沒允許網站就停了');
        else r.end('halt', '做到一半停下來，請看一眼網站');
      }

      together();

      /** 整批同時登入或登出。助手沒有先打招呼（hello）就是舊版，改成一筆一筆做 */
      function together() {
        var port = remote ? RemoteLink.open() : connect(), sent = false, asking = false, finished = false;
        var todo = jobs.filter(function (r) {
          if (mode !== 'login' || !r.link || r.totp) return true;
          r.kind = 'fail';
          r.text = '找不到對應的 TOTP 帳號，請按「設定」重選';
          return false;
        });
        if (!port) { none('找不到登入助手'); return; }
        if (!todo.length) { finished = true; port.disconnect(); over(); return; }
        b.port = port;
        draw();
        var old = setTimeout(function () {
          if (finished || sent) return;
          finished = true;
          b.port = null;
          port.disconnect();
          next();
        }, 3000);

        /** 整批到此為止：還沒開始的是「沒有做」，做到一半的算失敗 */
        function quit(half, why) {
          if (finished) return;
          finished = true;
          clearTimeout(old);
          todo.forEach(function (r) {
            if (r.kind === 'now') { r.kind = 'fail'; r.text = half; }
            else if (r.kind === 'todo' && why) r.text = why;
          });
          over();
        }
        function none(why) { quit(why, why); }
        b.quit = function (half) { quit(half, asking ? '還沒允許網站就停了' : ''); };

        port.onDisconnect.addListener(function (why) {
          var err = !remote && runtime().lastError;
          if (err || why === 'none') none('找不到登入助手');
          else if (remote && !RemoteLink.connected()) quit('做到一半連線斷了，請看一眼網站', '跟另一個設定檔的連線斷了');
          else if (asking) none('還沒允許網站，助手視窗就關掉了');
          else quit('助手視窗被關掉，做到一半，請看一眼網站', '助手視窗被關掉了');
        });

        port.onMessage.addListener(function (m) {
          if (!m || finished) return;
          if (m.type === 'hello' && !sent) {
            sent = true;
            clearTimeout(old);
            port.postMessage({ type: 'start', mode: mode, item: {
              name: todo.length + ' 個網站', all: sites(todo),
              jobs: todo.map(function (r) {
                var x = (live(tab.id, r.id) || {}).item;
                return { id: r.id, name: r.name, cap: mode === 'login' && !!(x && x.auto.f.cap), keys: hostsOf(r) };
              })
            } });
            return;
          }
          if (m.type === 'busy') { none('登入助手還在忙別的，處理完或關掉它的視窗再做'); return; }
          if (m.type === 'allow') { asking = !!m.on; return; }
          if (m.type === 'done' && !m.item) { if (m.none) none(String(m.text || '')); else quit('沒有收到結果，請看一眼網站'); return; }
          var r = todo.filter(function (x) { return x.id === m.item; })[0];
          if (!r) return;
          if (m.type === 'state' && r.kind === 'now') { r.text = String(m.text || ''); draw(); return; }
          if (m.type === 'done' && r.kind === 'now') {
            r.kind = m.unsure ? 'unsure' : m.ok ? 'ok' : 'fail';
            r.text = String(m.text || '').split('\n')[0];
            r.totp = null;
            draw();
            return;
          }
          if (m.type !== 'ask') return;
          give(r, m.what).then(function (v) {
            port.postMessage({ type: 'answer', id: m.id, value: v });
          }, function (e) {
            port.postMessage({ type: 'answer', id: m.id, error: e.message });
          });
        });

        /** 助手輪到這一筆才來要。做完的、還沒開始的，都不給帳密 */
        function give(r, what) {
          var now = live(tab.id, r.id);
          if (what === 'job' && r.kind === 'todo') {
            if (!now) {
              var gone = !!ui.entries(DB.findTab(tab.id) || {});
              r.kind = gone ? 'fail' : 'todo';
              r.text = gone ? '這一筆已經不在卡片裡' : '卡片已經鎖定';
              draw();
              return Promise.resolve(null);
            }
            r.kind = 'now';
            r.text = '';
            draw();
            return Promise.resolve({ id: r.id, name: r.name, url: now.item.urls[0].url, f: now.item.auto.f, hasOtp: !!r.totp });
          }
          if (r.kind !== 'now') return Promise.reject(new Error('這個動作不支援'));
          if (!now) return Promise.reject(new Error('卡片已經鎖定。請回便籤工具解鎖，再重來一次'));
          if (mode === 'login' && what === 'cred') return Promise.resolve({ user: now.item.user, pass: now.item.pass });
          if (mode === 'login' && what === 'code' && r.totp) return codeOf(r.totp);
          return Promise.reject(new Error('這個動作不支援'));
        }
      }

      /** 同一台主機的網站共用登入狀態，助手靠這個避免同時做 */
      function hostsOf(r) {
        return sites([r]).map(function (o) { return new URL(o).hostname; }).filter(function (h, i, a) { return a.indexOf(h) === i; });
      }

      function next() {
        b.at++;
        b.run = null;
        if (b.stop || b.at >= jobs.length) { over(); return; }
        var r = jobs[b.at], ended = false;
        r.end = function (kind, text) {
          var halted = kind === 'halt' || kind === 'none';
          r.kind = kind === 'halt' ? 'fail' : kind === 'none' ? 'todo' : kind;
          r.text = text;
          r.totp = null;
          // 最後一筆失敗後，使用者可能在助手視窗再試一次：只更新結果，不再往下做
          if (ended) { if (batch !== b) over(); return; }
          ended = true;
          if (halted) b.stop = true;
          // 等這一輪訊息處理完再開下一個，助手才來得及回報「可以換下一個」
          setTimeout(next, 0);
        };
        r.kind = 'now';
        r.text = '';
        draw();
        var open = ui.entries(DB.findTab(tab.id) || {});
        if (!open) { r.end('none', '卡片已經鎖定'); return; }
        var now = live(tab.id, r.id);
        if (!now) { r.end('fail', '這一筆已經不在卡片裡'); return; }
        if (mode === 'login' && r.link && !r.totp) { r.end('fail', '找不到對應的 TOTP 帳號，請按「設定」重選'); return; }
        b.run = start(mode, now.tab, now.item, r.totp, {
          remote: remote, no: b.at + 1, of: jobs.length, all: sites(jobs.slice(b.at)), end: r.end });
      }

      /** 這幾筆會用到的網站，只有「https://主機」，不含路徑 */
      function sites(list) {
        var out = [];
        list.forEach(function (r) {
          var x = (live(tab.id, r.id) || {}).item;
          if (!x) return;
          [x.urls[0].url].concat(Object.keys(x.auto.f).map(function (k) { return x.auto.f[k].o; })).forEach(function (s) {
            try { var o = new URL(s).origin; if (out.indexOf(o) < 0) out.push(o); } catch (e) { /* 網址寫壞的，輪到那一筆再說 */ }
          });
        });
        return out;
      }

      function count(k) { return rows.filter(function (r) { return r.kind === k; }).length; }

      function draw() {
        var r = jobs[b.at];
        if (batch === b && b.port) {
          var left = jobs.filter(function (x) { return x.kind === 'todo' || x.kind === 'now'; }).length;
          head.textContent = '完成 ' + (jobs.length - left) + '／' + jobs.length + ' 個，好幾個在背景同時進行。' +
            (b.stop ? '做完進行中的就停。' : mode === 'login' ? '要輸入圖文驗證的會排在助手視窗。' : '做完請看一眼結果。');
        } else if (batch === b && r) {
          head.textContent = '第 ' + (b.at + 1) + '／' + jobs.length + ' 個：「' + r.name + '」。' +
            (b.stop ? '做完這一個就停。' : mode === 'login' ? '要輸入圖文驗證時，助手視窗會跳出來。' : '');
        } else {
          head.textContent = summary();
        }
        var order = { fail: 0, unsure: 1, todo: 2, ok: 3 };
        // 做完之後，要處理的排前面
        var show = batch === b ? rows : rows.slice().sort(function (x, y) { return order[x.kind] - order[y.kind]; });
        box.textContent = '';
        show.forEach(function (x) {
          var d = document.createElement('div');
          d.className = 'al-item ' + x.kind;
          var i = document.createElement('span');
          i.className = 'al-mark';
          i.textContent = { ok: '✓', fail: '✕', unsure: '？', now: '…', todo: '－' }[x.kind];
          var n = document.createElement('div');
          n.className = 'dv-name';
          n.textContent = x.name;
          var t = x.kind === 'ok' ? '' : x.text || (x.kind === 'todo' && batch !== b ? '沒有做' : '');
          if (t) { var s = document.createElement('small'); s.textContent = t; n.appendChild(s); }
          d.appendChild(i);
          d.appendChild(n);
          box.appendChild(d);
        });
        if (batch === b && !b.port && box.querySelector('.now')) box.querySelector('.now').scrollIntoView({ block: 'nearest' });
      }

      function summary() {
        return [['ok', '成功'], ['fail', '失敗'], ['unsure', '不能確定'], ['todo', '沒有做']].filter(function (x) {
          return count(x[0]) || x[0] === 'ok';
        }).map(function (x) { return x[1] + ' ' + count(x[0]) + ' 個'; }).join('、');
      }

      function over() {
        if (batch === b) batch = null;
        jobs.forEach(function (r) { r.totp = null; });
        draw();
        var again = jobs.filter(function (r) { return r.kind === 'fail' || r.kind === 'todo'; }).map(function (r) { return r.id; });
        // 進行中如果跳出別的彈窗，不去蓋掉它
        if (!wrap.isConnected && !document.getElementById('modalBackdrop').hidden) {
          Clip.toast('一鍵' + word + '：' + summary(), count('ok') !== rows.length);
          return;
        }
        var btns = [{ text: '關閉', cls: again.length ? '' : 'btn-primary', onClick: ui.close }];
        if (again.length) btns.push({ text: '再做沒成功的（' + again.length + '）', cls: 'btn-primary', onClick: function () {
          ui.close();
          var t = DB.findTab(tab.id);
          if (!t) return;
          if (ui.entries(t)) runAll(mode, t, again);
          else ui.open(t, function () {
            Vault.decryptFor(t.id, t.enc).then(function (x) {
              if (!ui.entries(t)) Vault.setPlain(t.id, DB.normalizeLinkEntries(x || []));
              runAll(mode, DB.findTab(t.id), again);
            });
          });
        } });
        ui.show({ title: '一鍵' + word + '結果', body: wrap, noEscape: true, buttons: btns });
      }
    }
  }

  window.AutoLogin = {
    setUI: setUI, canUse: canUse, usable: usable, ready: ready, canLogout: canLogout,
    setup: setup, login: login, logout: logout, picked: picked, runAll: runAll, EXT_ID: EXT_ID,
    connect: connect, installed: installed, installSteps: installSteps
  };
})();
