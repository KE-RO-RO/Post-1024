/* ============================================================
   data.js — 資料模型、分頁暫存讀寫、匯出／匯入
   ------------------------------------------------------------
   刻意不用 ES module（沒有 type="module"），因為這樣直接用檔案
   總管點兩下 index.html 也能開起來測試；ES module 在 file:// 底下
   會被 CORS 擋掉。全部掛在 window.DB 這個命名空間下。

   **資料放在分頁暫存（sessionStorage），不是 localStorage。**
   同一個分頁重新整理資料還在、斷線也在，但**關掉那個分頁（或視窗）就清掉**，
   登出時也會主動清。公用電腦上不會留下東西，而且不必依賴使用者記得登出。
   代價是「不登入就等於空白工具」——真正保存資料的地方是雲端（見 drive.js）。
   ============================================================ */

(function () {
  'use strict';

  var STORAGE_KEY = 'stickyNotes.data.v2';
  var SCHEMA_VERSION = 2;

  /* ---------- 儲存後端 ----------
     只有這裡決定資料放哪一種儲存，其他地方一律走 store()。
     沒有 sessionStorage 的極端情況（很舊的瀏覽器、被政策關掉）退回一個
     記憶體版本：程式照樣跑得完，只是重新整理就沒了——比整個壞掉好。 */

  var memStore = (function () {
    var m = {};
    return {
      get length() { return Object.keys(m).length; },
      key: function (i) { return Object.keys(m)[i]; },
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; },
      setItem: function (k, v) { m[k] = String(v); },
      removeItem: function (k) { delete m[k]; }
    };
  }());

  /* 後端**只挑一次**，挑完就記住。
     每次呼叫都重新探測是個陷阱：探測用的寫入在空間滿了的時候也會丟錯，
     於是 store() 會偷偷改回記憶體版本、寫入「成功」，使用者永遠看不到
     「存不進去」那個警告——靜默失敗比報錯更糟（11.44）。
     挑定之後，後來寫不進去就讓錯誤往上丟，由 saveNow 回報。 */
  var chosen = null;
  var degraded = false;

  function store() {
    if (chosen) return chosen;
    try {
      if (window.sessionStorage) {
        // 真的寫得進去才算可用（無痕視窗或政策關掉時會丟錯）
        window.sessionStorage.setItem('stickyNotes.probe', '1');
        window.sessionStorage.removeItem('stickyNotes.probe');
        chosen = window.sessionStorage;
        return chosen;
      }
    } catch (e) { /* 不能用就走記憶體版本 */ }
    degraded = true;
    chosen = memStore;
    return chosen;
  }

  /** 這個瀏覽器根本不讓網頁暫存資料，只剩記憶體可用（重新整理就沒了）。 */
  function memoryOnly() {
    store();
    return degraded;
  }

  /* ---------- 小工具 ---------- */

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function nowIso() {
    return new Date().toISOString();
  }

  /** 取字串的第一個字，給側欄貼紙當短代表字用。 */
  function firstChar(s) {
    return (s || '').trim().charAt(0) || '?';
  }

  /**
   * 連結正規化：舊資料是單一 `url` 字串，新格式是 `urls` 陣列（一個項目可放多個網址）。
   * 兩種都吃，統一輸出成陣列，讓畫面層不必到處判斷。
   */
  function normalizeLink(l, j) {
    var urls = [];
    if (Array.isArray(l.urls)) urls = l.urls.slice();
    else if (Array.isArray(l.Urls)) urls = l.Urls.slice();
    if (l.url) urls.push(l.url);
    if (l.Url) urls.push(l.Url);

    urls = urls
      .map(function (u) { return String(u || '').trim(); })
      .filter(function (u, i, arr) { return u && arr.indexOf(u) === i; });

    var out = {
      id: l.id || l.Id || uid(),
      name: l.name || l.Name || '',
      urls: urls,
      order: typeof l.order === 'number' ? l.order
           : typeof l.Order === 'number' ? l.Order : j
    };
    /* 勾選狀態（v4.24 起記住）：只記「沒勾」的，預設就是勾選。
       舊資料與新加的連結都沒有這個欄位，所以畫面跟以前一樣是全勾。 */
    if (l.off === true) out.off = true;
    return out;
  }

  /* ============================================================
     連結收藏（v4.35：原本的連結卡與私人卡片合成同一種）
     ------------------------------------------------------------
     一筆 = 名稱、好幾條網址（每條可以有備註）、帳號／密碼（選填）、備忘（選填）。
     加密是整張卡片的開關：不加密時放在 tab.entries，加密時在 tab.enc（密文），
     解開之後的明文只在記憶體（vault.js），規則跟以前的私人卡片一模一樣。

     **資料的「容器」沿用 private 這個類型。** 原因是舊版程式（還沒更新的分頁、
     另一台電腦）讀到 private 卡片時，entries 與 enc 會原封不動保留；如果改用
     新的類型名稱或 link，舊版存檔時會把不認得的欄位丟掉——加密的內容就沒了。
     畫面上叫「連結收藏」，類型名稱只是內部用的。

     舊資料的三種來源都在這裡轉成同一個樣子：
       連結卡的 { name, urls:['…'], order, off }
       私人卡片的 { kind, name, url, user, pass, note }（備忘錄的內容本來就在 note）
       新格式的 { name, urls:[{ url, note }], user, pass, note, off }
     ============================================================ */

  function normalizeUrlList(x) {
    var raw = [];
    var src = Array.isArray(x.urls) ? x.urls : (Array.isArray(x.Urls) ? x.Urls : []);
    src.forEach(function (u) {
      if (u && typeof u === 'object') raw.push({ url: u.url, note: u.note });
      else raw.push({ url: u, note: '' });
    });
    /* 舊版私人卡片的單一網址。舊版程式改過一筆新格式的資料時也會留下這個欄位，
       不在清單裡的才補在最前面 */
    if (typeof x.url === 'string' && x.url.trim()) raw.unshift({ url: x.url, note: '' });
    if (typeof x.Url === 'string' && x.Url.trim()) raw.unshift({ url: x.Url, note: '' });

    var seen = {};
    var out = [];
    raw.forEach(function (u) {
      var url = String(u.url == null ? '' : u.url).trim();
      if (!url || seen[url]) return;
      seen[url] = true;
      out.push({ url: url, note: typeof u.note === 'string' ? u.note.trim() : '' });
    });
    return out;
  }

  /** 一筆連結收藏。資料檔與解密出來的內容都走這裡（可能被動過手腳）。 */
  function normalizeLinkEntry(x) {
    x = (x && typeof x === 'object') ? x : {};
    var out = {
      id: (typeof x.id === 'string' && x.id) ? x.id : uid(),
      name: String(x.name || x.Name || '').trim(),
      urls: normalizeUrlList(x),
      user: typeof x.user === 'string' ? x.user : '',
      pass: typeof x.pass === 'string' ? x.pass : '',
      note: typeof x.note === 'string' ? x.note : ''
    };
    if (x.off === true) out.off = true;
    var auto = normalizeAuto(x.auto);
    if (auto) out.auto = auto;
    return out;
  }

  /* 自動登入的設定（261226b 試作）：對應哪個 TOTP 帳號（只記 id，不複製金鑰）、
     網頁上各個欄位與按鈕的位置。只收認得的欄位；全空就回 null，不佔資料 */
  var AUTO_FIELDS = ['user', 'pass', 'cap', 'img', 'fresh', 'otp', 'login', 'otpBtn', 'menu', 'logout', 'sure'];

  function normalizeAuto(a) {
    if (!a || typeof a !== 'object') return null;
    var out = { totp: null, f: {} };
    var t = a.totp;
    if (t && typeof t.tab === 'string' && typeof t.id === 'string' && t.tab && t.id) {
      out.totp = { tab: t.tab, id: t.id };
    }
    AUTO_FIELDS.forEach(function (k) {
      var v = a.f && a.f[k];
      if (!v || typeof v.s !== 'string' || !v.s || v.s.length > 1000) return;
      if (typeof v.o !== 'string' || !/^https?:\/\/[^\/]+$/i.test(v.o)) return;
      out.f[k] = { s: v.s, o: v.o, p: typeof v.p === 'string' ? v.p : '',
                   x: typeof v.x === 'string' ? v.x.slice(0, 40) : '' };
    });
    return out.totp || Object.keys(out.f).length ? out : null;
  }

  function normalizeLinkEntries(list) {
    if (!Array.isArray(list)) return [];
    // 連結卡的順序在 order 欄位；私人卡片沒有這個欄位，陣列順序就是畫面順序
    var arr = list.slice();
    if (arr.some(function (x) { return x && typeof x.order === 'number'; })) {
      arr = arr.map(function (x, i) { return { x: x, i: i }; }).sort(function (a, b) {
        var oa = a.x && typeof a.x.order === 'number' ? a.x.order : a.i;
        var ob = b.x && typeof b.x.order === 'number' ? b.x.order : b.i;
        return oa - ob || a.i - b.i;
      }).map(function (p) { return p.x; });
    }
    return arr.map(normalizeLinkEntry);
  }

  /* ============================================================
     「開啟連結」（v4.35）
     ------------------------------------------------------------
     把勾選的網址包進這個工具自己的網址的 # 後面，貼到另一個瀏覽器設定檔的
     網址列，那一頁就把網址一個個開出來——不必在那個設定檔登入這個工具
     （兩邊都登入同一份雲端會互相蓋存檔）。
     # 後面的東西瀏覽器不會送到伺服器。
     ============================================================ */

  var OPEN_PREFIX = '#open=';
  var OPEN_MAX = 100;

  /** 只收 http／https。這一段是從網址列進來的，任何人都能造一條連結塞東西 */
  function safeHttpUrl(u) {
    u = String(u || '').trim();
    return /^https?:\/\/[^\s]+$/i.test(u) ? u : '';
  }

  function b64urlEncode(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64urlDecode(s) {
    var b64 = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  /**
   * @param {string} base 這個工具的網址（不含 #）
   * @param {Array} list [{ name, url }]
   * @returns {string} 組好的網址；一條能用的都沒有時回空字串
   */
  function buildOpenLink(base, list) {
    var items = [];
    (list || []).forEach(function (x) {
      var u = safeHttpUrl(x && x.url);
      if (u && items.length < OPEN_MAX) items.push([String((x && x.name) || '').slice(0, 80), u]);
    });
    if (!items.length) return '';
    return String(base || '').split('#')[0] + OPEN_PREFIX + b64urlEncode(JSON.stringify(items));
  }

  /**
   * 拆開 #open= 的內容。壞掉的、不是 http／https 的一律丟掉。
   * @returns {Array|null} [{ name, url }]；不是開啟連結時回 null
   */
  function parseOpenLink(hash) {
    hash = String(hash || '');
    if (hash.indexOf(OPEN_PREFIX) !== 0) return null;
    var arr;
    try { arr = JSON.parse(b64urlDecode(hash.slice(OPEN_PREFIX.length))); } catch (e) { return []; }
    if (!Array.isArray(arr)) return [];
    var out = [];
    arr.forEach(function (x) {
      if (!Array.isArray(x)) return;
      var u = safeHttpUrl(x[1]);
      if (u && out.length < OPEN_MAX) out.push({ name: String(x[0] || '').slice(0, 80), url: u });
    });
    return out;
  }

  /**
   * 把複製鍵正規化成統一寫法：'A'、'5'、'ALT+A'。
   * 只接受單一個 0-9 或 A-Z，可選擇搭配 Alt。不合法一律回傳空字串。
   */
  function normalizeHotkey(v) {
    if (!v || typeof v !== 'string') return '';
    var s = v.trim().toUpperCase().replace(/\s+/g, '');
    var alt = false;
    if (s.indexOf('ALT+') === 0) { alt = true; s = s.slice(4); }
    if (!/^[0-9A-Z]$/.test(s)) return '';
    return (alt ? 'ALT+' : '') + s;
  }

  /* ---------- 色票與主題 ----------
     卡片與分類貼紙共用同一組色票。資料裡存的是色票的「名稱」（'teal'），
     不是色碼——同一個名稱在亮色、暗色主題下對應不同的實際顏色（CSS 變數），
     下一輪做自訂配色時改了某個色，所有用到它的卡片與分類也會一起變。 */

  var PALETTE = [
    { key: 'green', name: '綠' },
    { key: 'teal',  name: '青' },
    { key: 'blue',  name: '霧藍' },
    { key: 'pink',  name: '粉' },
    { key: 'tea',   name: '奶茶褐' },
    // 亮色的這一格是藕荷色（使用者指定，v4.8），暗色仍是可可，所以名稱跟著主題
    { key: 'cocoa', name: '可可', nameLight: '藕荷' }
  ];

  /** 色票在目前主題下的名稱 */
  function paletteName(key, mode) {
    var p = PALETTE.filter(function (x) { return x.key === key; })[0];
    if (!p) return '中性';
    mode = mode || (data.settings && data.settings.theme && data.settings.theme.mode);
    return (mode === 'light' && p.nameLight) || p.name;
  }

  /* 各類型卡片的預設色。沒列的（便籤、私人、表格）預設中性。
     私人卡片刻意不給預設色：專屬顏色等於在畫面上標出「這張比較重要」。
     便籤也中性，讓私人卡片能混在便籤裡（見規格書 10.5）。 */
  var TYPE_COLOR = {
    quickphrase: 'green',
    todo: 'blue',
    // 下面兩個是舊類型（v4.35 合併掉了），保留給「不加密的連結收藏」與倒數轉過來的卡片用
    countdown: 'pink',
    link: 'tea'
  };

  /* 卡片類型的預設色。連結收藏（v4.35）不加密時跟以前的連結卡一樣是奶茶褐；
     加密時跟以前的私人卡片一樣中性——刻意不給專屬顏色（規格書 9.7） */
  function typeColor(tab) {
    if (!tab) return null;
    if (tab.type === 'private') return tab.encrypted === false ? TYPE_COLOR.link : null;
    return TYPE_COLOR[tab.type] || null;
  }

  function isPaletteKey(v) {
    return PALETTE.some(function (p) { return p.key === v; });
  }

  /**
   * 卡片的 color 有三種狀態：
   *   null   → 跟隨類型（預設）
   *   'none' → 使用者主動選了中性
   *   色票名 → 使用者自選
   * 分類貼紙只有兩種：null（中性）或色票名。
   */
  function normalizeTabColor(v) {
    if (v === 'none') return 'none';
    return isPaletteKey(v) ? v : null;
  }

  /* 自訂配色能改的項目與型別。只有列在這裡的鍵會被保留。
     這些值最後會被寫進一段 <style>，所以格式一定要驗得很嚴——
     匯入檔若被動過手腳，一個 'red;} body{display:none' 就能把畫面弄壞。 */
  var CUSTOM_TYPES = {
    bg: 'color', panel: 'color', text: 'color', accent: 'color',
    'c-green': 'color', 'c-teal': 'color', 'c-blue': 'color',
    'c-pink': 'color', 'c-tea': 'color', 'c-cocoa': 'color',
    catOnNeutral: 'colorAlpha',
    tintCat: 'num', tintCatOn: 'num',
    tintBadgeLine: 'num', tintHeadFull: 'num', tintBadgeFull: 'num',
    border: 'colorAlpha', danger: 'color', warn: 'color', accentMark: 'colorAlpha'
  };

  function cleanHex(v) {
    return (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) ? v.toLowerCase() : null;
  }

  function cleanNum(v) {
    var n = Number(v);
    if (!isFinite(n)) return null;
    return Math.round(Math.min(1, Math.max(0, n)) * 100) / 100;
  }

  function cleanCustomValue(key, v) {
    var t = CUSTOM_TYPES[key];
    if (t === 'color') return cleanHex(v);
    if (t === 'num') return cleanNum(v);
    if (t === 'colorAlpha') {
      if (!v || typeof v !== 'object') return null;
      var c = cleanHex(v.c), a = cleanNum(v.a);
      return (c && a !== null) ? { c: c, a: a } : null;
    }
    return null;
  }

  function normalizeCustom(src) {
    var out = {};
    if (!src || typeof src !== 'object') return out;
    Object.keys(CUSTOM_TYPES).forEach(function (k) {
      var v = cleanCustomValue(k, src[k]);
      if (v !== null) out[k] = v;
    });
    return out;
  }

  /* ---------- 配色套組（v4.8）----------
     三格，每格記住「整個外觀」：亮或暗、細線或滿版、那個主題的自訂顏色。
     名稱只會用 textContent 顯示，不會被當成 HTML，這裡只限長度。 */
  var SLOT_COUNT = 3;

  function normalizeSlot(s) {
    if (!s || typeof s !== 'object') return null;
    return {
      name: String(s.name || '').trim().slice(0, 12),
      mode: s.mode === 'light' ? 'light' : 'dark',
      cardStyle: s.cardStyle === 'full' ? 'full' : 'line',
      custom: normalizeCustom(s.custom)
    };
  }

  function normalizeSlots(list) {
    var out = [];
    for (var i = 0; i < SLOT_COUNT; i++) out.push(normalizeSlot(Array.isArray(list) ? list[i] : null));
    return out;
  }

  /* 顯示大小。固定級距，不做無段調整——無段會讓人調出 103% 這種看不出
     差別的值。這個數字會被寫進 style 屬性，所以只接受名單裡的值。 */
  var ZOOM_STEPS = [0.8, 0.9, 1, 1.05, 1.1, 1.25, 1.5];

  function normalizeZoom(v) {
    v = Number(v);
    return ZOOM_STEPS.indexOf(v) >= 0 ? v : 1;
  }

  function uiZoom() {
    return normalizeZoom(data.settings && data.settings.uiZoom);
  }

  function setUiZoom(v) {
    var next = normalizeZoom(v);
    if (uiZoom() === next) return;
    data.settings.uiZoom = next;
    touch();
  }

  var PIP_DEFAULT = { w: 420, h: 520 };

  /* 置頂小視窗的大小。跟顏色一樣，這個值會被交給瀏覽器 API，
     所以資料檔被動過手腳時不能照單全收：只接受數字並夾在合理範圍內。 */
  function normalizePipSize(p) {
    p = p || {};
    function clamp(v, min, max, dflt) {
      v = Number(v);
      if (!isFinite(v)) return dflt;
      return Math.min(max, Math.max(min, Math.round(v)));
    }
    return {
      w: clamp(p.w, 280, 1600, PIP_DEFAULT.w),
      h: clamp(p.h, 220, 1200, PIP_DEFAULT.h)
    };
  }

  /* 「＋ 新增卡片」那個彈窗裡的類型順序（v4.23）。
     程式認得的類型與出廠順序寫在這裡；使用者拖出來的順序存在
     settings.typeOrder，跟著匯出匯入與雲端同步走。

     這個陣列決定畫面上出現哪幾格，所以驗證要嚴（3.2 的通則）：
     不認得的名字丟掉、重複的丟掉；程式認得但清單裡沒有的補在最後面——
     之後新增卡片類型時，舊的資料檔不會讓它消失。
     沒排過就是 null，畫面用出廠順序。 */
  /* v4.35：倒數併進待辦、連結卡與私人卡片合成「連結收藏」（類型名稱沿用 private，
     理由見 normalizeLinkEntry 上面的註解）。新增卡片的磁磚少了兩格 */
  var CARD_TYPES = ['quickphrase', 'note', 'todo', 'private',
                    'totp', 'codegen', 'form', 'table'];

  function normalizeTypeOrder(v) {
    if (!Array.isArray(v)) return null;
    v = v.slice();
    /* 舊順序裡的合併前類型：合併後的磁磚放在「連結」原本的位置、「待辦」原本的位置
       （使用者 10/02 選的）。所以有 link 的時候先拿掉 private，再把 link 換成 private */
    if (v.indexOf('link') >= 0) {
      v = v.filter(function (t) { return t !== 'private'; })
           .map(function (t) { return t === 'link' ? 'private' : t; });
    }
    if (v.indexOf('countdown') >= 0) {
      v = v.indexOf('todo') >= 0
        ? v.filter(function (t) { return t !== 'countdown'; })
        : v.map(function (t) { return t === 'countdown' ? 'todo' : t; });
    }
    var out = [];
    v.forEach(function (t) {
      if (typeof t === 'string' && CARD_TYPES.indexOf(t) >= 0 && out.indexOf(t) < 0) out.push(t);
    });
    if (!out.length) return null;
    CARD_TYPES.forEach(function (t) { if (out.indexOf(t) < 0) out.push(t); });
    return out;
  }

  function typeOrder() {
    return normalizeTypeOrder(data.settings && data.settings.typeOrder) || CARD_TYPES.slice();
  }

  /** 把 from 這個類型移到 to 的位置（同便籤、連結的拖曳排序：插在目標前面或後面由方向決定） */
  function moveType(from, to) {
    if (from === to) return false;
    var list = typeOrder();
    var a = list.indexOf(from), b = list.indexOf(to);
    if (a < 0 || b < 0) return false;
    list.splice(a, 1);
    list.splice(b, 0, from);
    data.settings.typeOrder = list;
    touch();
    return true;
  }

  /* 卡片 ⋯ 選單的順序（v4.43，使用者 10/11：「同類的排在一起」＋「可以自由排序並存檔」）。
     代號與出廠順序寫在這裡；使用者拖出來的順序存在 settings.menuOrder，
     跟著匯出匯入與雲端同步走（同 typeOrder）。全部卡片共用一份：
     每張卡片只有自己用得到的那幾項，照這份清單的相對位置排。
     「刪除這張卡片」不在清單裡，永遠在最下面（使用者選的，避免拖到上面誤按）。
     驗證跟 typeOrder 一樣嚴：不認得的丟掉、重複的丟掉、程式認得但清單裡沒有的補在最後——
     之後加新項目時，舊的資料檔不會讓它消失。沒排過就是 null，用出廠順序。 */
  var MENU_KEYS = ['pip', 'win', 'solo', 'color', 'pin', 'noteAll', 'format',
                   'popupHelp', 'encrypt', 'move', 'share'];

  function normalizeMenuOrder(v) {
    if (!Array.isArray(v)) return null;
    /* v4.43 的「開成新的獨立視窗」（newwin）在 v4.44 換成「獨立小視窗」（solo），
       使用者排過的位置照舊（10/11 他已經排過） */
    v = v.map(function (k) { return k === 'newwin' ? 'solo' : k; });
    var out = [];
    v.forEach(function (k) {
      if (typeof k === 'string' && MENU_KEYS.indexOf(k) >= 0 && out.indexOf(k) < 0) out.push(k);
    });
    if (!out.length) return null;
    MENU_KEYS.forEach(function (k) { if (out.indexOf(k) < 0) out.push(k); });
    return out;
  }

  function menuOrder() {
    return normalizeMenuOrder(data.settings && data.settings.menuOrder) || MENU_KEYS.slice();
  }

  /** 有沒有排過（決定選單底下要不要出現「恢復預設順序」） */
  function menuOrderCustom() {
    var v = normalizeMenuOrder(data.settings && data.settings.menuOrder);
    return !!v && v.join() !== MENU_KEYS.join();
  }

  /** 把 from 移到 to 的位置（同 moveType：往下拖插在目標後面、往上拖插在前面） */
  function moveMenuItem(from, to) {
    if (from === to) return false;
    var list = menuOrder();
    var a = list.indexOf(from), b = list.indexOf(to);
    if (a < 0 || b < 0) return false;
    list.splice(a, 1);
    list.splice(b, 0, from);
    data.settings.menuOrder = list;
    touch();
    return true;
  }

  function resetMenuOrder() {
    if (data.settings.menuOrder == null) return;
    data.settings.menuOrder = null;
    touch();
  }

  /* 介面字型（v4.35）。微軟正黑體沒有「录、码」這類簡體字，Windows 會從別套字型借字，
     同一行繁簡混排時字型不一致（使用者截圖）。三個選項都只用電腦內建的字型，
     不載入網路字型（零對外請求）。這個值會被寫進 <html data-font>，所以只收名單裡的 */
  var UI_FONTS = ['jhenghei', 'yahei', 'system'];

  function normalizeUiFont(v) {
    return UI_FONTS.indexOf(v) >= 0 ? v : 'jhenghei';
  }

  function uiFont() {
    return normalizeUiFont(data.settings && data.settings.uiFont);
  }

  function setUiFont(v) {
    var next = normalizeUiFont(v);
    if (uiFont() === next) return;
    data.settings.uiFont = next;
    touch();
  }

  function normalizeSettings(s) {
    s = s || {};
    var th = s.theme || {};
    var out = {
      autoLockEnabled: !!s.autoLockEnabled,
      autoLockMinutes: s.autoLockMinutes || 30,
      popupHintShown: !!s.popupHintShown,
      pipSize: normalizePipSize(s.pipSize),
      uiZoom: normalizeZoom(s.uiZoom),
      uiFont: normalizeUiFont(s.uiFont),
      typeOrder: normalizeTypeOrder(s.typeOrder),
      menuOrder: normalizeMenuOrder(s.menuOrder),
      theme: {
        // 預設亮色＋細線版。寫成「不是 dark 就當 light」，所以只有資料裡
        // 明確存著 dark 的才是暗色；既有使用者存過的設定不會被覆蓋。
        mode: th.mode === 'dark' ? 'dark' : 'light',
        cardStyle: th.cardStyle === 'full' ? 'full' : 'line',
        // 亮暗各存一份，只記使用者改過的項目；沒改的就是樣式表裡的預設
        custom: {
          dark: normalizeCustom(th.custom && th.custom.dark),
          light: normalizeCustom(th.custom && th.custom.light)
        },
        slots: normalizeSlots(th.slots),
        activeSlot: null
      }
    };
    // 使用中的套組必須真的存在
    var a = th.activeSlot;
    if (typeof a === 'number' && a >= 0 && a < SLOT_COUNT && out.theme.slots[a]) out.theme.activeSlot = a;
    return out;
  }

  /** 卡片實際要顯示的色票名，中性回傳 null。 */
  function tabColor(tab) {
    if (!tab || tab.color === 'none') return null;
    return tab.color || typeColor(tab);
  }

  /* ---------- 預設資料 ---------- */

  function emptyData() {
    var catId = uid();
    return {
      version: SCHEMA_VERSION,
      updatedAt: nowIso(),
      appTitle: '便籤／常用語',
      // 鎖定預設不啟用；彈出視窗說明只跳一次；主題預設亮色＋細線版
      settings: normalizeSettings(null),
      categories: [
        { id: catId, name: '常用語', shortLabel: '語', order: 0, color: null }
      ],
      tabs: [
        {
          id: uid(),
          categoryId: catId,
          type: 'quickphrase',
          title: '未命名',
          order: 0,
          pinned: false,
          collapsed: false,
          color: null,
          createdAt: nowIso(),
          updatedAt: nowIso(),
          // 刻意不放任何範例內容。預設資料一旦帶了真實句子，
          // 使用者匯出的檔案就會夾帶不該外流的東西
          rows: []
        }
      ]
    };
  }

  /** 各分頁類型的預設空白內容。 */
  function newTab(type, categoryId, title) {
    var base = {
      id: uid(),
      categoryId: categoryId,
      type: type,
      title: title || '未命名',
      order: 0,
      pinned: false,
      collapsed: false,
      color: null,          // 跟隨類型；使用者自選後才會有值
      createdAt: nowIso(),
      updatedAt: nowIso()
    };
    if (type === 'note') base.items = [];
    if (type === 'quickphrase') base.rows = [];
    if (type === 'todo') base.items = [];
    if (type === 'codegen') {
      base.labels = defaultGenLabels();
      base.g1 = [];
      base.g2 = [];
    }
    if (type === 'form') {
      base.labels = defaultFormLabels();
      base.tplTwo = '';
      base.tplOne = '';
      base.cats = [];       // 雙向那份
      base.catsOne = [];    // 單向那份，跟雙向完全分開
      base.notes = [];
      base.notesFold = false;   // 附註那排收起來沒有。出廠展開
    }
    if (type === 'private') {
      /* 連結收藏（v4.35，原本的連結卡＋私人卡片）。小圓標可以點了改字，
         加密的卡片可以換成不起眼的字（9.7） */
      base.badge = '連結';
      /* encrypted 刻意不給預設值。建立卡片時強制使用者二選一，
         沒選過的卡片不該被當成「已加密」或「未加密」任何一種。 */
      base.encrypted = null;
      base.vault = null;          // { pwd, rec }：這張卡片專屬的金鑰包裹
      base.enc = null;            // { iv, data }：加密後的內容，明文永不進硬碟
      base.entries = [];          // 不加密時的明文內容
    }
    if (type === 'totp') {
      /* 驗證碼卡一律加密，沒有「不加密」的選項：裡面放的是 2FA 金鑰。
         用的是跟私人卡片同一組主密碼（使用者 9/23 選的），每張卡片一把金鑰，
         結構與加密的私人卡片一模一樣，所以解鎖、自動上鎖、刪除驗身分都共用。 */
      base.encrypted = true;
      base.vault = null;
      base.enc = null;
    }
    return base;
  }

  /* ============================================================
     便籤：一張卡片放多筆
     ------------------------------------------------------------
     以前一張便籤卡只有一段文字，要記三件事就得開三張卡，畫面很快就堆滿。
     改成一串項目之後每筆可以各自摺疊，卡片高度不會被最長的那一段撐開。

     刻意不做標題欄位：便籤是隨手記的東西，強迫取名很煩。摺疊時顯示內容的
     第一行就夠認了。

     `open` 存進資料檔（跟著匯出匯入走）。私人卡片刻意不記展開狀態是安全
     理由——每次解鎖都要從乾淨狀態開始；便籤沒有那個顧慮，每次打開都要重新
     展開反而煩。
     ============================================================ */

  function normalizeNoteItems(list, legacyContent) {
    if (Array.isArray(list)) {
      return list.map(function (x, j) {
        x = x || {};
        var out = {
          id: x.id || uid(),
          // 沒有 kind 的舊資料一律是自由格式，畫面完全不變
          kind: x.kind === 'form' ? 'form' : 'free',
          content: typeof x.content === 'string' ? x.content : '',
          open: x.open !== false,
          order: typeof x.order === 'number' ? x.order : j
        };
        if (out.kind === 'form') {
          out.title = typeof x.title === 'string' ? x.title : '';
          out.fields = normalizeNoteFields(x.fields);
          /* 懶人欄位（v4.41；v4.46 改成「認內容＋就地教」）：借用欄位型別的格式存，
             多一個記號與學到的東西（learn）。舊版程式只認 kind 'form'——它讀到會當成
             一般欄位，標題與欄位都留著，只是 lazy／learn 被丟掉（等於忘掉），
             不會掉資料（11.63 的教訓）。
             v4.41 的 maps（貼上對應）在這裡轉成學習範例，之後就不再存 maps */
          if (x.lazy === true) {
            out.lazy = true;
            out.learn = normalizeLazyLearn(x.learn, out.fields, x.maps);
          }
        }
        return out;
      });
    }
    // 舊卡片：整段內容轉成第一筆，一個字都不掉
    if (legacyContent) {
      return [{ id: uid(), kind: 'free', content: legacyContent, open: true, order: 0 }];
    }
    return [];
  }

  /* ============================================================
     便籤的「欄位」型別（v4.23）
     ------------------------------------------------------------
     一筆 = 標題行（可留空）＋一排「欄位名：值」。
     存進資料檔的只有欄位名與預設值（使用者的設定），
     **填進去的值不存**，只放在 tabs.js 的記憶體裡（同編碼卡、表單卡）。

     欄位名一律是使用者的資料，程式碼裡不寫任何一個實際的欄位名（4.4）。
     ============================================================ */

  function normalizeNoteFields(arr) {
    if (!Array.isArray(arr)) return [];
    var seen = {};
    var out = [];
    arr.forEach(function (f) {
      if (!f || typeof f.label !== 'string') return;
      var label = f.label.trim();
      if (!label) return;
      var id = typeof f.id === 'string' && f.id && !seen[f.id] ? f.id : uid();
      seen[id] = true;
      out.push({ id: id, label: label, def: typeof f.def === 'string' ? f.def : '' });
    });
    return out;
  }

  /* ============================================================
     懶人欄位 v2「認內容＋就地教」（v4.46；使用者 10/03 定方向、10/19 全部定案）
     ------------------------------------------------------------
     從別的網頁反白複製一整列表格貼進來，程式**逐格看長相**，把最像的格子
     填進對應欄位，不必先指定是哪一種表格。認錯或認不出來，就在卡片上
     點欄位名、再點格子教它一次。**只在教的時候學**（自動填對、沒改的不學，避免學歪）。

     學到的東西存在那一筆的 learn：
       learn[欄位id] = { type: 欄位類型, looks: [長相…] }
     - type：使用者在管理欄位選的通用類型（編號／金額／日期時間／帳號／短文字），
       設一次就跨系統通用，沒教過也能先照類型認
     - looks：教過的長相，**累加不覆蓋**，每個欄位最多 6 種（超過丟最久以前教的）。
       一種長相只記：
         c 種類、a 開頭英文幾碼（**只記碼數，不記是哪些字母**——使用者 10/19 選的）、
         s 英文後面有沒有 _ 或 -、lo／hi 長度範圍（0＝不知道，舊對應轉來的）、
         d 有沒有小數點、t 有沒有千分位、
         at 出現在「幾格的一列」的第幾格（[格數, 第幾格]，同分時才用）、u 第幾次教的
     - **不存任何實際的值或字母**：分享卡片時 learn 跟著走，對方拿到的只有類型與長度

     不是 AI：沒有模型、不連網，只是把特徵記成資料再比對打分，看得到也能忘掉。
     程式碼裡只有通用的比對方法，不出現任何特定系統的格式（資安規則）。
     ============================================================ */

  /** 欄位類型。key 存進資料檔，標籤只在畫面上用 */
  var LAZY_TYPES = [
    ['', '不指定'], ['id', '編號'], ['amount', '金額'],
    ['datetime', '日期時間'], ['account', '帳號'], ['text', '短文字']
  ];
  var LAZY_TYPE_KEYS = LAZY_TYPES.map(function (x) { return x[0]; });
  var LAZY_KINDS = ['code', 'num', 'amt', 'dt', 'word', 'text'];
  var LAZY_MAX_LOOKS = 6;
  /* 打分：學過的長相（最高 100）＞類型（50／40）＞位置（只在差不多像時用）。
     第一名跟第二名差不到 LAZY_MARGIN 就算「一樣像」，沒把握就留空不亂填；
     低於 LAZY_MIN 不算像 */
  var LAZY_MARGIN = 10;
  var LAZY_MIN = 30;

  function lazyTypeLabel(key) {
    for (var i = 0; i < LAZY_TYPES.length; i++) if (LAZY_TYPES[i][0] === key) return LAZY_TYPES[i][1];
    return LAZY_TYPES[0][1];
  }

  /**
   * 一格內容的長相（特徵）。只看樣子，不留內容。
   * c：code 英文開頭接數字（中間可有一個 _ 或 -）／num 純數字／
   *    amt 金額（有小數點、千分位或正負號）／
   *    dt 日期時間——**一定要有分隔符號**（- / . : 或空白）。連在一起的長串數字
   *       不算日期：編號裡常常藏著年月日，那還是編號／
   *    word 其他沒有空白的英數字（可含 . _ @ -）／text 其他（含中文、有空白…）
   * g：有沒有數字（判斷「編號」用）
   */
  function lazyFeat(v) {
    v = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
    var f = { c: '', a: 0, s: 0, len: v.length, d: 0, t: 0, g: /\d/.test(v) ? 1 : 0 };
    if (!v) return f;
    if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}([ T]\d{1,2}:\d{2}(:\d{2})?)?$/.test(v) ||
        /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}( \d{1,2}:\d{2}(:\d{2})?)?$/.test(v) ||
        /^\d{1,2}:\d{2}(:\d{2})?$/.test(v)) {
      f.c = 'dt';
      return f;
    }
    if (/^\d+$/.test(v)) { f.c = 'num'; return f; }
    if (/^[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(v) && /[.,]|^[-+]/.test(v)) {
      f.c = 'amt';
      f.d = v.indexOf('.') >= 0 ? 1 : 0;
      f.t = v.indexOf(',') >= 0 ? 1 : 0;
      return f;
    }
    var m = /^([A-Za-z]+)([_-]?)\d+$/.exec(v);
    if (m) { f.c = 'code'; f.a = m[1].length; f.s = m[2] ? 1 : 0; return f; }
    if (/^[\w.@-]+$/.test(v)) { f.c = 'word'; return f; }
    f.c = 'text';
    return f;
  }

  /**
   * 這一格符不符合欄位類型：50 很符合、40 勉強、0 不符合。
   * 「編號」跟「帳號」都是英數字：開頭英文 3 碼以內、8 字以上的偏向編號，開頭英文 4 碼以上的偏向帳號，
   * 只差 10 分——真的分不清楚時兩個都留空（10/19 跟使用者講過的限制）。
   * 短的純數字同時像編號又像金額，兩邊都只給 40。
   */
  function lazyTypeFit(type, f) {
    if (!type || !f || !f.c) return 0;
    switch (type) {
      case 'id':
        // 短的英數字（例如很短的代號）也像編號，只給 40，才不會跟真正的編號搶
        if (f.c === 'code') return f.a <= 3 && f.len >= 8 ? 50 : 40;
        if (f.c === 'num') return f.len >= 4 ? 40 : 0;
        if (f.c === 'word') return f.g && f.len >= 6 ? 40 : 0;
        return 0;
      case 'amount':
        if (f.c === 'amt') return 50;
        if (f.c === 'num') return f.len <= 12 ? 40 : 0;
        return 0;
      case 'datetime':
        return f.c === 'dt' ? 50 : 0;
      case 'account':
        if (f.c === 'word') return 50;
        if (f.c === 'code') return f.a >= 4 ? 50 : 40;
        return 0;
      case 'text':
        if (f.c === 'text') return 50;
        if ((f.c === 'word' || f.c === 'code') && f.len <= 4) return 40;
        return 0;
    }
    return 0;
  }

  /** 這一格跟教過的某一種長相有多像（0～100） */
  function lazyLookScore(k, f) {
    if (!k || !f || !f.c || k.c !== f.c) return 0;
    var known = k.lo > 0;               // 舊對應轉來的沒有長度
    var off = !known ? 0 : (f.len < k.lo ? k.lo - f.len : (f.len > k.hi ? f.len - k.hi : 0));
    switch (f.c) {
      case 'code':
        if (k.a >= 0 && (k.a !== f.a || k.s !== f.s)) return 0;
        if (!known) return 80;
        return off === 0 ? 100 : (off <= 2 ? 85 : 65);
      case 'num':
        // 純數字長度差一碼以上就是別的東西（例如長度不同的純數字編號跟整數金額）
        if (!known) return 80;
        return off === 0 ? 100 : (off === 1 ? 80 : 0);
      case 'amt':
        if (!known) return 80;
        return k.d === f.d ? 95 : 85;   // 金額的長度本來就不固定，不比
      case 'dt':
        if (!known) return 80;
        return off <= 3 ? 95 : 80;
      case 'word':
        if (!known) return 80;
        return off === 0 ? 95 : (off <= 3 ? 85 : 60);
      case 'text':
        if (!known) return 80;
        return off === 0 ? 90 : (off <= 3 ? 75 : 55);
    }
    return 0;
  }

  /** 一個欄位對一格的分數。pos：教過的長相裡有「同樣格數的一列、同一格」 */
  function lazyScore(rule, f, idx, n) {
    rule = rule || {};
    var best = 0;
    var pos = false;
    (rule.looks || []).forEach(function (k) {
      var s = lazyLookScore(k, f);
      if (s > best) best = s;
      if (s >= LAZY_MIN && (k.at || []).some(function (p) { return p[0] === n && p[1] === idx; })) pos = true;
    });
    var t = lazyTypeFit(rule.type, f);
    if (best > 0 && best >= t) return { s: best, via: 'look', pos: pos };
    if (t > 0) return { s: t, via: 'type', pos: pos };
    return { s: 0, via: '', pos: false };
  }

  function lazyHasRule(rule) {
    return !!rule && (!!rule.type || ((rule.looks || []).length > 0));
  }

  /**
   * 貼上一整列：每格對每個欄位打分，一格只給一個欄位。
   * 1. 分數由高往低配；同一個欄位有兩格差不多像、或同一格有兩個欄位差不多像，
   *    除非位置分得出來（只有一邊教過「同樣格數、同一格」），否則留空
   * 2. 刪去法：其他欄位都配完之後，還沒填的欄位在剩下的格子裡只有一格像，就補上（標「補」）
   * @returns {{ vals: Object, to: Array, mark: Object, amb: Object, any: boolean }}
   *   vals：欄位id → 值（沒填的是空字串，整筆先清空再填——v4.41 使用者選的）
   *   to：每一格給了哪個欄位（null＝沒給）
   *   mark：欄位id → look（認得的長相）／type（靠類型）／elim（刪去法）／amb（好幾格一樣像）／
   *         none（有類型或學過，但沒有像的）／new（還沒教過、也沒設類型）
   *   amb：欄位id → 像的那幾格
   *   any：這一筆有沒有任何欄位學過或設了類型
   */
  function lazyGuess(item, cells) {
    var fields = (item && item.fields) || [];
    var learn = (item && item.learn) || {};
    cells = (cells || []).map(function (c) { return String(c == null ? '' : c).trim(); });
    var n = cells.length;
    var feats = cells.map(lazyFeat);
    var pairs = [];
    var sc = {};
    fields.forEach(function (fd) {
      sc[fd.id] = feats.map(function (ft, i) {
        var x = ft.c ? lazyScore(learn[fd.id], ft, i, n) : { s: 0 };
        if (x.s >= LAZY_MIN) pairs.push({ f: fd.id, i: i, s: x.s, pos: !!x.pos, via: x.via });
        return x;
      });
    });
    pairs.sort(function (a, b) { return b.s - a.s || (b.pos - a.pos) || a.i - b.i; });

    var to = cells.map(function () { return null; });
    var got = {};
    var how = {};
    var amb = {};
    pairs.forEach(function (p) {
      if (got[p.f] != null || amb[p.f] || to[p.i] != null) return;
      var rivals = pairs.filter(function (q) {
        return q.f === p.f && q.i !== p.i && to[q.i] == null && p.s - q.s < LAZY_MARGIN;
      });
      var others = pairs.filter(function (q) {
        return q.i === p.i && q.f !== p.f && got[q.f] == null && p.s - q.s < LAZY_MARGIN;
      });
      if (rivals.length || others.length) {
        var byPos = p.pos && rivals.every(function (q) { return !q.pos; }) &&
          others.every(function (q) { return !q.pos; });
        if (!byPos) {
          amb[p.f] = [p.i].concat(rivals.map(function (q) { return q.i; }))
            .sort(function (a, b) { return a - b; });
          return;
        }
      }
      got[p.f] = p.i;
      to[p.i] = p.f;
      how[p.f] = p.via;
    });

    // 刪去法：還沒填的欄位，剩下的格子裡只有一格像 → 補上。兩個欄位都只剩同一格就不補
    var changed = true;
    while (changed) {
      changed = false;
      var only = {};
      fields.forEach(function (fd) {
        if (got[fd.id] != null) return;
        var c = [];
        sc[fd.id].forEach(function (x, i) { if (x.s >= LAZY_MIN && to[i] == null) c.push(i); });
        if (c.length === 1) only[fd.id] = c[0];
      });
      Object.keys(only).forEach(function (fid) {
        var i = only[fid];
        if (to[i] != null) return;
        var clash = Object.keys(only).some(function (g) { return g !== fid && only[g] === i; });
        if (clash) return;
        got[fid] = i;
        to[i] = fid;
        how[fid] = 'elim';
        delete amb[fid];
        changed = true;
      });
    }

    var vals = {};
    var mark = {};
    var any = false;
    fields.forEach(function (fd) {
      var has = lazyHasRule(learn[fd.id]);
      if (has) any = true;
      if (got[fd.id] != null) {
        vals[fd.id] = cells[got[fd.id]];
        mark[fd.id] = how[fd.id];
      } else {
        vals[fd.id] = '';
        mark[fd.id] = amb[fd.id] ? 'amb' : (has ? 'none' : 'new');
      }
    });
    return { vals: vals, to: to, mark: mark, amb: amb, any: any };
  }

  /** 貼上之後寫在欄位底下的那一句。warn：有要看一眼或要教的 */
  function lazyGuessText(item, res) {
    var fields = (item && item.fields) || [];
    if (!res.any) {
      return { text: '這一筆還沒學過，先教它一次：點欄位名，再點下面的格子', warn: true };
    }
    var learn = item.learn || {};
    var name = function (fid) {
      var f = fields.filter(function (x) { return x.id === fid; })[0];
      return '「' + (f ? f.label : '') + '」';
    };
    var filled = 0;
    var parts = [];
    var needTeach = false;
    var shared = {};      // 好幾個欄位搶同一格
    fields.forEach(function (f) {
      var m = res.mark[f.id];
      if (m === 'look' || m === 'type' || m === 'elim') filled++;
      if (m === 'type' && ((learn[f.id] || {}).looks || []).length) parts.push(name(f.id) + '是新長相，靠類型認出來');
      if (m === 'elim') parts.push(name(f.id) + '是刪去法補上的，看一眼');
      if (m === 'amb') {
        needTeach = true;
        var cs = res.amb[f.id] || [];
        if (cs.length > 1) {
          parts.push(name(f.id) + '有' + (cs.length === 2 ? '兩' : ' ' + cs.length + ' ') + '格都像（第 ' +
            cs.map(function (i) { return i + 1; }).join('、') + ' 格），沒把握，留空了');
        } else {
          var k = String(cs[0]);
          (shared[k] = shared[k] || []).push(f.id);
        }
      }
      if (m === 'none') { needTeach = true; parts.push(name(f.id) + '沒找到像的格子'); }
      if (m === 'new') { needTeach = true; parts.push(name(f.id) + '還沒教過'); }
    });
    Object.keys(shared).forEach(function (k) {
      parts.push(shared[k].map(name).join('') + '都像第 ' + (Number(k) + 1) + ' 格，沒把握，留空了');
    });
    if (!parts.length) return { text: '已填入 ' + filled + ' 個欄位', warn: false };
    return {
      text: '已填入 ' + filled + ' 個。' + parts.join('；') + (needTeach ? '——點欄位名再點正確的格子' : ''),
      warn: true
    };
  }

  function lazyNormLook(k) {
    if (!k || typeof k !== 'object' || LAZY_KINDS.indexOf(k.c) < 0) return null;
    var int = function (v, lo, hi, d) {
      v = Math.floor(Number(v));
      return v >= lo && v <= hi ? v : d;
    };
    var lo = int(k.lo, 0, 500, 0);
    var hi = int(k.hi, 0, 500, 0);
    if (!lo || !hi || lo > hi) { lo = 0; hi = 0; }
    var at = Array.isArray(k.at) ? k.at.filter(function (p) { return Array.isArray(p) && p.length === 2; })
      .map(function (p) { return [int(p[0], 1, 200, 0), int(p[1], 0, 199, -1)]; })
      .filter(function (p) { return p[0] && p[1] >= 0 && p[1] < p[0]; }).slice(-4) : [];
    return {
      c: k.c,
      a: k.c === 'code' ? int(k.a, -1, 40, -1) : 0,
      s: k.c === 'code' && k.s ? 1 : 0,
      lo: lo,
      hi: hi,
      d: k.c === 'amt' && k.d ? 1 : 0,
      t: k.c === 'amt' && k.t ? 1 : 0,
      at: at,
      u: int(k.u, 0, 1e9, 0)
    };
  }

  /** 新教的長相能不能併進舊的（同一種：種類一樣、開頭英文碼數一樣、長度差不多） */
  function lazySameLook(k, x) {
    if (k.c !== x.c) return false;
    if (!(k.lo > 0)) return true;          // 舊對應轉來的（沒有長度）：教一次就補上
    if (k.c === 'code' && (k.a !== x.a || k.s !== x.s)) return false;
    if (k.c === 'amt' || k.c === 'dt') return true;
    return x.lo >= k.lo - 3 && x.hi <= k.hi + 3;
  }

  function lazyAddLook(r, k) {
    var hit = r.looks.filter(function (x) { return lazySameLook(x, k); })[0];
    if (hit) {
      if (!(hit.lo > 0)) {
        hit.a = k.a; hit.s = k.s; hit.lo = k.lo; hit.hi = k.hi;
      } else if (k.lo > 0) {
        hit.lo = Math.min(hit.lo, k.lo);
        hit.hi = Math.max(hit.hi, k.hi);
      }
      hit.d = hit.d || k.d ? 1 : 0;
      hit.t = hit.t || k.t ? 1 : 0;
      k.at.forEach(function (p) {
        var i = -1;
        hit.at.forEach(function (q, j) { if (q[0] === p[0] && q[1] === p[1]) i = j; });
        if (i >= 0) hit.at.splice(i, 1);
        hit.at.push(p);
      });
      if (hit.at.length > 4) hit.at = hit.at.slice(-4);
      hit.u = Math.max(hit.u, k.u);
      return;
    }
    r.looks.push(k);
    if (r.looks.length > LAZY_MAX_LOOKS) {
      var old = 0;
      r.looks.forEach(function (x, j) { if (x.u < r.looks[old].u) old = j; });
      r.looks.splice(old, 1);
    }
  }

  /**
   * 就地教：「這個欄位是這一格」。只記長相，不記值。
   * @returns {boolean} 有沒有學到東西（空白格不學）
   */
  function lazyLearn(item, fid, cells, idx) {
    if (!item || !fid) return false;
    var v = String((cells || [])[idx] == null ? '' : cells[idx]).trim();
    var f = lazyFeat(v);
    if (!f.c) return false;
    item.learn = item.learn && typeof item.learn === 'object' ? item.learn : {};
    var r = item.learn[fid];
    if (!r) r = item.learn[fid] = { type: '', looks: [] };
    if (!Array.isArray(r.looks)) r.looks = [];
    var u = 0;
    r.looks.forEach(function (x) { if (x.u > u) u = x.u; });
    lazyAddLook(r, {
      c: f.c, a: f.c === 'code' ? f.a : 0, s: f.s, lo: f.len, hi: f.len, d: f.d, t: f.t,
      at: [[cells.length, idx]], u: u + 1
    });
    return true;
  }

  /** 舊的「貼上對應」（v4.41）裡每一格的長相代號 → 新的種類 */
  var LAZY_OLD_SHAPE = { n: 'num', m: 'amt', d: 'dt', a: 'code', w: 'word', t: 'text' };

  /**
   * 整理 learn：欄位刪掉了就丟、類型不認得的當成「不指定」、長相逐一檢查。
   * maps 是 v4.41 的「貼上對應」：每一組裡「第幾格對哪個欄位」轉成一種長相
   * （只有種類與位置，沒有長度），之後就不再存 maps（使用者選「整個換掉」）
   */
  function normalizeLazyLearn(learn, fields, maps) {
    var ids = {};
    (fields || []).forEach(function (f) { ids[f.id] = true; });
    var out = {};
    if (learn && typeof learn === 'object' && !Array.isArray(learn)) {
      Object.keys(learn).forEach(function (fid) {
        var r = learn[fid];
        if (!ids[fid] || !r || typeof r !== 'object') return;
        var type = LAZY_TYPE_KEYS.indexOf(r.type) >= 0 ? r.type : '';
        var looks = Array.isArray(r.looks) ? r.looks.map(lazyNormLook).filter(Boolean) : [];
        if (looks.length > LAZY_MAX_LOOKS) {
          var keep = looks.slice().sort(function (a, b) { return b.u - a.u; }).slice(0, LAZY_MAX_LOOKS);
          looks = looks.filter(function (x) { return keep.indexOf(x) >= 0; });
        }
        if (type || looks.length) out[fid] = { type: type, looks: looks };
      });
    }
    if (Array.isArray(maps)) {
      maps.forEach(function (m) {
        if (!m || typeof m !== 'object' || !m.pick || typeof m.pick !== 'object') return;
        var cols = Math.floor(Number(m.cols));
        if (!(cols >= 1 && cols <= 200)) return;
        Object.keys(m.pick).forEach(function (fid) {
          var i = Math.floor(Number(m.pick[fid]));
          if (!ids[fid] || !(i >= 0 && i < cols)) return;
          var c = LAZY_OLD_SHAPE[Array.isArray(m.shapes) ? m.shapes[i] : ''];
          if (!c) return;
          var r = out[fid] || (out[fid] = { type: '', looks: [] });
          var same = r.looks.filter(function (x) { return x.c === c && !(x.lo > 0); })[0];
          if (same) {
            if (!same.at.some(function (p) { return p[0] === cols && p[1] === i; })) same.at.push([cols, i]);
            if (same.at.length > 4) same.at = same.at.slice(-4);
            return;
          }
          if (r.looks.length >= LAZY_MAX_LOOKS) return;
          r.looks.push({ c: c, a: c === 'code' ? -1 : 0, s: 0, lo: 0, hi: 0, d: 0, t: 0, at: [[cols, i]], u: 0 });
        });
      });
    }
    return out;
  }

  /** 管理欄位裡給人看的：一種長相寫成一句話。不含任何實際的字 */
  function lazyLookText(k) {
    var len = k.lo > 0 ? (k.lo === k.hi ? k.lo + ' 字' : k.lo + '～' + k.hi + ' 字') : '';
    var head;
    switch (k.c) {
      case 'code':
        head = k.a < 0 ? '英文開頭＋數字' : '英文 ' + k.a + ' 碼＋' + (k.s ? '符號＋' : '') + '數字';
        break;
      case 'num': head = '純數字'; break;
      case 'amt':
        head = '金額' + (k.d ? '，有小數點' : '') + (k.t ? '，有千分位' : '');
        len = '';
        break;
      case 'dt': head = '日期時間'; len = ''; break;
      case 'word': head = '英數字'; break;
      default: head = '文字';
    }
    return head + (len ? '，' + len : '') + (k.lo > 0 ? '' : '（舊對應轉來的）');
  }

  /** 純文字貼上：第一個有內容的那一行，用 Tab 切。表格複製出來的純文字就是這樣 */
  function lazyCellsFromText(text) {
    var lines = String(text || '').replace(/\r/g, '').split('\n')
      .filter(function (l) { return l.trim(); });
    if (!lines.length) return [];
    var cells = lines[0].split('\t').map(function (c) { return c.replace(/\s+/g, ' ').trim(); });
    return cells;
  }

  /** 欄位名與預設值之間的分隔：全形或半形冒號，取第一個 */
  var NOTE_FIELD_SEP = /[：:]/;

  /**
   * 把設定框裡的字（一行一欄，「欄位名：預設值」）轉成欄位陣列。
   * 空白行忽略。欄位名相同的沿用舊的 id，已經填進去的值才不會因為
   * 改了別一行就整個清掉。
   */
  function noteFieldsParse(text, oldFields) {
    var pool = (oldFields || []).slice();
    var out = [];
    String(text || '').split(/\r?\n/).forEach(function (line) {
      if (!line.trim()) return;
      var m = NOTE_FIELD_SEP.exec(line);
      var label = (m ? line.slice(0, m.index) : line).trim();
      var def = m ? line.slice(m.index + 1).trim() : '';
      if (!label) return;
      var k = pool.findIndex(function (f) { return f.label === label; });
      var id = k >= 0 ? pool.splice(k, 1)[0].id : uid();
      out.push({ id: id, label: label, def: def });
    });
    return out;
  }

  /** noteFieldsParse 的反方向：填回設定框用 */
  function noteFieldsText(fields) {
    return (fields || []).map(function (f) {
      return f.def ? f.label + '：' + f.def : f.label;
    }).join('\n');
  }

  /**
   * 複製出來的字：每一欄「欄位名：值」（v4.25 起不含標題行），
   * **空的欄位也印**，整張的形狀完整保留。
   * @param {object} item   便籤的一筆（kind === 'form'）
   * @param {function} valueOf 欄位 → 目前的值
   */
  function noteFormText(item, valueOf) {
    // v4.25：標題不複製（使用者要的），只複製欄位
    var lines = [];
    (item.fields || []).forEach(function (f) {
      var v = valueOf ? valueOf(f) : f.def;
      lines.push(f.label + '：' + (v == null ? '' : String(v)));
    });
    return lines.join('\n');
  }

  /* ============================================================
     驗證碼（TOTP，RFC 6238）
     ------------------------------------------------------------
     種子（金鑰）＋「現在是第幾個 30 秒」→ HMAC → 動態截斷取 6 位數。
     跟手機上的 Authenticator 算法一樣，兩邊時鐘對就算出一樣的數字。
     不需要網路，也不需要第三方函式庫（crypto.subtle 本來就有 HMAC）。
     ============================================================ */

  var TOTP_ALGOS = { SHA1: 'SHA-1', SHA256: 'SHA-256', SHA512: 'SHA-512' };

  /** 把使用者貼的金鑰整理成標準 Base32：去空白與連字號、轉大寫、去等號。不合法回傳空字串 */
  function totpCleanSecret(s) {
    var v = String(s || '').replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
    if (!v || !/^[A-Z2-7]+$/.test(v)) return '';
    // 太短的不是真的金鑰（RFC 4226 建議至少 128 位元，常見的是 16 或 32 個字）
    if (v.length < 8) return '';
    return v;
  }

  function totpBase32Decode(s) {
    var alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    var bits = 0, val = 0, out = [];
    for (var i = 0; i < s.length; i++) {
      var k = alpha.indexOf(s[i]);
      if (k < 0) continue;
      val = (val << 5) | k;
      bits += 5;
      if (bits >= 8) {
        out.push((val >>> (bits - 8)) & 255);
        bits -= 8;
      }
    }
    return new Uint8Array(out);
  }

  /**
   * 解析使用者貼進來的東西：otpauth://totp/... 連結，或一串裸金鑰。
   * 回傳 { secret, name, digits, period, algo } 或 { error }。
   */
  function totpParse(text) {
    var t = String(text || '').trim();
    if (!t) return { error: '' };
    if (/^otpauth-migration:/i.test(t)) return totpParseMigration(t);
    if (/^otpauth:\/\/hotp\//i.test(t)) {
      return { error: '這是計次型（HOTP）的驗證碼，這張卡片只支援依時間變化的（TOTP）' };
    }
    if (/^otpauth:\/\/totp\//i.test(t)) {
      var q = t.indexOf('?');
      var label = decodeURIComponent(t.slice('otpauth://totp/'.length, q < 0 ? undefined : q) || '');
      var params = {};
      (q < 0 ? '' : t.slice(q + 1)).split('&').forEach(function (kv) {
        var i = kv.indexOf('=');
        if (i < 0) return;
        try { params[kv.slice(0, i).toLowerCase()] = decodeURIComponent(kv.slice(i + 1).replace(/\+/g, ' ')); }
        catch (e) { /* 壞掉的編碼就略過那一個參數 */ }
      });
      var secret = totpCleanSecret(params.secret);
      if (!secret) return { error: '連結裡沒有讀到合法的金鑰' };
      var issuer = params.issuer || '';
      var name = label;
      if (issuer && name.indexOf(issuer + ':') === 0) name = name.slice(issuer.length + 1).trim();
      var digits = Number(params.digits) || 6;
      var period = Number(params.period) || 30;
      var algo = String(params.algorithm || 'SHA1').toUpperCase();
      if (digits !== 6 && digits !== 8) return { error: '驗證碼位數不是 6 或 8 位，不支援' };
      if (!(period >= 10 && period <= 120)) return { error: '換碼週期不合理（' + period + ' 秒）' };
      if (!TOTP_ALGOS[algo]) return { error: '不支援的演算法：' + algo };
      return { secret: secret, name: issuer ? (name ? issuer + '（' + name + '）' : issuer) : name,
               digits: digits, period: period, algo: algo };
    }
    var raw = totpCleanSecret(t);
    if (!raw) return { error: '看起來不是金鑰（只能有英文字母 A～Z 與數字 2～7）' };
    return { secret: raw, name: '', digits: 6, period: 30, algo: 'SHA1' };
  }

  function totpBase32Encode(bytes) {
    var alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    var out = '', bits = 0, val = 0;
    for (var i = 0; i < bytes.length; i++) {
      val = (val << 8) | bytes[i];
      bits += 8;
      while (bits >= 5) {
        out += alpha[(val >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0) out += alpha[(val << (5 - bits)) & 31];
    return out;
  }

  /* ------------------------------------------------------------
     Google Authenticator「轉移帳戶」的 QR code（otpauth-migration://offline?data=...）
     data 是 base64 的 protobuf（MigrationPayload），格式是公開的：
       1 otp_parameters（重複）：1 secret(bytes) 2 name 3 issuer 4 algorithm 5 digits 6 type 7 counter
       2 version  3 batch_size  4 batch_index  5 batch_id
     自己拆，不需要第三方函式庫。帳號多時 App 會分成好幾張，每張各自貼。
     ------------------------------------------------------------ */

  /** 最小的 protobuf 讀取器：回傳 [{ field, wire, value }]，value 是數字或 Uint8Array */
  function pbRead(buf) {
    var out = [], i = 0;
    function varint() {
      var n = 0, mul = 1, b;
      do {
        if (i >= buf.length) throw new Error('資料不完整');
        b = buf[i++];
        n += (b & 127) * mul;
        mul *= 128;
      } while (b & 128);
      return n;
    }
    while (i < buf.length) {
      var key = varint();
      var field = Math.floor(key / 8), wire = key % 8;
      if (wire === 0) out.push({ field: field, wire: 0, value: varint() });
      else if (wire === 2) {
        var len = varint();
        if (i + len > buf.length) throw new Error('資料不完整');
        out.push({ field: field, wire: 2, value: buf.subarray(i, i + len) });
        i += len;
      } else if (wire === 1) i += 8;
      else if (wire === 5) i += 4;
      else throw new Error('不認得的格式');
    }
    return out;
  }

  function utf8Text(bytes) {
    try { return new TextDecoder().decode(bytes); } catch (e) { return ''; }
  }

  function totpParseMigration(uri) {
    var bad = { error: '這張轉移 QR code 讀不出來。請在 Authenticator 重新匯出一次再試' };
    var m = /[?&]data=([^&]*)/.exec(uri);
    if (!m) return bad;
    var bytes;
    try {
      var b64 = decodeURIComponent(m[1].replace(/\+/g, '%2B')).replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '');
      var bin = atob(b64);
      bytes = new Uint8Array(bin.length);
      for (var k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
    } catch (e) { return bad; }

    var fields;
    try { fields = pbRead(bytes); } catch (e) { return bad; }

    var ALGO = { 0: 'SHA1', 1: 'SHA1', 2: 'SHA256', 3: 'SHA512' };   // 4 = MD5，不支援
    var accounts = [], skipped = 0, batch = { index: 0, size: 1 };
    fields.forEach(function (f) {
      if (f.field === 3 && f.wire === 0) batch.size = f.value || 1;
      if (f.field === 4 && f.wire === 0) batch.index = f.value || 0;
      if (f.field !== 1 || f.wire !== 2) return;
      var p;
      try { p = pbRead(f.value); } catch (e) { skipped++; return; }
      var secret = null, name = '', issuer = '', algo = 1, digits = 1, type = 2;
      p.forEach(function (x) {
        if (x.field === 1 && x.wire === 2) secret = x.value;
        else if (x.field === 2 && x.wire === 2) name = utf8Text(x.value);
        else if (x.field === 3 && x.wire === 2) issuer = utf8Text(x.value);
        else if (x.field === 4 && x.wire === 0) algo = x.value;
        else if (x.field === 5 && x.wire === 0) digits = x.value;
        else if (x.field === 6 && x.wire === 0) type = x.value;
      });
      // 計次型（HOTP）與 MD5 不支援；金鑰空的也跳過
      if (type === 1 || !ALGO.hasOwnProperty(algo) || !secret || !secret.length) { skipped++; return; }
      var b32 = totpCleanSecret(totpBase32Encode(secret));
      if (!b32) { skipped++; return; }
      name = name.trim();
      if (issuer && name.indexOf(issuer + ':') === 0) name = name.slice(issuer.length + 1).trim();
      accounts.push({
        secret: b32,
        name: issuer ? (name ? issuer + '（' + name + '）' : issuer) : name,
        digits: digits === 2 ? 8 : 6,
        period: 30,
        algo: ALGO[algo]
      });
    });
    if (!accounts.length) {
      return { error: skipped ? '這張 QR code 裡的帳號都不是這張卡片支援的類型（計次型或 MD5）' : bad.error };
    }
    return { multi: accounts, skipped: skipped, batch: batch };
  }

  /** 解密出來的一筆，照樣過一次白名單（資料檔可能被動過） */
  function totpNormalizeEntry(e) {
    e = e || {};
    var secret = totpCleanSecret(e.secret);
    if (!secret) return null;
    var digits = e.digits === 8 ? 8 : 6;
    var period = (e.period >= 10 && e.period <= 120) ? Math.round(e.period) : 30;
    var algo = TOTP_ALGOS[e.algo] ? e.algo : 'SHA1';
    return { id: e.id || uid(), name: typeof e.name === 'string' ? e.name : '',
             secret: secret, digits: digits, period: period, algo: algo };
  }

  function totpCounter(nowMs, period) {
    return Math.floor(nowMs / 1000 / (period || 30));
  }

  /** 算出第 counter 個時段的驗證碼。回傳 Promise<string>（不含空格） */
  function totpCode(secret, counter, digits, algo) {
    var subtle = (typeof crypto !== 'undefined' && crypto.subtle) ||
                 (typeof window !== 'undefined' && window.crypto && window.crypto.subtle);
    if (!subtle) return Promise.reject(new Error('沒有加密 API'));
    var key = totpBase32Decode(secret);
    var msg = new Uint8Array(8);
    var c = counter;
    for (var i = 7; i >= 0; i--) { msg[i] = c & 255; c = Math.floor(c / 256); }
    return subtle.importKey('raw', key, { name: 'HMAC', hash: TOTP_ALGOS[algo] || 'SHA-1' }, false, ['sign'])
      .then(function (k) { return subtle.sign('HMAC', k, msg); })
      .then(function (sig) {
        var h = new Uint8Array(sig);
        var off = h[h.length - 1] & 15;
        var bin = ((h[off] & 127) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
        var n = bin % Math.pow(10, digits || 6);
        var s = String(n);
        while (s.length < (digits || 6)) s = '0' + s;
        return s;
      });
  }

  /** 便籤項目的拖曳排序。跟常用語的 moveRow 分開，兩者的清單不同。 */
  function moveNoteItem(tabId, fromId, toId) { moveItem(tabId, fromId, toId); }

  /**
   * `tab.items` 的拖曳排序：便籤、待辦、倒數共用（v4.24）。
   * 把 from 搬到 to 的位置，整份重排 order。
   * 倒數的畫面仍然先依日期分組、同一天依時間排，order 只決定「同一組、
   * 同一個時間」之間的先後，所以畫面那一層只准在同一組內拖。
   */
  function moveItem(tabId, fromId, toId) {
    var tab = findTab(tabId);
    if (!tab || ['note', 'todo'].indexOf(tab.type) < 0 || fromId === toId) return;

    var list = (tab.items || []).slice().sort(function (a, b) { return a.order - b.order; });
    var from = list.findIndex(function (x) { return x.id === fromId; });
    var to = list.findIndex(function (x) { return x.id === toId; });
    if (from < 0 || to < 0) return;

    var moved = list.splice(from, 1)[0];
    list.splice(to, 0, moved);
    list.forEach(function (x, i) { x.order = i; });
    tab.items = list;
    tab.updatedAt = nowIso();
    touch();
  }

  /* ============================================================
     待辦（v4.35 起倒數併進來）：每一筆各自有日期與（選填的）時間
     ------------------------------------------------------------
     v4.35：待辦與倒數合成同一種卡片（使用者 10/01 選的）。日期是選填的，
     有日期就是以前的倒數、沒日期就是以前的待辦。資料的容器沿用 todo：
     舊版程式讀 todo 卡片時 items 原樣保留（不會丟掉 due／time），
     讀 countdown 反而會重新整理欄位——用 todo 對還沒更新的分頁比較安全。

     以下是倒數時代的說明，仍然成立：
     v4.10 之前是「卡片一個日期 + 一串沒有日期的子任務」，一張卡片只能倒數
     一件事。現在日期搬到每一筆身上，同一天的多件事與不同天的事可以放在
     同一張卡片裡。

     舊資料由 normalizeDueItems() 一次搬完：卡片原本的 dueDate 套到所有還沒有
     自己日期的子任務上，之後卡片層級就不再有日期。有日期卻一個子任務都沒有的
     舊卡片，那個日期無處可去——不會憑空生一筆任務出來。
     ============================================================ */

  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  var TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

  /* 光比對格式不夠：`2026-13-99` 完全符合 `\d{4}-\d{2}-\d{2}`，
     卻是一個不存在的日期，放進 new Date() 會變成 Invalid Date 或被自動進位到
     別的月份。所以再組回去比對一次，只有原樣吻合的才算數。 */
  function normalizeDue(v) {
    v = String(v || '').slice(0, 10);
    if (!DATE_RE.test(v)) return '';
    var d = new Date(v + 'T00:00:00');
    if (isNaN(d.getTime())) return '';
    var back = d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
    return back === v ? v : '';
  }

  function normalizeTime(v) {
    v = String(v || '').slice(0, 5);
    return TIME_RE.test(v) ? v : '';
  }

  function normalizeDueItems(list, legacyDate) {
    var fallback = normalizeDue(legacyDate);
    return (Array.isArray(list) ? list : []).map(function (x, j) {
      x = x || {};
      var due = normalizeDue(x.due);
      return {
        id: x.id || uid(),
        text: x.text || '',
        done: !!x.done,
        // 沒有自己的日期就沿用卡片原本的那個（只會在第一次載入舊資料時發生）
        due: due || fallback,
        time: normalizeTime(x.time),
        order: typeof x.order === 'number' ? x.order : j
      };
    });
  }

  /** 這一筆什麼時候算過期。沒設時間就是那一天結束（隔天零點）。 */
  function dueMoment(item) {
    if (!item || !item.due) return null;
    if (item.time) return new Date(item.due + 'T' + item.time + ':00');
    var d = new Date(item.due + 'T00:00:00');
    d.setDate(d.getDate() + 1);
    return d;
  }

  /**
   * 一筆任務目前的狀態。畫面與側欄記號都讀這裡，只有一份判斷邏輯。
   * @returns {Object} { has, diffDays, overdue, today, soon, at }
   */
  function dueInfo(item, now) {
    now = now || new Date();
    if (!item || !item.due) {
      return { has: false, diffDays: null, overdue: false, today: false, soon: false, at: null };
    }
    var today = new Date(now.getTime());
    today.setHours(0, 0, 0, 0);
    var day = new Date(item.due + 'T00:00:00');
    var diff = Math.round((day - today) / 86400000);
    var at = dueMoment(item);
    return {
      has: true,
      diffDays: diff,
      overdue: now >= at,
      today: diff === 0,
      soon: diff > 0 && diff <= 3,
      at: at
    };
  }

  /** 某個分類裡有沒有「今天到期或已過期」的未完成任務——側欄小紅點用。 */
  function categoryHasDue(categoryId, now) {
    now = now || new Date();
    return data.tabs.some(function (t) {
      return t.categoryId === categoryId && tabHasDue(t, now);
    });
  }

  /**
   * 單張卡片有沒有今天到期或已過期的未完成任務。
   * 分類的小紅點與「收合的倒數卡片」用的是同一套判斷——收起來之後看不到
   * 裡面的日期，提醒不能跟著消失。
   */
  function tabHasDue(tab, now) {
    if (!tab || tab.type !== 'todo') return false;
    now = now || new Date();
    return (tab.items || []).some(function (i) {
      if (i.done) return false;
      var d = dueInfo(i, now);
      return d.has && (d.overdue || d.today);
    });
  }

  /**
   * 下一次畫面真的會有變化的時刻。
   *
   * 刻意不做「每分鐘檢查一次」：沒有倒數卡片時那個迴圈永遠不會有結果，卻會
   * 一直把 CPU 叫醒、妨礙筆電進入省電狀態。改成算出確切時刻只排一個計時器，
   * 沒有倒數卡片時連一個都不排。
   *
   * 會造成變化的只有兩種時刻：某一筆到期的那一刻，以及午夜（天數會少一天，
   * 「今天」與三天內的判斷也跟著換）。
   *
   * @returns {Date|null} null = 沒有任何東西需要等
   */
  function nextDueChange(now) {
    now = now || new Date();
    var any = false;
    var best = null;

    data.tabs.forEach(function (t) {
      if (t.type !== 'todo') return;
      (t.items || []).forEach(function (i) {
        if (!i.due) return;
        any = true;
        if (i.done) return;
        var at = dueMoment(i);
        if (at > now && (!best || at < best)) best = at;
      });
    });

    if (!any) return null;

    var midnight = new Date(now.getTime());
    midnight.setHours(24, 0, 0, 0);
    return (!best || midnight < best) ? midnight : best;
  }

  /* ---------- 狀態 ---------- */

  var data = emptyData();
  var saveTimer = null;
  var listeners = [];

  function onChange(fn) { listeners.push(fn); }

  function notify() {
    for (var i = 0; i < listeners.length; i++) listeners[i]();
  }

  /* 只重畫、資料沒變（v4.30）。例如加密卡片解密完、把明文放進記憶體之後。
     以前這裡用 touch()，會更新修改時間、被雲端同步當成「有變更」——
     每次解鎖或下載後重新解密都多傳一次，10 秒內另一台也改過就多跳一次衝突。
     監聽者可以用 isRefreshing() 分辨，雲端同步就是這樣跳過的。 */
  var refreshing = false;
  function refresh() {
    refreshing = true;
    try { notify(); } finally { refreshing = false; }
  }
  function isRefreshing() { return refreshing; }

  /**
   * 標記資料已變更：更新時間戳、通知畫面重繪、延遲寫入分頁暫存。
   * 延遲 1 秒是為了避免打字時每按一個鍵就寫一次硬碟。
   */
  /* 「資料變了」的通知，不管要不要重畫都會發。雲端同步掛在這裡。
     以前同步只掛在 onChange 上，而 touch(true)（就地編輯文字、改標題、
     記住高度這些不重畫的變更）不會發 onChange——那些修改就一直沒排上傳，
     關掉分頁時也不算「有沒上傳的變更」（v4.24 修正）。 */
  var dirtyListeners = [];
  function onDirty(fn) { dirtyListeners.push(fn); }

  function touch(skipRender) {
    data.updatedAt = nowIso();
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 1000);
    for (var i = 0; i < dirtyListeners.length; i++) dirtyListeners[i]();
    if (!skipRender) notify();
  }

  /* 寫入失敗的通知。以前只在主控台印一行，畫面毫無反應——
     使用者會以為存好了，其實那次的變更沒有落盤，重新整理就沒了。
     由 app.js 掛上處理函式，這一層只負責回報。 */
  var saveErrorFn = null;
  var saveFailed = false;

  function onSaveError(fn) { saveErrorFn = fn; }

  function saveNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try {
      store().setItem(STORAGE_KEY, JSON.stringify(data));
      saveFailed = false;
    } catch (e) {
      console.error('寫入分頁暫存失敗', e);
      // 每秒都會再試一次，所以只在「從成功變成失敗」的那一刻講一次
      if (!saveFailed) {
        saveFailed = true;
        if (saveErrorFn) {
          try { saveErrorFn(e); } catch (err) { console.error(err); }
        }
      }
    }
  }

  /* 舊版（v4.21 以前）把資料放在 localStorage。第一次跑新版時搬進分頁暫存，
     然後**把 localStorage 那把鍵刪掉**——不搬的話使用者會以為資料不見了，
     不刪的話公用電腦上就還留著一份。搬過一次就永遠不會再遇到。 */
  var legacyMoved = false;

  function legacyMigrated() { return legacyMoved; }

  /**
   * 這個分頁是不是「空白工具」的狀態（剛開、登出清過、還沒同步下來）。
   * 同步的決策表用它判斷「本機空的就直接把雲端拉下來」，所以判斷要保守：
   * 只要有任何內容或保留區的東西就不算空。
   */
  function isEmpty() {
    if ((data.trash || []).length) return false;
    var tabs = data.tabs || [];
    if (tabs.length > 1) return false;
    if (!tabs.length) return true;
    var t = tabs[0];
    if (t.type !== 'quickphrase') return false;
    if ((t.rows || []).length) return false;
    return !t.title || t.title === '未命名';
  }

  function takeLegacy() {
    var raw = null;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        localStorage.removeItem(STORAGE_KEY);
        legacyMoved = true;
      }
      // 舊版的同步狀態也一起清掉（新版放在分頁暫存，見 drive.js）
      localStorage.removeItem('stickyNotes.drive.v1');
    } catch (e) { /* 讀不到或刪不掉都不影響下面的流程 */ }
    return raw;
  }

  function load() {
    try {
      var raw = store().getItem(STORAGE_KEY);
      // 這個分頁還沒有資料時，才看看 localStorage 有沒有舊版留下來的
      if (!raw) raw = takeLegacy();
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.categories) {
          data = migrate(parsed);
          // 過期的保留區項目在載入時順手清掉，不排計時器
          purgeTrash();
          if (legacyMoved) saveNow();   // 搬進來的資料要真的落在分頁暫存裡
          return;
        }
      }
    } catch (e) {
      console.error('讀取分頁暫存失敗，改用空白資料', e);
    }
    data = emptyData();
    saveNow();
  }

  /**
   * 清掉這個分頁的資料，回到空白（登出時用）。
   * 分頁暫存本來關掉分頁就會消失，這裡是「不等關分頁，現在就清」。
   */
  function wipeLocal() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try { store().removeItem(STORAGE_KEY); } catch (e) { /* 清不掉也要繼續 */ }
    try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* 舊鍵保險再刪一次 */ }
    data = emptyData();
    saveFailed = false;
    notify();
  }

  /* ---------- 格式相容 ---------- */

  /**
   * 把任何來源的資料轉成目前的內部格式。
   *
   * 需要處理兩種舊格式：
   *  1. 桌面版 WPF 實際存出來的檔（PascalCase、Tabs 底下用 type 區分、含熱鍵欄位）
   *  2. v1.3 規格書第 9 章的草案格式（camelCase、quickPhrases/tableTabs 各自成陣列）
   *     —— 這份草案跟實際實作對不上，但萬一有人照草案手寫過資料，一併吃進來
   */
  function migrate(src) {
    // 桌面版格式：最外層是 PascalCase 的 Categories / Tabs
    if (src.Categories || src.Tabs) return fromDesktop(src);

    var out = {
      version: SCHEMA_VERSION,
      updatedAt: src.updatedAt || nowIso(),
      appTitle: src.appTitle || '便籤／常用語',
      settings: normalizeSettings(src.settings),
      categories: [],
      tabs: [],
      trash: normalizeTrash(src.trash)
    };

    // 保管層原樣搬過去。裡面只有加密後的金鑰包裹，沒有任何明文
    if (src.vault && src.vault.pwd && src.vault.rec) out.vault = src.vault;

    (src.categories || []).forEach(function (c, i) {
      out.categories.push({
        id: c.id || uid(),
        name: c.name || '未命名',
        shortLabel: c.shortLabel || firstChar(c.name),
        order: typeof c.order === 'number' ? c.order : i,
        color: isPaletteKey(c.color) ? c.color : null
      });
    });

    (src.tabs || []).forEach(function (t, i) {
      out.tabs.push(normalizeTab(t, i));
    });

    // 草案格式：常用語列另外收在 quickPhrases 陣列，用 tabId 掛回去
    if (src.quickPhrases) {
      src.quickPhrases.forEach(function (qp) {
        var host = out.tabs.filter(function (t) { return t.id === qp.tabId; })[0];
        if (!host) return;
        if (host.type !== 'quickphrase') return;
        host.rows = host.rows || [];
        host.rows.push({
          id: qp.id || uid(),
          label: qp.label || '',
          content: qp.content || '',
          order: host.rows.length
        });
      });
    }

    if (!out.categories.length) return emptyData();
    return out;
  }

  /** 桌面版 WPF 存檔（PascalCase）→ 內部格式 */
  function fromDesktop(src) {
    var out = {
      version: SCHEMA_VERSION,
      updatedAt: src.SavedAtUtc || nowIso(),
      appTitle: src.AppTitle || '便籤／常用語',
      settings: normalizeSettings(null),
      categories: [],
      tabs: []
    };

    (src.Categories || []).forEach(function (c, i) {
      out.categories.push({
        id: c.Id || uid(),
        name: c.Name || '未命名',
        shortLabel: c.ShortLabel || firstChar(c.Name),
        order: typeof c.Order === 'number' ? c.Order : i,
        color: null
        // IsQuickPhraseZone 直接丟掉：那個標記存在的唯一目的是控制
        // 全域快選熱鍵要不要註冊，瀏覽器版沒有全域熱鍵
      });
    });

    (src.Tabs || []).forEach(function (t, i) {
      var tab = {
        id: t.Id || uid(),
        categoryId: t.CategoryId || '',
        type: (t.type || t.Type || 'note').toLowerCase(),
        title: t.Title || '未命名',
        order: typeof t.Order === 'number' ? t.Order : i,
        pinned: false,
        collapsed: false,
        color: null,
        createdAt: t.CreatedAt || nowIso(),
        updatedAt: t.UpdatedAt || nowIso()
      };

      if (tab.type === 'quickphrase') {
        tab.rows = (t.Rows || []).map(function (r, j) {
          return {
            id: r.Id || uid(),
            label: r.Label || '',
            content: r.Content || '',
            hotkey: '',
            order: typeof r.Order === 'number' ? r.Order : j
            // 桌面版的 Hotkey（例如 "Ctrl+Alt+1"）是全域熱鍵，格式與用途都跟
            // 瀏覽器版的頁內複製鍵不同，不做轉換，一律留空讓使用者重設
          };
        });
      } else if (tab.type === 'note') {
        tab.items = normalizeNoteItems(null, t.Content || '');
      } else if (tab.type === 'todo') {
        tab.items = (t.Items || []).map(function (x, j) {
          return { id: x.Id || uid(), text: x.Text || '', done: !!x.Done, order: j };
        });
      } else if (tab.type === 'link') {
        tab.links = (t.Links || []).map(normalizeLink);
      } else if (tab.type === 'countdown') {
        tab.items = normalizeDueItems((t.Items || []).map(function (x, j) {
          return { id: x.Id || uid(), text: x.Text || '', done: !!x.Done, order: j };
        }), (t.DueDate || '').slice(0, 10));
      } else if (tab.type === 'table') {
        // 表格類型桌面版沒實作完，原樣保留欄位，等表格介面做好再處理
        tab.columns = t.Columns || [];
        tab.rows = t.Rows || [];
      }

      out.tabs.push(tab);
    });

    // 連結、倒數這些舊類型由 normalizeTab 統一轉成合併後的樣子（v4.35）
    out.tabs = out.tabs.map(function (t, i) { return normalizeTab(t, i); });

    if (!out.categories.length) return emptyData();
    return out;
  }

  /* ============================================================
     編碼卡（codegen）
     ------------------------------------------------------------
     這裡只有機制，沒有任何內容：選項名稱、文案、欄位標籤全部是使用者
     自己建的資料。程式碼裡看得到的只有「產生隨機碼」「取字串尾段」
     「代入模板」這幾件事，看不出用途（見 README 的說明）。

     模板裡認得三種記號：
       【代碼】 換成這一次的隨機碼
       【方式】 換成第二組選到的那個選項名稱
       〔…〕   可省略的段落。選到「不需要來源字串」的選項時整段刪掉，
                否則只把括號去掉。這樣「沒有來源時要刪哪一段」由使用者
                自己決定，不必把任何句子寫死在程式碼裡。
     ============================================================ */

  var GEN_CODE_TOKEN = '【代碼】';
  var GEN_WAY_TOKEN = '【方式】';

  var GEN_LABEL_DEFAULTS = {
    fill: '填寫',
    out: '產出',
    g1: '項目',
    g2: '方式',
    src: '貼上完整資訊',
    srcHint: '貼上完整資訊',
    result: '結果'
  };

  /* srcHint（輸入欄裡的淡字）刻意不進資料檔：它沒有編輯介面，
     存進去只會讓建立卡片當下的那句話永遠留在使用者的檔案裡，
     之後改了程式也換不掉。改成每次都從這裡拿。 */
  var GEN_LABEL_KEYS = Object.keys(GEN_LABEL_DEFAULTS).filter(function (k) {
    return k !== 'srcHint';
  });

  function defaultGenLabels() {
    var o = {};
    GEN_LABEL_KEYS.forEach(function (k) {
      o[k] = GEN_LABEL_DEFAULTS[k];
    });
    return o;
  }

  /** 某個標籤的出廠文字。使用者把名稱清空時回到這個值——
      預設字都是中性的，久沒用時可以靠它認出這一欄原本是幹嘛的。 */
  function genLabelDefault(k) {
    return GEN_LABEL_DEFAULTS[k] || '';
  }

  /** 標籤只接受字串，不認得的鍵一律丟掉（資料檔可能被動過手腳）。 */
  function normalizeGenLabels(src) {
    var o = defaultGenLabels();
    if (!src || typeof src !== 'object') return o;
    GEN_LABEL_KEYS.forEach(function (k) {
      if (typeof src[k] === 'string' && src[k].trim()) o[k] = src[k].trim();
    });
    return o;
  }

  function normalizeGenG1(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(function (x) {
      x = x || {};
      return {
        id: x.id || uid(),
        name: String(x.name || '').trim() || '未命名',
        tpl: typeof x.tpl === 'string' ? x.tpl : ''
      };
    });
  }

  function normalizeGenG2(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(function (x) {
      x = x || {};
      return {
        id: x.id || uid(),
        name: String(x.name || '').trim() || '未命名',
        // 這個選項不需要來源字串，此時隨機碼改長版
        noSrc: !!x.noSrc,
        // 取到的尾段全是英文字母時，把隨機碼最後一碼換成數字
        needDigit: !!x.needDigit
      };
    });
  }

  var GEN_UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  var GEN_LOWER = 'abcdefghijklmnopqrstuvwxyz';
  var GEN_DIGIT = '0123456789';

  function pick(set) {
    return set.charAt(Math.floor(Math.random() * set.length));
  }

  /**
   * 隨機碼：兩個大寫加兩個小寫。
   * 不需要來源字串時再接八位數字，因為那時候這串就是最終結果。
   */
  function genRandomCode(long) {
    var s = pick(GEN_UPPER) + pick(GEN_UPPER) + pick(GEN_LOWER) + pick(GEN_LOWER);
    if (long) {
      for (var i = 0; i < 8; i++) s += pick(GEN_DIGIT);
    }
    return s;
  }

  /** 把最後一碼換成數字。長度不變，這是使用者選的做法（不是接在後面）。 */
  function genApplyDigit(code) {
    if (!code) return code;
    return code.slice(0, -1) + pick(GEN_DIGIT);
  }

  /** 取尾段。貼進來的通常是一整串，只取尾巴。 */
  function genLast8(raw) {
    return String(raw || '').trim().slice(-8);
  }

  /** 尾段湊滿而且全是英文字母時，結果裡一個數字都沒有。 */
  function genAllLetters(last8) {
    return last8.length === 8 && /^[A-Za-z]+$/.test(last8);
  }

  /**
   * 把模板代成最後的文案。
   * @param {string} tpl 使用者自己填的模板
   * @param {string} wayName 第二組選到的選項名稱
   * @param {string} code 這一次的隨機碼
   * @param {boolean} dropOptional 〔…〕的段落要不要整段刪掉
   */
  function genBuildText(tpl, wayName, code, dropOptional) {
    var s = String(tpl || '');
    s = dropOptional
      ? s.replace(/〔[^〕]*〕/g, '')
      : s.replace(/[〔〕]/g, '');
    return s.split(GEN_WAY_TOKEN).join(wayName || '')
            .split(GEN_CODE_TOKEN).join(code || '');
  }

  /** 輸入欄的標籤也是樣板，跟著選到的方式變。 */
  function genSrcLabel(label, wayName) {
    return String(label || '').split(GEN_WAY_TOKEN).join(wayName || '');
  }

  /* ============================================================
     表單卡（form）
     ------------------------------------------------------------
     跟編碼卡同一個想法：規則在程式裡，名詞全部是資料。

     兩個模式各寫一整份模板，也各有一份自己的選項清單（cats／catsOne），
     連那一排的標籤字都各自一份——改一邊不會動到另一邊。

     雙向的記號：【來源】【對象A】【對象B】【類別A】【類別B】【數值】，
     【類別A】【類別B】代入那個選項的前段與後段顯示字（留空用名稱）。
     單向的記號：【來源】【對象】【類別】【數值】【附註】，
     單向只有一段，所以顯示字也只有一格（留空用名稱）。
     ============================================================ */

  /* 單向模式的記號 */
  var FORM_TOKENS = {
    src: '【來源】',
    obj: '【對象】',
    cat: '【類別】',
    amount: '【數值】',
    note: '【附註】'
  };

  /* 雙向模式的記號。兩段的對象與類別各有自己的記號，所以使用者是把
     「最後長什麼樣」整個寫出來，而不是寫一段讓程式跑兩次——
     跑兩次那個模型是實作者的結構，不是使用者的（第一版就是這樣錯的）。 */
  var FORM_TOKENS_TWO = {
    src: '【來源】',
    objA: '【對象A】',
    objB: '【對象B】',
    catA: '【類別A】',
    catB: '【類別B】',
    amount: '【數值】'
  };

  var FORM_LABEL_DEFAULTS = {
    fill: '模式',
    out: '產出',
    mode1: '雙向',
    mode2: '單向',
    src: '來源',
    a: '對象 A',
    b: '對象 B',
    one: '對象',
    amount: '數值',
    cats: '類別',
    // 兩個模式各有自己的清單，標籤字也各自一份（改一邊不動另一邊）。
    // 出廠預設同一個中性字，所以剛拆開時看起來跟以前一樣
    catsOne: '類別',
    notes: '附註'
  };

  function defaultFormLabels() {
    var o = {};
    Object.keys(FORM_LABEL_DEFAULTS).forEach(function (k) {
      o[k] = FORM_LABEL_DEFAULTS[k];
    });
    return o;
  }

  function formLabelDefault(k) {
    return FORM_LABEL_DEFAULTS[k] || '';
  }

  function normalizeFormLabels(src) {
    var o = defaultFormLabels();
    if (!src || typeof src !== 'object') return o;
    Object.keys(FORM_LABEL_DEFAULTS).forEach(function (k) {
      if (typeof src[k] === 'string' && src[k].trim()) o[k] = src[k].trim();
    });
    return o;
  }

  function normalizeFormCats(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(function (x) {
      x = x || {};
      return {
        id: x.id || uid(),
        name: String(x.name || '').trim() || '未命名',
        // 前段與後段可以顯示成不同的字；留空就用名稱
        pre: typeof x.pre === 'string' ? x.pre : '',
        post: typeof x.post === 'string' ? x.post : '',
        // 選到這個類別時接在最後的一句話，不填就沒有
        extra: typeof x.extra === 'string' ? x.extra : ''
      };
    });
  }

  /**
   * 單向模式的選項清單。只有一段，所以顯示字只有一格。
   * 跟雙向那份完全獨立：改一邊不會動到另一邊。
   */
  function normalizeFormCatsOne(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(function (x) {
      x = x || {};
      return {
        id: x.id || uid(),
        name: String(x.name || '').trim() || '未命名',
        // 產出時代進【類別】的字；留空就用名稱
        show: typeof x.show === 'string' ? x.show : '',
        extra: typeof x.extra === 'string' ? x.extra : ''
      };
    });
  }

  /**
   * 舊資料只有一份清單（兩個模式共用）。拆成兩份時複製一份當單向的起點，
   * 顯示字留空——留空就是用名稱，跟拆開前單向的產出一模一樣。
   */
  function formCatsOneFrom(cats) {
    return (cats || []).map(function (c) {
      return { id: uid(), name: c.name, show: '', extra: c.extra || '' };
    });
  }

  function normalizeFormNotes(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(function (x) {
      x = x || {};
      return {
        id: x.id || uid(),
        name: String(x.name || '').trim() || '未命名',
        // 實際代進【附註】的字；留空就用名稱本身
        text: typeof x.text === 'string' ? x.text : ''
      };
    });
  }

  /**
   * 雙向的模板。舊版分成「開頭」與「每段」兩欄（每段會跑兩次），
   * 那個模型換掉了；舊資料把兩欄接起來當成雙向模板的起點，
   * 使用者只要把裡面的記號改成 A／B 版就好，不必整個重打。
   */
  function normalizeFormTpl(tplTwo, head, seg) {
    if (typeof tplTwo === 'string') return tplTwo;
    var parts = [];
    if (typeof head === 'string' && head.trim()) parts.push(head);
    if (typeof seg === 'string' && seg.trim()) parts.push(seg);
    return parts.join('\n');
  }

  function formRender(tokens, tpl, vals) {
    var s = String(tpl || '');
    Object.keys(tokens).forEach(function (k) {
      s = s.split(tokens[k]).join(vals[k] == null ? '' : vals[k]);
    });
    return s;
  }

  /** 模板裡實際用到哪些記號。用來決定哪些欄位是必填的。 */
  function formUsedTokens(tab, two) {
    var tpl = String((two ? tab.tplTwo : tab.tplOne) || '');
    var tokens = two ? FORM_TOKENS_TWO : FORM_TOKENS;
    var out = {};
    Object.keys(tokens).forEach(function (k) {
      if (tpl.indexOf(tokens[k]) >= 0) out[k] = true;
    });
    return out;
  }

  /**
   * 組出最後要複製的整段文字。
   * @param {object} tab 卡片
   * @param {object} v { two, src, a, b, one, amount, note, catId }
   * @returns {string} 沒辦法組出來時回空字串
   */
  function formBuildText(tab, v) {
    // 兩個模式各看各的清單
    var list = (v.two ? tab.cats : tab.catsOne) || [];
    var cat = list.filter(function (c) { return c.id === v.catId; })[0];
    if (!cat) return '';

    var tpl = v.two ? tab.tplTwo : tab.tplOne;
    if (!String(tpl || '').trim()) return '';

    var text = v.two
      ? formRender(FORM_TOKENS_TWO, tpl, {
          src: v.src, objA: v.a, objB: v.b,
          catA: cat.pre || cat.name, catB: cat.post || cat.name,
          amount: v.amount
        })
      : formRender(FORM_TOKENS, tpl, {
          src: v.src, obj: v.one, cat: cat.show || cat.name,
          amount: v.amount, note: v.note
        });

    // 附加句接在最後，兩種模式都適用
    if (cat.extra && cat.extra.trim()) text += '\n' + cat.extra;
    return text;
  }

  /** 補齊單一分頁缺少的欄位，避免畫面渲染時到處要判斷 undefined。 */
  function normalizeTab(t, i) {
    var type = String(t.type || 'note').toLowerCase();
    /* v4.35 的兩個合併：倒數 → 待辦、連結 → 連結收藏（類型名稱 private）。
       舊資料（含保留區、匯入檔、雲端上的舊檔）一律在這裡轉一次，內容一個字都不動。
       顏色原本跟隨類型的，倒數補上原本的粉色，看起來跟以前一樣；
       連結卡轉過來是不加密的連結收藏，預設色本來就是同一個奶茶褐（typeColor） */
    var legacyColor = null;
    if (type === 'countdown') {
      type = 'todo';
      if (t.color == null) legacyColor = TYPE_COLOR.countdown;
    }
    var fromLink = type === 'link';
    if (fromLink) type = 'private';

    var tab = {
      id: t.id || uid(),
      categoryId: t.categoryId || '',
      type: type,
      title: t.title || '未命名',
      order: typeof t.order === 'number' ? t.order : i,
      pinned: !!t.pinned,
      // 收合是版面偏好，跟著資料檔走（換電腦、匯入之後仍然收著）
      collapsed: !!t.collapsed,
      color: legacyColor || normalizeTabColor(t.color),
      createdAt: t.createdAt || nowIso(),
      updatedAt: t.updatedAt || nowIso()
    };
    if (tab.type === 'note') {
      tab.items = normalizeNoteItems(t.items, t.content);
      // 版面偏好，跟著資料走。整張卡片共用一個高度，不是每一筆各記一份
      if (t.editorHeight) tab.editorHeight = t.editorHeight;
    }
    if (tab.type === 'quickphrase') {
      tab.rows = (t.rows || []).map(function (r, j) {
        return {
          id: r.id || uid(),
          label: r.label || '',
          content: r.content || '',
          hotkey: normalizeHotkey(r.hotkey),
          order: typeof r.order === 'number' ? r.order : j
        };
      });
    }
    // 待辦與倒數合併（v4.35）：日期、時間都選填，舊待辦沒有這兩個欄位就是空的
    if (tab.type === 'todo') tab.items = normalizeDueItems(t.items, t.dueDate);
    if (tab.type === 'table') { tab.columns = t.columns || []; tab.rows = t.rows || []; }
    if (tab.type === 'codegen') {
      tab.labels = normalizeGenLabels(t.labels);
      tab.g1 = normalizeGenG1(t.g1);
      tab.g2 = normalizeGenG2(t.g2);
    }
    if (tab.type === 'form') {
      tab.labels = normalizeFormLabels(t.labels);
      tab.tplTwo = normalizeFormTpl(t.tplTwo, t.head, t.seg);
      tab.tplOne = typeof t.tplOne === 'string' ? t.tplOne : '';
      tab.cats = normalizeFormCats(t.cats);
      tab.catsOne = Array.isArray(t.catsOne)
        ? normalizeFormCatsOne(t.catsOne)
        : formCatsOneFrom(tab.cats);
      tab.notes = normalizeFormNotes(t.notes);
      // 附註選項多的時候可以整排收起來。跟卡片收合一樣是版面偏好，跟著資料走
      tab.notesFold = !!t.notesFold;
    }
    if (tab.type === 'private' && fromLink) {
      // 舊的連結卡：不加密的連結收藏。勾選狀態（off）照搬
      tab.badge = '連結';
      tab.encrypted = false;
      tab.vault = null;
      tab.enc = null;
      tab.entries = normalizeLinkEntries(t.links);
    } else if (tab.type === 'private') {
      tab.badge = typeof t.badge === 'string' && t.badge.trim() ? t.badge : '私人';
      tab.encrypted = (t.encrypted === true || t.encrypted === false) ? t.encrypted : null;
      tab.vault = t.vault || null;
      tab.enc = t.enc || null;
      // 加密卡片的內容在 enc 裡，解開之後在 tabs.js 才整理（DB.normalizeLinkEntry）
      tab.entries = normalizeLinkEntries(t.entries);
    }
    if (tab.type === 'totp') {
      // 一律加密；明文不會出現在資料檔裡，就算被塞了 entries 也不收
      tab.encrypted = true;
      tab.vault = t.vault || null;
      tab.enc = t.enc || null;
    }
    return tab;
  }

  /** 靠主密碼保護的卡片：加密的私人卡片與驗證碼卡。主密碼能不能丟、復原要重包哪些，都看它。 */
  function isVaultTab(t) {
    return !!t && t.encrypted === true && (t.type === 'private' || t.type === 'totp');
  }

  /* ---------- 查詢 ---------- */

  function categories() {
    return data.categories.slice().sort(function (a, b) { return a.order - b.order; });
  }

  /** 釘選的卡片一律排在前面，其餘照 order。 */
  function tabsOf(categoryId) {
    return data.tabs
      .filter(function (t) { return t.categoryId === categoryId; })
      .sort(function (a, b) {
        if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
        return a.order - b.order;
      });
  }

  function findTab(id) {
    return data.tabs.filter(function (t) { return t.id === id; })[0] || null;
  }

  function findCategory(id) {
    return data.categories.filter(function (c) { return c.id === id; })[0] || null;
  }

  /* ---------- 分類操作 ---------- */

  function addCategory(name) {
    var c = {
      id: uid(),
      name: name,
      shortLabel: firstChar(name),
      order: data.categories.length,
      color: null
    };
    data.categories.push(c);
    touch();
    return c;
  }

  function renameCategory(id, name) {
    var c = findCategory(id);
    if (!c) return;
    c.name = name;
    c.shortLabel = firstChar(name);
    touch();
  }

  /** 刪除分類，連同底下所有卡片一起刪掉。 */
  function deleteCategory(id) {
    var cat = data.categories.filter(function (c) { return c.id === id; })[0];
    if (cat) {
      pushTrash({ kind: 'category', category: cat, tabs: tabsOf(id),
                  categoryId: id, categoryName: cat.name });
    }
    data.categories = data.categories.filter(function (c) { return c.id !== id; });
    data.tabs = data.tabs.filter(function (t) { return t.categoryId !== id; });
    reorderCategories();
    touch();
    dropUnusedVault();
  }

  /** 只清空底下的卡片，分類本身留著。 */
  function clearCategory(id) {
    var list = tabsOf(id);
    if (list.length) {
      pushTrash({ kind: 'clear', tabs: list,
                  categoryId: id, categoryName: catName(id) });
    }
    data.tabs = data.tabs.filter(function (t) { return t.categoryId !== id; });
    touch();
    dropUnusedVault();
  }

  function reorderCategories() {
    categories().forEach(function (c, i) { c.order = i; });
  }

  /** 把 fromId 這張貼紙移到 toId 的位置。 */
  function moveCategory(fromId, toId) {
    var list = categories();
    var from = list.findIndex(function (c) { return c.id === fromId; });
    var to = list.findIndex(function (c) { return c.id === toId; });
    if (from < 0 || to < 0 || from === to) return;
    var moved = list.splice(from, 1)[0];
    list.splice(to, 0, moved);
    list.forEach(function (c, i) { c.order = i; });
    touch();
  }

  function moveCategoryEdge(id, toTop) {
    var list = categories();
    var idx = list.findIndex(function (c) { return c.id === id; });
    if (idx < 0) return;
    var moved = list.splice(idx, 1)[0];
    if (toTop) list.unshift(moved); else list.push(moved);
    list.forEach(function (c, i) { c.order = i; });
    touch();
  }

  /* ---------- 卡片操作 ---------- */

  function addTab(type, categoryId, title) {
    var t = newTab(type, categoryId, title);
    t.order = tabsOf(categoryId).length;
    data.tabs.push(t);
    touch();
    return t;
  }

  /* 刪卡片或取消加密之後，如果一張加密卡片都不剩，主密碼就該一起消失。
     留著只會讓下次新建卡片沿用一組早就忘了的舊密碼。 */
  function dropUnusedVault() {
    if (window.Vault && Vault.dropMasterIfUnused) Vault.dropMasterIfUnused();
  }

  function deleteTab(id) {
    var tab = findTab(id);
    if (tab) {
      pushTrash({ kind: 'tab', tab: tab,
                  categoryId: tab.categoryId, categoryName: catName(tab.categoryId) });
    }
    data.tabs = data.tabs.filter(function (t) { return t.id !== id; });
    touch();
    dropUnusedVault();
  }

  /** 拖曳排序：把 fromId 這張卡片移到 toId 的位置。 */
  function moveTab(fromId, toId) {    var a = findTab(fromId);
    var b = findTab(toId);
    if (!a || !b || a.id === b.id || a.categoryId !== b.categoryId) return;

    var list = tabsOf(a.categoryId);
    var from = list.findIndex(function (t) { return t.id === fromId; });
    var to = list.findIndex(function (t) { return t.id === toId; });
    if (from < 0 || to < 0) return;

    var moved = list.splice(from, 1)[0];
    list.splice(to, 0, moved);
    list.forEach(function (t, i) { t.order = i; });
    touch();
  }

  /**
   * 把卡片搬到另一個分類。
   *
   * 兩件事必須在搬過去的當下處理掉，不然會留下違反規則的狀態：
   * 1. 釘選上限是「同一分類、同一類型最多三個」。目標分類已經滿了就
   *    自動取消這張的釘選——擋著不給搬沒有道理，使用者要的是換位置，
   *    不是釘選。
   * 2. 複製鍵的唯一範圍是分類（見 findHotkeyConflict）。搬過去撞到的
   *    鍵只清掉「搬過去這張」的，原分類其他卡片一個都不動。
   *
   * @returns {Object|null} null = 沒搬（找不到或本來就在那個分類）；
   *          否則 { unpinned: boolean, clearedKeys: number }
   */
  function moveTabToCategory(tabId, toCategoryId) {
    var tab = findTab(tabId);
    var cat = findCategory(toCategoryId);
    if (!tab || !cat || tab.categoryId === toCategoryId) return null;

    var report = { unpinned: false, clearedKeys: 0 };

    if (tab.pinned && pinnedCount(toCategoryId, tab.type) >= PIN_LIMIT) {
      tab.pinned = false;
      report.unpinned = true;
    }

    if (tab.type === 'quickphrase') {
      (tab.rows || []).forEach(function (r) {
        var key = normalizeHotkey(r.hotkey);
        if (!key) return;
        // 這張卡片還沒搬過去，所以查到的一定是目標分類原有的卡片
        if (findHotkeyConflict(toCategoryId, key, r.id)) {
          r.hotkey = '';
          report.clearedKeys++;
        }
      });
    }

    // 排到目標分類的最後面。要在改 categoryId 之前算，不然會把自己算進去
    var tail = tabsOf(toCategoryId).length;
    tab.categoryId = toCategoryId;
    tab.order = tail;
    tab.updatedAt = nowIso();
    touch();
    return report;
  }

  /**
   * 常用語列的拖曳排序。跟卡片排序分開處理：
   * 卡片的順序存在 tabs[].order，列的順序存在 rows[].order。
   */
  function moveRow(tabId, fromRowId, toRowId) {
    var tab = findTab(tabId);
    if (!tab || tab.type !== 'quickphrase' || fromRowId === toRowId) return;

    var list = (tab.rows || []).slice().sort(function (a, b) { return a.order - b.order; });
    var from = list.findIndex(function (r) { return r.id === fromRowId; });
    var to = list.findIndex(function (r) { return r.id === toRowId; });
    if (from < 0 || to < 0) return;

    var moved = list.splice(from, 1)[0];
    list.splice(to, 0, moved);
    list.forEach(function (r, i) { r.order = i; });
    tab.rows = list;
    tab.updatedAt = nowIso();
    touch();
  }

  /* ============================================================
     最近刪除（保留區）
     ------------------------------------------------------------
     刪掉的卡片、分類、以及「清除分類內容」清掉的那批卡片先放這裡，
     保留兩天或三十筆，先滿的先算。到期與超量在載入時與每次刪除時
     順手清掉——沒有東西在等的時候不排計時器（11.28）。

     只收「整張卡片」與「整個分類」這種一次損失很大的東西；卡片裡的
     單一一筆不收，那重打的成本低，收進來反而讓保留區很快被佔滿。
     ============================================================ */

  var TRASH_DAYS = 2;
  var TRASH_MAX = 30;

  function trashCutoff() {
    return Date.now() - TRASH_DAYS * 24 * 60 * 60 * 1000;
  }

  /** 資料檔可能被動過手腳：認不得的項目一律丟掉，不讓它流進畫面。 */
  function normalizeTrash(arr) {
    if (!Array.isArray(arr)) return [];
    var out = [];
    arr.forEach(function (x) {
      if (!x || typeof x !== 'object') return;
      if (x.kind !== 'tab' && x.kind !== 'category' && x.kind !== 'clear') return;
      var at = typeof x.deletedAt === 'string' ? x.deletedAt : '';
      if (!at || isNaN(Date.parse(at))) return;

      var e = {
        id: x.id || uid(),
        kind: x.kind,
        deletedAt: at,
        categoryId: typeof x.categoryId === 'string' ? x.categoryId : '',
        categoryName: String(x.categoryName || '')
      };
      if (x.kind === 'tab') {
        if (!x.tab || typeof x.tab !== 'object') return;
        e.tab = normalizeTab(x.tab, 0);
      } else {
        if (x.kind === 'category') {
          if (!x.category || typeof x.category !== 'object') return;
          e.category = {
            id: x.category.id || uid(),
            name: x.category.name || '未命名',
            shortLabel: x.category.shortLabel || firstChar(x.category.name),
            order: typeof x.category.order === 'number' ? x.category.order : 0,
            color: isPaletteKey(x.category.color) ? x.category.color : null
          };
        }
        if (!Array.isArray(x.tabs)) return;
        e.tabs = x.tabs.map(function (t, i) { return normalizeTab(t, i); });
      }
      out.push(e);
    });
    return out.slice(0, TRASH_MAX);
  }

  /** 清掉過期與超量的。回傳有沒有真的清掉東西。 */
  function purgeTrash() {
    if (!Array.isArray(data.trash)) { data.trash = []; return false; }
    var cut = trashCutoff();
    var before = data.trash.length;
    data.trash = data.trash.filter(function (e) {
      return Date.parse(e.deletedAt) >= cut;
    });
    // 滿了就把最舊的擠掉：保留區的體積因此有天花板
    if (data.trash.length > TRASH_MAX) data.trash = data.trash.slice(0, TRASH_MAX);
    return data.trash.length !== before;
  }

  function pushTrash(entry) {
    if (!Array.isArray(data.trash)) data.trash = [];
    entry.id = uid();
    entry.deletedAt = nowIso();
    data.trash.unshift(entry);
    purgeTrash();
  }

  function catName(id) {
    var c = data.categories.filter(function (x) { return x.id === id; })[0];
    return c ? c.name : '';
  }

  /** 給畫面用的清單，最近刪的排最前面。 */
  function trashList() {
    purgeTrash();
    return data.trash.map(function (e) {
      return {
        id: e.id,
        kind: e.kind,
        deletedAt: e.deletedAt,
        categoryName: e.categoryName,
        name: e.kind === 'tab' ? (e.tab.title || '未命名')
          : (e.kind === 'category' ? (e.category.name || '未命名') : e.categoryName),
        count: e.kind === 'tab' ? 1 : (e.tabs || []).length,
        type: e.kind === 'tab' ? e.tab.type : ''
      };
    });
  }

  function trashCount() {
    purgeTrash();
    return data.trash.length;
  }

  /**
   * 還原一筆。
   * @param {string} id 保留區項目的 id
   * @param {string} fallbackCategoryId 原分類已經不在時要放哪裡
   * @returns {object|null} { kind, name, movedTo }；movedTo 有值代表換了分類
   */
  function restoreTrash(id, fallbackCategoryId) {
    purgeTrash();
    var i = -1;
    data.trash.forEach(function (e, j) { if (e.id === id) i = j; });
    if (i < 0) return null;
    var e = data.trash[i];
    var res = { kind: e.kind, name: '', movedTo: null };

    if (e.kind === 'category') {
      var exists = data.categories.some(function (c) { return c.id === e.category.id; });
      if (!exists) {
        data.categories.push(e.category);
        reorderCategories();
      }
      (e.tabs || []).forEach(function (t) {
        t.categoryId = e.category.id;
        data.tabs.push(t);
      });
      reorderTabs(e.category.id);
      res.name = e.category.name;
      res.count = (e.tabs || []).length;
    } else {
      var list = e.kind === 'tab' ? [e.tab] : (e.tabs || []);
      var target = e.categoryId;
      if (!data.categories.some(function (c) { return c.id === target; })) {
        target = fallbackCategoryId ||
          (data.categories[0] ? data.categories[0].id : '');
        res.movedTo = catName(target);
      }
      if (!target) return null;
      list.forEach(function (t) {
        t.categoryId = target;
        data.tabs.push(t);
      });
      reorderTabs(target);
      res.name = e.kind === 'tab' ? (e.tab.title || '未命名') : e.categoryName;
      res.count = list.length;
    }

    data.trash.splice(i, 1);
    touch();
    return res;
  }

  /** 永久刪掉保留區裡的一筆。 */
  function purgeTrashItem(id) {
    purgeTrash();
    var before = data.trash.length;
    data.trash = data.trash.filter(function (e) { return e.id !== id; });
    if (data.trash.length !== before) {
      touch();
      dropUnusedVault();
    }
  }

  /** 整個保留區清空。 */
  function clearTrash() {
    if (!Array.isArray(data.trash) || !data.trash.length) return;
    data.trash = [];
    touch();
    dropUnusedVault();
  }

  /** 保留區裡有沒有加密的私人卡片（決定主密碼能不能丟）。 */
  function trashHasEncrypted() {
    return (data.trash || []).some(function (e) {
      var list = e.kind === 'tab' ? [e.tab] : (e.tabs || []);
      return list.some(function (t) {
        return isVaultTab(t);
      });
    });
  }

  /** 同一個分類裡的卡片重新編號，避免還原回來的排序跟別人撞在一起。 */
  function reorderTabs(categoryId) {
    tabsOf(categoryId).forEach(function (t, i) { t.order = i; });
  }

  /* ---------- 瀏覽器儲存空間 ---------- */

  /* 實測 Chrome 的上限是 5,242,880 個「字」，中文與英文各算一個
     （用中文與英文各寫到爆確認過，數字相同）。分頁暫存與 localStorage
     各自有自己的額度，所以現在算的是**這個分頁**用掉多少。 */
  var STORAGE_LIMIT = 5 * 1024 * 1024;

  function storageUsage() {
    var used = 0;
    try {
      var s = store();
      for (var i = 0; i < s.length; i++) {
        var k = s.key(i);
        var v = s.getItem(k);
        used += (k ? k.length : 0) + (v ? v.length : 0);
      }
    } catch (e) {
      return null;      // 讀不到就不顯示，總比顯示一個假數字好
    }
    var pct = used / STORAGE_LIMIT * 100;
    return {
      used: used,
      limit: STORAGE_LIMIT,
      // 0.1% 的解析度就夠了，再細只是讓數字一直跳
      percent: Math.min(100, Math.round(pct * 10) / 10)
    };
  }

  /**
   * 誰佔掉了空間。用來在快滿的時候直接告訴使用者要刪哪一張，
   * 不必自己一張張猜。只在跳提醒時算一次，不進一般流程。
   */
  function storageBreakdown(topN) {
    var out = { tabs: [], trash: 0, other: 0 };
    var own = 0;
    try {
      own = (store().getItem(STORAGE_KEY) || '').length;
      var u = storageUsage();
      out.other = u ? Math.max(0, u.used - own - STORAGE_KEY.length) : 0;
    } catch (e) { /* 讀不到就當 0，不要因此整段失敗 */ }

    out.trash = JSON.stringify(data.trash || []).length;
    out.tabs = data.tabs.map(function (t) {
      return {
        id: t.id,
        title: t.title || '未命名',
        type: t.type,
        chars: JSON.stringify(t).length
      };
    }).sort(function (a, b) { return b.chars - a.chars; })
      .slice(0, topN || 5);
    return out;
  }

  /* ---------- 編碼卡與表單卡的選項順序 ---------- */

  /** 一組選項的實際陣列。兩張卡片各有幾組，名字就是資料欄位名。 */
  function genOptionList(tab, which) {
    if (!tab) return null;
    if (tab.type === 'codegen') {
      if (which === 'g1') return tab.g1;
      if (which === 'g2') return tab.g2;
      return null;
    }
    if (tab.type === 'form') {
      if (which === 'cats') return tab.cats;
      if (which === 'catsOne') return tab.catsOne;
      if (which === 'notes') return tab.notes;
    }
    return null;
  }

  /**
   * 把一個選項移到另一個選項的位置。
   * 這些清單沒有 order 欄位——陣列順序就是畫面順序，所以直接搬陣列。
   */
  function moveGenOption(tabId, which, fromId, toId) {
    var tab = findTab(tabId);
    var list = genOptionList(tab, which);
    if (!list || !fromId || fromId === toId) return;

    var from = -1, to = -1;
    list.forEach(function (x, i) {
      if (x.id === fromId) from = i;
      if (x.id === toId) to = i;
    });
    if (from < 0 || to < 0) return;

    list.splice(to, 0, list.splice(from, 1)[0]);
    tab.updatedAt = nowIso();
    touch();
  }

  /* ---------- 顏色與主題操作 ---------- */

  /** v 可以是色票名、'none'（中性）、null（跟隨類型）。 */
  function setTabColor(tabId, v) {
    var tab = findTab(tabId);
    if (!tab) return;
    tab.color = normalizeTabColor(v);
    touch();
  }

  /** v 是色票名或 null（中性）。 */
  function setCategoryColor(catId, v) {
    var c = findCategory(catId);
    if (!c) return;
    c.color = isPaletteKey(v) ? v : null;
    touch();
  }

  function theme() {
    if (!data.settings || !data.settings.theme) data.settings = normalizeSettings(data.settings);
    return data.settings.theme;
  }

  function setTheme(patch) {
    var th = theme();
    // 不認得的值一律回到預設（亮色），與載入時的正規化同一套規則
    if (patch.mode) th.mode = patch.mode === 'dark' ? 'dark' : 'light';
    if (patch.cardStyle) th.cardStyle = patch.cardStyle === 'full' ? 'full' : 'line';
    touch();
  }

  function themeCustom(mode) {
    var th = theme();
    if (!th.custom) th.custom = { dark: {}, light: {} };
    if (!th.custom[mode]) th.custom[mode] = {};
    return th.custom[mode];
  }

  /**
   * 設定一項自訂配色；value 為 null 代表恢復預設。
   * 只存檔不重繪：顏色全在 CSS 變數裡，重繪整個畫面沒有必要，
   * 而且會讓正在拖的取色器、正在打的色碼失去焦點。
   */
  function setThemeCustom(mode, key, value) {
    var c = themeCustom(mode);
    var v = value === null ? null : cleanCustomValue(key, value);
    if (v === null) delete c[key];
    else c[key] = v;
    touch(true);
  }

  function resetThemeCustom(mode) {
    theme().custom[mode] = {};
    touch(true);
  }

  /* ---------- 配色套組操作 ---------- */

  function copyCustom(c) { return JSON.parse(JSON.stringify(c || {})); }

  function sameCustom(a, b) {
    a = a || {}; b = b || {};
    var ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every(function (k) { return JSON.stringify(a[k]) === JSON.stringify(b[k]); });
  }

  function slots() {
    var th = theme();
    if (!Array.isArray(th.slots) || th.slots.length !== SLOT_COUNT) th.slots = normalizeSlots(th.slots);
    return th.slots;
  }

  function slotName(i) {
    var s = slots()[i];
    return (s && s.name) || ('套組 ' + (i + 1));
  }

  /** 把目前的外觀存進第 i 格，並把它設成使用中 */
  function saveSlot(i) {
    var th = theme(), list = slots();
    var old = list[i];
    list[i] = {
      name: old ? old.name : '',
      mode: th.mode,
      cardStyle: th.cardStyle,
      custom: copyCustom(themeCustom(th.mode))
    };
    th.activeSlot = i;
    touch(true);
  }

  /** 套用第 i 格：亮暗、上色方式、顏色一起換 */
  function applySlot(i) {
    var th = theme(), s = slots()[i];
    if (!s) return;
    th.mode = s.mode;
    th.cardStyle = s.cardStyle;
    themeCustom(s.mode);
    th.custom[s.mode] = copyCustom(s.custom);
    th.activeSlot = i;
    touch();
  }

  /** 預設亮色／預設暗色：只清掉那個主題的自訂顏色，細線或滿版維持目前設定 */
  function applyFactory(mode) {
    var th = theme();
    th.mode = mode === 'light' ? 'light' : 'dark';
    th.custom[th.mode] = {};
    th.activeSlot = null;
    touch();
  }

  function renameSlot(i, name) {
    var s = slots()[i];
    if (!s) return;
    s.name = String(name || '').trim().slice(0, 12);
    touch(true);
  }

  function clearSlot(i) {
    var th = theme();
    slots()[i] = null;
    if (th.activeSlot === i) th.activeSlot = null;
    touch(true);
  }

  /** 使用中的套組被改過、還沒存回去 */
  function slotModified() {
    var th = theme(), a = th.activeSlot;
    if (a === null || a === undefined || !slots()[a]) return false;
    var s = slots()[a];
    return s.mode !== th.mode || s.cardStyle !== th.cardStyle || !sameCustom(s.custom, themeCustom(th.mode));
  }

  /**
   * 目前的外觀有沒有「存不回來」的東西：
   * 有使用中的套組 → 看它有沒有被改過；
   * 沒有 → 目前主題只要有自訂顏色，就是還沒存。
   */
  function hasUnsavedLook() {
    var th = theme();
    if (th.activeSlot !== null && th.activeSlot !== undefined && slots()[th.activeSlot]) return slotModified();
    return Object.keys(themeCustom(th.mode)).length > 0;
  }

  var PIN_LIMIT = 3;

  function pinnedCount(categoryId, type) {
    return data.tabs.filter(function (t) {
      return t.categoryId === categoryId && t.type === type && t.pinned;
    }).length;
  }

  /**
   * 切換釘選。上限是「同一分類、同一類型最多三個」——
   * 便籤釘三個不會吃掉常用語的額度，各類型分開算。
   * @returns {string|null} 不能釘時回傳原因，成功回傳 null
   */
  function togglePin(tabId) {
    var tab = findTab(tabId);
    if (!tab) return '找不到這張卡片';

    if (tab.pinned) {
      tab.pinned = false;
      touch();
      return null;
    }

    if (pinnedCount(tab.categoryId, tab.type) >= PIN_LIMIT) {
      return '這個分類的「' + (window.Tabs ? Tabs.TYPE_LABEL[tab.type] : tab.type) +
             '」已經釘了 ' + PIN_LIMIT + ' 個，請先取消其中一個。';
    }

    tab.pinned = true;
    touch();
    return null;
  }

  /* ---------- 收合 ---------- */

  /** 切換單張卡片的收合。 */
  function toggleCollapse(tabId) {
    var tab = findTab(tabId);
    if (!tab) return;
    tab.collapsed = !tab.collapsed;
    tab.updatedAt = nowIso();
    touch();
  }

  /** 切換表單卡「附註」那一排的收合。選項多的時候整排收掉，卡片不會被撐長。 */
  function toggleNotesFold(tabId) {
    var tab = findTab(tabId);
    if (!tab || tab.type !== 'form') return;
    tab.notesFold = !tab.notesFold;
    tab.updatedAt = nowIso();
    touch();
  }

  /** 這個分類裡還有沒有展開的卡片（決定選單要寫「全部收合」還是「全部展開」）。 */
  function categoryAnyExpanded(categoryId) {
    return data.tabs.some(function (t) {
      return t.categoryId === categoryId && !t.collapsed;
    });
  }

  /** 整個分類一起收合或展開。 */
  function collapseAll(categoryId, collapsed) {
    var changed = false;
    data.tabs.forEach(function (t) {
      if (t.categoryId !== categoryId || !!t.collapsed === !!collapsed) return;
      t.collapsed = !!collapsed;
      t.updatedAt = nowIso();
      changed = true;
    });
    if (changed) touch();
  }

  /**
   * 找出同一分類裡已經佔用這個複製鍵的常用語。
   * 範圍限在同一分類：複製鍵只在畫面看得到的卡片上有意義，
   * 全軟體唯一的話鍵很快就不夠分。
   */
  function findHotkeyConflict(categoryId, key, exceptRowId) {
    key = normalizeHotkey(key);
    if (!key) return null;
    var hit = null;
    data.tabs.forEach(function (t) {
      if (t.categoryId !== categoryId || t.type !== 'quickphrase') return;
      (t.rows || []).forEach(function (r) {
        if (hit) return;
        if (r.id === exceptRowId) return;
        if (normalizeHotkey(r.hotkey) === key) hit = { tab: t, row: r };
      });
    });
    return hit;
  }

  /* ---------- 置頂小視窗 ---------- */

  function pipSize() {
    return normalizePipSize(data.settings && data.settings.pipSize);
  }

  function setPipSize(w, h) {
    var next = normalizePipSize({ w: w, h: h });
    var cur = pipSize();
    if (cur.w === next.w && cur.h === next.h) return;
    data.settings.pipSize = next;
    // skipRender：只是記住視窗大小，畫面沒有任何東西需要跟著重畫
    touch(true);
  }

  /* ---------- 匯出／匯入 ---------- */

  /**
   * opt.noTrash（261106a，使用者 11/06）：給「☰ → 匯出資料」用。匯出檔**不帶最近刪除**——
   * 刪掉的東西本來就是不要了，留在檔案裡只會在傳給別人或放錯地方時一起外洩
   * （以前要記得先清空最近刪除再匯出，現在不用了）。
   * 雲端同步（drive.js）呼叫時不帶這個選項：保留區要跟著同步，換台電腦才還原得回來。
   */
  function exportJson(opt) {
    opt = opt || {};
    purgeTrash();
    var copy = JSON.parse(JSON.stringify(data));
    if (opt.noTrash) {
      copy.trash = [];
      /* 主密碼只剩保留區裡的加密卡片在用時，拿掉保留區之後它就沒有對象了。
         留在檔案裡只是一包沒人用得到的密文，乾脆不帶（匯入後本來也會被清掉） */
      var vaultUsed = (copy.tabs || []).some(function (t) { return isVaultTab(t); });
      if (!vaultUsed) delete copy.vault;
    }
    copy.savedByDevice = navigator.platform || 'browser';
    return JSON.stringify(copy, null, 2);
  }

  /* ============================================================
     匯出卡片給別人（v4.40，使用者 10/03）
     ------------------------------------------------------------
     檔案格式跟「匯出資料」同一種（同樣的 categories／tabs 結構，匯入時走同一套 migrate 驗證），
     最外層多一個 share 記號。匯入看到記號就「加成新卡片」，不覆蓋對方原有的任何東西。
     - 加密的連結收藏、TOTP 卡不能匯出：它們是用「你的」主密碼鎖的，對方打不開，
       也跟他自己的主密碼對不上；TOTP 的金鑰給出去等於把驗證碼也給了
     - 不帶：保管層（vault）、最近刪除、設定、釘選、收合
     - 不加密的連結收藏可以拿掉帳號、密碼、備忘（使用者選的：預設拿掉，備忘一起）
     ============================================================ */
  var SHARE_MARK = 'sticky-notes-cards';

  /** 這張卡片不能匯出的原因；可以匯出回空字串 */
  function shareBlockReason(t) {
    if (!t) return '找不到這張卡片';
    if (t.type === 'totp') return 'TOTP 卡不能匯出：金鑰給出去，等於把驗證碼也給了對方';
    if (t.type === 'private' && t.encrypted !== false) {
      return '加密的卡片不能匯出：要你的主密碼才打得開，對方用不了';
    }
    return '';
  }
  function canShareTab(t) { return !shareBlockReason(t); }

  /** 不加密的連結收藏裡有沒有帳號、密碼或備忘（匯出彈窗決定要不要出現「不含」那個勾選） */
  function tabHasSecrets(t) {
    return !!t && t.type === 'private' && t.encrypted === false &&
      (t.entries || []).some(function (e) { return !!(e && (e.user || e.pass || e.note)); });
  }

  /**
   * @param {string[]} ids 要匯出的卡片
   * @param {Object} opt { stripSecrets: 拿掉連結收藏的帳號、密碼、備忘 }
   * @returns {{ text: string, count: number }}
   */
  function exportCards(ids, opt) {
    opt = opt || {};
    var tabs = (ids || []).map(findTab).filter(canShareTab);
    var catIds = [];
    tabs.forEach(function (t) { if (catIds.indexOf(t.categoryId) < 0) catIds.push(t.categoryId); });
    var now = nowIso();
    var out = {
      share: SHARE_MARK,
      shareVersion: 1,
      exportedAt: now,
      updatedAt: now,
      categories: catIds.map(function (id, i) {
        var c = findCategory(id);
        return { id: id, name: c ? c.name : '未命名', order: i };
      }),
      tabs: tabs.map(function (t, i) {
        var c = JSON.parse(JSON.stringify(t));
        c.order = i;
        c.pinned = false;
        c.collapsed = false;
        delete c.vault;
        delete c.enc;
        if (c.type === 'private' && opt.stripSecrets) {
          c.entries = (c.entries || []).map(function (e) {
            var x = JSON.parse(JSON.stringify(e));
            x.user = ''; x.pass = ''; x.note = '';
            return x;
          });
        }
        // 自動登入的設定只對自己有用，也會透露登入畫面長什麼樣：一律不給出去（261226b）
        if (c.type === 'private') (c.entries || []).forEach(function (e) { if (e) delete e.auto; });
        return c;
      })
    };
    return { text: JSON.stringify(out, null, 2), count: out.tabs.length };
  }

  /** 是不是卡片分享檔。parsed 是 JSON.parse 的結果 */
  function isShareData(parsed) {
    return !!parsed && typeof parsed === 'object' && parsed.share === SHARE_MARK;
  }

  /** 匯入前給彈窗看的：裡面有哪些卡片、放到哪個分類、哪些是新分類 */
  function previewShare(text) {
    var parsed = JSON.parse(text);
    if (!isShareData(parsed)) throw new Error('這不是卡片分享檔');
    var next = migrate(parsed);
    var names = {};
    next.categories.forEach(function (c) { names[c.id] = c.name; });
    var cards = [], skipped = 0, newCats = [];
    next.tabs.forEach(function (t) {
      if (!canShareTab(t)) { skipped++; return; }
      var cat = names[t.categoryId] || '匯入的卡片';
      var exists = data.categories.some(function (c) { return c.name.trim() === cat.trim(); });
      if (!exists && newCats.indexOf(cat) < 0) newCats.push(cat);
      cards.push({ title: t.title, type: t.type, category: cat });
    });
    return { cards: cards, skipped: skipped, newCats: newCats };
  }

  /**
   * 把分享檔裡的卡片加成新卡片。不覆蓋、不刪除任何原有的東西。
   * - 放進「同名的分類」，沒有就新建（使用者選的）
   * - 卡片與裡面每一筆都換新的 id：同一個檔匯兩次也不會撞
   * - 常用語的複製鍵跟那個分類原有的撞到，清掉匯入那張的（比照搬移卡片）
   * - 加密卡片與 TOTP 就算被塞進檔案也不收（檔案可能被動過）
   * @returns {{ added: number, newCats: string[], clearedKeys: number, skipped: number }}
   */
  function importCards(text) {
    var parsed = JSON.parse(text);
    if (!isShareData(parsed)) throw new Error('這不是卡片分享檔');
    var next = migrate(parsed);
    var names = {};
    next.categories.forEach(function (c) { names[c.id] = c.name; });
    var catMap = {};
    var report = { added: 0, newCats: [], clearedKeys: 0, skipped: 0 };
    next.tabs.forEach(function (t) {
      if (!canShareTab(t)) { report.skipped++; return; }
      var name = names[t.categoryId] || '匯入的卡片';
      var local = catMap[t.categoryId];
      if (!local) {
        var hit = data.categories.filter(function (c) { return c.name.trim() === name.trim(); })[0];
        if (!hit) {
          hit = { id: uid(), name: name, shortLabel: firstChar(name),
                  order: data.categories.length, color: null };
          data.categories.push(hit);
          report.newCats.push(name);
        }
        local = catMap[t.categoryId] = hit.id;
      }
      t.id = uid();
      t.categoryId = local;
      t.pinned = false;
      t.collapsed = false;
      t.order = tabsOf(local).length;
      t.createdAt = t.updatedAt = nowIso();
      ['items', 'rows', 'entries'].forEach(function (k) {
        if (Array.isArray(t[k])) t[k].forEach(function (x) { if (x && typeof x === 'object') x.id = uid(); });
      });
      if (t.type === 'quickphrase') {
        (t.rows || []).forEach(function (r) {
          if (r.hotkey && findHotkeyConflict(local, r.hotkey, r.id)) { r.hotkey = ''; report.clearedKeys++; }
        });
      }
      data.tabs.push(t);
      report.added++;
    });
    if (report.added) touch();
    return report;
  }

  function importJson(text) {
    var parsed = JSON.parse(text);
    // 分享檔只能「加進來」，絕對不能拿來整個取代（v4.40）
    if (isShareData(parsed)) throw new Error('這是卡片分享檔，請用「匯入資料」加成新卡片');
    var next = migrate(parsed);
    if (!next.categories || !next.categories.length) {
      throw new Error('檔案裡沒有任何分類，可能不是這個工具的資料檔');
    }
    data = next;
    saveNow();
    notify();
    return next;
  }

  /* ---------- HTML 跳脫（261106a） ----------
     使用者取的名字（分類、卡片標題、常用語標籤、待辦、選項名…）要放進
     以 HTML 字串組成的確認框時，一律先經過這裡。名字可能來自別人給的
     分享檔或備份檔，裡面若藏了 <img onerror=…> 這類東西，不跳脫就會在
     這個網站底下執行（11/06 實測可行，已修）。 */
  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /* ---------- 對外 ---------- */

  window.DB = {
    escapeHtml: escapeHtml,
    uid: uid,
    nowIso: nowIso,
    load: load,
    saveNow: saveNow,
    touch: touch,
    refresh: refresh,
    isRefreshing: isRefreshing,
    onChange: onChange,
    raw: function () { return data; },
    categories: categories,
    tabsOf: tabsOf,
    findTab: findTab,
    findCategory: findCategory,
    addCategory: addCategory,
    renameCategory: renameCategory,
    deleteCategory: deleteCategory,
    clearCategory: clearCategory,
    moveCategory: moveCategory,
    moveCategoryEdge: moveCategoryEdge,
    addTab: addTab,
    deleteTab: deleteTab,
    moveTab: moveTab,
    moveTabToCategory: moveTabToCategory,
    pipSize: pipSize,
    setPipSize: setPipSize,
    ZOOM_STEPS: ZOOM_STEPS,
    uiZoom: uiZoom,
    setUiZoom: setUiZoom,
    normalizeDue: normalizeDue,
    normalizeTime: normalizeTime,
    dueInfo: dueInfo,
    categoryHasDue: categoryHasDue,
    tabHasDue: tabHasDue,
    nextDueChange: nextDueChange,
    toggleCollapse: toggleCollapse,
    toggleNotesFold: toggleNotesFold,
    categoryAnyExpanded: categoryAnyExpanded,
    collapseAll: collapseAll,
    GEN_CODE_TOKEN: GEN_CODE_TOKEN,
    GEN_WAY_TOKEN: GEN_WAY_TOKEN,
    genRandomCode: genRandomCode,
    genApplyDigit: genApplyDigit,
    genLast8: genLast8,
    genAllLetters: genAllLetters,
    genBuildText: genBuildText,
    genSrcLabel: genSrcLabel,
    genLabelDefault: genLabelDefault,
    formLabelDefault: formLabelDefault,
    FORM_TOKENS: FORM_TOKENS,
    FORM_TOKENS_TWO: FORM_TOKENS_TWO,
    formBuildText: formBuildText,
    formUsedTokens: formUsedTokens,
    moveRow: moveRow,
    genOptionList: genOptionList,
    moveGenOption: moveGenOption,
    onSaveError: onSaveError,
    storageUsage: storageUsage,
    storageBreakdown: storageBreakdown,
    STORAGE_LIMIT: STORAGE_LIMIT,
    trashList: trashList,
    trashCount: trashCount,
    restoreTrash: restoreTrash,
    purgeTrashItem: purgeTrashItem,
    clearTrash: clearTrash,
    trashHasEncrypted: trashHasEncrypted,
    TRASH_DAYS: TRASH_DAYS,
    TRASH_MAX: TRASH_MAX,
    moveNoteItem: moveNoteItem,
    moveItem: moveItem,
    isVaultTab: isVaultTab,
    totpParse: totpParse,
    totpCleanSecret: totpCleanSecret,
    totpBase32Encode: totpBase32Encode,
    totpNormalizeEntry: totpNormalizeEntry,
    totpCounter: totpCounter,
    totpCode: totpCode,
    onDirty: onDirty,
    noteFieldsParse: noteFieldsParse,
    noteFieldsText: noteFieldsText,
    noteFormText: noteFormText,
    CARD_TYPES: CARD_TYPES,
    typeOrder: typeOrder,
    menuOrder: menuOrder,
    menuOrderCustom: menuOrderCustom,
    moveMenuItem: moveMenuItem,
    resetMenuOrder: resetMenuOrder,
    MENU_KEYS: MENU_KEYS.slice(),
    moveType: moveType,
    normalizeLinkEntry: normalizeLinkEntry,
    normalizeAuto: normalizeAuto,
    normalizeLinkEntries: normalizeLinkEntries,
    buildOpenLink: buildOpenLink,
    parseOpenLink: parseOpenLink,
    typeColor: typeColor,
    UI_FONTS: UI_FONTS,
    uiFont: uiFont,
    setUiFont: setUiFont,
    wipeLocal: wipeLocal,
    memoryOnly: memoryOnly,
    legacyMigrated: legacyMigrated,
    isEmpty: isEmpty,
    togglePin: togglePin,
    pinnedCount: pinnedCount,
    PIN_LIMIT: PIN_LIMIT,
    normalizeHotkey: normalizeHotkey,
    findHotkeyConflict: findHotkeyConflict,
    exportJson: exportJson,
    importJson: importJson,
    shareBlockReason: shareBlockReason,
    tabHasSecrets: tabHasSecrets,
    exportCards: exportCards,
    isShareData: isShareData,
    previewShare: previewShare,
    importCards: importCards,
    LAZY_TYPES: LAZY_TYPES,
    lazyTypeLabel: lazyTypeLabel,
    lazyFeat: lazyFeat,
    lazyTypeFit: lazyTypeFit,
    lazyLookScore: lazyLookScore,
    lazyGuess: lazyGuess,
    lazyGuessText: lazyGuessText,
    lazyLearn: lazyLearn,
    lazyLookText: lazyLookText,
    normalizeLazyLearn: normalizeLazyLearn,
    lazyCellsFromText: lazyCellsFromText,
    PALETTE: PALETTE,
    paletteName: paletteName,
    TYPE_COLOR: TYPE_COLOR,
    tabColor: tabColor,
    setTabColor: setTabColor,
    setCategoryColor: setCategoryColor,
    theme: theme,
    setTheme: setTheme,
    themeCustom: themeCustom,
    SLOT_COUNT: SLOT_COUNT,
    slots: slots,
    slotName: slotName,
    saveSlot: saveSlot,
    applySlot: applySlot,
    applyFactory: applyFactory,
    renameSlot: renameSlot,
    clearSlot: clearSlot,
    slotModified: slotModified,
    hasUnsavedLook: hasUnsavedLook,
    setThemeCustom: setThemeCustom,
    resetThemeCustom: resetThemeCustom
  };
})();
