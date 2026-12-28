/* 會被注入到網站裡執行的函式。每一個都要能獨立執行（不能用到外面的變數）。
   位置 t = { s: 選擇器, o: 那個頁框的來源, p: 頁框路徑（最上層是空字串）, x: 按鈕文字 }
   來源或頁框對不上、或找到的不是剛好一個，一律當成找不到——不猜。 */
'use strict';

function pageAct(op, t, val, form) {
  var top = window === window.top;
  if (location.origin !== t.o || (t.p ? (top || location.pathname !== t.p) : !top)) return null;
  var list;
  try { list = document.querySelectorAll(t.s); } catch (e) { return null; }
  if (list.length !== 1) return null;
  var el = list[0];
  /* form = { f: [帳號欄, 密碼欄, 圖文驗證輸入欄（有設才有）], look: 登入頁帳號、密碼那兩格的樣子 }。
     驗證碼在下一頁、位置卻和其中一格相同時，要確定已經換頁才能填，不然會蓋掉那一格。
     下一頁可能也有一格帳號，所以比的是樣子（名稱、提示文字），不是有沒有這兩格 */
  if (form) {
    var both = form.f.map(function (f) {
      var hit = document.querySelectorAll(f.s);
      return hit.length === 1 && hit[0].getBoundingClientRect().height > 0 ? hit[0] : null;
    });
    var look = both[0] && both[1] ? JSON.stringify(both.slice(0, 2).map(function (x) {
      return [x.type, x.name, x.id, x.placeholder].map(function (v) { return String(v || '').replace(/\d+/g, '#'); });
    })) : '';
    if (op === 'look') return look;
    if (look && both.indexOf(el) >= 0 && (!form.look || form.look === look)) return null;
  }
  var r = el.getBoundingClientRect();
  var cs = getComputedStyle(el);
  var visible = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';

  if (op === 'see') return visible ? { ok: true, off: !!el.disabled } : null;

  if (op === 'fill') {
    if (!visible || el.disabled || el.readOnly) return null;
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return null;
    var proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    el.focus();
    // 用原生的 setter，React、Vue 這類框架才會知道值變了
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
    return { ok: el.value === val };
  }

  if (op === 'img') {
    if (!visible) return null;
    try {
      if (el instanceof HTMLCanvasElement) return { data: el.toDataURL('image/png') };
      if (el instanceof HTMLImageElement) {
        if (!el.complete || !el.naturalWidth) return null;
        var c = document.createElement('canvas');
        c.width = el.naturalWidth;
        c.height = el.naturalHeight;
        c.getContext('2d').drawImage(el, 0, 0);
        return { data: c.toDataURL('image/png') };
      }
    } catch (e) { /* 圖片來自別的網域，瀏覽器不給讀 */ }
    return { blocked: true };
  }

  if (op === 'click') {
    if (el.disabled) return null;
    if (t.x) {
      var now = (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      if (now !== t.x) return { changed: true };
    }
    /* 登出時網站自己跳的「確定要登出嗎」：只在這一下點擊的期間當成按了確定 */
    var old = window.confirm;
    if (val === 'confirm') window.confirm = function () { return true; };
    try {
      ['mouseover', 'mousedown', 'mouseup'].forEach(function (n) {
        el.dispatchEvent(new MouseEvent(n, { bubbles: true, cancelable: true, view: window }));
      });
      el.click();
    } finally {
      if (val === 'confirm') window.confirm = old;
    }
    return { ok: true };
  }
  return null;
}

/** 這一頁慢在哪裡。只回報秒數和主機名稱，不含路徑（路徑裡可能有不該顯示的東西） */
function pageTime() {
  if (window !== window.top) return null;
  var n = performance.getEntriesByType('navigation')[0];
  if (!n) return null;
  var slow = performance.getEntriesByType('resource').filter(function (x) {
    return x.initiatorType !== 'img' && x.initiatorType !== 'beacon';
  }).sort(function (a, b) { return b.duration - a.duration; })[0];
  var host = '';
  try { host = slow ? new URL(slow.name).host : ''; } catch (e) { /* 不是網址 */ }
  return {
    wait: n.responseStart, load: Math.max(0, (n.domContentLoadedEventEnd || performance.now()) - n.responseStart),
    host: host, ms: slow ? slow.duration : 0
  };
}

/** 點選位置：滑鼠移到哪裡就框哪裡，點一下回報給助手視窗。按住 Shift 點＝照常操作網頁。 */
function pagePick(token, kind) {
  if (window.__loginHelperStop) window.__loginHelperStop();
  var box = document.createElement('div');
  box.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #d9822b;' +
    'background:rgba(217,130,43,.15);border-radius:3px;display:none';
  document.documentElement.appendChild(box);

  function target(e) {
    var el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el) return null;
    if (kind === 'input') {
      if (el.matches('input,textarea')) return el;
      var lb = el.closest('label');
      return (lb && lb.control) || el.querySelector('input,textarea');
    }
    if (kind === 'button') return el.closest('button,a,input,[role=button],[role=menuitem],[onclick]') || el;
    return el;
  }

  function unique(s) {
    try { return document.querySelectorAll(s).length === 1; } catch (e) { return false; }
  }

  function selector(el) {
    var tag = el.tagName.toLowerCase();
    // 很多數字的 id 多半是每次載入都不同，不能拿來認
    if (el.id && !/\d{3,}/.test(el.id) && unique('#' + CSS.escape(el.id))) return '#' + CSS.escape(el.id);
    var attrs = ['name', 'placeholder', 'aria-label', 'autocomplete'];
    for (var i = 0; i < attrs.length; i++) {
      var v = el.getAttribute(attrs[i]);
      if (!v || /\d{3,}/.test(v)) continue;
      var s = tag + '[' + attrs[i] + '=' + JSON.stringify(v) + ']';
      if (unique(s)) return s;
    }
    var path = [];
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n !== el && n.id && !/\d{3,}/.test(n.id) && unique('#' + CSS.escape(n.id))) {
        path.unshift('#' + CSS.escape(n.id));
        break;
      }
      var k = 1;
      for (var p = n.previousElementSibling; p; p = p.previousElementSibling) if (p.tagName === n.tagName) k++;
      path.unshift(n.tagName.toLowerCase() + ':nth-of-type(' + k + ')');
    }
    return path.join('>');
  }

  function move(e) {
    var el = target(e);
    if (!el) { box.style.display = 'none'; return; }
    var r = el.getBoundingClientRect();
    box.style.display = 'block';
    box.style.left = r.left - 2 + 'px';
    box.style.top = r.top - 2 + 'px';
    box.style.width = r.width + 'px';
    box.style.height = r.height + 'px';
  }

  function swallow(e) {
    if (e.shiftKey) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function down(e) {
    if (e.shiftKey || e.button !== 0) return;
    swallow(e);
    var el = target(e);
    if (!el) { chrome.runtime.sendMessage({ token: token, bad: true }); return; }
    var top = window === window.top;
    chrome.runtime.sendMessage({ token: token, t: {
      s: selector(el), o: location.origin, p: top ? '' : location.pathname,
      x: kind === 'button' ? (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 40) : ''
    } });
  }

  function key(e) {
    if (e.key === 'Escape') { swallow(e); chrome.runtime.sendMessage({ token: token, cancel: true }); }
  }

  /* 用 pointerdown 而不是 click：還沒填資料時登入鈕常常是停用的，停用的按鈕不會有 click */
  var evs = [['pointermove', move], ['pointerdown', down], ['mousedown', swallow], ['pointerup', swallow],
             ['mouseup', swallow], ['click', swallow], ['keydown', key]];
  evs.forEach(function (x) { window.addEventListener(x[0], x[1], true); });

  window.__loginHelperStop = function () {
    box.remove();
    window.__loginHelperStop = null;
    // 晚一點才拆，剛剛那一下的 click 才不會漏給網頁
    setTimeout(function () {
      evs.forEach(function (x) { window.removeEventListener(x[0], x[1], true); });
    }, 400);
  };
  return true;
}

function pageStopPick() {
  if (window.__loginHelperStop) window.__loginHelperStop();
  return true;
}
