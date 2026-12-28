/* devices.js — 登入裝置、主裝置、踢除（261226c）
   ============================================================
   沒有自己的伺服器，所以「踢除」是在使用者自己的雲端隱藏資料夾放一張命令，
   對方那台的這支程式讀到之後自己登出、清掉分頁資料。
   **擋不住已經拿到 Google 帳號的人**（他可以直接動雲端的檔案），那要從 Google 帳號處理。

   雲端的檔案（跟資料檔分開放，舊版程式不會動到，也不會跟資料同步互相蓋）：
     sndev-d-<裝置id>   一台一個 { n 名稱, l 系統與瀏覽器, s 最後使用 }
     sndev-primary      主裝置   { id, pub 公開金鑰 }
     sndev-k-<裝置id|all> 踢除命令 { to, t, sig 主裝置的簽章 }
   內容都放在檔案的 appProperties，列一次清單就全部拿到，每分鐘只要一個請求。
   先後順序一律比雲端給的建立時間，不比各台自己的時鐘。

   這台瀏覽器（localStorage）只留一個隨機的裝置 id 與名稱；主裝置的簽章金鑰
   放 IndexedDB、不能匯出。
   ============================================================ */
(function () {
  'use strict';

  var LOCAL = 'stickyNotes.device.v1';
  var OK_KEY = 'stickyNotes.devok.v1';
  var TICK = 60 * 1000;                 // 多久檢查一次
  var TOUCH = 10 * 60 * 1000;           // 多久更新一次「最後使用」
  var LOCK = 30 * 60 * 1000;            // 多久沒辦法確認就鎖上加密的卡片
  var STALE = 7 * 86400000;             // 多久沒用就從清單拿掉
  var KICK_KEEP = 30 * 86400000;
  var API = 'https://www.googleapis.com/drive/v3/files';

  var ui = null, me = null, last = null, running = null, barEl = null, lockedAt = 0, wasPrimary = false;

  /* ---------- 這台記住的東西 ---------- */

  function loadMe() {
    var o = null;
    try { o = JSON.parse(localStorage.getItem(LOCAL) || 'null'); } catch (e) { o = null; }
    me = {
      id: o && /^[a-f0-9]{24}$/.test(o.id) ? o.id : '',
      name: o && typeof o.name === 'string' ? o.name.slice(0, 20) : '',
      first: o && typeof o.first === 'string' ? o.first : '',
      kicked: !!(o && o.kicked)
    };
    return me;
  }
  function saveMe() {
    try { localStorage.setItem(LOCAL, JSON.stringify(me)); } catch (e) { /* 存不了就每次都是新裝置 */ }
  }
  function newId() {
    return Array.prototype.map.call(crypto.getRandomValues(new Uint8Array(12)), function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  }
  function okAt(v) {
    try {
      if (v === undefined) return Number(sessionStorage.getItem(OK_KEY)) || 0;
      if (v) sessionStorage.setItem(OK_KEY, String(v)); else sessionStorage.removeItem(OK_KEY);
    } catch (e) { /* 忽略 */ }
    return v || 0;
  }

  function label() {
    var u = navigator.userAgent;
    var os = /Android/.test(u) ? 'Android' : /iPhone|iPad/.test(u) ? 'iOS' : /Windows/.test(u) ? 'Windows'
      : /Mac OS/.test(u) ? 'Mac' : /Linux/.test(u) ? 'Linux' : '其他系統';
    var br = /Edg/.test(u) ? 'Edge' : /OPR\//.test(u) ? 'Opera' : /Firefox/.test(u) ? 'Firefox'
      : /Chrome|CriOS/.test(u) ? 'Chrome' : /Safari/.test(u) ? 'Safari' : '其他瀏覽器';
    return os + ' · ' + br;
  }

  /* ---------- 雲端 ---------- */

  function list() {
    return Drive.request(API + '?spaces=appDataFolder&pageSize=1000' +
      '&fields=files(id,name,createdTime,appProperties)').then(function (j) {
      // 不用雲端的名稱搜尋（只比對字首、規則不好掌握），這個資料夾只有工具自己的檔案，拿回來自己挑
      return ((j && j.files) || []).filter(function (f) { return String(f.name).indexOf('sndev-') === 0; });
    });
  }
  function create(name, props) {
    return Drive.request(API + '?fields=id,createdTime', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name, parents: ['appDataFolder'], appProperties: props })
    });
  }
  function patch(id, props) {
    return Drive.request(API + '/' + id + '?fields=id', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appProperties: props })
    });
  }
  function remove(id) {
    return Drive.request(API + '/' + id, { method: 'DELETE', text: true }).catch(function () {});
  }

  /* ---------- 主裝置的簽章金鑰 ---------- */

  var ALG = { name: 'ECDSA', namedCurve: 'P-256' };
  var SIG = { name: 'ECDSA', hash: 'SHA-256' };

  function b64(buf) { return btoa(String.fromCharCode.apply(null, new Uint8Array(buf))); }
  function unb64(s) {
    return Uint8Array.from(atob(s), function (c) { return c.charCodeAt(0); });
  }
  function bytes(s) { return new TextEncoder().encode(s); }

  function idb(mode, fn) {
    return new Promise(function (ok, no) {
      var r = indexedDB.open('stickyNotes.device', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore('k'); };
      r.onerror = function () { no(r.error); };
      r.onsuccess = function () {
        var db = r.result, tx = db.transaction('k', mode), q = fn(tx.objectStore('k'));
        tx.oncomplete = function () { db.close(); ok(q.result); };
        tx.onerror = function () { db.close(); no(tx.error); };
      };
    });
  }
  function getKey(make) {
    return idb('readonly', function (s) { return s.get('primary'); }).then(function (k) {
      if (k || !make) return k || null;
      return crypto.subtle.generateKey(ALG, false, ['sign', 'verify']).then(function (pair) {
        return crypto.subtle.exportKey('raw', pair.publicKey).then(function (raw) {
          var rec = { priv: pair.privateKey, pub: b64(raw) };
          return idb('readwrite', function (s) { return s.put(rec, 'primary'); }).then(function () { return rec; });
        });
      });
    });
  }
  function kickText(to, t) { return 'sticky-notes-kick|' + to + '|' + t; }

  function validKick(k, pub) {
    if (!k.sig || !pub) return Promise.resolve(false);
    try {
      return crypto.subtle.importKey('raw', unb64(pub), ALG, false, ['verify']).then(function (key) {
        return crypto.subtle.verify(SIG, key, unb64(k.sig), bytes(kickText(k.to, k.t)));
      }).catch(function () { return false; });
    } catch (e) { return Promise.resolve(false); }
  }

  /* ---------- 檢查 ---------- */

  function parse(files) {
    var out = { devices: {}, dup: [], kicks: [], primary: null };
    files.sort(function (a, b) { return a.createdTime < b.createdTime ? -1 : 1; }).forEach(function (f) {
      var p = f.appProperties || {};
      if (f.name.indexOf('sndev-d-') === 0) {
        var id = f.name.slice(8);
        // 同一台兩個分頁同時登記會有兩份：留先建立的那份
        if (out.devices[id]) { out.dup.push(f.id); return; }
        out.devices[id] = { id: id, file: f.id, made: f.createdTime, name: p.n || '', label: p.l || '', seen: p.s || f.createdTime };
      } else if (f.name.indexOf('sndev-k-') === 0) {
        out.kicks.push({ file: f.id, made: f.createdTime, to: p.to || '', t: p.t || '', sig: p.sig || '' });
      } else if (f.name === 'sndev-primary' && p.id && p.pub) {
        out.primary = { file: f.id, id: p.id, pub: p.pub };     // 排序過，留下的是最新的
      }
    });
    return out;
  }

  /** 這張命令管不管得到某一台（還沒驗簽章） */
  function aimed(k, id, first, primary) {
    if (primary && primary.id === id) return false;
    if (k.to !== id && k.to !== 'all') return false;
    return !!first && first < k.made;      // 還沒登記過的是新裝置，舊命令管不到
  }

  /** @returns {Promise<string>} 'ok'｜'kicked'｜'skip'（現在沒辦法確認） */
  function check() {
    if (running) return running;
    if (!Drive.canRequest()) return Promise.resolve('skip');
    running = list().then(function (files) {
      var s = parse(files);
      if (!me.id) loadMe();                // 同一個瀏覽器的別的分頁可能剛登記過
      if (!me.id) { me.id = newId(); me.first = ''; saveMe(); }
      if (!me.first && s.devices[me.id]) { me.first = s.devices[me.id].made; saveMe(); }
      return Promise.all(s.kicks.map(function (k) { return validKick(k, s.primary && s.primary.pub); }))
        .then(function (r) {
          // 簽章不對的（偽造、或主裝置換過）當作沒有，畫面上也不能顯示「等待登出」
          s.allKicks = s.kicks;
          s.kicks = s.kicks.filter(function (k, i) { return r[i]; });
          if (s.kicks.some(function (k) { return aimed(k, me.id, me.first, s.primary); })) {
            var mine = s.devices[me.id];
            return (mine ? remove(mine.file) : Promise.resolve()).then(function () { return 'kicked'; });
          }
          // 已經確認沒被踢除，登記沒寫成功不影響使用，下次再補
          return keepUp(s).catch(function () {}).then(function () { last = s; return 'ok'; });
        });
    }).then(function (r) {
      running = null;
      if (r === 'kicked') { beKicked(); return r; }
      okAt(Date.now());
      return r;
    }, function () { running = null; return 'skip'; });
    return running;
  }

  /** 登記這台、更新最後使用時間、清掉過期的 */
  function keepUp(s) {
    var now = Date.now(), jobs = [], mine = s.devices[me.id];
    var props = { n: me.name, l: label(), s: new Date(now).toISOString() };
    if (!mine) {
      jobs.push(create('sndev-d-' + me.id, props).then(function (f) {
        if (!me.first) { me.first = f.createdTime; saveMe(); }
        s.devices[me.id] = { id: me.id, file: f.id, made: f.createdTime, name: props.n, label: props.l, seen: props.s };
      }));
    } else {
      if (!me.first) { me.first = mine.made; saveMe(); }
      if (now - Date.parse(mine.seen) > TOUCH || mine.name !== me.name) {
        mine.seen = props.s; mine.name = props.n; mine.label = props.l;
        jobs.push(patch(mine.file, props));
      }
    }
    s.dup.forEach(function (f) { jobs.push(remove(f)); });
    Object.keys(s.devices).forEach(function (id) {
      var d = s.devices[id];
      if (id === me.id || (s.primary && s.primary.id === id) || now - Date.parse(d.seen) < STALE) return;
      delete s.devices[id];
      jobs.push(remove(d.file));
    });
    s.allKicks.forEach(function (k) {
      if (k.to !== 'all' && now - Date.parse(k.made) > KICK_KEEP) jobs.push(remove(k.file));
    });
    var isP = !!(s.primary && s.primary.id === me.id);
    if (wasPrimary && s.primary && !isP) {
      ui.toast('主裝置已經換成別台。不是你換的話，請馬上處理 Google 帳號', true);
    }
    wasPrimary = isP;
    return Promise.all(jobs);
  }

  function beKicked() {
    me = { id: '', name: me.name, first: '', kicked: true };
    saveMe();
    last = null;
    okAt(0);
    PiP.close();
    ui.close();
    Drive.wipe();                // 不上傳、不撤銷授權（撤銷會連主裝置一起登出）
    ui.show({
      title: '這台裝置已被登出',
      body: para('主裝置把這台登出了，這個分頁的便籤資料已經清掉。要再使用請重新登入，會需要主密碼。'),
      buttons: [{ text: '知道了', cls: 'btn-primary', onClick: ui.close }]
    });
  }

  /* ---------- 登入時 ---------- */

  /**
   * 拿到權杖、還沒載入資料之前。回傳 false＝不要載入。
   * 被踢除過的瀏覽器：自動續登直接清掉；自己按登入的要先輸入主密碼。
   */
  function onSignedIn(opt) {
    loadMe();
    if (!me.kicked) return check().then(function (r) { return r !== 'kicked'; });
    if (opt.resume) { Drive.wipe(); return Promise.resolve(false); }
    return Drive.cloudVault().then(function (v) {
      return v ? askGate(v) : true;       // 沒設過主密碼就沒有東西可以驗
    }, function () { return false; }).then(function (ok) {
      if (!ok) { Drive.wipe(); ui.toast('沒有通過驗證，已登出', true); return false; }
      me.kicked = false;
      saveMe();
      return check().then(function (r) { return r !== 'kicked'; });
    });
  }

  function askGate(v) {
    return new Promise(function (done) {
      askSecret('這台之前被主裝置登出過', '請輸入主密碼，通過才會載入資料', '主密碼', function (pw) {
        return Vault.verifyPassword(pw, v);
      }, function () { done(true); }, function () { done(false); });
    });
  }

  /* ---------- 太久沒確認、續用（261228a） ----------
     以前滿 30 分鐘會遮住整個畫面。瀏覽器擋彈出視窗的人續不了期，沒被踢除也一直被遮，
     所以改成只鎖加密的卡片；真的被踢除的，一連上就由 beKicked() 清掉 */

  /** 鎖一次之後重新起算：離線的人自己用主密碼解開，不會每分鐘又被鎖回去 */
  function lockCards() {
    lockedAt = Date.now();
    if (!DB.raw().tabs.some(function (t) { return Vault.isCardUnlocked(t.id); })) return;
    Vault.lockAll();
    DB.refresh();
    ui.toast('超過 30 分鐘沒連上雲端，加密的卡片已鎖上');
  }

  /** 頂部列下面那一條。離線時按了也接不上，不出現（雲朵會寫離線） */
  function drawBar() {
    var s = navigator.onLine === false ? '' : Drive.renewState();
    if (!s) {
      if (barEl) { barEl.remove(); barEl = null; }
      return;
    }
    if (!barEl) {
      barEl = document.createElement('div');
      barEl.id = 'renewBar';
      barEl.setAttribute('role', 'status');
      barEl.appendChild(document.createElement('span'));
      barEl.appendChild(btn('續用', renew, 'btn-primary'));
      document.getElementById('topbar').insertAdjacentElement('afterend', barEl);
    }
    var text = s === 'soon' ? '雲端連線快到期，按一下就能繼續用'
      : '雲端連線已中斷，現在改的內容還沒存到雲端，關掉分頁就會不見';
    if (barEl.firstChild.textContent !== text) barEl.firstChild.textContent = text;
  }

  function renew() {
    Drive.signIn({ quiet: true }).then(function (r) {
      drawBar();
      if (r === 'error') ui.toast('沒有接上：' + (Drive.status().msg || '請再試一次'), true);
    });
  }
  function tick() {
    if (!Drive.linked()) { okAt(0); drawBar(); return; }
    check().then(function (r) {
      drawBar();
      if (r !== 'skip' || !Drive.linked()) return;
      var t = okAt();
      if (!t) okAt(Date.now());             // 剛更新到這一版的分頁，從現在起算
      else if (Date.now() - Math.max(t, lockedAt) > LOCK) lockCards();
    });
  }

  /* ---------- 畫面 ---------- */

  function para(text) {
    var p = document.createElement('p');
    p.className = 'dv-p';
    p.textContent = text;
    return p;
  }
  function btn(text, fn, cls) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = cls || 'btn-plain';
    b.textContent = text;
    b.addEventListener('click', fn);
    return b;
  }

  function askSecret(title, text, labelText, verify, onOk, onCancel) {
    var wrap = document.createElement('div');
    wrap.appendChild(para(text));
    var input = ui.input(wrap, labelText, 'password', '');
    var err = document.createElement('div');
    err.className = 'key-err';
    err.hidden = true;
    wrap.appendChild(err);
    var busy = false;
    function go() {
      if (busy) return;
      busy = true;
      err.hidden = true;
      verify(input.value).then(function () { ui.close(); onOk(); }, function () {
        busy = false;
        err.textContent = labelText + '不正確';
        err.hidden = false;
        input.select();
      });
    }
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
    ui.show({ title: title, body: wrap, noEscape: true, buttons: [
      { text: '取消', onClick: function () { ui.close(); if (onCancel) onCancel(); } },
      { text: '確定', cls: 'btn-primary', onClick: go }
    ] });
  }

  function fail(e) {
    ui.toast(e && e.message === 'nokey' ? '這台的主裝置鑰匙不見了，請用復原金鑰重新設定' : '沒有成功，請確認網路後再試一次', true);
  }

  function setPrimary() {
    if (!Vault.masterExists()) {
      ui.toast('要先有主密碼：新增一張加密的卡片就會設定', true);
      return;
    }
    var change = !!last.primary;
    askSecret(change ? '更換主裝置' : '設為主裝置',
      change ? '已經有主裝置了。要換成這一台，請輸入復原金鑰。'
             : '主裝置可以登出其他所有裝置。請選自己的電腦或手機，不要選會還原或多人共用的電腦。',
      change ? '復原金鑰' : '主密碼',
      change ? Vault.verifyRecovery : function (pw) { return Vault.verifyPassword(pw); },
      function () {
        getKey(true).then(function (k) {
          var old = last.primary, stale = last.allKicks;
          /* 舊主裝置簽的命令換主之後就不算數了。還在等的那幾台要用新的鑰匙重發，
             不然離線中的那台剛好逃過（舊主裝置自己不在內） */
          var waiting = Object.keys(last.devices).filter(function (id) {
            return id !== me.id && last.kicks.some(function (x) { return aimed(x, id, last.devices[id].made, old); });
          });
          return create('sndev-primary', { id: me.id, pub: k.pub }).then(function () {
            return Promise.all(waiting.map(function (id) { return sendKick(k, id); }));
          }).then(function () {
            return Promise.all(stale.map(function (x) { return remove(x.file); })
              .concat(old ? [remove(old.file)] : []));
          });
        }).then(check).then(function () { ui.toast('這台已設為主裝置'); open(); }, fail);
      }, open);
  }

  function sendKick(k, to) {
    var t = new Date().toISOString();
    return crypto.subtle.sign(SIG, k.priv, bytes(kickText(to, t))).then(function (sig) {
      return create('sndev-k-' + to, { to: to, t: t, sig: b64(sig) });
    });
  }

  function kick(to, name) {
    askSecret(to === 'all' ? '登出其他所有裝置' : '登出「' + name + '」',
      '對方連上網路後約一分鐘內會登出，並清掉那個分頁的資料（還沒上傳的也會清掉）。請輸入主密碼。', '主密碼',
      function (pw) { return Vault.verifyPassword(pw); },
      function () {
        getKey(false).then(function (k) {
          if (!k || !last.primary || k.pub !== last.primary.pub) throw new Error('nokey');
          var old = last.allKicks.filter(function (x) { return x.to === to; });
          return sendKick(k, to).then(function () {
            return Promise.all(old.map(function (x) { return remove(x.file); }));
          });
        }).then(check).then(function () { ui.toast('已送出，等對方連線就會登出'); open(); }, fail);
      }, open);
  }

  function rename() {
    ui.prompt('這台裝置的名稱', '名稱（最多 20 字）', me.name || label(), function (v) {
      me.name = v.slice(0, 20);
      saveMe();
      check().then(open);
    });
  }

  function help() {
    var wrap = document.createElement('div');
    wrap.className = 'help';
    var ol = document.createElement('ol');
    ol.className = 'help-list';
    [
      ['先處理 Google 帳號：登出不認得的裝置', 'https://myaccount.google.com/device-activity', '開啟 Google 裝置管理'],
      ['改 Google 密碼，並確認兩步驟驗證還開著', 'https://myaccount.google.com/security', '開啟 Google 安全性'],
      ['回到這裡按「登出其他所有裝置」（要在主裝置上）'],
      ['換主密碼：在鎖著的加密卡片按「忘記主密碼」，用復原金鑰設新的'],
      ['加密卡片裡記過的帳號密碼與 TOTP，到各網站換新的']
    ].forEach(function (x) {
      var li = document.createElement('li');
      li.textContent = x[0];
      if (x[1]) {
        var a = document.createElement('a');
        a.href = x[1]; a.target = '_blank'; a.rel = 'noopener';
        a.textContent = x[2];
        li.appendChild(document.createTextNode('　'));
        li.appendChild(a);
      }
      ol.appendChild(li);
    });
    wrap.appendChild(ol);
    wrap.appendChild(para('這裡的登出只對正常使用這個工具的裝置有效，擋不住已經拿到 Google 密碼的人，所以一定要先做前兩步。'));
    ui.show({ title: '帳號被盜怎麼辦', body: wrap, buttons: [
      { text: '回到登入裝置', onClick: open }, { text: '關閉', cls: 'btn-primary', onClick: ui.close }] });
  }

  function open() {
    if (!Drive.linked()) { ui.toast('要先登入雲端', true); return; }
    var wrap = document.createElement('div');
    wrap.appendChild(para('讀取中…'));
    ui.show({ title: '登入裝置', body: wrap, buttons: [
      { text: '帳號被盜怎麼辦', onClick: help },
      { text: '關閉', cls: 'btn-primary', onClick: ui.close }
    ] });
    check().then(function (r) {
      if (r === 'kicked' || !wrap.isConnected) return;
      wrap.textContent = '';
      if (r !== 'ok') { wrap.appendChild(para('現在連不上雲端，請按雲朵重新登入再試。')); return; }
      return getKey(false).catch(function () { return null; }).then(function (k) { draw(wrap, k); });
    });
  }

  function draw(wrap, key) {
    var p = last.primary;
    var boss = !!(p && p.id === me.id && key && key.pub === p.pub);
    var ids = Object.keys(last.devices).sort(function (a, b) {
      if (a === me.id || b === me.id) return a === me.id ? -1 : 1;
      return last.devices[a].seen < last.devices[b].seen ? 1 : -1;
    });
    ids.forEach(function (id) {
      var d = last.devices[id];
      var row = document.createElement('div');
      row.className = 'dv-item';
      var t = document.createElement('div');
      t.className = 'dv-name';
      var b = document.createElement('b');
      b.textContent = d.name || d.label || '未命名';
      t.appendChild(b);
      var tags = [];
      if (id === me.id) tags.push('這台');
      if (p && p.id === id) tags.push('主裝置');
      var sm = document.createElement('small');
      sm.textContent = tags.concat(d.name ? [d.label] : [], id === me.id ? [] : [ui.stamp(d.seen)]).join('　');
      t.appendChild(sm);
      row.appendChild(t);
      var waiting = last.kicks.some(function (x) { return aimed(x, id, d.made, p); });
      if (id === me.id) row.appendChild(btn('改名稱', rename, 'link-mini'));
      else if (waiting) row.appendChild(para('等待登出'));
      else if (boss) row.appendChild(btn('登出', function () { kick(id, d.name || d.label); }, 'link-mini'));
      wrap.appendChild(row);
    });

    var foot = document.createElement('div');
    foot.className = 'dv-row';
    if (boss) {
      if (ids.length > 1) foot.appendChild(btn('登出其他所有裝置', function () { kick('all', ''); }, 'btn-danger'));
    } else foot.appendChild(btn(p ? '改用這台當主裝置' : '把這台設為主裝置', setPrimary));
    wrap.appendChild(foot);
    wrap.appendChild(para(boss
      ? '對方要開著並連上網路才會登出。7 天沒有使用的裝置會自動從清單拿掉。'
      : '只有主裝置能登出別台。7 天沒有使用的裝置會自動從清單拿掉。'));
  }

  function init(deps) {
    ui = deps;
    loadMe();
    setInterval(tick, TICK);
    setTimeout(tick, 3000);      // 重新整理之後不要等一分鐘才檢查
    document.addEventListener('visibilitychange', function () { if (!document.hidden) tick(); });
    window.addEventListener('online', tick);
    // 同一個瀏覽器的別的分頁被踢除時，這一頁馬上跟著檢查
    window.addEventListener('storage', function (e) { if (e.key === LOCAL && Drive.linked()) tick(); });
  }

  window.Devices = { init: init, onSignedIn: onSignedIn, drawBar: drawBar, open: open, _tick: tick, _check: check };
})();
