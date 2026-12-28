/* link.js — 連到另一個設定檔（261226e）
   ============================================================
   便籤開在 A 設定檔、網站要開在 B 設定檔時用。擴充功能看不到別的設定檔，
   所以 B 也開一個分頁當「接收頁」，兩頁之間用 WebRTC 直接連線（全程加密、
   不經過別的伺服器，也不設定任何外部的中繼或查詢伺服器）。

   配對：A 複製連結 → 貼到 B 的網址列 → B 給回覆碼 → 貼回 A。
   接收頁不載入資料、不登入、不碰雲端，只把訊息轉給 B 的登入助手，內容不存。
   哪一筆的帳密可以給、什麼時候給，仍然由 A 的 autologin.js 決定。
   斷線不自動重連、也不重送，免得重複登入或登出。
   ============================================================ */
(function () {
  'use strict';

  var PREFIX = '#link=';
  var REPLY = 'SN-';
  var OPEN_WAIT = 20000;      // 貼上回覆碼之後，多久沒連上就算失敗
  var ui = null;
  var pending = null;         // A：等回覆碼的那一次 { id, pc, ch, url }
  var chan = null;            // A：連上之後的通道
  var runs = {};              // A：進行中的動作
  var seq = 0;

  /* ---------- 共用 ---------- */

  function pack(o) { return btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function unpack(s) {
    try {
      var o = JSON.parse(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')));
      return o && o.v === 1 && /^[a-f0-9]{16}$/.test(o.id) && typeof o.s === 'string' ? o : null;
    } catch (e) { return null; }
  }
  function newId() {
    return Array.prototype.map.call(crypto.getRandomValues(new Uint8Array(8)), function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  }
  /** 等連線資訊收集完，一次放進配對連結，不用來回好幾次 */
  function gathered(pc) {
    return new Promise(function (ok) {
      if (pc.iceGatheringState === 'complete') { ok(); return; }
      pc.addEventListener('icegatheringstatechange', function () {
        if (pc.iceGatheringState === 'complete') ok();
      });
      setTimeout(ok, 4000);
    });
  }
  /** 斷線只通知一次。對方關分頁會先送 bye；當掉的話等瀏覽器判定失敗 */
  function onGone(pc, ch, fn) {
    var done = false;
    function gone() {
      if (done) return;
      done = true;
      try { ch.close(); } catch (e) { /* 已經關了 */ }
      try { pc.close(); } catch (e) { /* 已經關了 */ }
      fn();
    }
    ch.addEventListener('close', gone);
    pc.addEventListener('connectionstatechange', function () {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') gone();
    });
    window.addEventListener('pagehide', function () { post(ch, { bye: 1 }); gone(); });
    return gone;
  }
  function post(ch, o) {
    try { if (ch.readyState === 'open') { ch.send(JSON.stringify(o)); return true; } } catch (e) { /* 剛好斷掉 */ }
    return false;
  }
  function read(e) { try { return JSON.parse(e.data) || {}; } catch (x) { return {}; } }

  /* ---------- A：便籤這一邊 ---------- */

  function setUI(x) { ui = x; }
  function connected() { return !!chan; }

  function prepare() {
    if (pending) return Promise.resolve(pending);
    var pc = new RTCPeerConnection();
    var p = { id: newId(), pc: pc, ch: pc.createDataChannel('sn'), url: '' };
    return pc.createOffer().then(function (d) { return pc.setLocalDescription(d); })
      .then(function () { return gathered(pc); })
      .then(function () {
        p.url = location.href.split('#')[0] + PREFIX + pack({ v: 1, id: p.id, s: pc.localDescription.sdp });
        pending = p;
        return p;
      });
  }

  function accept(code) {
    var p = pending;
    code = String(code || '').replace(/\s/g, '');
    var o = code.indexOf(REPLY) === 0 ? unpack(code.slice(REPLY.length)) : null;
    if (!o) return Promise.reject(new Error('這不是回覆碼，請到接收頁按「複製回覆碼」再貼一次'));
    if (!p || o.id !== p.id) return Promise.reject(new Error('這是別次配對的回覆碼，請重新複製配對連結'));
    return p.pc.setRemoteDescription({ type: 'answer', sdp: o.s }).then(function () {
      return new Promise(function (ok, no) {
        if (p.ch.readyState === 'open') { ok(); return; }
        p.ch.addEventListener('open', ok);
        setTimeout(no, OPEN_WAIT);
      });
    }).then(function () {
      pending = null;
      chan = p.ch;
      chan.addEventListener('message', function (e) { fromB(read(e)); });
      var gone = onGone(p.pc, p.ch, function () {
        chan = null;
        Object.keys(runs).forEach(function (k) { runs[k].end(); });
        Clip.toast('跟另一個設定檔的連線斷了，要用時請重新配對', true);
        ui.changed();
      });
      p.ch.bye = gone;
      ui.changed();
    }, function () {
      pending = null;
      try { p.pc.close(); } catch (e) { /* 忽略 */ }
      throw new Error('連不上。兩邊要在同一台電腦、接收頁要開著；防火牆也可能擋住。請重新複製配對連結再試');
    });
  }

  function fromB(m) {
    if (m.bye) { if (chan) chan.bye(); return; }
    var r = runs[m.r];
    if (!r) return;
    if (m.end) {
      r.end(m.end);
      if (m.end === 'none') Clip.toast('另一個設定檔找不到登入助手，請看接收頁的說明', true);
      return;
    }
    if (m.m) r.msg.forEach(function (f) { f(m.m); });
  }

  /** 長得跟擴充功能的 port 一樣，autologin.js 不用分兩套 */
  function open() {
    var id = ++seq, gone = [];
    var r = runs[id] = { msg: [], end: function (why) {
      if (!runs[id]) return;
      delete runs[id];
      gone.forEach(function (f) { f(why); });
    } };
    post(chan, { r: id, open: 1 });
    return {
      onMessage: { addListener: function (f) { r.msg.push(f); } },
      onDisconnect: { addListener: function (f) { gone.push(f); } },
      postMessage: function (m) { if (runs[id] && chan) post(chan, { r: id, m: m }); },
      // 跟擴充功能的 port 一樣：自己掛斷時，自己這邊不會收到 onDisconnect
      disconnect: function () { if (runs[id]) { delete runs[id]; post(chan, { r: id, close: 1 }); } }
    };
  }

  function line(text) {
    var p = document.createElement('p');
    p.className = 'dv-p';
    p.textContent = text;
    return p;
  }

  function dialog() {
    var wrap = document.createElement('div');
    if (chan) {
      wrap.appendChild(line('已連上另一個設定檔。在卡片按「登入」「登出」「設定」，網站會開在那一邊。'));
      wrap.appendChild(line('兩邊的分頁都要開著；任何一邊關掉或重新整理就會斷線。'));
      ui.show({ title: '連到另一個設定檔', body: wrap, buttons: [
        { text: '中斷連線', onClick: function () { ui.close(); post(chan, { bye: 1 }); if (chan) chan.bye(); } },
        { text: '關閉', cls: 'btn-primary', onClick: ui.close }
      ] });
      return;
    }
    wrap.appendChild(line('便籤留在這裡，網站開在另一個設定檔。那一邊不用登入 Google，也看不到你的卡片。'));
    wrap.appendChild(line('1. 複製配對連結，貼到另一個設定檔的網址列'));
    var copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn-plain lk-copy';
    copy.textContent = '複製配對連結';
    copy.addEventListener('click', function () {
      copy.disabled = true;
      prepare().then(function (p) {
        copy.disabled = false;
        Clip.copy(p.url, copy, '配對連結');
      }, function () {
        copy.disabled = false;
        fail('這個瀏覽器不支援直接連線');
      });
    });
    wrap.appendChild(copy);
    wrap.appendChild(line('2. 把那一頁給的回覆碼貼回來'));
    var input = ui.input(wrap, '回覆碼', 'text', '');
    input.autocomplete = 'off';
    var err = document.createElement('div');
    err.className = 'key-err';
    err.hidden = true;
    wrap.appendChild(err);
    wrap.appendChild(line('連結和回覆碼不要傳給別人：配對的那一邊會收到你要登入的帳號密碼。'));
    var busy = false;
    function fail(t) { busy = false; err.textContent = t; err.hidden = false; }
    function go() {
      if (busy) return;
      busy = true;
      err.hidden = true;
      accept(input.value).then(function () {
        if (wrap.isConnected) ui.close();
        Clip.toast('已連上另一個設定檔');
      }, function (e) { fail(e.message); });
    }
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
    ui.show({ title: '連到另一個設定檔', body: wrap, noEscape: true, buttons: [
      { text: '取消', onClick: ui.close },
      { text: '連上', cls: 'btn-primary', onClick: go }
    ] });
  }

  /* ---------- B：接收頁 ---------- */

  /** @returns {Object|null} 不是配對連結時回 null；壞掉的回 {} */
  function parse(hash) {
    hash = String(hash || '');
    return hash.indexOf(PREFIX) === 0 ? (unpack(hash.slice(PREFIX.length)) || {}) : null;
  }

  function runReceiver(offer) {
    document.title = '接收頁';
    var app = document.getElementById('app');
    if (app) app.hidden = true;
    var wrap = document.createElement('div');
    wrap.className = 'op-wrap';
    wrap.innerHTML = '<h1 class="op-title">接收頁</h1><div class="op-status" role="status"></div>' +
      '<div class="op-actions"></div><p class="op-foot"></p>';
    document.body.appendChild(wrap);
    var acts = wrap.querySelector('.op-actions');
    wrap.querySelector('.op-foot').textContent =
      '這一頁只轉送指令給登入助手：沒有讀取你的便籤，也不用登入，帳號密碼不會存下來。';

    function say(text, cls) {
      var s = wrap.querySelector('.op-status');
      s.className = 'op-status ' + (cls || '');
      s.textContent = text;
    }
    function forget() { history.replaceState(null, '', location.pathname + location.search + PREFIX); }

    if (!offer.s) {
      say('這個配對連結已經用過或不完整。請回到便籤那一邊，點雲朵 →「連到另一個設定檔」，重新複製。', 'warn');
      return;
    }
    say('檢查登入助手…');
    AutoLogin.installed().then(function (has) {
      if (!has) {
        // 網址先留著：裝好之後重新整理這一頁就能接著配對
        say('這個設定檔還沒安裝登入助手', 'warn');
        acts.appendChild(AutoLogin.installSteps('回到這裡<b>重新整理</b>，就會接著配對'));
        return;
      }
      forget();
      return answer();
    }).catch(function () { say('配對連結讀不到，請回到便籤那一邊重新複製。', 'warn'); });

    function answer() {
      var pc = new RTCPeerConnection();
      pc.addEventListener('datachannel', function (e) { serve(pc, e.channel); });
      return pc.setRemoteDescription({ type: 'offer', sdp: offer.s })
        .then(function () { return pc.createAnswer(); })
        .then(function (d) { return pc.setLocalDescription(d); })
        .then(function () { return gathered(pc); })
        .then(function () {
          var code = REPLY + pack({ v: 1, id: offer.id, s: pc.localDescription.sdp });
          var b = document.createElement('button');
          b.className = 'btn-primary';
          b.textContent = '複製回覆碼';
          b.addEventListener('click', function () { Clip.copy(code, b, '回覆碼'); });
          acts.appendChild(b);
          say('按「複製回覆碼」，回到便籤那一邊貼上。這一頁要一直開著。');
        });
    }

    function serve(pc, ch) {
      var ports = {}, last = null;
      function ready() {
        acts.textContent = '';
        say('已連上，等便籤那一邊的指令。這一頁要一直開著，不要重新整理。', 'ok');
      }
      if (ch.readyState === 'open') ready(); else ch.addEventListener('open', ready);
      var gone = onGone(pc, ch, function () {
        Object.keys(ports).forEach(function (k) { try { ports[k].disconnect(); } catch (e) { /* 已經斷了 */ } });
        ports = {};
        acts.textContent = '';
        say('連線斷了，這一頁可以關掉。要再用時，請到便籤那一邊重新複製配對連結。', 'warn');
      });
      ch.addEventListener('message', function (e) {
        var m = read(e);
        if (m.bye) { gone(); return; }
        if (m.open) { begin(m.r); return; }
        if (m.close && ports[m.r]) {
          ports[m.r].disconnect();
          delete ports[m.r];
          if (last) say(last + '，便籤那一邊按了停止', 'warn');
          return;
        }
        if (!m.m || !ports[m.r]) return;
        if (m.m.type === 'start' && m.m.item) {
          last = ({ login: '登入', logout: '登出', setup: '設定位置' }[m.m.mode] || '') + '：' + String(m.m.item.name || '未命名').slice(0, 80) +
            (m.m.item.of > 1 ? '（' + Number(m.m.item.no) + '／' + Number(m.m.item.of) + '）' : '');
          say(last + '，請看登入助手的視窗', 'ok');
        }
        ports[m.r].postMessage(m.m);
      });
      function begin(r) {
        var port = AutoLogin.connect();
        if (!port) { post(ch, { r: r, end: 'none' }); return; }
        ports[r] = port;
        port.onMessage.addListener(function (x) {
          post(ch, { r: r, m: x });
          if (x && x.type === 'busy' && last) say(last + '，沒有執行：登入助手還在忙上一個', 'warn');
          if (x && x.type === 'done' && !x.item && last) say(last + (x.ok ? '，完成' : '，沒有完成，原因在登入助手的視窗'), x.ok ? 'ok' : 'warn');
        });
        port.onDisconnect.addListener(function () {
          var missing = !!window.chrome.runtime.lastError;
          if (!ports[r]) return;
          delete ports[r];
          post(ch, { r: r, end: missing ? 'none' : 'closed' });
        });
      }
    }
  }

  window.RemoteLink = {
    setUI: setUI, connected: connected, open: open, dialog: dialog, parse: parse, runReceiver: runReceiver
  };
})();
