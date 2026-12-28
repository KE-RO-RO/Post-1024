/* 便籤登入助手：背景程式只做一件事——把便籤工具的分頁跟助手視窗接起來。
   - 誰能連進來由 manifest 的 externally_connectable 決定（只有便籤工具那一個網址），這裡再擋掉 iframe
   - 帳號密碼與驗證碼只是經過，不寫進任何儲存空間、也不印在主控台
   - 一次只跑一件事。上一件已經有結果、只是視窗還開著的話，直接換成新的 */
'use strict';

let run = null;   // { page, panel, windowId, start, idle }

function send(port, msg) {
  try { if (port) port.postMessage(msg); } catch (e) { /* 另一頭已經關了 */ }
}

function endRun(r) {
  if (!r || run !== r) return;
  run = null;
  try { r.page.disconnect(); } catch (e) { /* 已經斷了 */ }
  try { if (r.panel) r.panel.disconnect(); } catch (e) { /* 已經斷了 */ }
}

chrome.runtime.onConnectExternal.addListener(function (port) {
  const s = port.sender || {};
  if (port.name !== 'login-helper' || s.frameId !== 0 || !s.tab) { port.disconnect(); return; }

  if (run && run.idle) {
    const old = run.windowId;
    endRun(run);
    if (old) chrome.windows.remove(old).catch(function () { /* 剛好自己關了 */ });
  }
  if (run) {
    send(port, { type: 'busy' });
    if (run.windowId) chrome.windows.update(run.windowId, { focused: true }).catch(function () {});
    port.disconnect();
    return;
  }

  const r = run = { page: port, panel: null, windowId: 0, start: null, idle: false };
  send(port, { type: 'hello', batch: 1 });            // 便籤靠這一句知道這一版可以整批同時登入

  port.onMessage.addListener(function (m) {
    if (run !== r || !m) return;
    if (m.type === 'start' && !r.start) {
      r.start = { type: 'start', mode: m.mode, item: m.item, pageWindow: s.tab.windowId };
      chrome.windows.create({ url: 'panel.html', type: 'popup', width: 400, height: 640 })
        .then(function (w) { r.windowId = w.id; }, function () { endRun(r); });
      return;
    }
    send(r.panel, m);
  });
  port.onDisconnect.addListener(function () { endRun(r); });
});

chrome.runtime.onConnect.addListener(function (port) {
  const s = port.sender || {};
  // 只收自己的助手視窗；注入到網站裡的程式也能連進來，要擋掉
  if (port.name !== 'panel' || s.url !== chrome.runtime.getURL('panel.html')) { port.disconnect(); return; }
  const r = run;
  if (!r || r.panel || !r.start) { port.disconnect(); return; }
  r.panel = port;
  port.onMessage.addListener(function (m) {
    // ping 只是讓背景程式不要在等人輸入的時候睡著
    if (run !== r || !m || m.type === 'ping') return;
    if (m.type === 'idle') { r.idle = !!m.on; return; }
    send(r.page, m);
  });
  port.onDisconnect.addListener(function () { endRun(r); });
  send(port, r.start);
});
