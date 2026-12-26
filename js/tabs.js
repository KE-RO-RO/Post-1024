/* ============================================================
   tabs.js — 各分頁類型的卡片渲染與編輯
   ------------------------------------------------------------
   常用語的互動規則（v2.1 修正）：
     整列任何位置點一下 = 複製
     編輯只能從右側的鉛筆進入，開彈窗改標籤與內容
   兩者完全分離、不共用同一塊可點區域，避免想複製卻點成編輯。

   其他分頁類型（便籤、待辦）沒有「點擊複製」行為，
   所以維持原本「點文字就能改」的就地編輯。
   ============================================================ */

(function () {
  'use strict';

  /* v4.35：倒數併進待辦、連結卡與私人卡片合成「連結收藏」（類型名稱沿用 private）。
     countdown、link 留著是給還沒轉過來的資料（例如提示訊息裡）有名字可以叫 */
  var TYPE_LABEL = {
    note: '便籤',
    quickphrase: '常用語',
    todo: '待辦',
    countdown: '待辦',
    link: '連結收藏',
    codegen: '編碼',
    form: '表單',
    table: '表格',
    private: '連結收藏',
    totp: 'TOTP'
  };

  /* ---------- 就地編輯（非常用語類型使用） ---------- */

  /* 置頂小視窗是唯讀的（只看、複製、勾選）。
     這個旗標在 renderCard 進入時設好，同一次渲染都是同步的，所以模組層級
     的變數就夠用，不必把它一路傳進每個渲染函式。
     編輯的入口幾乎都走 makeEditable，攔在這裡一次就涵蓋標題、便籤、待辦、
     連結名稱、私人小圓標——之後新增的欄位只要也用 makeEditable 就自動適用。 */
  var RO = false;

  /* 這張卡片是不是收合著。跟 RO 一樣在 renderCard 進入時設好。
     收合 = 這張卡片現在不用，所以裡面的複製鍵一併停用，按鍵不會去動
     看不到的內容。搜尋時一律當成展開，所以那時候鍵會回來。 */
  var COL = false;

  /* ============================================================
     搜尋命中高亮
     ------------------------------------------------------------
     由 renderCard 從 ctx 接進來：{ q, qFold, fold }。沒有搜尋時是 null。

     **不用 innerHTML。** 使用者的內容裡只要有 `<` 或 `&` 就會被當成 HTML
     解析，輕則畫面壞掉、重則內容遺失。一律切文字節點再建 <mark>。
     ============================================================ */

  var HL = null;

  function findHits(v) {
    if (!HL || !HL.q) return [];
    var low = v.toLowerCase();
    var out = [];
    var i = low.indexOf(HL.q);
    while (i >= 0) {
      out.push([i, i + HL.q.length]);
      i = low.indexOf(HL.q, i + HL.q.length);
    }
    if (out.length || !HL.fold || !HL.qFold) return out;

    /* 折疊命中（打簡體找到繁體）：原字裡找不到那幾個字，位置要對應回來。
       繁→簡絕大多數一個字對一個字，但有少數冷僻字轉出來的簡體字在
       JavaScript 裡佔兩格。長度只要變了就不標，寧可少標也不標錯位置。 */
    var folded = HL.fold(low);
    if (folded.length !== low.length || HL.qFold.length !== HL.q.length) return out;
    var j = folded.indexOf(HL.qFold);
    while (j >= 0) {
      out.push([j, j + HL.qFold.length]);
      j = folded.indexOf(HL.qFold, j + HL.qFold.length);
    }
    return out;
  }

  /**
   * 把文字填進元素，順便標出搜尋命中。
   * 所有「顯示使用者內容」的地方都走這裡，新增欄位時才不會漏掉高亮。
   */
  function setText(el, text, placeholder, noMark) {
    el.textContent = '';
    var v = text || '';
    if (!v) {
      el.textContent = placeholder || '';
      el.classList.add('placeholder');
      return;
    }
    el.classList.remove('placeholder');

    var hits = noMark ? [] : findHits(v);
    if (!hits.length) { el.textContent = v; return; }

    hits.sort(function (a, b) { return a[0] - b[0]; });
    var pos = 0;
    hits.forEach(function (r) {
      if (r[0] < pos) return;   // 重疊的跳過
      if (r[0] > pos) el.appendChild(document.createTextNode(v.slice(pos, r[0])));
      var m = document.createElement('mark');
      m.textContent = v.slice(r[0], r[1]);
      el.appendChild(m);
      pos = r[1];
    });
    if (pos < v.length) el.appendChild(document.createTextNode(v.slice(pos)));
  }

  function makeEditable(el, getValue, setValue, opt) {
    if (RO) {
      setText(el, getValue(), (opt && opt.placeholder) || '');
      return;
    }
    opt = opt || {};
    el.classList.add('editable');

    function paint() {
      setText(el, getValue(), opt.placeholder || '還沒有內容');
    }
    paint();

    el.addEventListener('click', function (e) {
      e.stopPropagation();
      if (el.dataset.editing === '1') return;
      el.dataset.editing = '1';

      var input = document.createElement(opt.multiline ? 'textarea' : 'input');
      input.className = 'inline-edit';
      input.value = getValue() || '';
      var saved = null, autoH = null, shownH = 0;
      if (opt.multiline) {
        input.rows = Math.min(10, Math.max(2, input.value.split('\n').length + 1));
        /* 使用者手動拉過大小就照他拉的來。瀏覽器會把拖曳結果寫進
           inline style 的 height，所以只要在收工時把它存起來、
           下次開啟時套回去，框就不會每次縮回預設高度。 */
        saved = opt.getHeight && opt.getHeight();
        if (saved) input.style.height = saved;
        /* 261018a（使用者 10/18：「新增內容畫面就跳到置頂」）：沒拉過高度的長便籤，
           顯示時是整段攤開，一點進來卻變成最多 10 行的框——整張卡片瞬間縮短，
           內容區跟著被壓回上面，剛剛點的地方就不見了。進來前先量顯示時的高度，
           編輯框至少跟它一樣高，卡片的高度就不會在點下去的那一刻變掉 */
        else if (opt.keepHeight) {
          var cs = getComputedStyle(el);
          shownH = el.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
        }
      }

      el.textContent = '';
      el.classList.remove('placeholder');
      el.appendChild(input);
      if (shownH) {
        // 框自己的內距與框線另外加上去，文字區才跟顯示時一樣高（不然最後一行藏在框裡）
        var ics = getComputedStyle(input);
        shownH += ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth']
          .reduce(function (s, k) { return s + (parseFloat(ics[k]) || 0); }, 0);
      }
      if (shownH > input.offsetHeight) {
        input.style.height = Math.ceil(shownH) + 'px';
        autoH = input.style.height;    // 這是程式定的，不是使用者拉的，收工時不記成他的高度
      }
      /* 不讓 focus 自己捲動畫面：使用者是點在看得到的地方，框本來就在眼前；
         長便籤的框比畫面高時，focus 會把畫面捲去對齊框的頂端（又是「跳到上面」） */
      try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
      /* 單行欄位進來多半是整個換掉，全選省一次 Ctrl+A。
         多行不行——便籤是接著往下打的，全選狀態下隨便按一個鍵就整段沒了。
         多行改成把游標放到最後面。 */
      if (opt.multiline) input.setSelectionRange(input.value.length, input.value.length);
      else input.select();

      var cancelled = false;

      function finish() {
        if (el.dataset.editing !== '1') return;
        el.dataset.editing = '0';
        // 高度不管有沒有取消都記下來——那是版面偏好，不是內容
        if (opt.setHeight && input.style.height && input.style.height !== autoH) opt.setHeight(input.style.height);
        if (!cancelled) setValue(input.value);
        el.innerHTML = '';
        paint();
      }

      input.addEventListener('blur', finish);
      input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') { cancelled = true; input.blur(); }
        if (ev.key === 'Enter' && (!opt.multiline || ev.ctrlKey)) {
          ev.preventDefault();
          input.blur();
        }
        ev.stopPropagation();
      });
    });

    return { refresh: paint };
  }

  function iconBtn(symbol, title, onClick, extraClass) {
    var b = document.createElement('button');
    b.className = 'icon-btn' + (extraClass ? ' ' + extraClass : '');
    b.textContent = symbol;
    b.title = title;
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      onClick(e);
    });
    return b;
  }

  /**
   * 清單列的拖曳把手（v4.24：待辦、倒數、私人卡片的每一筆）。
   * 跟卡片、常用語、便籤、連結同一套：平常隱藏、滑到那一列才浮現，
   * 按住把手才讓那一列變成可拖（7.1）。唯讀（小視窗）時不給。
   */
  function listGrip(rowEl) {
    var g = document.createElement('span');
    g.className = 'li-grip';
    g.textContent = '⠿';
    g.title = '按住拖曳可調整順序';
    g.addEventListener('mousedown', function (e) {
      e.stopPropagation();
      rowEl.draggable = true;
    });
    g.addEventListener('mouseup', function () { rowEl.draggable = false; });
    g.addEventListener('click', function (e) { e.stopPropagation(); });
    return g;
  }

  /* ---------- 卡片外框 ---------- */

  function renderCard(tab, ctx) {
    RO = !!ctx.readOnly;
    HL = ctx.highlight || null;

    var card = document.createElement('div');
    card.className = 'card';
    /* 常用語是主要工作區，橫跨整行，內容才有地方完整呈現。
       編碼卡不需要——它的內容是兩排選項加一個輸入欄，走一般網格反而能跟
       其他卡片咬合，不會像常用語那樣把畫面切成上下兩段（5.1）。 */
    if (tab.type === 'quickphrase') card.classList.add('card-wide');
    card.dataset.tabId = tab.id;
    /* 顏色只寫成 data-color，實際色值由 CSS 依主題與上色方式決定。
       釘選不再給左邊框：細線版的類型色邊也在左側，兩種意思擠在同一條線上
       會分不出來（規格書 11.1）。釘選改成只靠實心 ★ 與排在最前面。 */
    var color = DB.tabColor(tab);
    if (color) card.dataset.color = color;

    /* 搜尋時一律當成展開：畫面上是過濾後的結果，命中的卡片收著等於找到了
       卻看不到。小視窗也忽略收合——彈出來就是要看那張卡片的內容。 */
    var collapsed = !!tab.collapsed && !RO && !ctx.searching;
    COL = collapsed;
    if (collapsed) card.classList.add('is-collapsed');

    var head = document.createElement('div');
    head.className = 'card-head';

    if (!RO) {
      // 拖曳把手：只有這裡能起拖，不然卡片裡選字、點常用語都會誤觸拖曳
      var handle = document.createElement('span');
      handle.className = 'drag-handle';
      handle.textContent = '⠿';
      handle.title = '按住拖曳可調整卡片順序';
      handle.addEventListener('mousedown', function () { card.draggable = true; });
      head.appendChild(handle);
    }

    var type = document.createElement('span');
    type.className = 'card-type';
    if (tab.type === 'private') {
      // 這個標籤純粹是外觀，不是機密，所以鎖著也能改。
      // 加密的卡片可以換成不起眼的字，避免標籤本身就引人注意（9.7）
      type.classList.add('card-type-editable');
      type.title = '點擊可改字';
      makeEditable(type,
        function () { return tab.badge || '連結'; },
        function (v) { tab.badge = (v || '').trim() || '連結'; DB.touch(true); },
        { placeholder: '連結' });
    } else {
      type.textContent = TYPE_LABEL[tab.type] || tab.type;
    }
    head.appendChild(type);

    /* 加密的連結收藏在標題旁邊多一個小鎖頭（v4.35，10/02 使用者同意的）。
       合併之後同一種卡片有加密與不加密兩種，不標的話看不出哪張要主密碼 */
    if (tab.type === 'private' && tab.encrypted === true) {
      var lk = document.createElement('span');
      lk.className = 'card-lock';
      lk.title = '這張卡片有加密';
      lk.innerHTML = PADLOCK_SVG;
      head.appendChild(lk);
    }

    var title = document.createElement('div');
    title.className = 'card-title';
    head.appendChild(title);
    makeEditable(title,
      function () { return tab.title; },
      function (v) { tab.title = v || '未命名'; tab.updatedAt = DB.nowIso(); DB.touch(true); },
      { placeholder: '未命名' });

    /* 收合之後看不到裡面的日期，提醒不能跟著消失：還有今天到期或已過期的
       未完成任務就浮一顆小紅點，跟側欄那顆同一套判斷（DB.tabHasDue）。
       只說「這裡有事」，不說幾件。 */
    if (collapsed && DB.tabHasDue(tab)) {
      var dueDot = document.createElement('span');
      dueDot.className = 'card-due';
      dueDot.title = '這張卡片有今天到期或已過期的任務';
      head.appendChild(dueDot);
    }

    /* ⦿「鎖定」留在標題列，不收進選單。那是安全動作，要一眼看到、
       一下按到，藏起來等於變慢（規格書 9.7 的低調原則不包含拖慢保護動作）。 */
    if (DB.isVaultTab(tab) && Vault.isCardUnlocked(tab.id)) {
      /* TOTP 卡另外一顆眼睛：只是把數字遮起來／露出來，不用密碼（v4.26，使用者要的）。
         跟 ⦿「鎖定」分成兩顆——一個是暫時不給旁人看，一個是真的鎖上要密碼（11.1）。
         以前是小視窗一失焦就自動遮，但他一直要在別的視窗輸入驗證碼，改成手動 */
      if (tab.type === 'totp') {
        // 卡片不在畫面上時沒有計時器，所以每次畫出來都先看是不是已經超過時間（261226a）
        tpCheckHide(tab.id, Date.now());
        var hid = !!tpHidden[tab.id];
        head.appendChild(svgIconBtn(hid ? EYE_OFF_SVG : EYE_SVG, hid ? '顯示' : '隱藏', function () {
          if (tpHidden[tab.id]) tpShow(tab.id);
          else tpHidden[tab.id] = true;
          /* 只重畫（主視窗與小視窗都跟著重畫）。遮住數字不是修改資料，
             用 touch() 會被雲端同步當成有變更、多傳一次（v4.31，同 DB.refresh 的理由） */
          DB.refresh();
        }, 'pip-ok tp-eye' + (hid ? ' on' : '')));
      }
      head.appendChild(svgIconBtn(LOCK_SVG, '鎖定', function () {
        ctx.lockCard(tab);
      }, 'pip-ok'));
    }

    /* 私人卡片、TOTP 卡的主畫面標題列精簡（v4.27，使用者要的）：外面只留眼睛、⦿ 鎖定、⋯，
       彈出、顏色、釘選、收合都收進 ⋯ 選單。這兩種卡的標題列多了保護鈕，
       全擺出來會把標題擠到看不見。上鎖、解鎖都一樣收，外觀不跳來跳去。
       小視窗（RO）本來就沒有這些鈕，不受影響。 */
    var slim = isSlimHead(tab);

    if (!RO && !slim) {
      /* 彈出鈕 v4.43 起不在標題列了（使用者 10/11：彈出的功能全收進 ⋯ 選單）。
         卡片在小視窗裡時改由 ⋯ 亮成強調色表示，見下面的 more-btn */

      // 選色點：滑鼠移到標題列才浮現，點下去開色票
      var dot = document.createElement('button');
      dot.className = 'color-dot';
      dot.title = '卡片顏色';
      if (color) dot.dataset.color = color;
      dot.addEventListener('click', function (e) {
        e.stopPropagation();
        ctx.pickTabColor(tab, dot);
      });
      head.appendChild(dot);

      /* ★ 一定要留在標題列：釘選狀態就是靠實心 ★ 表示的（規格書 7.2），
         收進選單之後就看不出哪幾張被釘了。私人／TOTP 卡是例外（上面的 slim），
         使用者知道並接受：釘選的仍排最前面，⋯ 選單裡寫「取消釘選」 */
      head.appendChild(iconBtn(tab.pinned ? '★' : '☆',
        tab.pinned ? '取消釘選' : '釘選（固定在最上面）',
        function () { ctx.togglePin(tab); },
        tab.pinned ? 'pin-on' : ''));

      /* 收合鈕放在 ⋯ 的左邊（使用者從四案截圖裡選的位置）。
         刻意不做成「點標題列收合」：標題文字本身是就地編輯、私人卡片的
         小圓標點下去是改字，再掛一個收合語意就是規格書 11.1 那個坑。 */
      head.appendChild(iconBtn(collapsed ? '▸' : '▾',
        collapsed ? '展開這張卡片' : '收合成一條',
        function () { DB.toggleCollapse(tab.id); },
        'collapse-btn'));
    }

    /* 精簡標題列的收合鈕放回標題列（9/27 使用者：收在 ⋯ 裡操作不方便。
       先改 TOTP，同一天私人卡片也要一樣）。位置跟一般卡片一樣在 ⋯ 左邊；
       彈出、顏色、釘選仍收在 ⋯ */
    if (!RO && slim) {
      head.appendChild(iconBtn(collapsed ? '▸' : '▾',
        collapsed ? '展開這張卡片' : '收合成一條',
        function () { DB.toggleCollapse(tab.id); },
        'collapse-btn'));
    }

    if (!RO) {
      /* 卡片在小視窗裡：⋯ 亮成強調色（v4.43）。以前是標題列的彈出鈕亮起來，
         那顆鈕收進 ⋯ 之後，靠這個一眼看出哪幾張彈出去了 */
      var popped = ctx.isPipped(tab);
      var pm0 = popped && ctx.pipMode ? ctx.pipMode(tab) : null;
      head.appendChild(svgIconBtn(MORE_SVG,
        popped ? ('更多（這張在' + (pm0 === 'win' ? '不置頂小視窗' : (pm0 === 'solo' ? '獨立小視窗' : '置頂小視窗')) + '裡）') : '更多',
        function () {
          ctx.openCardMenu(tab, cardMenuItems(tab, ctx));
        }, 'more-btn' + (popped ? ' pip-on' : '')));
    }

    card.appendChild(head);

    ctx.attachDrag(card, tab);

    var body = document.createElement('div');
    body.className = 'card-body';
    card.appendChild(body);

    (RENDERERS[tab.type] || renderUnknown)(tab, body, ctx);

    return card;
  }

  /**
   * 卡片 ⋯ 選單的內容。哪些動作收進來、哪些留在標題列，見 renderCard 的註解。
   * 只回傳資料，實際的彈窗由 app.js 畫——這樣選單的樣子跟分類的 ⋯ 一致。
   */
  function isSlimHead(tab) {
    // 不加密的連結收藏沒有保護鈕，標題列跟一般卡片一樣（v4.35）
    return tab.type === 'totp' || (tab.type === 'private' && tab.encrypted === true);
  }

  /* ⋯ 選單的每一項都有一個代號（key），順序存在 settings.menuOrder（v4.43，使用者 10/11：
     「同類的排在一起」＋「可以自由排序並存檔」）。出廠順序與代號清單在 data.js 的 MENU_KEYS。
     刪除不在排序裡，永遠在最下面（使用者選的，避免拖到上面誤按）。
     每張卡片只有自己用得到的那幾項；順序是全部卡片共用一份，所以排在誰前面是相對的 */
  function sortMenuItems(items) {
    var order = DB.menuOrder();
    var del = items.filter(function (it) { return it.key === 'delete'; });
    var rest = items.filter(function (it) { return it.key !== 'delete'; });
    rest.sort(function (x, y) {
      var a = order.indexOf(x.key), b = order.indexOf(y.key);
      if (a < 0) a = 999;
      if (b < 0) b = 999;
      return a - b;
    });
    return rest.concat(del);
  }

  function cardMenuItems(tab, ctx) {
    var items = [];

    /* ---- 小視窗三項（v4.44，使用者 10/11：「整合成三個」，排在一起） ----
       置頂小視窗、不置頂小視窗：各一個、可以放好幾張（分頁）；獨立小視窗：一張一個。
       字跟著狀態變：不在裡面是「加入」、正在顯示是「移出」、在裡面沒顯示是「切到這張」 */
    var where = ctx.isPipped(tab) ? (ctx.pipMode ? ctx.pipMode(tab) : 'pip') : null;
    var active = ctx.isPipActive ? ctx.isPipActive(tab) : true;
    function boxText(kind, name) {
      if (where !== kind) return '加入' + name;
      return active ? '從' + name + '移出' : '在' + name + '切到這張';
    }

    if (!ctx.pipSupported()) {
      items.push({
        key: 'pip',
        text: '加入置頂小視窗',
        disabled: true,
        hint: '這個瀏覽器不支援置頂小視窗（目前只有 Chrome、Edge 這類 Chromium 瀏覽器有）。' +
              '不置頂小視窗、獨立小視窗任何瀏覽器都能開'
      });
    } else {
      items.push({
        key: 'pip',
        text: boxText('pip', '置頂小視窗'),
        onClick: function () { ctx.togglePip(tab); }
      });
    }

    /* 不置頂走一般彈出視窗。置頂是 Document PiP 規範強制的，
       沒有開關可以關掉，所以「不置頂」只能是另一種視窗（4.12） */
    items.push({
      key: 'win',
      text: boxText('win', '不置頂小視窗'),
      onClick: function () { ctx.togglePipWindow(tab); }
    });

    items.push({
      key: 'solo',
      text: where === 'solo' ? '關閉獨立小視窗' : '開成獨立小視窗',
      onClick: function () { ctx.togglePipSolo(tab); }
    });

    /* 精簡標題列（私人加密、TOTP）收進來的顏色與釘選 */
    if (isSlimHead(tab)) {
      items.push({
        key: 'color',
        text: '卡片顏色',
        onClick: function () {
          /* 等這次點擊冒泡完再開：document 上的「點外面就收色票」會把剛開的關掉。
             色票貼在這張卡片的 ⋯ 下面（原本的色點已經不在標題列了） */
          setTimeout(function () {
            var more = document.querySelector('#cardGrid .card[data-tab-id="' + tab.id + '"] .more-btn');
            if (more) ctx.pickTabColor(tab, more);
          }, 0);
        }
      });
      items.push({
        key: 'pin',
        text: tab.pinned ? '取消釘選' : '釘選（固定在最上面）',
        onClick: function () { ctx.togglePin(tab); }
      });
      // 收合鈕在標題列上（9/27），選單裡不重複
    }

    if (tab.type === 'note' && (tab.items || []).length > 1) {
      var anyOpen = tab.items.some(function (i) { return i.open !== false; });
      items.push({
        key: 'noteAll',
        text: anyOpen ? '全部收合' : '全部展開',
        onClick: function () {
          tab.items.forEach(function (i) { i.open = !anyOpen; });
          tab.updatedAt = DB.nowIso();
          DB.touch();
        }
      });
    }

    if (tab.type === 'form') {
      items.push({
        key: 'format',
        text: '輸出格式',
        onClick: function () { ctx.editFormTemplate(tab); }
      });
    }

    if (tab.type === 'private') {
      items.push({
        key: 'popupHelp',
        text: '一次開多個分頁被擋下時怎麼辦',
        onClick: function () { ctx.showPopupHelp(); }
      });
      items.push({
        key: 'encrypt',
        text: tab.encrypted ? '取消加密' : '加上密碼保護',
        onClick: function () { ctx.convertPrivate(tab); }
      });
    }

    items.push({
      key: 'move',
      text: '移到其他分類',
      onClick: function () { ctx.askMoveTab(tab); }
    });

    /* 匯出這張給別人（v4.40）：打開跟 ☰「匯出卡片給別人」同一個彈窗，這張已經勾好。
       加密的卡片與 TOTP 不能匯出，照「不支援的項目」做法：選單裡停用、寫原因 */
    if (ctx.shareTabs) {
      var why = DB.shareBlockReason(tab);
      items.push(why
        ? { key: 'share', text: '匯出這張給別人', disabled: true, hint: why }
        : { key: 'share', text: '匯出這張給別人', onClick: function () { ctx.shareTabs([tab.id]); } });
    }

    items.push({
      key: 'delete',
      text: '刪除這張卡片',
      danger: true,
      onClick: function () {
        var msg = '將刪除「' + DB.escapeHtml(tab.title || '未命名') + '」這張卡片及其全部內容。';
        if (tab.type === 'private' || tab.type === 'totp') {
          // 卡片會先進保留區，所以確認訊息講的是還原，不是無法復原
          ctx.confirmDeletePrivate(tab, '刪除卡片', msg,
            function () { DB.deleteTab(tab.id); }, true);
        } else {
          ctx.confirmDelete('刪除卡片', msg,
            function () { DB.deleteTab(tab.id); }, true);
        }
      }
    });

    return sortMenuItems(items);
  }

  /**
   * 「清除已完成」。待辦與倒數共用。
   * 只有真的存在已完成項目時才出現——平常不佔位置，也不會讓人按了沒事發生。
   * 刪除一律二次確認（4.6），訊息裡寫明會刪幾筆。
   */
  function clearDoneBtn(tab, body, ctx, label) {
    var done = (tab.items || []).filter(function (i) { return i.done; });
    if (!done.length) return;

    var btn = document.createElement('button');
    btn.className = 'row-add clear-done';
    btn.textContent = '清除已完成（' + done.length + '）';
    btn.addEventListener('click', function () {
      ctx.confirmDelete(
        '清除已完成',
        '將刪除這張卡片裡 ' + done.length + ' 筆已完成的' + label + '。',
        function () {
          tab.items = tab.items.filter(function (i) { return !i.done; });
          tab.items.forEach(function (i, n) { i.order = n; });
          tab.updatedAt = DB.nowIso();
          DB.touch();
        }
      );
    });
    body.appendChild(btn);
  }

  /* ---------- 便籤 ---------- */

  /** 摺疊時只露出內容的第一行。不做標題欄位——便籤是隨手記的，強迫取名很煩。 */
  function firstLine(text) {
    var t = String(text || '').split('\n').filter(function (x) { return x.trim(); })[0] || '';
    return t.length > 60 ? t.slice(0, 60) + '…' : t;
  }

  /* ============================================================
     便籤的「欄位」型別（v4.23）
     ------------------------------------------------------------
     每一筆各自是自由格式（free）或欄位（form）。欄位那種是
     「標題行＋一排『欄位名：值』」，冒號右邊隨意填、隨意清，
     填完整張（含標題與空欄位）一起複製。

     **填進去的值不存**（使用者定的，同編碼卡、表單卡）：只放在這個
     記憶體物件裡，重新整理回到預設值。小視窗與主視窗共用同一份
     （兩邊都是這個模組在畫），但畫面不會即時互相更新（4.12 的已知落差）。

     欄位名不能在卡片上點著改：右邊是填值，左邊再承載改名就是 11.1。
     改欄位一律走「管理欄位」的彈窗。
     ============================================================ */

  var noteVals = {};

  /* 懶人欄位 v2（v4.46）這次貼的格子與每個欄位的記號。跟 noteVals 一樣只在記憶體、不存：
     lazyState[一筆的 id] = { cells, to: 每一格給了哪個欄位, mark, amb, any, msg, warn,
                             teach: 正在教的欄位, open: 格子排有沒有展開,
                             snap: 這次貼上教過的欄位「教之前」的樣子（同一次改教時退回用） } */
  var lazyState = {};

  function noteVal(item, f) {
    var m = noteVals[item.id];
    return m && Object.prototype.hasOwnProperty.call(m, f.id) ? m[f.id] : (f.def || '');
  }

  function setNoteVal(item, f, v) {
    if (!noteVals[item.id]) noteVals[item.id] = {};
    noteVals[item.id][f.id] = v;
  }

  /** 摺疊時露出來的那一行：標題；標題留空就用第一個有填的欄位 */
  function noteFormSummary(item) {
    var t = (item.title || '').trim();
    if (t) return t;
    var fields = item.fields || [];
    for (var i = 0; i < fields.length; i++) {
      var v = String(noteVal(item, fields[i]) || '').trim();
      if (v) return fields[i].label + '：' + v;
    }
    return fields.length ? fields[0].label : '';
  }

  /** 刪除確認、提示訊息裡要稱呼這一筆時用的名字 */
  function noteItemName(item) {
    if (item.kind === 'form') {
      return (item.title || '').trim() || ((item.fields || [])[0] || {}).label || '';
    }
    return firstLine(item.content);
  }

  /* ============================================================
     懶人欄位（v4.41，使用者 10/03；v4.46 改成認內容＋就地教）：貼一整列表格，自動填進欄位
     ------------------------------------------------------------
     怎麼認、怎麼學在 data.js 的 lazyGuess／lazyLearn；這裡只管拆格子與畫面。
     剪貼簿有表格（text/html 的 <td>）就用它拆——儲存格裡的換行、按鈕文字都還在原本那一格；
     沒有才用純文字的 Tab 分隔。只拆出一格的不攔，照一般貼上貼進游標那一欄。
     ============================================================ */
  function lazyCellsFromClipboard(cd) {
    if (!cd) return [];
    var html = '';
    try { html = cd.getData('text/html') || ''; } catch (e) { html = ''; }
    if (/<t[dh][\s>]/i.test(html) && typeof DOMParser !== 'undefined') {
      var doc = new DOMParser().parseFromString(html, 'text/html');
      var rows = Array.prototype.filter.call(doc.querySelectorAll('tr'), function (tr) {
        return tr.querySelector('td');     // 只有表頭（th）的那一列跳過
      });
      if (rows.length) {
        return Array.prototype.filter.call(rows[0].children, function (c) {
          return /^T[DH]$/.test(c.tagName);
        }).map(function (c) { return String(c.textContent || '').replace(/\s+/g, ' ').trim(); });
      }
    }
    var text = '';
    try { text = cd.getData('text/plain') || ''; } catch (e) { text = ''; }
    return DB.lazyCellsFromText(text);
  }

  function renderNoteForm(tab, item, box, ctx, titleInHead) {
    var fb = document.createElement('div');
    fb.className = 'nf-body' + (item.lazy ? ' nf-lazy' : '');

    // 標題已經寫在 ⠿ ▾ 那一列（261003f），內容區不再重複
    if (!titleInHead && (item.title || '').trim()) {
      var t = document.createElement('div');
      t.className = 'nf-title';
      setText(t, item.title.trim());
      fb.appendChild(t);
    }

    var fields = item.fields || [];
    var inputs = [];
    var labels = [];
    // 懶人欄位重畫格子與記號用；一般欄位是空的（一鍵清空會呼叫）
    var paintLazyFn = null;
    function paintLazy() { if (paintLazyFn) paintLazyFn(); }
    if (fields.length) {
      var rows = document.createElement('div');
      rows.className = 'nf-rows';
      fields.forEach(function (f, n) {
        var l = document.createElement('span');
        l.className = 'nf-label';
        l.title = f.label;   // 欄位名太長被截掉時，滑過去看得到全文
        if (item.lazy) {
          // 懶人欄位：名字另外包一層自己出刪節號，後面的 ✓／補／琥珀點才不會被切掉
          l.classList.add('nf-lzl');
          var lt = document.createElement('span');
          lt.className = 'nf-ltxt';
          setText(lt, f.label);
          l.appendChild(lt);
        } else {
          setText(l, f.label);
        }
        labels.push(l);
        rows.appendChild(l);

        var inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'nf-input';
        inp.value = noteVal(item, f);
        inp.setAttribute('aria-label', f.label);
        inp.addEventListener('input', function () { setNoteVal(item, f, inp.value); });
        inp.addEventListener('keydown', function (e) {
          // 按鍵不能漏到外面去觸發複製鍵
          e.stopPropagation();
          // Enter 跳下一欄，一路往下填比較順手
          if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            if (inputs[n + 1]) inputs[n + 1].focus();
          }
        });
        inputs.push(inp);
        rows.appendChild(inp);
      });
      fb.appendChild(rows);
    } else {
      var hint = document.createElement('div');
      hint.className = 'row-hint';
      hint.textContent = RO ? '還沒有欄位' : '還沒有欄位，點「管理欄位」設定';
      fb.appendChild(hint);
    }

    var acts = document.createElement('div');
    acts.className = 'nf-actions';

    var copy = document.createElement('button');
    copy.className = 'nf-btn nf-main pip-ok';
    copy.textContent = '複製';
    copy.title = '複製所有欄位（不含標題），空的也會印出來';
    copy.addEventListener('click', function (e) {
      e.stopPropagation();
      Clip.copy(DB.noteFormText(item, function (f) { return noteVal(item, f); }),
        copy, noteItemName(item) || '欄位');
    });
    acts.appendChild(copy);

    var clear = document.createElement('button');
    clear.className = 'nf-btn pip-ok';
    clear.textContent = '一鍵清空';
    clear.title = '清掉所有欄位的值（全部變空白），欄位名不動';
    clear.addEventListener('click', function (e) {
      e.stopPropagation();
      /* v4.25：一律清成空白，預設值只在「還沒填過」時帶出來。
         以前是「回到預設值」——使用者把填好的單子整張貼進管理欄位時，
         冒號後面全部變成預設值，按清空看起來就是沒反應。 */
      var blank = {};
      fields.forEach(function (f) { blank[f.id] = ''; });
      noteVals[item.id] = blank;
      // 懶人欄位：這次貼的格子也是貼上來的內容，一起清掉
      if (lazyState[item.id]) { delete lazyState[item.id]; paintLazy(); }
      // 直接改輸入框就好，不重畫（11.20）
      inputs.forEach(function (inp) { inp.value = ''; });
      if (inputs[0]) inputs[0].focus();
    });
    acts.appendChild(clear);

    if (!RO) {
      var mg = document.createElement('button');
      mg.className = 'nf-btn';
      mg.textContent = '管理欄位';
      mg.title = '改標題行、欄位名、預設值與順序';
      mg.addEventListener('click', function (e) {
        e.stopPropagation();
        ctx.editNoteItem(tab, item);
      });
      acts.appendChild(mg);
    }

    var tip = document.createElement('span');
    tip.className = 'nf-hint';
    tip.textContent = item.lazy ? '在這一筆按 Ctrl + V 貼一整列' : '複製不含標題，空欄位也會印';
    acts.appendChild(tip);

    fb.appendChild(acts);
    box.appendChild(fb);

    if (!item.lazy) return;

    /* 點這一筆的空白處也能貼：讓整塊可以拿到焦點，Ctrl + V 才會送到這裡 */
    fb.tabIndex = 0;

    /* ---------- 懶人欄位 v2：貼上自動認＋就地教（v4.46） ---------- */

    var doc = fb.ownerDocument;
    var msgEl = null;
    var stripEl = null;

    function fieldIndex(fid) {
      for (var i = 0; i < fields.length; i++) if (fields[i].id === fid) return i;
      return -1;
    }
    function fieldName(fid) {
      var i = fieldIndex(fid);
      return i >= 0 ? '「' + fields[i].label + '」' : '';
    }
    function setVal(fid, v) {
      var i = fieldIndex(fid);
      if (i < 0) return;
      setNoteVal(item, fields[i], v);
      if (inputs[i]) inputs[i].value = v;
    }
    /* 教的時候寫進「現在資料裡的那一筆」：雲端下載可能已經把整份資料換掉，
       手上這個 item 是舊的（11.67 同一個病） */
    function liveTarget() {
      var t = DB.findTab(tab.id);
      var it = t && (t.items || []).filter(function (x) { return x.id === item.id; })[0];
      return it ? { tab: t, item: it } : null;
    }

    /* 同一次貼上裡改教：先把這個欄位「這次教的」退回去再學新的，教錯馬上改正不會留下錯的長相。
       snap 是這次貼上第一次教這個欄位之前的樣子 */
    function undoThisPaste(st, live, fid) {
      if (!st.snap || !Object.prototype.hasOwnProperty.call(st.snap, fid)) return false;
      var learn = live.item.learn || (live.item.learn = {});
      if (st.snap[fid]) learn[fid] = JSON.parse(JSON.stringify(st.snap[fid]));
      else delete learn[fid];
      delete st.snap[fid];
      return true;
    }
    function keepSnap(st, live, fid) {
      st.snap = st.snap || {};
      if (Object.prototype.hasOwnProperty.call(st.snap, fid)) return;
      var r = (live.item.learn || {})[fid];
      st.snap[fid] = r ? JSON.parse(JSON.stringify(r)) : null;
    }

    function teachTo(i) {
      var st = lazyState[item.id];
      if (!st || !st.teach) return;
      var fid = st.teach;
      var live = liveTarget();
      if (!live) { Clip.toast('這一筆已經不在了', true, doc); return; }
      st.teach = null;
      var undone = undoThisPaste(st, live, fid);
      // 這個欄位原本拿的格子放掉
      st.to = st.to.map(function (x) { return x === fid ? null : x; });
      if (i < 0) {
        // 「這欄留空」：這次沒有它的格子，不學
        setVal(fid, '');
        st.mark[fid] = 'skip';
        st.msg = fieldName(fid) + '這次留空（不學）';
        st.warn = false;
        paintLazy();
        if (undone) { live.tab.updatedAt = DB.nowIso(); DB.touch(true); }
        return;
      }
      // 這一格原本給了別的欄位：一格只給一個欄位，那個欄位改成留空。
      // 那個欄位如果是這次貼上才教的，教的也退回去（教錯了才會被搶走）
      var prev = st.to[i];
      if (prev && prev !== fid) {
        setVal(prev, '');
        st.mark[prev] = 'none';
        if (undoThisPaste(st, live, prev)) undone = true;
      }
      st.to[i] = fid;
      setVal(fid, st.cells[i]);
      st.mark[fid] = 'taught';
      keepSnap(st, live, fid);
      var learned = DB.lazyLearn(live.item, fid, st.cells, i);
      st.msg = (learned ? '記住了' + fieldName(fid) + '的長相，下次會自動認' : fieldName(fid) + '填好了（空白格不學）') +
        (prev && prev !== fid ? '；' + fieldName(prev) + '改成留空' : '');
      st.warn = !!(prev && prev !== fid);
      paintLazy();
      if (learned || undone) {
        live.tab.updatedAt = DB.nowIso();
        // 只存檔＋排雲端同步，不重畫主畫面（點擊進行中，11.20）；小視窗會跟著重畫
        DB.touch(true);
      }
    }

    function startTeach(fid) {
      var st = lazyState[item.id];
      if (!st) return;
      st.open = true;
      st.teach = st.teach === fid ? null : fid;
      if (st.teach) {
        st.msg = '正在教' + fieldName(fid) + '：點它對應的格子（沒有就點「這欄留空」）';
        st.warn = false;
      }
      paintLazy();
    }

    labels.forEach(function (l, n) {
      var fid = fields[n].id;
      l.addEventListener('click', function (e) {
        if (!lazyState[item.id]) return;      // 還沒貼過：欄位名就只是欄位名
        e.stopPropagation();
        startTeach(fid);
      });
      l.addEventListener('keydown', function (e) {
        if (!lazyState[item.id]) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); startTeach(fid); }
      });
    });

    function makeStrip(st) {
      var w = doc.createElement('div');
      w.className = 'lz-strip';
      var h = doc.createElement('div');
      h.className = 'lz-strip-h';
      var b = doc.createElement('b');
      b.textContent = '這次貼的格子';
      h.appendChild(b);
      var how = doc.createElement('span');
      how.textContent = (st.any ? '改正：' : '') + '點欄位名 → 點格子';
      h.appendChild(how);
      var x = doc.createElement('button');
      x.type = 'button';
      x.className = 'lz-x pip-ok';
      x.textContent = '收起';
      x.addEventListener('click', function (e) {
        e.stopPropagation();
        st.open = false;
        st.teach = null;
        paintLazy();
      });
      h.appendChild(x);
      w.appendChild(h);

      var cs = doc.createElement('div');
      cs.className = 'lz-chips';
      st.cells.forEach(function (v, i) {
        var c = doc.createElement('button');
        c.type = 'button';
        c.className = 'lz-chip pip-ok' + (st.to[i] ? ' used' : '') + (v ? '' : ' blank');
        c.dataset.i = String(i);
        var no = doc.createElement('small');
        no.textContent = String(i + 1);
        c.appendChild(no);
        var tx = doc.createElement('span');
        tx.className = 'lz-v';
        tx.textContent = v || '（空白）';
        c.appendChild(tx);
        c.title = v;
        if (st.to[i] && fieldIndex(st.to[i]) >= 0) {
          var to = doc.createElement('span');
          to.className = 'lz-to';
          to.textContent = '→ ' + fields[fieldIndex(st.to[i])].label;
          c.appendChild(to);
        }
        c.addEventListener('click', function (e) {
          e.stopPropagation();
          if (!st.teach) {
            st.msg = '先點上面的欄位名，再點格子';
            st.warn = true;
            paintLazy();
            return;
          }
          teachTo(i);
        });
        cs.appendChild(c);
      });
      var none = doc.createElement('button');
      none.type = 'button';
      none.className = 'lz-chip lz-empty pip-ok';
      none.textContent = '這欄留空';
      none.addEventListener('click', function (e) {
        e.stopPropagation();
        if (!st.teach) {
          st.msg = '先點上面的欄位名，再點「這欄留空」';
          st.warn = true;
          paintLazy();
          return;
        }
        teachTo(-1);
      });
      cs.appendChild(none);
      w.appendChild(cs);
      return w;
    }

    // 只改這一筆裡面的東西，不重畫整張卡片（11.20）
    function paintLazyNow() {
      var st = lazyState[item.id];
      labels.forEach(function (l, i) {
        var f = fields[i];
        var old = l.querySelector('.lz-mark');
        if (old) old.remove();
        l.classList.remove('lz-pick', 'lz-teach');
        l.removeAttribute('tabindex');
        l.removeAttribute('role');
        if (inputs[i]) inputs[i].classList.remove('lz-warn');
        if (!st) return;
        l.classList.add('lz-pick');
        l.tabIndex = 0;
        l.setAttribute('role', 'button');
        if (st.teach === f.id) l.classList.add('lz-teach');
        var m = st.mark[f.id];
        var mk = doc.createElement('span');
        if (m === 'look' || m === 'type' || m === 'taught') {
          mk.className = 'lz-mark lz-ok';
          mk.textContent = '✓';
          mk.title = m === 'type' ? '靠欄位類型認出來的' : (m === 'taught' ? '剛剛教的' : '認得的長相');
        } else if (m === 'elim') {
          mk.className = 'lz-mark lz-elim';
          mk.textContent = '補';
          mk.title = '刪去法補上的：剩下的格子只有這一格像，看一眼';
          if (inputs[i]) inputs[i].classList.add('lz-warn');
        } else if (m === 'amb' || m === 'none' || m === 'new') {
          mk.className = 'lz-mark lz-dot';
          mk.title = m === 'amb' ? '好幾格一樣像，沒把握，留空了' : (m === 'new' ? '還沒教過' : '沒找到像的格子');
          if (m === 'amb' && inputs[i]) inputs[i].classList.add('lz-warn');
        } else {
          mk = null;
        }
        if (mk) l.appendChild(mk);
      });

      if (msgEl) { msgEl.remove(); msgEl = null; }
      if (stripEl) { stripEl.remove(); stripEl = null; }
      if (!st) return;
      if (st.msg) {
        msgEl = doc.createElement('div');
        msgEl.className = 'lz-msg' + (st.warn ? ' warn' : '');
        msgEl.textContent = st.msg;
        fb.insertBefore(msgEl, acts);
      }
      if (st.open) {
        stripEl = makeStrip(st);
        fb.insertBefore(stripEl, acts);
      }
    }
    paintLazyFn = paintLazyNow;
    paintLazyNow();

    fb.addEventListener('paste', function (e) {
      var cells = lazyCellsFromClipboard(e.clipboardData);
      if (cells.length < 2) return;      // 只有一格：照一般貼上，貼進游標那一欄
      e.preventDefault();
      e.stopPropagation();
      if (!fields.length) {
        Clip.toast(RO ? '這一筆還沒有欄位，請到主視窗按「管理欄位」設定' : '這一筆還沒有欄位，先按「管理欄位」設定', true, doc);
        return;
      }
      var res = DB.lazyGuess(item, cells);
      var t = DB.lazyGuessText(item, res);
      // 整筆先清空再填（v4.41 使用者選的）：沒認出來的、手打的、預設值都變空白
      var next = {};
      fields.forEach(function (f, i) {
        next[f.id] = res.vals[f.id] || '';
        if (inputs[i]) inputs[i].value = next[f.id];
      });
      noteVals[item.id] = next;
      lazyState[item.id] = {
        cells: cells.map(function (c) { return String(c == null ? '' : c).trim(); }),
        to: res.to, mark: res.mark, amb: res.amb, any: res.any,
        msg: t.text, warn: t.warn, teach: null, open: true
      };
      paintLazyNow();
    });
  }

  function renderNote(tab, body, ctx) {
    tab.items = tab.items || [];

    var list = tab.items.slice().sort(function (a, b) { return a.order - b.order; });

    list.forEach(function (item) {
      var open = item.open !== false;
      var isForm = item.kind === 'form';

      var wrap = document.createElement('div');
      /* 展開時不另外空一列（261003f，使用者 10/03 選方案 B）：
         有標題的欄位型，標題寫在 ⠿ ▾ 那一列；自由格式與沒標題的，那一列疊在內容第一行的左右兩側 */
      var titleText = isForm ? (item.title || '').trim() : '';
      var overlay = open && !titleText;
      wrap.className = 'nt-item' + (open ? ' open' : '') + (isForm ? ' nt-form' : '') +
        (overlay ? ' nt-overlay' : '');
      wrap.dataset.itemId = item.id;

      var head = document.createElement('div');
      head.className = 'nt-head';

      if (!RO) {
        // 跟卡片、常用語列同一套：只有按住把手才讓這一筆變成可拖
        var grip = document.createElement('span');
        grip.className = 'nt-grip';
        grip.textContent = '⠿';
        grip.title = '按住拖曳可調整順序';
        grip.addEventListener('mousedown', function (e) {
          e.stopPropagation();
          wrap.draggable = true;
        });
        head.appendChild(grip);
        ctx.attachNoteDrag(wrap, tab, item);
      }

      // 展開時標題列不重複寫第一行，內容區底下已經有了
      var summary = document.createElement('div');
      summary.className = 'nt-summary';
      if (!open) {
        setText(summary, isForm ? noteFormSummary(item) : firstLine(item.content), '還沒有內容');
      } else if (titleText) {
        setText(summary, titleText);
        summary.classList.add('nt-sum-title');
        summary.title = titleText;
      }
      head.appendChild(summary);

      /* 展開鈕放右邊，跟刪除排在一起。
         自由格式刻意沒有複製鈕：便籤是拿來看跟改的，要複製就進編輯框自己選取，
         一筆一顆複製鈕會讓標題列擠成一排符號（第 12 章）。
         欄位型別的複製鈕在內容區底下，不在標題列上。 */
      head.appendChild(iconBtn(open ? '▾' : '▸', open ? '收合' : '展開', function () {
        item.open = !open;
        tab.updatedAt = DB.nowIso();
        DB.touch();
      }, 'nt-tri pip-ok'));

      // 小視窗裡也能刪（261003b，使用者 10/03 選的；確認框由小視窗自己畫）
      head.appendChild(iconBtn('✕', '刪除這一筆', function () {
        ctx.confirmDelete(
          '刪除便籤',
          '將刪除「' + DB.escapeHtml(noteItemName(item) || '未命名') + '」這一筆。',
          function () {
            tab.items = tab.items.filter(function (x) { return x.id !== item.id; });
            tab.items.forEach(function (x, n) { x.order = n; });
            delete noteVals[item.id];
            delete lazyState[item.id];
            tab.updatedAt = DB.nowIso();
            DB.touch();
          }
        );
      }, 'danger-btn pip-ok'));

      wrap.appendChild(head);

      if (open && isForm) {
        renderNoteForm(tab, item, wrap, ctx, !!titleText);
      } else if (open && RO) {
        renderNotePipEditor(tab, item, wrap, ctx);
      } else if (open) {
        var p = document.createElement('div');
        p.className = 'nt-body';
        /* 記住的高度同時套在顯示與編輯兩種狀態上。只套編輯框的話，
           一段長內容在非編輯狀態會把整張卡片撐成一整頁。 */
        if (tab.editorHeight) p.style.maxHeight = tab.editorHeight;
        wrap.appendChild(p);
        makeEditable(p,
          function () { return item.content; },
          function (v) { item.content = v; tab.updatedAt = DB.nowIso(); DB.touch(true); },
          {
            multiline: true,
            keepHeight: true,      // 點進來時編輯框至少跟顯示時一樣高，畫面不跳（261018a）
            placeholder: '還沒有內容',
            // 整張卡片共用一個高度，跟著資料檔走，匯出匯入與日後的同步都會帶著
            getHeight: function () { return tab.editorHeight; },
            setHeight: function (h) {
              if (tab.editorHeight === h) return;
              tab.editorHeight = h;
              /* 不重繪。這個回呼是在 blur 裡跑的，重建元素會把使用者正在進行的
                 點擊吃掉（11.20）。直接改每一筆的上限就好，效果一樣。 */
              Array.prototype.forEach.call(
                body.querySelectorAll('.nt-body'),
                function (x) { x.style.maxHeight = h; }
              );
              DB.touch(true);
            }
          });
      }

      body.appendChild(wrap);
    });

    if (!list.length) {
      var hint = document.createElement('div');
      hint.className = 'row-hint';
      hint.textContent = '還沒有內容';
      body.appendChild(hint);
    }

    /* 新增時先選型別（自由格式／欄位），比照私人卡片每一筆各自選（9.9）。
       彈窗由 app.js 畫，樣子才會跟其他編輯視窗一致。 */
    var add = document.createElement('button');
    add.className = 'row-add pip-ok';
    add.textContent = '＋ 新增一筆';
    // 小視窗跳不出選型別的彈窗：直接新增一筆自由格式（要欄位型別請到主視窗）
    if (RO) add.title = '新增一筆自由格式；欄位型別請到主視窗新增';
    add.addEventListener('click', function () { ctx.editNoteItem(tab, null); });
    body.appendChild(add);
  }

  /**
   * 小視窗裡的自由格式便籤：內容區本身就是輸入框（261003b，使用者 10/03 選的，參考 Windows 便籤）。
   * 點哪裡游標就在哪裡、直接打字、自動存，沒有「點一下才進編輯」的切換。
   * - 每打一個字就寫回記憶體並 touch(true)：分頁暫存 1 秒後落盤、雲端停手 10 秒上傳，跟主視窗一樣
   * - 不重畫小視窗（重建會把游標與 Ctrl+Z 的紀錄弄掉）；主視窗那張由 ctx.noteEdited 稍後跟上
   * - 高度跟著內容長，不另外出現捲動條：小視窗本身就會捲（11.68 那套捲動位置接回）
   * - data-keep 讓小視窗重畫時找得回這個框，把游標放回去
   */
  /** 輸入框高度跟著內容：scrollHeight 不含框線，box-sizing 是 border-box，要把框線加回去 */
  function fitNoteEditor(ta) {
    if (!ta.isConnected) return;
    /* 261018a（使用者 10/18：「只要新增內容畫面就會跳到置頂，無法正常打字」）：
       量高度要先把框設成 auto，那一瞬間框縮回三行、整頁變短，外面的捲動位置被瀏覽器
       壓回上面；量完把高度設回去，捲動位置卻不會自己回來。所以先記下每一層在捲的
       位置（小視窗是 body 在捲），量完接回去 */
    var keep = [];
    for (var p = ta.parentElement; p; p = p.parentElement) {
      if (p.scrollTop) keep.push([p, p.scrollTop]);
    }
    var se = ta.ownerDocument.scrollingElement;
    if (se && se.scrollTop && keep.every(function (k) { return k[0] !== se; })) keep.push([se, se.scrollTop]);
    var old = ta.style.height;
    ta.style.height = 'auto';
    var h = (ta.scrollHeight + ta.offsetHeight - ta.clientHeight) + 'px';
    ta.style.height = h;
    keep.forEach(function (k) { k[0].scrollTop = k[1]; });
    // 框已經跟內容一樣高，裡面不該再有自己的捲動（之前量錯時會被游標捲進去一截）
    if (ta.scrollTop) ta.scrollTop = 0;
    return old !== h;
  }

  function renderNotePipEditor(tab, item, wrap, ctx) {
    var ta = document.createElement('textarea');
    ta.className = 'nt-pip-edit';
    ta.value = item.content || '';
    ta.placeholder = '在這裡打字…';
    ta.spellcheck = false;
    ta.rows = 3;
    ta.dataset.keep = 'note:' + item.id;
    function fit() { return fitNoteEditor(ta); }
    ta.addEventListener('input', function () {
      item.content = ta.value;
      tab.updatedAt = DB.nowIso();
      DB.touch(true);
      if (ctx.noteEdited) ctx.noteEdited(tab);
      fit();     // 游標那一行看不到時，瀏覽器自己會往下捲（沙盒確認過，不另外做）
    });
    // 按鍵不要漏到小視窗的複製鍵去
    ta.addEventListener('keydown', function (e) { e.stopPropagation(); });
    wrap.appendChild(ta);
    // 第一次的高度由 pip.js 在整張卡片接進小視窗之後量（這裡還沒掛上畫面，量不到）
  }

  /* ---------- 常用語（核心） ---------- */

  function renderQuickPhrase(tab, body, ctx) {
    tab.rows = tab.rows || [];

    var rows = tab.rows.slice().sort(function (a, b) { return a.order - b.order; });
    var visible = rows.filter(function (r) { return ctx.matchRow(r); });

    // 欄位標題列，做出試算表的視覺
    if (visible.length) {
      var header = document.createElement('div');
      header.className = 'qp-head';
      header.innerHTML =
        '<span class="qp-grip"></span>' +
        '<span class="qp-index">複製鍵</span>' +
        '<span class="qp-label">標籤</span>' +
        '<span class="qp-content">內容</span>' +
        '<span class="qp-actions-space"></span>';
      body.appendChild(header);
    }

    visible.forEach(function (row) {
      var el = document.createElement('div');
      el.className = 'qp-row';
      el.dataset.rowId = row.id;
      el.title = '點一下複製內容';

      // 拖曳把手。跟卡片同一套做法：只有按住把手才讓這一列變成可拖，
      // 否則整列的點擊複製會被拖曳行為吃掉
      var grip = document.createElement('span');
      grip.className = 'qp-grip';
      grip.textContent = '⠿';
      grip.title = '按住拖曳可調整順序';
      grip.addEventListener('mousedown', function (e) {
        e.stopPropagation();
        el.draggable = true;
      });
      el.appendChild(grip);
      ctx.attachRowDrag(el, tab, row);

      // 序號欄改成顯示實際設定的複製鍵，沒設就留空
      var key = DB.normalizeHotkey(row.hotkey);
      var idx = document.createElement('span');
      idx.className = 'qp-index' + (key ? '' : ' unset');
      idx.textContent = key ? key.replace('ALT+', 'Alt+') : '';
      el.appendChild(idx);

      var label = document.createElement('div');
      label.className = 'qp-label';
      setText(label, row.label, '未命名');
      el.appendChild(label);

      var content = document.createElement('div');
      content.className = 'qp-content';
      setText(content, row.content, '還沒有內容');
      el.appendChild(content);

      var actions = document.createElement('div');
      actions.className = 'qp-actions';

      // 展開鈕預設藏著，等下面量到內容真的被截斷才顯示
      var expandBtn = iconBtn('▾', '展開完整內容', function () {
        var open = el.classList.toggle('expanded');
        expandBtn.textContent = open ? '▴' : '▾';
        expandBtn.title = open ? '收合' : '展開完整內容';
      }, 'pip-ok');
      expandBtn.hidden = true;
      actions.appendChild(expandBtn);

      actions.appendChild(iconBtn('✎', '編輯這一條的標籤與內容', function () {
        ctx.editPhrase(tab, row);
      }));

      actions.appendChild(iconBtn('✕', '刪除這一條', function () {
        ctx.confirmDelete(
          '刪除常用語',
          '將刪除「' + DB.escapeHtml(row.label || '未命名') + '」這一條常用語。',
          function () {
            tab.rows = tab.rows.filter(function (r) { return r.id !== row.id; });
            tab.rows.forEach(function (r, n) { r.order = n; });
            tab.updatedAt = DB.nowIso();
            DB.touch();
          }
        );
      }, 'danger-btn'));

      el.appendChild(actions);

      // 整列點擊 = 複製。動作區的按鈕自己有 stopPropagation，不會誤觸
      el.addEventListener('click', function () {
        Clip.copy(row.content, el, row.label);
      });

      // 收合的卡片不註冊複製鍵：內容看不到，按了會複製到不知道哪一條
      if (key && !COL) ctx.registerHotkey(key, row, el);

      body.appendChild(el);

      // 插進畫面後才量得到高度：內容真的被截斷才給展開鈕
      requestAnimationFrame(function () {
        if (content.scrollHeight > content.clientHeight + 2) expandBtn.hidden = false;
      });
    });

    if (!visible.length) {
      var hint = document.createElement('div');
      hint.className = 'row-hint';
      hint.textContent = rows.length ? '沒有符合搜尋的項目' : '還沒有常用語';
      body.appendChild(hint);
    }

    var add = document.createElement('button');
    add.className = 'row-add';
    add.textContent = '＋ 新增一條常用語';
    add.addEventListener('click', function () {
      var row = { id: DB.uid(), label: '', content: '', order: tab.rows.length };
      tab.rows.push(row);
      tab.updatedAt = DB.nowIso();
      DB.touch();
      // 新增完直接開編輯彈窗，省一次點擊
      ctx.editPhrase(tab, row);
    });
    body.appendChild(add);
  }

  /* ============================================================
     待辦（v4.35：倒數併進來）
     ------------------------------------------------------------
     每一筆的日期與時間都是選填（使用者 10/01 選的合併、10/02 定的排序）：
       - 有日期、還沒完成的排上面，依日期由近到遠（過期在最前），
         同一天依時間排、沒設時間的排前面（那是「整天」的意思）。
         **同一天、同一個時間之內可以拖**（倒數時代使用者選的規則照舊）
       - 沒日期的排在下面，順序照使用者自己排的，勾完也不沉底
         （待辦時代使用者要的：維持自己排的順序）
       - 有日期而且勾完的，沉到最後的「已完成」（倒數時代的規則照舊）
     一張只有沒日期項目的卡片，看起來就跟以前的待辦一模一樣——
     「沒有日期」那一行組標題只在上面有日期組的時候才出現。
     ============================================================ */

  /** 2026-09-30 → 2026年9月30日 */
  function formatDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
    if (!m) return iso || '';
    return Number(m[1]) + '年' + Number(m[2]) + '月' + Number(m[3]) + '日';
  }

  var WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

  /** 右邊那顆標上寫什麼：有日期時是時間（沒設就是淡淡的「時間」），沒日期是「日期」 */
  function timeLabel(item) {
    if (!item.due) return '日期';
    return item.time || '時間';
  }

  /** 剩多久／過多久。小時級只有在當天才有意義，其他時候是雜訊。 */
  function dueText(item, d) {
    if (!d.has) return '點一下設定日期（選填）';
    if (d.overdue) {
      var mins = Math.floor((Date.now() - d.at.getTime()) / 60000);
      if (item.time && mins < 1440) {
        var h = Math.floor(mins / 60);
        return h >= 1 ? '已過期 ' + h + ' 小時' : '已過期 ' + Math.max(mins, 1) + ' 分';
      }
      return Math.max(Math.abs(d.diffDays), 1) + ' 天前已過期';
    }
    if (d.today) {
      if (!item.time) return '就是今天';
      var left = Math.floor((d.at.getTime() - Date.now()) / 60000);
      var lh = Math.floor(left / 60);
      return lh >= 1 ? '今天 · 剩 ' + lh + ' 小時' : '今天 · 剩 ' + Math.max(left, 1) + ' 分';
    }
    return d.diffDays + ' 天後';
  }

  function dueTone(d) {
    if (!d.has) return '';
    if (d.overdue) return 'overdue';
    if (d.today || d.soon) return 'soon';
    return '';
  }

  /** 這一筆屬於哪一組：有日期沒完成的照日期、沒日期的一組、有日期又完成的沉到最後 */
  function groupKey(item) {
    if (!item.due) return '￾none';
    if (item.done) return '￿done';
    return item.due;
  }

  function renderTodo(tab, body, ctx) {
    tab.items = tab.items || [];

    var sorted = tab.items.slice().sort(function (a, b) {
      var ka = groupKey(a), kb = groupKey(b);
      if (ka !== kb) return ka < kb ? -1 : 1;
      // 沒日期的那一組完全照手動順序
      if (!a.due) return a.order - b.order;
      // 同一天內依時間排，沒設時間的排在最前面（那是「整天」的意思）
      var ta = a.time || '', tb = b.time || '';
      if (ta !== tb) { if (!ta) return -1; if (!tb) return 1; return ta < tb ? -1 : 1; }
      return a.order - b.order;
    });

    var anyDated = sorted.some(function (i) { return !!i.due; });
    var lastKey = null;

    sorted.forEach(function (item) {
      var d = DB.dueInfo(item);
      var key = groupKey(item);

      if (key !== lastKey) {
        lastKey = key;
        var h = null;
        if (key === '￿done') {
          h = document.createElement('div');
          h.className = 'cd-group muted';
          h.textContent = '已完成';
        } else if (key === '￾none') {
          // 整張都沒有日期時不寫這一行：那就是一張普通的待辦清單
          if (anyDated) {
            h = document.createElement('div');
            h.className = 'cd-group muted';
            h.textContent = '沒有日期';
          }
        } else {
          /* 日期後面一定要接「還剩幾天」。只寫日期的話使用者得自己心算，
             等於把工作丟回去給他。這裡用的是「整天」的狀態（不含時間），
             時間的精細度留給每一列。 */
          h = document.createElement('div');
          h.className = 'cd-group';
          var day = new Date(item.due + 'T00:00:00');
          var gd = DB.dueInfo({ due: item.due, time: '' });
          var suffix;
          if (gd.overdue) suffix = Math.max(Math.abs(gd.diffDays), 1) + ' 天前已過期';
          else if (gd.today) suffix = '就是今天';
          else suffix = gd.diffDays + ' 天後';
          h.textContent = formatDate(item.due) + '（週' + WEEKDAY[day.getDay()] +
                          '） · ' + suffix;
          var tone = dueTone(gd);
          if (tone) h.classList.add(tone);
        }
        if (h) body.appendChild(h);
      }

      var row = document.createElement('div');
      row.className = 'todo-row cd-row' + (item.done ? ' done' : '');

      /* 只准拖到同一組裡：有日期的是「同一天、同一個時間」，沒日期的是整組。
         拖到別組去，重畫後又會被日期排回原位，看起來像沒反應。 */
      if (!RO) {
        row.appendChild(listGrip(row));
        var grp = item.due ? key + '|' + (item.time || '') : key;
        ctx.attachItemDrag(row, tab, item.id, grp,
          function (from, to) { DB.moveItem(tab.id, from, to); });
      }

      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!item.done;
      cb.addEventListener('change', function () {
        item.done = cb.checked;
        tab.updatedAt = DB.nowIso();
        DB.touch();
      });
      row.appendChild(cb);

      // 點文字＝改名稱，點右邊的標＝改日期時間。兩個動作在兩個區域（11.1）
      var text = document.createElement('div');
      row.appendChild(text);
      makeEditable(text,
        function () { return item.text; },
        function (v) { item.text = v; tab.updatedAt = DB.nowIso(); DB.touch(true); },
        { placeholder: '還沒有內容' });

      var chip = document.createElement('button');
      chip.className = 'cd-chip';
      if (!item.done) {
        var t2 = dueTone(d);
        if (t2) chip.classList.add(t2);
      }
      // 沒設時間（或沒日期）的標平常是透明的，滑到那一列才浮現
      if (!item.due || !item.time) chip.classList.add('unset');
      chip.textContent = timeLabel(item);
      chip.title = item.done ? '' : dueText(item, d);
      if (!RO) {
        chip.addEventListener('click', function (e) {
          e.stopPropagation();
          ctx.editDueItem(tab, item);
        });
      }
      row.appendChild(chip);

      row.appendChild(iconBtn('✕', '刪除這項任務', function () {
        ctx.confirmDelete(
          '刪除任務',
          '將刪除「' + DB.escapeHtml(item.text || '未命名') + '」這項任務。',
          function () {
            tab.items = tab.items.filter(function (x) { return x.id !== item.id; });
            tab.updatedAt = DB.nowIso();
            DB.touch();
          }
        );
      }, 'danger-btn'));

      body.appendChild(row);
    });

    if (!tab.items.length) {
      var hint = document.createElement('div');
      hint.className = 'row-hint';
      hint.textContent = '還沒有任務';
      body.appendChild(hint);
    }

    var add = document.createElement('button');
    add.className = 'row-add';
    add.textContent = '＋ 新增任務';
    // 新增直接開彈窗：名稱、日期、時間一次填（日期可以留空，Enter 就存）
    add.addEventListener('click', function () { ctx.editDueItem(tab, null); });
    body.appendChild(add);

    clearDoneBtn(tab, body, ctx, '任務');
  }

  /* ---------- 私人（加密） ---------- */

  function maskOf(pass) {
    return new Array(Math.min((pass || '').length, 12) + 1).join('•') || '••••••';
  }

  /* 哪幾筆是展開的。刻意只放在記憶體，不寫進資料檔也不跨鎖定保留——
     記住展開狀態的話，下次解鎖帳號就直接攤在畫面上，摺疊這層保護等於白做。
     每次鎖定（見下方 isUnlocked 分支）會整個清空。 */
  var pvOpen = {};

  /* 鎖定某張卡片時只忘掉它自己的展開狀態，別張不受影響。
     鍵是「tabId::itemId」，所以用前綴比對就能只清一張。 */
  function forgetOpen(tabId) {
    Object.keys(pvOpen).forEach(function (k) {
      if (k.indexOf(tabId + '::') === 0) delete pvOpen[k];
    });
  }

  /* 鏈條圖示自繪，不用 🔗 emoji：emoji 在不同系統會被換成各自的彩色圖案，
     大小與垂直位置都不受控，跟旁邊線條風格的 ✎ ✕ 擺一起會突兀。
     同第 15.3、17.2 節的原則。 */
  /* 自繪 SVG：emoji 在不同系統會被換成各自的彩色圖案，大小與顏色都不受控，
     跟旁邊的線條圖示並排會突兀（規格書 11.5）。一圈箭頭＝重新產生一組。 */
  var AGAIN_SVG =
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" ' +
    'stroke="currentColor" stroke-width="1.6" stroke-linecap="round" ' +
    'stroke-linejoin="round">' +
    '<path d="M13.4 8a5.4 5.4 0 1 1-1.6-3.8"/>' +
    '<path d="M13.6 2.8v3.3h-3.3"/></svg>';

  /* 複製：兩張疊起來的紙。自繪 SVG 的理由同上（11.5）——⧉ 這類字元在
     不同字型下大小與垂直位置差很多，而它要跟 ✎ ✕ 並排。
     使用者看過四款候選的實際截圖後選了這一款。 */
  var COPY_SVG =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" ' +
    'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="9" y="9" width="11" height="11" rx="1.8"/>' +
    '<path d="M15 6.6V5.6A1.6 1.6 0 0 0 13.4 4H5.6A1.6 1.6 0 0 0 4 5.6v7.8A1.6 1.6 0 0 0 5.6 15h1"/></svg>';

  /* 眼睛：TOTP 卡的「隱藏／顯示」。自繪（11.5） */
  var EYE_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" ' +
    'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z"/>' +
    '<circle cx="12" cy="12" r="2.8"/></svg>';
  var EYE_OFF_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" ' +
    'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M10.6 6.2A9 9 0 0 1 12 6c5 0 9 6 9 6a15 15 0 0 1-2.3 2.8"/>' +
    '<path d="M6.6 6.6A15 15 0 0 0 3 12s4 6 9 6a9 9 0 0 0 4.2-1"/>' +
    '<path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="M3 3l18 18"/></svg>';

  var LINK_SVG =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" ' +
    'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/>' +
    '<path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>';

  /* 自繪 SVG：⧉ 這類字元在不同字型下大小與垂直位置差很多（規格書 11.5）。
     外框代表原本的視窗，右下角的小框是彈出去、浮在最上層的那一個 */
  /* ⦿ 與 ⋯ 改成自繪（v4.27）：用字的話各字型畫的高度不同，Windows 上 ⋯ 明顯比眼睛低
     （使用者截圖）。圖形照舊是圈中一點、三個點，大小跟眼睛一樣 14px */
  var LOCK_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" ' +
    'stroke="currentColor" stroke-width="1.8">' +
    '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none"/></svg>';
  var MORE_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">' +
    '<circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>';

  /* 加密的連結收藏標題旁的小鎖頭（v4.35）。自繪（11.5） */
  var PADLOCK_SVG =
    '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';

  function svgIconBtn(svg, title, onClick, extraClass) {
    var b = document.createElement('button');
    b.className = 'icon-btn' + (extraClass ? ' ' + extraClass : '');
    b.innerHTML = svg;
    b.title = title;
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      onClick(e);
    });
    return b;
  }

  /** 鎖著的加密卡片（私人、驗證碼共用）：只有一個眼睛劃線圖示與「輸入主密碼」 */
  function renderLocked(tab, body, ctx) {
    // 鎖定就忘掉這張卡片的展開狀態，下次進來一律從全摺疊開始
    forgetOpen(tab.id);
    var locked = document.createElement('div');
    locked.className = 'locked-body';
    // 刻意不顯示筆數，也不用鎖頭圖示——那些跟「密碼」兩個字一樣顯眼
    locked.innerHTML =
      '<div class="locked-icon">' +
      '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" ' +
      'stroke="currentColor" stroke-width="1.6" stroke-linecap="round">' +
      '<path d="M10.6 6.2A9 9 0 0 1 12 6c5 0 9 6 9 6a15 15 0 0 1-2.3 2.8"/>' +
      '<path d="M6.6 6.6A15 15 0 0 0 3 12s4 6 9 6a9 9 0 0 0 4.2-1"/>' +
      '<path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>' +
      '<path d="M3 3l18 18"/></svg></div>' +
      '<p class="locked-text">已鎖定</p>';

    var btn = document.createElement('button');
    btn.className = 'btn-primary';
    btn.textContent = '輸入主密碼';
    btn.addEventListener('click', function () { ctx.openCard(tab); });
    locked.appendChild(btn);

    body.appendChild(locked);
  }

  /* ============================================================
     連結收藏（v4.35：原本的連結卡＋私人卡片）
     ------------------------------------------------------------
     一筆 = 名稱、好幾條網址（每條可以有備註）、帳號／密碼、備忘，後三樣選填。
     加密是整張卡片的開關（⋯ 選單）：
       不加密 → 以前的連結卡：內容直接看得到
       加密   → 以前的私人卡片：要主密碼、10 分鐘自動鎖定、鎖著時搜尋不到、
                刪除要驗身分、解開後的明文只在記憶體（第 9 章全部照舊）

     每一列：⠿／勾選／▸／名稱／「N 條網址」／複製／✎／✕
       - 點名稱開第一條網址（10/02 使用者選的；以前的連結卡是隨機挑一條）
       - 複製鈕複製第一條（跟以前一樣）
       - 勾選＋「開啟已勾選」一次開多個，每一筆開第一條
       - 有其他東西（第二條以後的網址、網址備註、帳號、密碼、備忘）才有 ▸，
         展開看得到每條網址各自的開啟／複製鈕
       - 沒有網址的一筆（只記帳密或備忘）點名稱就是展開
     展開狀態只在記憶體、每次解鎖都從全收合開始（9.8 的理由不變）。
     ============================================================ */

  /**
   * 勾選狀態寫進資料檔（v4.24，使用者要的：重新登入、換電腦都是上次勾的樣子）。
   * 只記「沒勾」的（off），預設全勾，舊資料畫面不變。
   */
  function isChecked(entry) {
    return entry.off !== true;
  }

  function setChecked(entry, on) {
    if (on) delete entry.off;
    else entry.off = true;
  }

  /**
   * 存勾選狀態。**不重畫**：正在連點下一個勾選框時元素不會被換掉（11.20）；
   * 雲端同步靠 DB.onDirty 照樣排得上。加密的卡片先重新加密再寫回。
   * 小視窗裡勾的要讓主視窗跟上，所以那邊用會重畫的 touch()
   * （勾選框在 change 之後才重畫，不會吃掉點擊）。
   */
  function saveChecks(tab, ro) {
    tab.updatedAt = DB.nowIso();
    if (!tab.encrypted) { DB.touch(!ro); return; }
    var list = Vault.getPlain(tab.id);
    if (!list) return;
    Vault.encryptFor(tab.id, list).then(function (blob) {
      tab.enc = blob;
      DB.touch(!ro);
    }, function () {
      Clip.toast('儲存失敗，勾選沒有寫入', true);
    });
  }

  /**
   * 開一個新分頁，回傳是否成功。
   *
   * 注意：不能用 window.open(url, '_blank', 'noopener')。
   * 規格明定只要指定 noopener 就一律回傳 null，不管分頁有沒有真的開起來，
   * 這樣就沒辦法用回傳值判斷是否被瀏覽器擋掉（11.7）。
   * 改成拿到 window 之後自己把 opener 設成 null，效果一樣但回傳值可用。
   */
  function openTab(url) {
    // 資料檔可能是別人給的匯入檔：javascript:、data: 這類網址開出來會在這個網站底下執行，一律不開
    if (!openableUrl(url)) return false;
    var w = null;
    try { w = window.open(url, '_blank'); } catch (err) { w = null; }
    if (!w) return false;
    try { w.opener = null; } catch (err) { /* 跨來源時可能不給設，忽略 */ }
    return true;
  }

  /** 能不能從這裡開：擋掉會執行程式的那幾種開頭 */
  function openableUrl(url) {
    return !!url && !/^\s*(javascript|data|vbscript|blob|file):/i.test(String(url));
  }

  /** 開哪一條：一律第一條（10/02 使用者選的）。批次開啟也用這個 */
  function firstUrl(entry) {
    var u = (entry.urls || [])[0];
    return u ? u.url : '';
  }

  /** 這一筆除了名稱與第一條網址，還有沒有別的東西可以展開來看 */
  function hasDetails(entry) {
    var urls = entry.urls || [];
    return urls.length > 1 || urls.some(function (u) { return !!u.note; }) ||
      !!entry.user || !!entry.pass || !!entry.note;
  }

  /** 開一條網址，被擋的話講一聲。提示出現在點的那份文件上（小視窗 11.26） */
  function openOne(url, el) {
    var doc = el && el.ownerDocument;
    if (!url) { Clip.toast('這一筆還沒有設定網址', true, doc); return; }
    if (!openableUrl(url)) { Clip.toast('這個網址的開頭不能從這裡開（只開 http、https 這類網址）', true, doc); return; }
    if (!openTab(url)) Clip.toast('分頁被瀏覽器擋下了', true, doc);
  }

  function renderPrivate(tab, body, ctx) {
    if (tab.encrypted && !Vault.available()) {
      var warn = document.createElement('div');
      warn.className = 'row-hint';
      warn.innerHTML = '這個環境不支援加密，這張卡片無法使用。<br>' +
        '請改用較新的瀏覽器，或用 https 開頭的網址開啟。';
      body.appendChild(warn);
      return;
    }

    if (tab.encrypted && !Vault.isCardUnlocked(tab.id)) {
      renderLocked(tab, body, ctx);
      return;
    }

    var entries = ctx.privateEntries(tab);

    if (!entries) {
      var loading = document.createElement('div');
      loading.className = 'row-hint';
      loading.textContent = '讀取中…';
      body.appendChild(loading);
      // 解密是非同步的，拿到之後放進記憶體再重繪一次
      Vault.decryptFor(tab.id, tab.enc).then(function (list) {
        // 解出來的東西照樣整理一次：舊格式（單一網址、備忘錄型別）轉成新的樣子
        Vault.setPlain(tab.id, DB.normalizeLinkEntries(list || []));
        DB.refresh();     // 只重畫：解密不是修改（v4.30）
      }, function () {
        Vault.setPlain(tab.id, []);
        Clip.toast('這張卡片的內容解不開', true);
        DB.refresh();
      });
      return;
    }

    var ro = RO;
    var withUrl = entries.filter(function (x) { return !!firstUrl(x); });
    var countEl = null;

    function refreshCount() {
      if (!countEl) return;
      var n = withUrl.filter(isChecked).length;
      countEl.textContent = '開啟已勾選（' + n + '）';
      countEl.disabled = n === 0;
      if (copyLinkEl) copyLinkEl.disabled = n === 0;
      autoBtns.forEach(function (f) { f(); });
    }

    var copyLinkEl = null;
    var autoBtns = [];      // 一鍵登入／登出：勾選變了要更新數字

    // 有網址的時候才有這一排：全是帳密或備忘的卡片放一排按鈕只是佔位置
    if (withUrl.length) {
      var bar = document.createElement('div');
      bar.className = 'link-bar';

      var selAll = document.createElement('button');
      selAll.className = 'link-mini pip-ok';
      selAll.textContent = '全選';
      selAll.addEventListener('click', function () {
        withUrl.forEach(function (x) { setChecked(x, true); });
        body.querySelectorAll('.link-check').forEach(function (c) { c.checked = true; });
        refreshCount();
        saveChecks(tab, ro);
      });

      var selNone = document.createElement('button');
      selNone.className = 'link-mini pip-ok';
      selNone.textContent = '取消全選';
      selNone.addEventListener('click', function () {
        withUrl.forEach(function (x) { setChecked(x, false); });
        body.querySelectorAll('.link-check').forEach(function (c) { c.checked = false; });
        refreshCount();
        saveChecks(tab, ro);
      });

      /* 複製開啟連結（v4.35）：貼到另一個瀏覽器設定檔的網址列就會開出勾選的網址，
         那邊不用登入這個工具。網址放在 # 後面，不會送到伺服器 */
      copyLinkEl = document.createElement('button');
      copyLinkEl.className = 'link-mini pip-ok link-copyopen';
      copyLinkEl.textContent = '複製開啟連結';
      copyLinkEl.title = '貼到另一個瀏覽器設定檔的網址列，就會開出勾選的網址（那邊不用登入）';
      copyLinkEl.addEventListener('click', function (e) {
        var list = withUrl.filter(isChecked).map(function (x) {
          return { name: x.name, url: firstUrl(x) };
        });
        var link = DB.buildOpenLink(location.href, list);
        if (!link) { Clip.toast('勾選的項目都沒有網址', true, e.currentTarget.ownerDocument); return; }
        Clip.copy(link, e.currentTarget,
          '開啟連結（' + list.length + ' 個網址）' + (tab.encrypted ? '，網址會留在那個設定檔的瀏覽紀錄' : ''));
      });

      countEl = document.createElement('button');
      countEl.className = 'btn-primary link-open';
      countEl.addEventListener('click', function () {
        ctx.openLinks(withUrl.filter(isChecked), firstUrl);
      });

      bar.appendChild(selAll);
      bar.appendChild(selNone);
      bar.appendChild(document.createElement('span')).className = 'spacer';
      bar.appendChild(copyLinkEl);
      bar.appendChild(countEl);
      body.appendChild(bar);

      /* 一鍵登入／登出（261226m）：有任何一筆設好自動登入才出現。小視窗唯讀，不放 */
      if (!RO && window.AutoLogin && entries.some(function (x) { return AutoLogin.canUse(tab, x) && AutoLogin.usable(x); })) {
        var ab = document.createElement('div');
        ab.className = 'link-bar al-bar';
        [['login', '登入已勾選'], ['logout', '登出已勾選']].forEach(function (d) {
          var b = document.createElement('button');
          b.className = 'link-mini';
          b.title = '一個做完再做下一個。只算有勾選、而且設好位置的';
          b.addEventListener('click', function () { AutoLogin.runAll(d[0], tab); });
          autoBtns.push(function () {
            var c = AutoLogin.picked(tab, d[0]).length;
            b.textContent = d[1] + '（' + c + '）';
            b.disabled = c === 0;
          });
          ab.appendChild(b);
        });
        body.appendChild(ab);
      }    }

    entries.forEach(function (item) {
      var okey = tab.id + '::' + item.id;
      // 加密卡片裡只有網址的也能展開：可以只設定登出，不用填帳號密碼（261226o）
      var more = hasDetails(item) || (!RO && !!window.AutoLogin && AutoLogin.canUse(tab, item));
      var open = more && !!pvOpen[okey];
      var urls = item.urls || [];
      var url0 = firstUrl(item);

      var row = document.createElement('div');
      row.className = 'lk-item' + (open ? ' open' : '');

      var head = document.createElement('div');
      // 整張卡片都沒有網址（只放帳密）就不會有勾選框，那一格不留（261002b：之前空一大格）
      head.className = 'link-row' + (withUrl.length ? '' : ' no-check');

      /* 每一格都留著（沒東西時是空的 span）。這一列是 grid，
         少一個元素後面的欄位會整排遞補上來（11.24） */
      var grip;
      if (!RO) {
        grip = listGrip(row);
        grip.className = 'link-grip';
        ctx.attachItemDrag(row, tab, item.id, 'lk', function (from, to) {
          ctx.movePrivate(tab, from, to);
        });
      } else {
        grip = document.createElement('span');
        grip.className = 'link-grip';
      }
      head.appendChild(grip);

      if (url0) {
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'link-check';
        cb.checked = isChecked(item);
        cb.title = '勾選後可批次開啟（會記住）';
        cb.addEventListener('change', function () {
          setChecked(item, cb.checked);
          refreshCount();
          saveChecks(tab, ro);
        });
        head.appendChild(cb);
      } else if (withUrl.length) {
        // 同一張卡片裡別筆有勾選框：這一格留空，名稱才會跟別列對齊（11.24）
        head.appendChild(document.createElement('span')).className = 'link-check-gap';
      }

      function toggleOpen() {
        if (pvOpen[okey]) delete pvOpen[okey];
        else pvOpen[okey] = true;
        DB.refresh();     // 展開只是畫面，不是修改資料
      }

      if (more) {
        var tri = document.createElement('button');
        tri.className = 'icon-btn pv-tri pip-ok';
        tri.textContent = open ? '▾' : '▸';
        tri.title = open ? '收合' : '展開';
        tri.addEventListener('click', function (e) { e.stopPropagation(); toggleOpen(); });
        head.appendChild(tri);
      } else {
        head.appendChild(document.createElement('span')).className = 'pv-tri-gap';
      }

      var name;
      if (url0) {
        name = document.createElement('a');
        name.href = openableUrl(url0) ? url0 : '#';
        name.title = urls.map(function (u) { return u.note ? u.note + '：' + u.url : u.url; }).join('\n');
        name.addEventListener('click', function (e) {
          // 不讓 <a> 自己開：要經過 openTab 才知道有沒有被擋
          e.preventDefault();
          openOne(url0, name);
        });
      } else {
        name = document.createElement('span');
        name.className = 'lk-plain';
        if (more) {
          name.title = '點一下展開';
          name.addEventListener('click', function (e) { e.stopPropagation(); toggleOpen(); });
        }
      }
      setText(name, item.name || url0, '未命名');
      head.appendChild(name);

      if (urls.length > 1) {
        var badge = document.createElement('span');
        badge.className = 'link-badge';
        badge.textContent = urls.length + ' 條網址';
        badge.title = '點名稱開第 1 條；展開可以開其他條';
        head.appendChild(badge);
      } else {
        // 標記欄沒東西時也要佔著格子（11.24）
        head.appendChild(document.createElement('span')).className = 'link-badge-gap';
      }

      if (url0) {
        head.appendChild(svgIconBtn(COPY_SVG,
          urls.length > 1 ? '複製第 1 條網址' : '複製網址',
          function (e) {
            var label = (item.name || '網址') + (urls.length > 1 ? '（第 1 條）' : '');
            Clip.copy(url0, e.currentTarget, label);
          }, 'pip-ok'));
      } else {
        head.appendChild(document.createElement('span')).className = 'icon-gap';
      }

      head.appendChild(iconBtn('✎', '編輯這一筆', function () {
        ctx.editPrivate(tab, item);
      }));

      head.appendChild(iconBtn('✕', '刪除這一筆', function () {
        ctx.confirmDeletePrivate(tab, '刪除項目',
          '將刪除「' + DB.escapeHtml(item.name || url0 || '未命名') + '」。', function () {
            // 確認框開著時雲端可能換過整份資料：換成現在那一張再刪（261003a）
            var t = ctx.livePrivate ? ctx.livePrivate(tab) : tab;
            if (!t) return;
            var list = (ctx.privateEntries(t) || []).filter(function (x) {
              return x.id !== item.id;
            });
            delete pvOpen[okey];
            ctx.setPrivateEntries(t, list);
            ctx.savePrivate(t);
          });
      }, 'danger-btn'));

      row.appendChild(head);

      if (open) row.appendChild(linkDetails(item, tab));
      body.appendChild(row);
    });

    refreshCount();

    if (!entries.length) {
      var empty = document.createElement('div');
      empty.className = 'row-hint';
      empty.textContent = '還沒有內容';
      body.appendChild(empty);
    }

    var add = document.createElement('button');
    add.className = 'row-add';
    add.textContent = '＋ 新增一筆';
    add.addEventListener('click', function () { ctx.editPrivate(tab, null); });
    body.appendChild(add);
  }

  /** 展開之後的內容：每條網址（備註、開啟、複製）、帳號、密碼、備忘 */
  function linkDetails(item, tab) {
    var box = document.createElement('div');
    box.className = 'lk-detail';
    var urls = item.urls || [];

    // 只有一條、又沒有備註的時候，標題列那一行已經說完了
    if (urls.length > 1 || urls.some(function (u) { return !!u.note; })) {
      urls.forEach(function (u, n) {
        var line = document.createElement('div');
        line.className = 'pv-field lk-url';

        var l = document.createElement('span');
        l.className = 'pv-label lk-url-label';
        setText(l, u.note, '第 ' + (n + 1) + ' 條');
        l.title = u.note || '';
        line.appendChild(l);

        var v = document.createElement('span');
        v.className = 'pv-value';
        setText(v, u.url, '');
        v.title = u.url;
        line.appendChild(v);

        line.appendChild(svgIconBtn(LINK_SVG, '開啟這一條', function (e) {
          openOne(u.url, e.currentTarget);
        }, 'pip-ok'));
        line.appendChild(svgIconBtn(COPY_SVG, '複製這一條', function (e) {
          Clip.copy(u.url, e.currentTarget, (u.note || item.name || '網址'));
        }, 'pip-ok'));
        box.appendChild(line);
      });
    }

    function field(label, value, isSecret) {
      if (!value) return;
      var line = document.createElement('div');
      line.className = 'pv-field';

      var l = document.createElement('span');
      l.className = 'pv-label';
      l.textContent = label;
      line.appendChild(l);

      var v = document.createElement('span');
      v.className = 'pv-value' + (isSecret ? ' secret' : '');
      // 密碼欄永遠不標高亮。它本來就不參與搜尋，按了「暫時顯示」之後
      // 如果剛好含有搜尋字而被標起來，等於從側面洩漏（對照 9.5）
      if (isSecret) v.textContent = maskOf(value);
      else setText(v, value, '');
      line.appendChild(v);

      if (isSecret) {
        var shown = false;
        line.appendChild(iconBtn('◉', '暫時顯示', function () {
          shown = !shown;
          v.textContent = shown ? value : maskOf(value);
          v.classList.toggle('secret', !shown);
        }, 'pip-ok'));
      }

      line.appendChild(svgIconBtn(COPY_SVG, '複製' + label, function (e) {
        Clip.copy(value, e.currentTarget, label);
      }, 'pip-ok'));

      box.appendChild(line);
    }

    field('帳號', item.user, false);
    field('密碼', item.pass, true);

    if (item.note) {
      var memo = document.createElement('div');
      memo.className = 'pv-field lk-memo';
      var ml = document.createElement('span');
      ml.className = 'pv-label';
      ml.textContent = '備忘';
      memo.appendChild(ml);
      var mv = document.createElement('div');
      mv.className = 'pv-note';
      setText(mv, item.note, '');
      memo.appendChild(mv);
      memo.appendChild(svgIconBtn(COPY_SVG, '複製備忘', function (e) {
        Clip.copy(item.note, e.currentTarget, '備忘');
      }, 'pip-ok'));
      box.appendChild(memo);
    }

    /* 自動登入（261226b 試作）。小視窗是唯讀的，不放：主密碼的彈窗會開在主視窗 */
    if (!RO && window.AutoLogin && AutoLogin.canUse(tab, item)) {
      var al = document.createElement('div');
      al.className = 'pv-field al-row';
      var at = document.createElement('span');
      at.className = 'pv-label al-label';
      at.textContent = '自動登入';
      al.appendChild(at);
      var mini = function (text, title, fn) {
        var b = document.createElement('button');
        b.className = 'link-mini';
        b.textContent = text;
        b.title = title;
        b.addEventListener('click', function (e) { e.stopPropagation(); fn(tab, item); });
        al.appendChild(b);
      };
      if (AutoLogin.ready(item)) mini('登入', '開啟網站並填入帳號密碼', AutoLogin.login);
      if (AutoLogin.canLogout(item)) mini('登出', '到網站分頁按登出', AutoLogin.logout);
      mini('設定', '選對應的 TOTP、設定欄位位置', AutoLogin.setup);
      box.appendChild(al);
    }

    return box;
  }

  /* ---------- 尚未實作 ---------- */

  /* ============================================================
     編碼卡（codegen）
     ------------------------------------------------------------
     版面：兩個虛線框。上面「填寫」放兩組選項與來源字串，下面「產出」
     放結果與文案。順序照實際作業走：選 → 貼 → 出結果 → 最後複製文案。

     **選到的選項與貼上的字串都不寫進資料檔**，只放在這個模組的記憶體裡
     （genSel）。那是別人的資料，重新整理就該不見（對照 9.4 的原則）。
     存進資料檔的只有使用者的設定：選項、文案、欄位標籤。

     結果只有一格：需要來源字串時是「隨機碼＋字串尾段」，不需要時隨機碼
     本身就是完整結果。兩種情況同一格，不必為其中一種另外搬動按鈕。
     ============================================================ */

  /* 標籤清空就回到出廠的中性字，不是留著原本改過的字。
     那些預設字是「這一欄原本是幹嘛的」的提示，久沒用的時候要回得去。 */
  function labelDefault(tab, key) {
    return tab.type === 'form' ? DB.formLabelDefault(key) : DB.genLabelDefault(key);
  }

  var genSel = {};

  function genState(tab) {
    if (!genSel[tab.id]) genSel[tab.id] = { g1: null, g2: null, code: '', src: '' };
    return genSel[tab.id];
  }

  function genFind(list, id) {
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  /** 重抽隨機碼。長度看選到的方式需不需要來源字串。 */
  function genNewCode(tab, st) {
    var way = genFind(tab.g2 || [], st.g2);
    st.code = DB.genRandomCode(!!(way && way.noSrc));
  }

  function genZone(tab, key) {
    var z = document.createElement('div');
    z.className = 'gen-zone';
    var h = document.createElement('div');
    h.className = 'gen-zone-title';
    z.appendChild(h);
    makeEditable(h,
      function () { return tab.labels[key]; },
      function (v) {
        tab.labels[key] = (v || '').trim() || labelDefault(tab, key);
        DB.touch(true);
      },
      { placeholder: labelDefault(tab, key) });
    return z;
  }

  function genChipRow(tab, which, ctx, ro, onPick) {
    var st = genState(tab);
    var list = (which === 'g1' ? tab.g1 : tab.g2) || [];

    var wrap = document.createElement('div');
    wrap.className = 'gen-block';

    var lab = document.createElement('div');
    lab.className = 'gen-label';
    wrap.appendChild(lab);
    makeEditable(lab,
      function () { return tab.labels[which]; },
      function (v) {
        tab.labels[which] = (v || '').trim() || labelDefault(tab, which);
        DB.touch(true);
      },
      { placeholder: labelDefault(tab, which) });

    var row = document.createElement('div');
    row.className = 'gen-chips';
    list.forEach(function (opt) {
      var b = document.createElement('button');
      b.className = 'gen-chip' + (st[which] === opt.id ? ' on' : '');
      b.textContent = opt.name;
      b.addEventListener('click', function () {
        st[which] = (st[which] === opt.id) ? null : opt.id;
        onPick();
      });
      row.appendChild(b);
    });

    if (!ro) {
      var mg = document.createElement('button');
      mg.className = 'gen-chip gen-manage';
      mg.textContent = '管理';
      mg.title = '新增、改名、刪除這一組的選項';
      mg.addEventListener('click', function () { ctx.manageGen(tab, which); });
      row.appendChild(mg);
    } else if (!list.length) {
      var none = document.createElement('span');
      none.className = 'row-hint';
      none.textContent = '還沒有選項';
      row.appendChild(none);
    }

    wrap.appendChild(row);
    return wrap;
  }

  function renderCodegen(tab, body, ctx) {
    /* RO 是模組層級的旗標，只在 renderCard 進入的那一刻正確。這張卡片會在
       使用者點選項時自己重畫，那時候旗標可能已經被別張卡片改掉了，所以
       這裡從 ctx 自己拿一份（11.27 的同一類問題：抄狀態要看來源對不對）。 */
    var ro = !!ctx.readOnly;
    var st = genState(tab);
    var g1 = genFind(tab.g1 || [], st.g1);
    var g2 = genFind(tab.g2 || [], st.g2);
    if (st.g1 && !g1) st.g1 = null;
    if (st.g2 && !g2) st.g2 = null;

    function redraw() {
      body.innerHTML = '';
      renderCodegen(tab, body, ctx);
    }

    /* ---- 填寫 ---- */
    var fill = genZone(tab, 'fill');
    fill.appendChild(genChipRow(tab, 'g1', ctx, ro, function () {
      genNewCode(tab, genState(tab));
      redraw();
    }));
    fill.appendChild(genChipRow(tab, 'g2', ctx, ro, function () {
      var s = genState(tab);
      // 換了方式就重抽：長短版的規則不同，沿用舊的會長度不對
      s.src = '';
      genNewCode(tab, s);
      redraw();
    }));

    var needSrc = !!(g2 && !g2.noSrc);
    if (needSrc) {
      var f = document.createElement('div');
      f.className = 'gen-field';

      var fl = document.createElement('span');
      fl.className = 'gen-field-label';
      f.appendChild(fl);
      // 標籤本身是樣板，顯示時把【方式】換成選到的那個
      makeEditable(fl,
        function () { return DB.genSrcLabel(tab.labels.src, g2.name); },
        function (v) {
          tab.labels.src = (v || '').trim() || labelDefault(tab, 'src');
          DB.touch(true);
        },
        { placeholder: labelDefault(tab, 'src') });

      var inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'gen-input';
      inp.value = st.src;
      // 淡字每次都從程式拿，不從資料檔（見 data.js 的 GEN_LABEL_KEYS）
      inp.placeholder = DB.genLabelDefault('srcHint');
      inp.addEventListener('input', function () {
        st.src = inp.value;
        genPaintResult(tab, body);
      });
      // 在這裡打字不要觸發常用語的複製鍵
      inp.addEventListener('keydown', function (e) { e.stopPropagation(); });
      f.appendChild(inp);
      fill.appendChild(f);
    }
    body.appendChild(fill);

    /* ---- 產出 ---- */
    var out = genZone(tab, 'out');

    var res = document.createElement('div');
    res.className = 'gen-result';
    var rl = document.createElement('span');
    rl.className = 'gen-field-label';
    res.appendChild(rl);
    makeEditable(rl,
      function () { return tab.labels.result; },
      function (v) {
        tab.labels.result = (v || '').trim() || labelDefault(tab, 'result');
        DB.touch(true);
      },
      { placeholder: labelDefault(tab, 'result') });

    var val = document.createElement('b');
    val.className = 'gen-value';
    res.appendChild(val);

    /* 換一個是填寫側的動作（只動記憶體裡的暫存值），小視窗也給，
       所以要標 pip-ok——小視窗的樣式是預設拒絕（4.12） */
    res.appendChild(svgIconBtn(AGAIN_SVG, '換一個', function () {
      genNewCode(tab, st);
      genPaintResult(tab, body);
    }, 'gen-again pip-ok'));
    var copyBtn = document.createElement('button');
    copyBtn.className = 'gen-copy pip-ok';
    copyBtn.textContent = '複製';
    copyBtn.addEventListener('click', function (e) {
      if (copyBtn.disabled) return;
      Clip.copy(val.textContent, copyBtn, tab.labels.result);
      e.stopPropagation();
    });
    res.appendChild(copyBtn);
    out.appendChild(res);

    var txt = document.createElement('div');
    txt.className = 'gen-text';
    txt.title = '點一下複製';
    txt.addEventListener('click', function () {
      if (txt.dataset.ready !== '1') return;
      Clip.copy(txt.textContent, txt);
    });
    out.appendChild(txt);

    // 文案是點一下就複製的，要講出來——沒有按鈕的東西不會自己說明自己
    var tip = document.createElement('div');
    tip.className = 'gen-tip';
    tip.textContent = '↑ 點一下就複製';
    out.appendChild(tip);

    body.appendChild(out);

    if (!st.code && g1 && g2) genNewCode(tab, st);
    genPaintResult(tab, body);
  }

  /**
   * 只重畫結果與文案，不動整張卡片。
   * 在輸入框的 input 事件裡重建元素會把使用者正在進行的操作吃掉（11.20）。
   */
  function genPaintResult(tab, body) {
    var st = genState(tab);
    var g1 = genFind(tab.g1 || [], st.g1);
    var g2 = genFind(tab.g2 || [], st.g2);
    var val = body.querySelector('.gen-value');
    var txt = body.querySelector('.gen-text');
    var copyBtn = body.querySelector('.gen-copy');
    if (!val || !txt) return;

    if (!g1 || !g2) {
      val.textContent = '';
      val.classList.add('gen-value-empty');
      txt.textContent = (tab.g1 || []).length && (tab.g2 || []).length
        ? '上面兩組各選一個就會出現內容'
        : '還沒有選項，點「管理」建立';
      txt.classList.add('gen-text-empty');
      txt.dataset.ready = '0';
      if (copyBtn) copyBtn.disabled = true;
      return;
    }

    var code = st.code;
    var full, ready;
    if (g2.noSrc) {
      full = code;
      ready = true;
    } else {
      var last8 = DB.genLast8(st.src);
      // 尾段全是英文字母時結果裡一個數字都沒有，把隨機碼最後一碼換成數字
      if (g2.needDigit && DB.genAllLetters(last8)) code = DB.genApplyDigit(code);
      ready = last8.length === 8;
      full = ready ? (code + last8) : code + '‧‧‧‧‧‧‧‧';
    }

    val.textContent = full;
    val.classList.toggle('gen-value-empty', !ready);
    if (copyBtn) copyBtn.disabled = !ready;

    var text = DB.genBuildText(g1.tpl, g2.name, code, !!g2.noSrc);
    if (text.trim()) {
      txt.textContent = text;
      txt.classList.remove('gen-text-empty');
      txt.dataset.ready = '1';
    } else {
      txt.textContent = '這個' + tab.labels.g1 + '還沒有文案，點「管理」填一段';
      txt.classList.add('gen-text-empty');
      txt.dataset.ready = '0';
    }
  }

  /* ============================================================
     表單卡（form）
     ------------------------------------------------------------
     版面跟編碼卡同一套：兩個虛線框，填寫在上、產出在下。
     輸入的值一樣只放在記憶體（formSel），不寫進資料檔。

     哪些欄位是必填的，由使用者自己的模板決定：模板裡有用到哪個記號，
     那一欄就必填。這樣程式不必知道任何一個欄位的實際用途。
     ============================================================ */

  var formSel = {};

  function formState(tab) {
    if (!formSel[tab.id]) {
      // 兩個模式的清單是分開的，所以選到的那一個也各記一份
      formSel[tab.id] = { two: true, catTwo: null, catOne: null, note: '',
                          src: '', a: '', b: '', one: '', amount: '' };
    }
    return formSel[tab.id];
  }

  function formInput(tab, st, key, label, onChange) {
    var f = document.createElement('div');
    f.className = 'gen-field';
    var l = document.createElement('span');
    l.className = 'gen-field-label';
    f.appendChild(l);
    makeEditable(l,
      function () { return tab.labels[label]; },
      function (v) {
        tab.labels[label] = (v || '').trim() || labelDefault(tab, label);
        DB.touch(true);
      },
      { placeholder: labelDefault(tab, label) });

    var inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'gen-input';
    inp.dataset.key = key;
    inp.value = st[key];
    inp.addEventListener('input', function () { st[key] = inp.value; onChange(); });
    inp.addEventListener('keydown', function (e) { e.stopPropagation(); });
    f.appendChild(inp);
    return f;
  }

  function renderForm(tab, body, ctx) {
    var ro = !!ctx.readOnly;
    var st = formState(tab);
    if (st.catTwo && !(tab.cats || []).some(function (c) { return c.id === st.catTwo; })) {
      st.catTwo = null;
    }
    if (st.catOne && !(tab.catsOne || []).some(function (c) { return c.id === st.catOne; })) {
      st.catOne = null;
    }

    function redraw() {
      body.innerHTML = '';
      renderForm(tab, body, ctx);
    }
    function paint() { formPaint(tab, body); }

    /* ---- 填寫 ---- */
    // 這一格標籤管的是整個填寫區。原本模式那一組另外還有一個組名，
    // 兩格疊在一起重複了，留上面這一格就好
    var fill = genZone(tab, 'fill');

    var mrow = document.createElement('div');
    mrow.className = 'gen-chips';
    [['mode1', true], ['mode2', false]].forEach(function (m) {
      var b = document.createElement('button');
      b.className = 'gen-chip' + (st.two === m[1] ? ' on' : '');
      b.textContent = tab.labels[m[0]];
      b.addEventListener('click', function () {
        if (st.two === m[1]) return;
        st.two = m[1];
        redraw();
      });
      mrow.appendChild(b);
    });
    if (!ro) {
      /* 名稱不能點著改：這兩顆按鈕按下去是切換模式，同一塊區域再承載
         「改名」就是 11.1 那個坑。改名收進彈窗。 */
      var mm = document.createElement('button');
      mm.className = 'gen-chip gen-manage';
      mm.textContent = '管理';
      mm.title = '改這兩個模式的名稱';
      mm.addEventListener('click', function () { ctx.manageModes(tab); });
      mrow.appendChild(mm);
    }
    fill.appendChild(mrow);

    fill.appendChild(formInput(tab, st, 'src', 'src', paint));
    if (st.two) {
      fill.appendChild(formInput(tab, st, 'a', 'a', paint));
      fill.appendChild(formInput(tab, st, 'b', 'b', paint));
    } else {
      fill.appendChild(formInput(tab, st, 'one', 'one', paint));
    }
    fill.appendChild(formInput(tab, st, 'amount', 'amount', paint));

    // 附註只有單向模式有：雙向那兩段的附註是固定標記
    if (!st.two) {
      var nb = document.createElement('div');
      nb.className = 'gen-block';
      var nl = document.createElement('div');
      nl.className = 'gen-label gen-label-row';

      /* 選項一多就把整排收掉。收合狀態跟著資料走。
         ▸ 是獨立的一顆按鈕，不做在標籤文字上——標籤點下去是改字，
         同一塊區域再承載第二種語意就是 11.1 那個坑。
         小視窗一律當成展開（跟卡片收合同一個道理：彈出來就是要用它）。 */
      var folded = !ro && !!tab.notesFold;
      if (!ro) {
        var tri = iconBtn(folded ? '▸' : '▾',
          folded ? '展開' : '收起來',
          function () { DB.toggleNotesFold(tab.id); }, 'gen-fold');
        nl.appendChild(tri);
      }

      var nlText = document.createElement('span');
      nl.appendChild(nlText);
      nb.appendChild(nl);
      makeEditable(nlText,
        function () { return tab.labels.notes; },
        function (v) {
          tab.labels.notes = (v || '').trim() || labelDefault(tab, 'notes');
          DB.touch(true);
        },
        { placeholder: labelDefault(tab, 'notes') });

      if (folded) {
        // 收起來時寫個數字，才知道裡面還有東西、有幾個
        var cnt = document.createElement('span');
        cnt.className = 'gen-fold-count';
        cnt.textContent = '（' + (tab.notes || []).length + '）';
        nl.appendChild(cnt);
      }

      var nrow = document.createElement('div');
      nrow.className = 'gen-chips';
      (tab.notes || []).forEach(function (n) {
        var b = document.createElement('button');
        b.className = 'gen-chip';
        b.textContent = n.name;
        // 選項只是「把字填進去」，填完照樣可以改——所以不做選中狀態
        b.addEventListener('click', function () {
          st.note = n.text || n.name;
          var el = body.querySelector('.gen-input[data-key="note"]');
          if (el) el.value = st.note;
          paint();
        });
        nrow.appendChild(b);
      });
      if (!ro) {
        var nm = document.createElement('button');
        nm.className = 'gen-chip gen-manage';
        nm.textContent = '管理';
        nm.title = '新增、改名、刪除常用的' + tab.labels.notes;
        nm.addEventListener('click', function () { ctx.manageGen(tab, 'notes'); });
        nrow.appendChild(nm);
      }
      if (!folded) nb.appendChild(nrow);

      var nf = document.createElement('div');
      nf.className = 'gen-field';
      var ni = document.createElement('input');
      ni.type = 'text';
      ni.className = 'gen-input';
      ni.dataset.key = 'note';
      ni.value = st.note;
      ni.placeholder = tab.labels.notes;
      ni.addEventListener('input', function () { st.note = ni.value; paint(); });
      ni.addEventListener('keydown', function (e) { e.stopPropagation(); });
      nf.appendChild(ni);
      nb.appendChild(nf);
      fill.appendChild(nb);
    }

    /* 類別：兩個模式各有一份清單、各有一個標籤字，互不影響。
       單向只有一段，所以它那份的顯示字也只有一格。 */
    var catKey = st.two ? 'cats' : 'catsOne';
    var catSel = st.two ? 'catTwo' : 'catOne';
    var catList = (st.two ? tab.cats : tab.catsOne) || [];

    var cb = document.createElement('div');
    cb.className = 'gen-block';
    var cl = document.createElement('div');
    cl.className = 'gen-label';
    cb.appendChild(cl);
    makeEditable(cl,
      function () { return tab.labels[catKey]; },
      function (v) {
        tab.labels[catKey] = (v || '').trim() || labelDefault(tab, catKey);
        DB.touch(true);
      },
      { placeholder: labelDefault(tab, catKey) });

    var crow = document.createElement('div');
    crow.className = 'gen-chips';
    catList.forEach(function (c) {
      var b = document.createElement('button');
      b.className = 'gen-chip' + (st[catSel] === c.id ? ' on' : '');
      b.textContent = c.name;
      b.addEventListener('click', function () {
        st[catSel] = (st[catSel] === c.id) ? null : c.id;
        redraw();
      });
      crow.appendChild(b);
    });
    if (!ro) {
      var cm = document.createElement('button');
      cm.className = 'gen-chip gen-manage';
      cm.textContent = '管理';
      cm.title = '新增、改名、刪除' + tab.labels[catKey];
      cm.addEventListener('click', function () { ctx.manageGen(tab, catKey); });
      crow.appendChild(cm);
    }
    cb.appendChild(crow);
    fill.appendChild(cb);
    body.appendChild(fill);

    /* ---- 產出 ---- */
    var out = genZone(tab, 'out');
    var txt = document.createElement('div');
    txt.className = 'gen-text';
    txt.title = '點一下複製';
    txt.addEventListener('click', function () {
      if (txt.dataset.ready !== '1') return;
      Clip.copy(txt.textContent, txt);
    });
    out.appendChild(txt);

    var tip = document.createElement('div');
    tip.className = 'gen-tip';
    var tipText = document.createElement('span');
    tipText.textContent = '↑ 點一下就複製';
    tip.appendChild(tipText);

    {
      // 只清輸入欄：模式與選到的類別不動（使用者定的）
      var clear = document.createElement('button');
      clear.className = 'gen-chip gen-clear pip-ok';
      clear.textContent = '一鍵清空';
      clear.addEventListener('click', function () {
        st.src = ''; st.a = ''; st.b = ''; st.one = ''; st.amount = ''; st.note = '';
        redraw();
      });
      tip.appendChild(clear);
    }
    out.appendChild(tip);
    body.appendChild(out);

    formPaint(tab, body);
  }

  /** 只重畫產出，不動輸入欄（11.20：別在打字途中重建元素）。 */
  function formPaint(tab, body) {
    var st = formState(tab);
    var txt = body.querySelector('.gen-text');
    if (!txt) return;

    // 哪些欄位必填，由使用者自己的模板決定：用到哪個記號才必填
    var need = DB.formUsedTokens(tab, st.two);
    var missing = false;
    if (need.src && !st.src.trim()) missing = true;
    if (need.amount && !st.amount.trim()) missing = true;
    if (st.two) {
      if (need.objA && !st.a.trim()) missing = true;
      if (need.objB && !st.b.trim()) missing = true;
    } else {
      if (need.obj && !st.one.trim()) missing = true;
      if (need.note && !st.note.trim()) missing = true;
    }

    var catKey = st.two ? 'cats' : 'catsOne';
    var catList = (st.two ? tab.cats : tab.catsOne) || [];
    var catId = st.two ? st.catTwo : st.catOne;

    var text = catId && !missing ? DB.formBuildText(tab, {
      two: st.two, src: st.src, a: st.a, b: st.b, one: st.one,
      amount: st.amount, note: st.note, catId: catId
    }) : '';

    if (text) {
      txt.textContent = text;
      txt.classList.remove('gen-text-empty');
      txt.dataset.ready = '1';
      return;
    }

    txt.classList.add('gen-text-empty');
    txt.dataset.ready = '0';
    if (!catList.length) {
      txt.textContent = '還沒有' + tab.labels[catKey] + '，點「管理」建立';
    } else if (!String((st.two ? tab.tplTwo : tab.tplOne) || '').trim()) {
      txt.textContent = '「' + tab.labels[st.two ? 'mode1' : 'mode2']
        + '」還沒有輸出格式，從卡片的 ⋯ 選單進去設定';
    } else if (!catId) {
      txt.textContent = '選一個' + tab.labels[catKey] + '就會出現內容';
    } else {
      txt.textContent = '上面還有欄位沒填';
    }
  }

  function renderUnknown(tab, body) {
    var p = document.createElement('div');
    p.className = 'row-hint';
    p.textContent = '「' + (TYPE_LABEL[tab.type] || tab.type) + '」的編輯介面尚未實作，資料已保留。';
    body.appendChild(p);
  }

  /* ============================================================
     驗證碼卡（totp，v4.26）
     ------------------------------------------------------------
     一張卡片放好幾個帳號（像 Authenticator），外觀是使用者看過三案截圖後
     選的 B 案「兩行式」：名稱小字在上、6 位數放大在下，倒數圓環在左。

     - 一律加密，跟加密的私人卡片同一組主密碼、同一套解鎖與自動上鎖
     - 金鑰永遠不顯示、不能複製、不參與搜尋；點 6 位數複製的是驗證碼
     - 剩 5 秒內數字與圓環轉紅，提醒快換了（不顯示下一組，使用者 9/23 說不要）
     - 數字每秒更新靠一個共用的計時器，**只在畫面上有解開的驗證碼卡時才跑**
       （11.28），而且只改文字與圓環，不重畫卡片（11.20）
     ============================================================ */

  var tpHidden = {};       // 遮起來的卡片：按眼睛、或超過時間自動遮（只在記憶體；鎖上時清掉）
  /* 自動隱藏（261226a，使用者 12/26 要的）：數字露出來之後，5 分鐘沒有複製就自動遮起來。
     只是「隱藏」不是「鎖定」：點數字或按眼睛就回來，不用密碼。
     每次重新顯示、每次複製都重新計時；主視窗與小視窗共用同一個時間。 */
  var TP_HIDE_MS = 5 * 60 * 1000;
  var tpShownAt = {};      // 各卡片最後一次顯示或複製的時間（只在記憶體；鎖上時清掉）

  /** 時間到了就記成遮住。回傳這次有沒有從「看得到」變成「遮住」 */
  function tpCheckHide(tabId, now) {
    if (tpHidden[tabId]) return false;
    if (!tpShownAt[tabId]) { tpShownAt[tabId] = now; return false; }
    if (now - tpShownAt[tabId] < TP_HIDE_MS) return false;
    tpHidden[tabId] = true;
    return true;
  }

  function tpShow(tabId) {
    delete tpHidden[tabId];
    tpShownAt[tabId] = Date.now();
  }

  function tpPaintEye(btn, hid) {
    btn.innerHTML = hid ? EYE_OFF_SVG : EYE_SVG;
    btn.title = hid ? '顯示' : '隱藏';
    btn.classList.toggle('on', hid);
  }

  var tpLive = [];         // 畫面上正在跑的列：{ tabId, entry, row, codeEl, ringEl }
  /* 帳號多的時候卡片最多露出幾筆，其餘在清單裡捲動（9/27 使用者要求）。
     主畫面才限制；置頂小視窗本身就是一個可以拉大縮小的視窗，
     裡面再套一層捲動條只會多一個要對準的地方。 */
  var TP_VISIBLE = 6;
  var tpScroll = {};       // 各卡片清單捲到哪裡（重畫時接回去，不然每次存檔都跳回頂端）
  var tpQuery = {};        // 名稱搜尋框打了什麼（v4.35）。主視窗與小視窗各一份
  var TP_SEARCH_MIN = 2;   // 幾個帳號以上才出現搜尋框：只有一個時搜尋沒有意義

  /**
   * 清單的高度：剛好露出前六列（看得到的那六列），第七列從捲動開始。
   * 用量的：名稱與數字的行高跟著字型走（Windows 與沙盒不同），寫死像素會切在半列上。
   * 搜尋篩掉一些之後要重量一次，不夠六列就不限高度。
   */
  function tpFitList(list) {
    var rows = Array.prototype.filter.call(list.querySelectorAll('.tp-row'),
      function (r) { return !r.hidden; });
    if (rows.length <= TP_VISIBLE) { list.style.maxHeight = 'none'; return; }
    var last = rows[TP_VISIBLE - 1];
    if (!last.offsetHeight) { list.style.maxHeight = ''; return; }   // 還沒掛上畫面：用樣式表的備用值
    // 第六列的下緣（含分隔線）剛好是容器底
    list.style.maxHeight = (last.offsetTop - rows[0].offsetTop + last.offsetHeight) + 'px';
  }
  var tpTimer = null;
  var tpCache = {};        // 'entryId:counter' → 驗證碼，同一個 30 秒內不重算
  var TP_SOON = 5;         // 剩幾秒算「快過期」
  var TP_RING_C = 2 * Math.PI * 8;

  function tpRingSvg() {
    return '<svg class="tp-ring" viewBox="0 0 22 22" aria-hidden="true">' +
      '<circle class="bg" cx="11" cy="11" r="8"/>' +
      '<circle class="fg" cx="11" cy="11" r="8" stroke-dasharray="0 ' + TP_RING_C.toFixed(1) + '"/></svg>';
  }

  function tpFmt(code) {
    if (!code) return '';
    var h = Math.ceil(code.length / 2);
    return code.slice(0, h) + ' ' + code.slice(h);
  }

  function tpGet(entry, counter) {
    var k = entry.id + ':' + counter;
    if (tpCache[k]) return Promise.resolve(tpCache[k]);
    return DB.totpCode(entry.secret, counter, entry.digits, entry.algo).then(function (c) {
      tpCache[k] = c;
      return c;
    });
  }

  /** 更新一列：數字、圓環、快過期的紅色。不重建元素。 */
  function tpPaint(live, now) {
    var e = live.entry;
    var period = e.period || 30;
    var counter = DB.totpCounter(now, period);
    var left = period - Math.floor(now / 1000) % period;
    var soon = left <= TP_SOON;
    var hidden = !!tpHidden[live.tabId];

    var fg = live.ringEl && live.ringEl.querySelector('.fg');
    if (fg) fg.setAttribute('stroke-dasharray', (TP_RING_C * left / period).toFixed(1) + ' ' + TP_RING_C.toFixed(1));
    if (live.ringEl) live.ringEl.classList.toggle('warn', soon);
    live.row.title = '還有 ' + left + ' 秒換下一組';

    if (hidden) {
      live.codeEl.textContent = '••• •••';
      live.codeEl.classList.remove('warn');
      return;
    }
    /* 這一組已經算過就當場填上（261003a）：以前一律等 Promise，重建卡片的當下數字是空的、
       每一列比較矮，小視窗接回捲動位置時會被壓到上面去 */
    var cached = tpCache[e.id + ':' + counter];
    if (cached) {
      live.code = cached;
      live.codeEl.textContent = tpFmt(cached);
      live.codeEl.classList.toggle('warn', soon);
      return;
    }
    // 還沒算好：先放佔位字，列高不變
    if (!live.codeEl.textContent) live.codeEl.textContent = '··· ···';
    tpGet(e, counter).then(function (c) {
      live.code = c;
      live.codeEl.textContent = tpFmt(c);
      live.codeEl.classList.toggle('warn', soon);
    });
  }

  /* 計時器放在哪個視窗（261002b）：
     原本一律用主視窗的 setInterval。主視窗被別的程式整個蓋住時，Chrome 把它當背景分頁，
     計時器被壓到大約一分鐘一次——小視窗裡的驗證碼就跟著卡住（使用者回報的問題）。
     小視窗一直顯示在畫面上不會被壓，所以「小視窗裡有驗證碼」時，計時器改由小視窗來跑；
     一樣只有一個計時器，主視窗與小視窗的列都由它一起更新。 */
  var tpTimerWin = null;
  var tpRehostQueued = false;

  function tpLiveOnly() {
    // 已經不在畫面上的（重畫掉、小視窗關了、卡片鎖了）一律丟掉
    tpLive = tpLive.filter(function (l) { return l.row.isConnected && Vault.isCardUnlocked(l.tabId); });
    return tpLive.length > 0;
  }

  /** 有列在小視窗（別的 window）裡就用那個視窗，否則用主視窗。
      v4.43 起可以同時開好幾個小視窗：有置頂的優先（它一直在畫面上、不會被壓慢），
      不置頂的可能被其他視窗蓋住 */
  function tpHostWin() {
    var pipW = null;
    try { pipW = window.documentPictureInPicture && window.documentPictureInPicture.window; } catch (e) { pipW = null; }
    var other = null;
    for (var i = 0; i < tpLive.length; i++) {
      var v = tpLive[i].row.ownerDocument && tpLive[i].row.ownerDocument.defaultView;
      if (!v || v === window || v.closed) continue;
      if (v === pipW) return v;
      if (!other) other = v;
    }
    return other || window;
  }

  function tpStopTimer() {
    if (tpTimer) {
      try { (tpTimerWin || window).clearInterval(tpTimer); } catch (e) { /* 視窗已關，計時器跟著沒了 */ }
    }
    tpTimer = null;
    tpTimerWin = null;
  }

  /** 視窗被點到、或從看不到變成看得到：馬上重算一次，不等下一秒 */
  function tpKick() {
    if (tpLiveOnly()) tpTick();
  }

  function tpWireKick(w) {
    if (w.__snTpKick) return;
    w.__snTpKick = true;
    w.addEventListener('focus', tpKick);
    w.document.addEventListener('visibilitychange', function () {
      if (!w.document.hidden) tpKick();
    });
  }

  function tpRehost() {
    if (!tpLiveOnly()) { tpStopTimer(); return; }
    var host = tpHostWin();
    if (tpTimer && tpTimerWin === host && !host.closed) return;
    tpStopTimer();
    tpTimer = host.setInterval(tpTick, 1000);
    tpTimerWin = host;
    tpWireKick(host);
  }

  function tpTick() {
    if (!tpLiveOnly()) { tpStopTimer(); return; }
    // 小視窗開了或關了：換到該用的視窗上跑
    if (tpHostWin() !== tpTimerWin) tpRehost();
    var now = Date.now();
    var justHid = {};
    tpLive.forEach(function (l) { if (tpCheckHide(l.tabId, now)) justHid[l.tabId] = true; });
    tpLive.forEach(function (l) {
      tpPaint(l, now);
      /* 剛自動遮住：眼睛圖示與底下提示就地改，不整頁重畫——
         使用者可能正在別張卡片打字，重畫會打斷（11.20） */
      if (!justHid[l.tabId]) return;
      var card = l.row.closest('.card');
      var eye = card && card.querySelector('.tp-eye');
      if (eye) tpPaintEye(eye, true);
      if (l.syncTip) l.syncTip();
    });
  }

  /* 畫完這一輪才決定放哪個視窗：列是先建好、整塊接到小視窗之後才知道屬於誰。
     用 microtask 而不是 setTimeout：主視窗被壓的時候 setTimeout 也會被拖慢 */
  function tpEnsureTimer() {
    if (tpRehostQueued) return;
    tpRehostQueued = true;
    Promise.resolve().then(function () {
      tpRehostQueued = false;
      tpRehost();
    });
  }

  function renderTotp(tab, body, ctx) {
    if (!Vault.available()) {
      var warn = document.createElement('div');
      warn.className = 'row-hint';
      warn.innerHTML = '這個環境不支援加密，這張卡片無法使用。<br>' +
        '請改用較新的瀏覽器，或用 https 開頭的網址開啟。';
      body.appendChild(warn);
      return;
    }
    if (!Vault.isCardUnlocked(tab.id)) {
      renderLocked(tab, body, ctx);
      delete tpHidden[tab.id];   // 解鎖之後從「看得到」開始
      delete tpShownAt[tab.id];  // 5 分鐘也從解鎖之後重新算
      return;
    }

    var entries = ctx.privateEntries(tab);
    if (!entries) {
      var loading = document.createElement('div');
      loading.className = 'row-hint';
      loading.textContent = '讀取中…';
      body.appendChild(loading);
      Vault.decryptFor(tab.id, tab.enc).then(function (list) {
        // 解出來的東西照樣過白名單：資料檔可能被動過
        var clean = (list || []).map(DB.totpNormalizeEntry).filter(Boolean);
        Vault.setPlain(tab.id, clean);
        DB.refresh();     // 只重畫：解密不是修改（v4.30）
      }, function () {
        Vault.setPlain(tab.id, []);
        Clip.toast('這張卡片的內容解不開', true);
        DB.refresh();
      });
      return;
    }

    // 時鐘偏差：有辦法量到（登入雲端、而且讀得到伺服器時間）才提醒
    var skew = ctx.clockSkew ? ctx.clockSkew() : null;
    if (skew !== null && Math.abs(skew) > 10000) {
      var cw = document.createElement('div');
      cw.className = 'tp-clock';
      cw.textContent = '這台電腦的時鐘' + (skew > 0 ? '慢' : '快') + '了 ' +
        Math.round(Math.abs(skew) / 1000) + ' 秒，驗證碼可能對不上。請校正系統時間';
      body.appendChild(cw);
    }

    if (!entries.length) {
      var hint = document.createElement('div');
      hint.className = 'row-hint';
      hint.textContent = '還沒有帳號';
      body.appendChild(hint);
    }

    /* 所有帳號列包在一個清單容器裡，超過 TP_VISIBLE 筆就在容器裡捲動。
       高度用量的：名稱與數字的行高跟著字型走（Windows 與沙盒不同），
       寫死像素會切在半列上。量不到（卡片還沒掛上畫面）時用樣式表的備用值。 */
    /* 名稱搜尋（v4.35，使用者 10/01 要的；小視窗裡也要能打字）。
       只篩這張卡片的帳號列，打字時不重畫（11.20），只切換每一列的 hidden。
       打了什麼記在記憶體，主視窗與小視窗各一份——兩邊各篩各的。
       繁簡互通：比對交給 ctx.textMatch（跟頂部搜尋同一套折疊）。 */
    var qKey = tab.id + (RO ? ':pip' : '');
    var search = null;
    if (entries.length >= TP_SEARCH_MIN) {
      search = document.createElement('input');
      search.type = 'search';
      search.className = 'tp-search';
      search.dataset.keep = 'tpsearch:' + tab.id;   // 小視窗重畫時找得回來、把游標放回去（11.68）
      search.placeholder = '搜尋名稱（Enter 複製第一個）';
      search.autocomplete = 'off';
      search.spellcheck = false;
      search.value = tpQuery[qKey] || '';
      body.appendChild(search);
    }

    var list = document.createElement('div');
    list.className = 'tp-list';
    var scrollable = !RO && entries.length > TP_VISIBLE;
    if (scrollable) {
      list.classList.add('tp-scroll');
      list.addEventListener('scroll', function () { tpScroll[tab.id] = list.scrollTop; });
      requestAnimationFrame(function () {
        tpFitList(list);
        if (tpScroll[tab.id]) list.scrollTop = tpScroll[tab.id];
      });
    } else {
      delete tpScroll[tab.id];
    }
    body.appendChild(list);

    entries.forEach(function (entry) {
      var row = document.createElement('div');
      row.className = 'tp-row';
      row.dataset.name = entry.name || '';

      var grip;
      if (!RO) {
        grip = listGrip(row);
        ctx.attachItemDrag(row, tab, entry.id, 'tp', function (from, to) {
          ctx.movePrivate(tab, from, to);
        });
      } else {
        grip = document.createElement('span');   // 格子留著（11.24）
        grip.className = 'li-grip';
      }
      row.appendChild(grip);

      var ringWrap = document.createElement('span');
      ringWrap.className = 'tp-ring-wrap';
      ringWrap.innerHTML = tpRingSvg();
      row.appendChild(ringWrap);

      var name = document.createElement('span');
      name.className = 'tp-name';
      setText(name, entry.name, '未命名');
      name.title = entry.name || '';
      row.appendChild(name);

      var line = document.createElement('span');
      line.className = 'tp-line';
      var code = document.createElement('span');
      code.className = 'tp-code';
      code.title = '點一下複製';
      line.appendChild(code);
      row.appendChild(line);

      var acts = document.createElement('span');
      acts.className = 'tp-acts';
      if (!RO) {
        acts.appendChild(iconBtn('✎', '改名稱', function () { ctx.editTotp(tab, entry); }));
        acts.appendChild(iconBtn('✕', '刪除這個帳號', function () {
          ctx.confirmDeletePrivate(tab, '刪除帳號',
            '將刪除「' + DB.escapeHtml(entry.name || '未命名') + '」這個帳號的驗證碼。' +
            '<br>手機上的 Authenticator 不受影響，但這裡的金鑰會一起消失。', function () {
              // 確認框開著時雲端可能換過整份資料：換成現在那一張再刪（261003a）
              var t = ctx.livePrivate ? ctx.livePrivate(tab) : tab;
              if (!t) return;
              var list = (ctx.privateEntries(t) || []).filter(function (x) { return x.id !== entry.id; });
              ctx.setPrivateEntries(t, list);
              ctx.savePrivate(t);
            });
        }, 'danger-btn'));
      }
      row.appendChild(acts);

      var live = { tabId: tab.id, entry: entry, row: row, codeEl: code,
                   ringEl: ringWrap.querySelector('.tp-ring'),
                   syncTip: function () { applyFilter(); } };
      code.addEventListener('click', function (e) {
        e.stopPropagation();
        // 遮起來的時候，點數字是「再露出來」，不是複製（跟按眼睛一樣）
        if (tpHidden[tab.id]) {
          tpShow(tab.id);
          DB.refresh();     // 露出數字只是重畫，不是修改
          return;
        }
        tpShownAt[tab.id] = Date.now();   // 還在用：自動隱藏重新計時
        if (live.code) Clip.copy(live.code, code, entry.name || '驗證碼');
      });

      list.appendChild(row);
      tpLive.push(live);
      tpPaint(live, Date.now());
    });

    var tip = null;
    if (entries.length) {
      tip = document.createElement('div');
      tip.className = 'tp-hint';
      body.appendChild(tip);
      tpEnsureTimer();
    }

    function hintText(shown) {
      var base = tpHidden[tab.id] ? '點數字就會重新顯示' : '點數字就複製';
      if (shown !== null) {
        return shown ? base + ' · 符合 ' + shown + ' 個' : '沒有符合的名稱';
      }
      return base + (scrollable ? ' · 共 ' + entries.length + ' 個，往下捲看其他' : '');
    }

    /** 依搜尋字顯示／藏起帳號列。回傳符合幾個；沒在搜尋時回 null */
    function applyFilter() {
      var q = search ? search.value.trim() : '';
      tpQuery[qKey] = q;
      var shown = null;
      if (q) {
        shown = 0;
        list.querySelectorAll('.tp-row').forEach(function (r) {
          var ok = ctx.textMatch ? ctx.textMatch(r.dataset.name || '', q)
                                 : String(r.dataset.name || '').toLowerCase().indexOf(q.toLowerCase()) >= 0;
          r.hidden = !ok;
          if (ok) shown++;
        });
      } else {
        list.querySelectorAll('.tp-row').forEach(function (r) { r.hidden = false; });
      }
      if (tip) tip.textContent = hintText(shown);
      if (scrollable) tpFitList(list);
      return shown;
    }

    if (search) {
      search.addEventListener('input', function () { applyFilter(); });
      search.addEventListener('keydown', function (e) {
        // 按鍵不能漏到外面去觸發常用語的複製鍵
        e.stopPropagation();
        if (e.key === 'Escape' && search.value) {
          e.preventDefault();
          search.value = '';
          applyFilter();
        }
        // Enter：複製第一個符合的（小視窗裡打幾個字就能拿到驗證碼）
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          var first = Array.prototype.filter.call(list.querySelectorAll('.tp-row'),
            function (r) { return !r.hidden; })[0];
          var code = first && first.querySelector('.tp-code');
          if (code) code.click();
        }
      });
    }
    applyFilter();

    var add = document.createElement('button');
    add.className = 'row-add';
    add.textContent = '＋ 新增帳號';
    add.addEventListener('click', function () { ctx.editTotp(tab, null); });
    body.appendChild(add);
  }

  var RENDERERS = {
    note: renderNote,
    quickphrase: renderQuickPhrase,
    todo: renderTodo,
    codegen: renderCodegen,
    form: renderForm,
    private: renderPrivate,
    totp: renderTotp
  };

  window.Tabs = {
    openTab: openTab,
    renderCard: renderCard,
    TYPE_LABEL: TYPE_LABEL,
    makeEditable: makeEditable,
    iconBtn: iconBtn,
    // 置頂小視窗失去焦點時用：把展開的私人項目收回去（不解除卡片的鎖定狀態）
    collapsePrivate: forgetOpen,
    lazyCellsFromClipboard: lazyCellsFromClipboard,
    fitNoteEditor: fitNoteEditor,
    // ⋯ 選單拖完順序後重排用（v4.43）
    sortMenuItems: sortMenuItems
  };
})();
