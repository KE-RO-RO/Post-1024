/* 便籤登入助手的視窗：設定位置、登入、登出都在這裡跑。
   帳號密碼與驗證碼要用的時候才跟便籤工具要，填完就丟，不存。
   任何一步失敗就停下來，不自動重試（避免帳號被鎖）。 */
'use strict';

const $ = function (id) { return document.getElementById(id); };
const sleep = function (ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); };

const FIELDS = [
  ['user', 'input', '帳號欄', ''],
  ['pass', 'input', '密碼欄', '只設登出時也建議點選，用來確認真的登出了'],
  ['cap', 'input', '圖文驗證輸入欄', '沒有圖文驗證就不用設'],
  ['img', 'image', '圖文驗證的圖片', '沒有就不用設'],
  ['fresh', 'button', '換一張圖片的按鈕', '沒設時改點圖片本身'],
  ['otp', 'input', '兩步驟驗證碼欄', '在下一頁才出現的，先自己登入到那一頁再點選'],
  ['login', 'button', '登入鈕', ''],
  ['otpBtn', 'button', '下一頁的送出鈕', '驗證碼在下一頁才需要'],
  ['menu', 'button', '登出前要先點的選單', '登出鈕藏在選單裡才需要'],
  ['logout', 'button', '登出鈕', '登入之後才看得到'],
  ['sure', 'button', '「確定登出」鈕', '網頁裡會再問一次才需要']
];

let port = null, item = null, mode = '', pageWindow = 0;
let tabId = 0, closed = false, over = false;    // over：這一件已經有結果
let stopBatch = null;                           // 整批登入時，便籤那邊按了「停止」要叫的
const aborts = new Set();                       // 正在等人輸入的圖文驗證，斷線時要一起結束
const waiting = {};
let seq = 0;

/* ---------- 跟便籤工具溝通 ---------- */

function ask(what, who) {
  return new Promise(function (ok, no) {
    if (closed) { no(new Error('便籤工具已經斷線')); return; }
    const id = ++seq;
    waiting[id] = { ok: ok, no: no };
    port.postMessage({ type: 'ask', id: id, what: what, item: who });
  });
}

/** 告訴背景程式這個視窗能不能被下一個指令換掉：有結果了、或位置都存好了才可以 */
function idle(on) {
  over = on;
  if (!closed) port.postMessage({ type: 'idle', on: on });
}

function status(text, cls) {
  $('status').textContent = text;
  $('status').className = cls || '';
}

function button(text, fn, cls) {
  const b = document.createElement('button');
  b.textContent = text;
  if (cls) b.className = cls;
  b.addEventListener('click', fn);
  return b;
}

function foot() {
  $('foot').textContent = '';
  Array.from(arguments).forEach(function (b) { $('foot').appendChild(b); });
}

/* ---------- 操作網頁 ----------
   c 是「正在處理哪一個網站」：{ item, tabId, look }。整批登入時好幾個同時進行，各有各的，不能共用。
   look：按登入前，帳號、密碼那兩格的樣子，用來分辨換頁了沒。空的一律當成還沒換 */

/** 一次只做一個網站時用的那一個 */
const S = {
  look: '', get item() { return item; }, get tabId() { return tabId; }, set tabId(v) { tabId = v; },
  step: step, say: function (x) { status(x); }, note: function (x) { if (stepEl) stepEl.dataset.why = x; },
  ask: function (what) { return ask(what); },
  cap: function () { return captcha(S, $('main'), { id: 'capIn', skip: item.of > 1 }); }
};

/** 在分頁的每個頁框試一次，回傳第一個有結果的。換頁中、沒有權限、被對話框卡住都回 null。 */
async function exec(c, func, args, main) {
  try {
    const job = chrome.scripting.executeScript({
      target: { tabId: c.tabId, allFrames: true }, func: func, args: args, world: main ? 'MAIN' : 'ISOLATED'
    });
    const out = await Promise.race([job, sleep(4000)]);
    const hit = (out || []).find(function (x) { return x && x.result; });
    return hit ? hit.result : null;
  } catch (e) { return null; }
}

async function until(fn, ms) {
  const end = Date.now() + ms;
  for (;;) {
    if (closed) throw new Error('便籤工具已經斷線');
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(150);
  }
}

/** 跟 until 一樣，但時間到了網頁還在載入的話，最多等到 60 秒。慢的網站才不會剛好差一點就算失敗 */
async function patient(c, fn, ms) {
  const from = Date.now();
  let v = await until(fn, ms);
  while (!v && Date.now() - from < 60000 && !await loaded(c)) v = await until(fn, 1000);
  return v;
}

/** 動作的參數。驗證碼欄多帶登入頁那兩格的樣子，用來分辨換頁了沒 */
const argsOf = function (c, op, k, val) {
  const f = c.item.f, a = [op, f[k], val];
  if (k === 'otp') a.push({ f: [f.user, f.pass, f.cap].filter(Boolean), look: c.look });
  return a;
};
const see = function (c, k) { return c.item.f[k] ? exec(c, pageAct, argsOf(c, 'see', k, '')) : Promise.resolve(null); };

async function fill(c, k, val, label) {
  const r = await until(function () { return exec(c, pageAct, argsOf(c, 'fill', k, val)); }, 5000);
  if (!r) throw new Error('找不到' + label + '，位置可能變了');
  if (!r.ok) throw new Error(label + '填進去的內容不完整（網站可能限制長度）');
}

async function click(c, k, label, confirmIt) {
  const ready = await until(async function () { const x = await see(c, k); return x && !x.off; }, 5000);
  if (!ready) throw new Error('找不到' + label + '，或按鈕還不能按');
  /* 只按一次。沒有回報（網頁馬上換頁、或跳出對話框卡住）也不能再按，不然會重複送出；
     有沒有成功交給後面的步驟看畫面判斷 */
  const r = await exec(c, pageAct, ['click', c.item.f[k], confirmIt ? 'confirm' : ''], !!confirmIt);
  if (r && r.changed) throw new Error(label + '的文字跟設定時不同，為了避免按錯先停下來');
}

async function loaded(c) {
  try { return (await chrome.tabs.get(c.tabId)).status === 'complete'; } catch (e) { throw new Error('網站的分頁被關掉了'); }
}

/** 開網頁花了 3 秒以上時，寫出慢在哪裡。只顯示在這個視窗，不傳出去 */
async function slowWhy(c, ms) {
  const t = ms >= 3000 ? await exec(c, pageTime, []) : null;
  const sec = function (x) { return (x / 1000).toFixed(1) + ' 秒'; };
  const rest = t ? ms - t.wait - t.load : 0;          // 載完了，欄位還要等網站自己的程式才出現
  return t ? '主機回應 ' + sec(t.wait) + '、載入內容 ' + sec(t.load) +
    (rest >= 2000 ? '、載完後等欄位出現 ' + sec(rest) : '') +
    (t.host && t.ms >= 1000 ? '，最慢的是 ' + t.host + '（' + sec(t.ms) + '）' : '') : '';
}
/** 權限的格式不含連接埠，同一台主機只留一個 */
function patterns(list) {
  return Array.from(new Set(list.map(function (o) {
    const u = new URL(o);
    return u.protocol + '//' + u.hostname + '/*';
  })));
}

function origins(x) {
  x = x || item;
  return patterns([x.url].concat(Object.keys(x.f).map(function (k) { return x.f[k].o; })));
}

/** 權限一定要由使用者按一下才能要。已經允許過就直接往下。
    整批時 item.all 帶著後面每一筆的網站，一次問完；不允許就整批不做。回傳 false 表示不往下做 */
async function allow() {
  const all = !!item.all, lack = [];
  for (const o of all ? patterns(item.all) : origins()) {
    if (!await chrome.permissions.contains({ origins: [o] })) lack.push(o);
  }
  if (!lack.length) return true;
  const names = lack.map(function (o) { return o.slice(0, -2); }).join('\n');
  status(all ? '這次有 ' + lack.length + ' 個網站還沒允許，允許一次就會記住：\n' + names
    : '第一次在這台電腦使用，要先允許登入助手操作這個網站：\n' + names);
  if (all) { port.postMessage({ type: 'allow', on: true }); raise(true); }
  const yes = await new Promise(function (done) {
    foot(button(all ? '全部允許' : '允許這個網站', function () {
      chrome.permissions.request({ origins: lack }).then(function (y) {
        if (y || all) done(y); else status('沒有允許，登入助手就不能操作這個網站', 'bad');
      }, function (e) { status('瀏覽器沒有接受：' + e.message, 'bad'); });
    }, 'main'), button('關閉', function () { window.close(); }));
  });
  if (closed) return false;
  foot();
  if (yes) { if (all) port.postMessage({ type: 'allow', on: false }); return true; }
  status('沒有允許，所以沒有開始做。要做的話，回便籤工具再按一次', 'bad');
  port.postMessage({ type: 'done', mode: mode, ok: false, none: true, text: '沒有允許登入助手操作這些網站' });
  idle(true);
  endFoot(false);
  return false;
}

/** 把助手視窗叫到最上層。開網站分頁時瀏覽器會把那個視窗叫到前面，助手就被蓋住了。
    系統有時不讓視窗自己搶到前面，那就縮小再還原一次；畫面會閃一下，所以只在要人操作時（must）才這樣做 */
async function raise(must) {
  try {
    const id = (await chrome.windows.getCurrent()).id;
    await chrome.windows.update(id, { focused: true });
    if (!must) return;
    for (let i = 0; i < 6; i++) { await sleep(100); if (document.hasFocus()) return; }
    await chrome.windows.update(id, { state: 'minimized' });
    await chrome.windows.update(id, { state: 'normal', focused: true });
  } catch (e) { /* 視窗剛好關了 */ }
}

/** 記下「哪一筆在哪個分頁」，登出時用。同時開好幾個時要排隊寫，不然會互相蓋掉 */
let saving = Promise.resolve();
function remember(id, tab) {
  saving = saving.then(async function () {
    const map = (await chrome.storage.session.get('tabs')).tabs || {};
    map[id] = tab;
    await chrome.storage.session.set({ tabs: map });
  }).catch(function () { /* 記不下來，登出時會改用網址找 */ });
  return saving;
}

/** 整批時開在背景，不搶畫面，輸入圖文驗證才不會被打斷 */
async function openTab(c, url) {
  const opt = { url: url, active: !c.batch };
  try { await chrome.windows.get(pageWindow); opt.windowId = pageWindow; } catch (e) { /* 原本的視窗關了 */ }
  c.tabId = (await chrome.tabs.create(opt)).id;
  await remember(c.item.id, c.tabId);
  if (!c.batch) raise();
}

/** 這一筆之前開過、而且還停在同一個網站的分頁 */
async function reuseTab(c) {
  const item = c.item;
  const map = (await chrome.storage.session.get('tabs')).tabs || {};
  const ok = origins(item).map(function (x) { return x.slice(0, -2); });
  const same = function (t) {
    if (!t || !t.url) return false;
    const u = new URL(t.url);
    return ok.indexOf(u.protocol + '//' + u.hostname) >= 0;
  };
  let t = null;
  try { t = map[item.id] ? await chrome.tabs.get(map[item.id]) : null; } catch (e) { t = null; }
  if (!same(t)) {
    // 別筆開的分頁不能拿來用：好幾個網站在同一台主機上時，會登出到別的網站
    const others = Object.keys(map).filter(function (id) { return id !== item.id; }).map(function (id) { return map[id]; });
    const found = (await chrome.tabs.query({ url: origins(item) })).filter(function (x) { return same(x) && others.indexOf(x.id) < 0; });
    t = found.length === 1 ? found[0] : null;         // 開了好幾個時不猜是哪一個
  }
  if (!t) return false;
  c.tabId = t.id;
  if (!c.batch) await chrome.tabs.update(c.tabId, { active: true });
  if (t.discarded) await chrome.tabs.reload(c.tabId);
  return true;
}

/** 整批時網站開在背景。載完 5 秒還找不到要的東西，就切到前面一次：
    有的網頁在背景不會顯示完整，放很久的分頁也可能被瀏覽器暫停。只換分頁，不搶助手視窗 */
async function front(c, from) {
  if (!c.batch || c.fronted || Date.now() - from < 5000 || !await loaded(c)) return;
  c.fronted = true;
  await chrome.tabs.update(c.tabId, { active: true }).catch(function () { /* 分頁剛好關了 */ });
}

/* ---------- 進度 ---------- */

let stepEl = null;
function step(text) {
  stepDone();
  stepEl = document.createElement('div');
  stepEl.className = 'step now';
  stepEl.textContent = '… ' + text;
  stepEl.dataset.t = text;
  stepEl.dataset.at = Date.now();
  $('main').appendChild(stepEl);
}
function stepDone(bad) {
  if (!stepEl) return;
  stepEl.className = 'step ' + (bad ? 'bad' : 'ok');
  // 寫出每一步花多久，慢的時候看得出是哪一步
  const sec = (Date.now() - stepEl.dataset.at) / 1000;
  stepEl.textContent = (bad ? '✕ ' : '✓ ') + stepEl.dataset.t + (sec >= 1 ? '（' + sec.toFixed(1) + ' 秒）' : '') + (stepEl.dataset.why ? '\n' + stepEl.dataset.why : '');
  stepEl = null;
}

/** unsure：做完了，但不能確定結果（便籤那一邊的一鍵登入／登出會另外列出） */
function finish(ok, text, unsure) {
  stepDone(!ok);
  status(text, ok ? 'good' : 'bad');
  if (!ok) raise(true);
  if (item.of > 1 && item.no === item.of) $('status').textContent += '\n整批做完了，結果在便籤工具';
  if (!closed) port.postMessage({ type: 'done', mode: mode, ok: ok, text: text, unsure: !!unsure });
  idle(true);
}

/** 確定成功的，讓人看一眼就自己關掉，不用一個一個關 */
function bye() {
  endFoot(false);
  setTimeout(function () { window.close(); }, 2500);
}

/* ---------- 登入 ---------- */

/** 圖文驗證：把網頁上那張圖原樣帶過來，由使用者自己看圖輸入。回傳輸入的內容
    @param o { id, skip 有沒有「跳過這個」, name 整批時寫出是哪個網站, focus 整批時由外面決定游標放哪 } */
async function captcha(c, host, o) {
  const f = c.item.f;
  const box = document.createElement('div');
  box.className = 'cap' + (o.name ? ' many' : '');
  if (o.name) { const h = document.createElement('b'); h.textContent = o.name; box.appendChild(h); }
  const img = document.createElement('img');
  img.alt = '圖文驗證的圖片';
  const label = document.createElement('label');
  label.textContent = '看圖輸入，按 Enter';
  label.htmlFor = o.id;
  const input = document.createElement('input');
  input.id = o.id;
  input.autocomplete = 'off';
  input.spellcheck = false;
  const bar = document.createElement('div');
  bar.className = 'bar';
  box.append(img, label, input, bar);
  host.appendChild(box);

  async function show(old) {
    let last = null;
    input.value = '';
    const got = f.img ? await until(async function () {
      last = await exec(c, pageAct, ['img', f.img, '']);
      return last && (last.blocked || last.data !== old) ? last : null;
    }, 6000) : null;
    const data = got && got.data;
    img.hidden = !data;
    if (data) img.src = data; else img.removeAttribute('src');
    label.textContent = data ? '看圖輸入，按 Enter' : '這張圖帶不過來，請看網站分頁上的圖，在這裡輸入後按 Enter';
    return data;
  }

  let abort = null;
  try {
    let cur = await show('');
    if (o.focus) o.focus(); else { input.focus(); raise(true); }      // 要人輸入了
    return await new Promise(function (ok, no) {
      abort = no;
      aborts.add(no);
      if (closed) { no(new Error('便籤工具已經斷線')); return; }
      input.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' || e.isComposing) return;
        const v = input.value.trim();
        if (v) ok(v); else input.focus();
      });
      if (f.fresh || f.img) {
        bar.appendChild(button('換一張', async function () {
          input.focus();
          await exec(c, pageAct, ['click', f[f.fresh ? 'fresh' : 'img'], '']);
          cur = await show(cur).catch(function () { return cur; });
        }));
      }
      if (o.name) bar.appendChild(button('看網頁', function () { showTab(c); }));
      if (o.skip) bar.appendChild(button('跳過這個', function () { no(new Error('你按了跳過，沒有登入')); }));
    });
  } finally {
    aborts.delete(abort);
    box.remove();
  }
}

/** 這一頁現在有沒有要圖文驗證。有的網站只在某些時候才出現，等網頁載完 3 秒還沒有就當作不用 */
async function needCap(c) {
  const from = Date.now();
  return await patient(c, async function () {
    if (await see(c, 'cap')) return 'yes';
    return Date.now() - from > 3000 && await loaded(c) ? 'no' : null;
  }, 20000) === 'yes';
}

async function otp(c) {
  let k = await c.ask('code');
  if (k.left <= 5) {
    c.say('驗證碼快過期，等下一組，約 ' + (k.left + 1) + ' 秒…');
    await sleep((k.left + 1) * 1000);
    k = await c.ask('code');
    c.say('登入中，請不要關掉這個視窗');
  }
  await fill(c, 'otp', k.code, '驗證碼欄');
}

const lookNow = function (c) { return exec(c, pageAct, ['look', c.item.f.user, '', { f: [c.item.f.user, c.item.f.pass] }]); };

/** 登入一個網站，單筆和整批共用。失敗就丟出原因，不重試。回傳 { text, sure } */
async function signIn(c, again) {
  const f = c.item.f, from = Date.now();
  const inside = async function () { return f.logout && (await see(c, 'logout') || await see(c, 'menu')); };
  c.look = '';
  c.say('登入中，請不要關掉這個視窗');
  c.step('開啟網頁');
  if (again) await chrome.tabs.update(c.tabId, { url: c.item.url, active: true });
  else await openTab(c, c.item.url);
  await sleep(again ? 500 : 100);                     // 重新載入時，等舊的那一頁離開
  const at = await patient(c, async function () {
    if (await see(c, 'pass')) return 'form';
    if (await loaded(c) && await inside()) return 'in';
    await front(c, from);
    return null;
  }, 20000);
  c.note(await slowWhy(c, Date.now() - from));
  if (at === 'in') return { text: '這個網站本來就是登入狀態', sure: true };
  if (!at) throw new Error('找不到密碼欄，可能是網頁沒開成功，或欄位位置變了');

  c.step('填入帳號密碼');
  let cred = await c.ask('cred');
  await fill(c, 'user', cred.user, '帳號欄');
  await fill(c, 'pass', cred.pass, '密碼欄');
  cred = null;

  if (f.cap && await needCap(c)) {
    c.step('圖文驗證（請你輸入）');
    await fill(c, 'cap', await c.cap(), '圖文驗證輸入欄');
  }
  if (c.capDone) c.capDone();

  let second = false;
  if (f.otp && c.item.hasOtp) {
    if (await see(c, 'otp')) { c.step('填入驗證碼'); await otp(c); }
    else second = true;
  }
  c.step('按登入');
  const before = second && await lookNow(c);
  await click(c, 'login', '登入鈕');
  c.look = before || '';
  if (second) {
    c.step('等驗證碼頁');
    const next = await patient(c, async function () {
      if (await see(c, 'otp')) return 'otp';
      return await inside() ? 'in' : null;            // 這次網站沒有要驗證碼
    }, 20000);
    if (!next) {
      throw new Error(await lookNow(c) === c.look
        ? '還停在登入畫面，帳號密碼或圖文驗證可能不正確，請看網站上顯示什麼原因'
        : '已經離開登入畫面，但找不到驗證碼欄。請停在驗證碼那一頁，回便籤工具按「設定」，重新點選「兩步驟驗證碼欄」');
    }
    if (next === 'otp') {
      c.step('填入驗證碼');
      await otp(c);
      if (f.otpBtn) await click(c, 'otpBtn', '下一頁的送出鈕');
      else c.say('驗證碼填好了。還沒設定「下一頁的送出鈕」，網站沒有自己送出的話，請到網站上按一下');
    }
  }

  c.step('確認登入結果');
  let gone = 0;                                       // 從什麼時候起看不到登入畫面
  const res = await patient(c, async function () {
    if (await inside()) return 'sure';
    // 驗證碼錯了被退回登入頁，也不算離開
    gone = await loaded(c) && !await see(c, 'pass') && !(second && await see(c, 'otp')) ? gone || Date.now() : 0;
    return gone && Date.now() - gone >= (f.logout ? 4800 : 1600) ? 'maybe' : null;
  }, 20000);
  if (!res) throw new Error('還停在登入畫面，請看網站上顯示什麼原因');
  return res === 'sure' ? { text: '已登入', sure: true }
    : { text: '登入畫面已經離開，但還不能確定有沒有成功，請看一眼網站分頁', sure: false };
}

async function login(again) {
  idle(false);
  $('main').textContent = '';
  foot();
  try {
    const r = await signIn(S, again);
    finish(true, r.text, !r.sure);
    if (r.sure) bye(); else endFoot(false);
  } catch (e) {
    finish(false, e.message + '\n已經停下來，不會自動重試。');
    endFoot(true);
  }
}

/** 切到那個網站的分頁 */
async function showTab(c) {
  try {
    const t = await chrome.tabs.update(c.tabId, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
  } catch (e) { /* 分頁關了 */ }
}

/* ---------- 整批登入／登出：好幾個網站在背景同時進行（0.1.12） ----------
   - 登出不用人輸入，直接全部排隊做。登入時，有圖文驗證的先開，圖片排在同一個視窗依序輸入；等人輸入的不佔名額
   - 同一台主機的網站共用登入狀態，一次只做一個，不然後開的會讓先開的失效
   - 每一筆的網址、帳密、驗證碼都是輪到了才跟便籤要；一個失敗不影響別的，不自動重試 */
const MAX = 6;

function batch() {
  const caps = document.createElement('div'), list = document.createElement('div');
  $('main').textContent = '';
  $('main').append(caps, list);
  foot();
  const hosts = new Set(), total = item.jobs.length;
  let busy = 0, active = 0, capOpen = 0, stopped = false, over1 = false;
  let count = { ok: 0, unsure: 0, fail: 0 };
  const all = item.jobs.map(function (j) {
    const el = document.createElement('div');
    list.appendChild(el);
    const x = { id: j.id, name: j.name || '未命名', keys: j.keys || [], cap: !!j.cap, el: el };
    paint(x, '', '－', '');
    return x;
  });
  let left = all.filter(function (x) { return x.cap; }).concat(all.filter(function (x) { return !x.cap; }));

  function paint(x, cls, mark, text, why) {
    x.el.className = 'step ' + cls;
    x.el.textContent = mark + ' ' + x.name;
    [text, why].forEach(function (s) {
      if (!s) return;
      const d = document.createElement('small');
      d.textContent = s;
      x.el.appendChild(d);
    });
  }

  function head() {
    const wait = all.filter(function (x) { return x.cap; }).length, done = count.ok + count.unsure + count.fail;
    let s = '完成 ' + done + '／' + total + ' 個。不要關掉這個視窗';
    if (stopped) s += '\n按了停止，做完進行中的就停';
    else if (caps.children.length) s += '\n請依序輸入圖文驗證，最多還有 ' + wait + ' 個。其他的會自己登入';
    else if (wait) s += '\n正在開有圖文驗證的網頁，最多還有 ' + wait + ' 個，請先不要離開';
    else s += mode === 'login' ? '\n沒有要你輸入的了，可以先離開，剩下的會自己做完' : '\n不用輸入什麼，做完請看一眼結果再關電腦';
    status(s);
  }

  /** 正在輸入別格時不搶游標 */
  function focus() {
    const a = document.activeElement;
    if (a && a.tagName === 'INPUT' && a.isConnected) return;
    const i = caps.querySelector('input');
    if (i) i.focus();
  }

  function pump() {
    left.slice().forEach(function (x) {
      if (stopped || closed || busy >= MAX || (x.cap && capOpen >= MAX)) return;
      if (x.keys.some(function (k) { return hosts.has(k); })) return;
      left.splice(left.indexOf(x), 1);
      run(x);
    });
    if (!active && !over1) { over1 = true; end(); return; }
    if (!over1) head();
  }

  async function run(x) {
    const from = Date.now();
    let at = '', why = '', capping = x.cap, told = null, waited = '';
    const took = function () { return '共 ' + ((Date.now() - from) / 1000).toFixed(1) + ' 秒' + waited; };
    const c = {
      batch: true, item: null, tabId: 0, look: '',
      step: function (s) { at = s; paint(x, 'now', '…', s); },
      say: function (s) { if (/驗證碼/.test(s)) paint(x, 'now', '…', s); },
      note: function (s) { why = s && '開網頁很慢：' + s; },
      ask: function (what) { return ask(what, x.id); },
      cap: async function () {
        busy--;                                       // 等人輸入時把名額讓給別的
        waited = '，含等你輸入';
        port.postMessage({ type: 'state', item: x.id, text: '等你輸入圖文驗證' });
        const job = captcha(c, caps, { id: 'cap-' + all.indexOf(x), name: x.name, skip: true, focus: function () {
          focus();
          if (caps.children.length === 1) raise(true);
        } });
        pump();
        try { return await job; } finally {
          busy++;
          port.postMessage({ type: 'state', item: x.id, text: '' });
          focus();
        }
      },
      capDone: function () { if (capping) { capping = false; capOpen--; x.cap = false; pump(); } }
    };
    busy++;
    active++;
    if (capping) capOpen++;
    x.keys.forEach(function (k) { hosts.add(k); });
    try {
      paint(x, 'now', '…', '');
      c.item = await ask('job', x.id);
      if (!c.item) { paint(x, '', '－', '沒有做'); return; }      // 原因在便籤那一邊
      const r = await (mode === 'login' ? signIn(c, false) : signOut(c));
      told = { ok: r.sure, text: r.text, unsure: !r.sure };
      paint(x, r.sure ? 'ok' : 'bad', r.sure ? '✓' : '？', r.sure ? took() : r.text + '（' + took() + '）', why);
    } catch (e) {
      told = { ok: false, text: e.message, unsure: !!e.unsure };
      paint(x, 'bad', e.unsure ? '？' : '✕', e.message + (at ? '（停在「' + at + '」，' + took() + '）' : ''), why);
    } finally {
      if (told) {
        count[told.unsure ? 'unsure' : told.ok ? 'ok' : 'fail']++;
        if (!told.ok) x.el.appendChild(button('看網頁', function () { showTab(c); }));
        if (!closed) port.postMessage({ type: 'done', mode: mode, item: x.id, ok: told.ok, text: told.text, unsure: told.unsure });
      }
      busy--;
      active--;
      if (capping) capOpen--;
      x.cap = false;
      x.keys.forEach(function (k) { hosts.delete(k); });
      pump();
    }
  }

  function end() {
    stopBatch = null;
    if (closed) return;
    const no = total - count.ok - count.unsure - count.fail;
    const text = '成功 ' + count.ok + ' 個' + (count.fail ? '、失敗 ' + count.fail + ' 個' : '') +
      (count.unsure ? '、不能確定 ' + count.unsure + ' 個' : '') + (no ? '、沒有做 ' + no + ' 個' : '');
    status('做完了：' + text + (count.fail ? '\n失敗的不會自動重試，要再做請回便籤工具按' : '') +
      (mode === 'logout' && count.ok !== total ? '\n沒有寫成功的，請到網站確認有沒有登出' : ''), count.ok === total ? 'good' : 'bad');
    idle(true);
    port.postMessage({ type: 'done', mode: mode, ok: count.ok === total, text: text });
    endFoot(false);
  }

  stopBatch = function () { stopped = true; if (!over1) head(); };
  pump();
}

function endFoot(retry) {
  const b = [button('關閉', function () { window.close(); }, retry ? '' : 'main')];
  if (retry && !closed) b.unshift(button('重新載入再試一次', function () { (mode === 'login' ? login : logout)(true); }));
  foot.apply(null, b);
}

/* ---------- 登出 ---------- */

/** 登出一個網站，單筆和整批共用。按網頁上真正的登出鈕，看到登入畫面才算成功。
    回傳 { text, sure, ok }：不能確定時 sure 是 false；ok 只給單筆決定用什麼顏色 */
async function signOut(c) {
  const f = c.item.f;
  c.step('找到網站分頁');
  if (!await reuseTab(c)) await openTab(c, c.item.url);
  await sleep(300);
  const from = Date.now();
  const at = await patient(c, async function () {
    if (f.menu ? await see(c, 'menu') : await see(c, 'logout')) return 'in';
    if (await loaded(c) && await see(c, 'pass')) return 'out';
    await front(c, from);
    return null;
  }, 15000);
  if (at === 'out') {
    return { sure: false, ok: false, text: '網站已經在登入畫面：可能早就登出，也可能是逾時。\n逾時的話，系統還是可能記成沒有正常登出。' };
  }
  if (!at) throw new Error(f.pass ? '找不到登出鈕，請自己到網站分頁登出' : '找不到登出鈕，可能本來就沒有登入，請自己看一眼網站分頁');
  // 選單本來就開著時不要再點，會把它關起來
  if (f.menu && !await see(c, 'logout')) {
    c.step('打開選單');
    await click(c, 'menu', '選單');
    await until(function () { return see(c, 'logout'); }, 3000);
  }
  c.step('按登出');
  await click(c, 'logout', '登出鈕', true);
  if (f.sure) {
    c.step('按確定');
    if (!await until(function () { return see(c, 'sure'); }, 6000)) throw new Error('沒有出現「確定登出」鈕');
    await click(c, 'sure', '「確定登出」鈕', true);
  }
  if (!f.pass) {
    // 沒有密碼欄可以認登入畫面，只能看登出鈕是不是不見了，所以一律算不能確定
    c.step('確認登出鈕不見了');
    let gone = 0;
    const out = await patient(c, async function () {
      gone = await loaded(c) && !await see(c, f.menu ? 'menu' : 'logout') ? gone || Date.now() : 0;
      return gone && Date.now() - gone >= 1600;
    }, 15000);
    if (!out) throw new Error('按了登出，但登出鈕還在，請自己看一眼網站分頁');
    return { sure: false, ok: true, text: '按了登出，登出鈕也不見了。沒有設定密碼欄，不能確定有沒有成功，請看一眼網站分頁' };
  }
  c.step('確認回到登入畫面');
  if (!await patient(c, function () { return see(c, 'pass'); }, 15000)) {
    const e = new Error('按了登出，但沒有看到登入畫面，請自己看一眼網站分頁');
    e.unsure = true;
    throw e;
  }
  return { sure: true, ok: true, text: '已登出' };
}

async function logout() {
  idle(false);
  $('main').textContent = '';
  foot();
  status('登出中…');
  try {
    const r = await signOut(S);
    finish(r.ok, r.text, !r.sure);
    if (r.sure) bye(); else endFoot(false);
  } catch (e) {
    finish(false, e.message, e.unsure);
    endFoot(true);
  }
}
/* ---------- 設定位置 ---------- */

let picking = null;   // { k, token }

function stopPick() {
  picking = null;
  exec(S, pageStopPick, []);
}

chrome.runtime.onMessage.addListener(function (m, sender) {
  if (!picking || !m || m.token !== picking.token || !sender.tab || sender.tab.id !== tabId) return;
  const k = picking.k;
  if (m.bad) { status('那裡不是可以輸入的欄位，請再點一次', 'bad'); return; }
  stopPick();
  // 選單上常寫著使用者名稱或未讀數，會變、也不該存下來，所以不比對文字
  if (m.t && (k === 'menu' || k === 'fresh')) m.t.x = '';
  if (m.t && m.t.s) { item.f[k] = m.t; status('已記下位置，可以繼續設定下一個。最後要按「儲存」'); }
  else status('已取消');
  drawSetup();
});

/** 不能點選的原因，分開講才知道要做什麼 */
async function whyNot() {
  let t;
  try { t = await chrome.tabs.get(tabId); } catch (e) { return '助手開的那個網站分頁已經關掉了。請關掉這個視窗，回便籤工具重新按「設定」'; }
  if (t.status !== 'complete') return '網頁還沒載完，等它載完再按一次「點選」';
  // 沒有允許過的網站，瀏覽器不會告訴助手網址
  if (!t.url) return '網頁轉到了另一個網址，助手沒有得到允許。請看網站分頁的網址列，把這一筆的第一條網址改成那個網址，再重新按「設定」';
  return '這一頁不能點選，可能沒有開成功。請到網站分頁重新整理，再按一次「點選」';
}

async function pick(k, kind) {
  if (picking) stopPick();
  const token = crypto.randomUUID();
  picking = { k: k, token: token };
  if (!await exec(S, pagePick, [token, kind])) {
    picking = null;
    drawSetup();
    status(await whyNot(), 'bad');
    return;
  }
  const t = await chrome.tabs.update(tabId, { active: true });
  chrome.windows.update(t.windowId, { focused: true });
  drawSetup();
  status('到網頁上點「' + FIELDS.find(function (x) { return x[0] === k; })[2] +
    '」。\n要先打開選單的話，按住 Shift 再點選單；按 Esc 取消。');
}

function drawSetup() {
  idle(false);
  $('main').textContent = '';
  FIELDS.forEach(function (x) {
    const k = x[0];
    const row = document.createElement('div');
    row.className = 'row' + (picking && picking.k === k ? ' on' : '');
    const n = document.createElement('div');
    n.className = 'n';
    n.textContent = x[2];
    if (x[3]) { const s = document.createElement('small'); s.textContent = x[3]; n.appendChild(s); }
    const s = document.createElement('span');
    s.className = 's' + (item.f[k] ? ' ok' : '');
    s.textContent = item.f[k] ? '✓ 已設定' : '未設定';
    row.append(n, s);
    if (item.f[k]) row.appendChild(button('清除', function () { delete item.f[k]; drawSetup(); }));
    row.appendChild(button(item.f[k] ? '重選' : '點選', function () { pick(k, x[1]); }));
    row.dataset.k = k;
    $('main').appendChild(row);
  });
  foot(button('儲存', async function (ev) {
    // 登入和登出各自獨立，設好其中一邊就能儲存
    const f = item.f, canIn = f.user && f.pass && f.login;
    if (!canIn && !f.logout) { status('要登入：帳號欄、密碼欄、登入鈕都要設定。\n只要登出：設定登出鈕就可以', 'bad'); return; }
    if (canIn && item.f.cap && !item.f.img) { status('設了圖文驗證輸入欄，也要點選圖片', 'bad'); return; }
    try {
      await ask({ save: item.f });
      idle(true);
      ev.target.textContent = '✓ 已儲存';              // 再改任何一項，重畫後會變回「儲存」
      const more = [];
      if (canIn && item.hasCred === false) more.push('便籤裡還沒填帳號密碼，填好才能登入');
      if (!canIn && (f.user || f.login)) more.push('登入的位置還沒設完，要登入的話請補齊');
      if (f.logout && !f.pass) more.push('沒有點選密碼欄，登出後不能確定有沒有成功，要自己看一眼');
      status((!canIn ? '已儲存，只設定了登出' : f.logout ? '已儲存，可以關掉這個視窗了' : '已儲存，只設定了登入。登出鈕可以之後再補設定') +
        more.map(function (x) { return '\n' + x; }).join(''), 'good');
    } catch (e) { status(e.message, 'bad'); }
  }, 'main'), button('關閉', function () { window.close(); }));
}

async function setup() {
  if (!await reuseTab(S)) await openTab(S, item.url);
  drawSetup();
  status('網頁已經打開。登入和登出可以只設其中一邊。登出鈕要自己先登入，看得到之後再點選');
}

/* ---------- 開始 ---------- */

port = chrome.runtime.connect({ name: 'panel' });
port.onMessage.addListener(async function (m) {
  if (m.type === 'answer') {
    const w = waiting[m.id];
    delete waiting[m.id];
    if (w) { if (m.error) w.no(new Error(m.error)); else w.ok(m.value); }
    return;
  }
  if (m.type === 'stop') { if (stopBatch) stopBatch(); return; }
  if (m.type !== 'start' || item) return;
  mode = m.mode;
  item = m.item;
  item.f = item.f || {};
  pageWindow = m.pageWindow;
  $('title').textContent = { login: '登入', logout: '登出', setup: '設定位置' }[mode] + '：' + (item.name || '未命名') +
    (item.of > 1 ? '（' + item.no + '／' + item.of + '）' : '');
  if (item.jobs) $('title').textContent = '一鍵' + (mode === 'login' ? '登入' : '登出') + '（' + item.jobs.length + ' 個）';
  if (!await allow()) return;
  if (item.jobs && mode !== 'setup') { batch(); return; }
  await ({ login: login, logout: logout, setup: setup }[mode])();
});
port.onDisconnect.addListener(function () {
  closed = true;
  Object.keys(waiting).forEach(function (k) { waiting[k].no(new Error('便籤工具已經斷線')); });
  aborts.forEach(function (no) { no(new Error('便籤工具已經斷線')); });
  if (picking) stopPick();
  if (item && (item.of > 1 || item.jobs) && !over) { window.close(); return; }    // 整批被按了停止
  if (!item) status('請從便籤工具的「登入」按鈕開啟', 'bad');
  else if (mode === 'setup') status('便籤工具已經斷線，還沒儲存的位置不會保留', 'bad');
});
setInterval(function () { if (!closed) port.postMessage({ type: 'ping' }); }, 20000);
