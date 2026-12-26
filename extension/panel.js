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
const waiting = {};
let seq = 0;

/* ---------- 跟便籤工具溝通 ---------- */

function ask(what) {
  return new Promise(function (ok, no) {
    if (closed) { no(new Error('便籤工具已經斷線')); return; }
    const id = ++seq;
    waiting[id] = { ok: ok, no: no };
    port.postMessage({ type: 'ask', id: id, what: what });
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

/* ---------- 操作網頁 ---------- */

/** 在分頁的每個頁框試一次，回傳第一個有結果的。換頁中、沒有權限、被對話框卡住都回 null。 */
async function exec(func, args, main) {
  try {
    const job = chrome.scripting.executeScript({
      target: { tabId: tabId, allFrames: true }, func: func, args: args, world: main ? 'MAIN' : 'ISOLATED'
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

/** 動作的參數。驗證碼欄多帶登入頁那兩格的樣子，用來分辨換頁了沒。按登入之前 look 是空的，一律當成還沒換 */
let look = '';
const argsOf = function (op, k, val) {
  const a = [op, item.f[k], val];
  if (k === 'otp') a.push({ f: [item.f.user, item.f.pass, item.f.cap].filter(Boolean), look: look });
  return a;
};
const see = function (k) { return item.f[k] ? exec(pageAct, argsOf('see', k, '')) : Promise.resolve(null); };

async function fill(k, val, label) {
  const r = await until(function () { return exec(pageAct, argsOf('fill', k, val)); }, 5000);
  if (!r) throw new Error('找不到' + label + '，位置可能變了');
  if (!r.ok) throw new Error(label + '填進去的內容不完整（網站可能限制長度）');
}

async function click(k, label, confirmIt) {
  const ready = await until(async function () { const x = await see(k); return x && !x.off; }, 5000);
  if (!ready) throw new Error('找不到' + label + '，或按鈕還不能按');
  /* 只按一次。沒有回報（網頁馬上換頁、或跳出對話框卡住）也不能再按，不然會重複送出；
     有沒有成功交給後面的步驟看畫面判斷 */
  const r = await exec(pageAct, ['click', item.f[k], confirmIt ? 'confirm' : ''], !!confirmIt);
  if (r && r.changed) throw new Error(label + '的文字跟設定時不同，為了避免按錯先停下來');
}

async function loaded() {
  try { return (await chrome.tabs.get(tabId)).status === 'complete'; } catch (e) { throw new Error('網站的分頁被關掉了'); }
}

/** 權限的格式不含連接埠，同一台主機只留一個 */
function patterns(list) {
  return Array.from(new Set(list.map(function (o) {
    const u = new URL(o);
    return u.protocol + '//' + u.hostname + '/*';
  })));
}

function origins() {
  return patterns([item.url].concat(Object.keys(item.f).map(function (k) { return item.f[k].o; })));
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

async function openTab(url) {
  const opt = { url: url, active: true };
  try { await chrome.windows.get(pageWindow); opt.windowId = pageWindow; } catch (e) { /* 原本的視窗關了 */ }
  tabId = (await chrome.tabs.create(opt)).id;
  const map = (await chrome.storage.session.get('tabs')).tabs || {};
  map[item.id] = tabId;                               // 只記「哪一筆在哪個分頁」，登出時用
  await chrome.storage.session.set({ tabs: map });
  raise();
}

/** 這一筆之前開過、而且還停在同一個網站的分頁 */
async function reuseTab() {
  const map = (await chrome.storage.session.get('tabs')).tabs || {};
  const ok = origins().map(function (x) { return x.slice(0, -2); });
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
    const found = (await chrome.tabs.query({ url: origins() })).filter(function (x) { return same(x) && others.indexOf(x.id) < 0; });
    t = found.length === 1 ? found[0] : null;         // 開了好幾個時不猜是哪一個
  }
  if (!t) return false;
  tabId = t.id;
  await chrome.tabs.update(tabId, { active: true });
  if (t.discarded) await chrome.tabs.reload(tabId);
  return true;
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
  stepEl.textContent = (bad ? '✕ ' : '✓ ') + stepEl.dataset.t + (sec >= 1 ? '（' + sec.toFixed(1) + ' 秒）' : '');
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

/** 圖文驗證：把網頁上那張圖原樣帶過來，由使用者自己看圖輸入 */
async function captcha() {
  const box = document.createElement('div');
  box.className = 'cap';
  const img = document.createElement('img');
  img.alt = '圖文驗證的圖片';
  const label = document.createElement('label');
  label.textContent = '看圖輸入，按 Enter';
  label.htmlFor = 'capIn';
  const input = document.createElement('input');
  input.id = 'capIn';
  input.autocomplete = 'off';
  input.spellcheck = false;
  const bar = document.createElement('div');
  bar.className = 'bar';
  box.append(img, label, input, bar);
  $('main').appendChild(box);

  async function show(old) {
    let last = null;
    const got = item.f.img ? await until(async function () {
      last = await exec(pageAct, ['img', item.f.img, '']);
      return last && (last.blocked || last.data !== old) ? last : null;
    }, 6000) : null;
    const data = got && got.data;
    img.hidden = !data;
    if (data) img.src = data; else img.removeAttribute('src');
    label.textContent = data ? '看圖輸入，按 Enter' : '這張圖帶不過來，請看網站分頁上的圖，在這裡輸入後按 Enter';
    input.value = '';
    input.focus();
    return data;
  }

  let cur = await show('');
  raise(true);                                        // 要人輸入了
  const typed = await new Promise(function (ok, no) {
    input.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.isComposing) return;
      const v = input.value.trim();
      if (v) ok(v); else input.focus();
    });
    if (item.f.fresh || item.f.img) {
      bar.appendChild(button('換一張', async function () {
        const k = item.f.fresh ? 'fresh' : 'img';
        await exec(pageAct, ['click', item.f[k], '']);
        cur = await show(cur);
      }));
    }
    if (item.of > 1) bar.appendChild(button('跳過這個', function () { no(new Error('你按了跳過，沒有登入')); }));
    captcha.abort = no;
  });
  captcha.abort = null;
  box.remove();
  await fill('cap', typed, '圖文驗證輸入欄');
}

async function otp() {
  let c = await ask('code');
  if (c.left <= 5) {
    status('驗證碼快過期，等下一組，約 ' + (c.left + 1) + ' 秒…');
    await sleep((c.left + 1) * 1000);
    c = await ask('code');
    status('登入中，請不要關掉這個視窗');
  }
  await fill('otp', c.code, '驗證碼欄');
}

const lookNow = function () { return exec(pageAct, ['look', item.f.user, '', { f: [item.f.user, item.f.pass] }]); };

async function login(again) {
  idle(false);
  look = '';
  $('main').textContent = '';
  foot();
  status('登入中，請不要關掉這個視窗');
  try {
    step('開啟網頁');
    if (again) await chrome.tabs.update(tabId, { url: item.url, active: true });
    else await openTab(item.url);
    await sleep(again ? 500 : 100);                   // 重新載入時，等舊的那一頁離開
    const at = await until(async function () {
      if (await see('pass')) return 'form';
      if (await loaded() && item.f.logout && (await see('logout') || await see('menu'))) return 'in';
      return null;
    }, 20000);
    if (at === 'in') { finish(true, '這個網站本來就是登入狀態'); bye(); return; }
    if (!at) throw new Error('找不到密碼欄，可能是網頁沒開成功，或欄位位置變了');

    step('填入帳號密碼');
    let cred = await ask('cred');
    await fill('user', cred.user, '帳號欄');
    await fill('pass', cred.pass, '密碼欄');
    cred = null;

    if (item.f.cap) { step('圖文驗證（請你輸入）'); await captcha(); }

    let second = false;
    if (item.f.otp && item.hasOtp) {
      if (await see('otp')) { step('填入驗證碼'); await otp(); }
      else second = true;
    }
    step('按登入');
    const before = second && await lookNow();
    await click('login', '登入鈕');
    look = before || '';
    if (second) {
      step('等驗證碼頁');
      const next = await until(async function () {
        if (await see('otp')) return 'otp';
        return item.f.logout && (await see('logout') || await see('menu')) ? 'in' : null;    // 這次網站沒有要驗證碼
      }, 20000);
      if (!next) {
        throw new Error(await lookNow() === look
          ? '還停在登入畫面，帳號密碼或圖文驗證可能不正確，請看網站上顯示什麼原因'
          : '已經離開登入畫面，但找不到驗證碼欄。請停在驗證碼那一頁，回便籤工具按「設定」，重新點選「兩步驟驗證碼欄」');
      }
      if (next === 'otp') {
        step('填入驗證碼');
        await otp();
        if (item.f.otpBtn) await click('otpBtn', '下一頁的送出鈕');
        else status('驗證碼填好了。還沒設定「下一頁的送出鈕」，網站沒有自己送出的話，請到網站上按一下');
      }
    }

    step('確認登入結果');
    let gone = 0;                                     // 從什麼時候起看不到登入畫面
    const res = await until(async function () {
      if (item.f.logout && (await see('logout') || await see('menu'))) return 'sure';
      // 驗證碼錯了被退回登入頁，也不算離開
      gone = await loaded() && !await see('pass') && !(second && await see('otp')) ? gone || Date.now() : 0;
      return gone && Date.now() - gone >= (item.f.logout ? 4800 : 1600) ? 'maybe' : null;
    }, 20000);
    if (!res) throw new Error('還停在登入畫面，請看網站上顯示什麼原因');
    finish(true, res === 'sure' ? '已登入' : '登入畫面已經離開，但還不能確定有沒有成功，請看一眼網站分頁', res !== 'sure');
    if (res === 'sure') bye(); else endFoot(false);
  } catch (e) {
    captcha.abort = null;
    Array.from(document.querySelectorAll('.cap')).forEach(function (x) { x.remove(); });
    finish(false, e.message + '\n已經停下來，不會自動重試。');
    endFoot(true);
  }
}

function endFoot(retry) {
  const b = [button('關閉', function () { window.close(); }, retry ? '' : 'main')];
  if (retry && !closed) b.unshift(button('重新載入再試一次', function () { (mode === 'login' ? login : logout)(true); }));
  foot.apply(null, b);
}

/* ---------- 登出 ---------- */

async function logout() {
  idle(false);
  $('main').textContent = '';
  foot();
  status('登出中…');
  try {
    step('找到網站分頁');
    if (!await reuseTab()) await openTab(item.url);
    await sleep(300);
    const at = await until(async function () {
      if (item.f.menu ? await see('menu') : await see('logout')) return 'in';
      if (await loaded() && await see('pass')) return 'out';
      return null;
    }, 15000);
    if (at === 'out') {
      finish(false, '網站已經在登入畫面：可能早就登出，也可能是逾時。\n逾時的話，系統還是可能記成沒有正常登出。', true);
      endFoot(false);
      return;
    }
    if (!at) throw new Error(item.f.pass ? '找不到登出鈕，請自己到網站分頁登出' : '找不到登出鈕，可能本來就沒有登入，請自己看一眼網站分頁');
    // 選單本來就開著時不要再點，會把它關起來
    if (item.f.menu && !await see('logout')) {
      step('打開選單');
      await click('menu', '選單');
      await until(function () { return see('logout'); }, 3000);
    }
    step('按登出');
    await click('logout', '登出鈕', true);
    if (item.f.sure) {
      step('按確定');
      if (!await until(function () { return see('sure'); }, 6000)) throw new Error('沒有出現「確定登出」鈕');
      await click('sure', '「確定登出」鈕', true);
    }
    if (!item.f.pass) {
      // 沒有密碼欄可以認登入畫面，只能看登出鈕是不是不見了，所以一律算不能確定
      step('確認登出鈕不見了');
      let gone = 0;
      const out = await until(async function () {
        gone = await loaded() && !await see(item.f.menu ? 'menu' : 'logout') ? gone || Date.now() : 0;
        return gone && Date.now() - gone >= 1600;
      }, 15000);
      finish(!!out, out ? '按了登出，登出鈕也不見了。沒有設定密碼欄，不能確定有沒有成功，請看一眼網站分頁'
        : '按了登出，但登出鈕還在，請自己看一眼網站分頁', !!out);
      endFoot(!out);
      return;
    }
    step('確認回到登入畫面');
    if (!await until(function () { return see('pass'); }, 15000)) {
      const e = new Error('按了登出，但沒有看到登入畫面，請自己看一眼網站分頁');
      e.unsure = true;
      throw e;
    }
    finish(true, '已登出');
    bye();
  } catch (e) {
    finish(false, e.message, e.unsure);
    endFoot(true);
  }
}

/* ---------- 設定位置 ---------- */

let picking = null;   // { k, token }

function stopPick() {
  picking = null;
  exec(pageStopPick, []);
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
  if (!await exec(pagePick, [token, kind])) {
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
  if (!await reuseTab()) await openTab(item.url);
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
  if (m.type !== 'start' || item) return;
  mode = m.mode;
  item = m.item;
  item.f = item.f || {};
  pageWindow = m.pageWindow;
  $('title').textContent = { login: '登入', logout: '登出', setup: '設定位置' }[mode] + '：' + (item.name || '未命名') +
    (item.of > 1 ? '（' + item.no + '／' + item.of + '）' : '');
  if (!await allow()) return;
  await ({ login: login, logout: logout, setup: setup }[mode])();
});
port.onDisconnect.addListener(function () {
  closed = true;
  Object.keys(waiting).forEach(function (k) { waiting[k].no(new Error('便籤工具已經斷線')); });
  if (captcha.abort) captcha.abort(new Error('便籤工具已經斷線'));
  if (picking) stopPick();
  if (item && item.of > 1 && !over) { window.close(); return; }    // 整批被按了停止
  if (!item) status('請從便籤工具的「登入」按鈕開啟', 'bad');
  else if (mode === 'setup') status('便籤工具已經斷線，還沒儲存的位置不會保留', 'bad');
});
setInterval(function () { if (!closed) port.postMessage({ type: 'ping' }); }, 20000);
