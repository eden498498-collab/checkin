/* 民生日照 門口簽到（含刷臉）
 * 名單、簽到紀錄都在 Google 試算表；這個網頁用金鑰透過試算表的 doPost 讀寫。
 * 網頁程式裡沒有任何學員資料。臉部特徵只存在這台 iPad 的 Safari（localStorage）。
 */
(function () {
  'use strict';

  // ===== 可以調整的設定 =====
  var QR_ENABLED = false;              // QR 卡掃描：改成 true 就開放
  var FACE_HOURS = ['07:00', '12:00']; // 這段時間內才開鏡頭刷臉（其他時間鏡頭關閉，只能點名字）
  var FACE_HOURS_ALL = ['06:00', '21:00']; // 工作人員設定裡切成「全天」時用這段
  var TH = 0.40;                       // 距離要小於這個數字才算「像」
  var MG = 0.08;                       // 而且要比第二像的人至少小這麼多
  var MIN_SCORE = 0.6;                 // 偵測到「是一張臉」的把握要夠高
  var MIN_FACE = 0.07;                 // 臉的寬度至少佔畫面寬度的 7%
  var NEED = 3, WIN = 5;               // 最近 5 次裡有 3 次認成同一個人才算認出
  var MAX_PER_PERSON = 10;             // 每人最多保留幾筆登錄
  var BLOCK_AFTER_UNDO = 10 * 60000;   // 按「不是我」取消後，這張臉 10 分鐘內不再自動簽到

  var K_CFG = 'minsheng-door-config-v1', K_FACES = 'minsheng-door-faces-v1', K_PHOTOS = 'minsheng-door-photos-v1';
  var K_TEST = 'minsheng-facetest-v1';

  var $ = function (id) { return document.getElementById(id); };
  var pad = function (n) { return ('0' + n).slice(-2); };
  function hhmm() { var d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function sleep(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }
  function lsGet(k, def) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : def; } catch (e) { return def; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
  var VERSION = '12/15-2';   // 工作人員設定會顯示，用來確認 iPad 已經換成新版
  // 鏡頭／睡眠相關的最近 12 件事，存在 iPad 裡（重新整理也留著），工作人員設定看得到
  function logEv(t) {
    var d = new Date(), a = lsGet('minsheng-door-events', []) || [];
    a.push(pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + ' ' + t);
    lsSet('minsheng-door-events', a.slice(-12));
  }

  // 辨識程式檔（face-api.js，1.3 MB）沒有載入或不能執行：記下原因，換個網址重新下載（避開 iPad 裡壞掉的暫存）
  var faTries = 0, faLoading = false, faAt = 0;
  function browserVer() { var m = /Version\/([\d.]+)/.exec(navigator.userAgent); return m ? 'Safari ' + m[1] : navigator.userAgent.slice(0, 50); }
  window.addEventListener('error', function (e) {
    if (e && e.filename && /face-api/.test(e.filename)) logEv('辨識程式檔錯誤：' + String(e.message).slice(0, 60) + '（' + browserVer() + '）');
  });
  function loadFaceApi() {
    if (window.faceapi || faLoading || Date.now() - faAt < 30000 || faTries >= 20) return;
    faLoading = true; faAt = Date.now(); faTries++;
    logEv('辨識程式檔沒有載入' + (window.__faErr ? '（下載失敗）' : '') + '，重新下載（第 ' + faTries + ' 次）');
    var s = document.createElement('script');
    s.src = 'face-api.js?r=' + Date.now();
    s.onload = function () { faLoading = false; logEv(window.faceapi ? '辨識程式檔重新下載成功' : '辨識程式檔下載了，但這台 iPad 不能執行（' + browserVer() + '）'); };
    s.onerror = function () { faLoading = false; logEv('辨識程式檔下載失敗（網路？）'); };
    document.head.appendChild(s);
  }
  setInterval(loadFaceApi, 5000);
  setTimeout(loadFaceApi, 1500);

  var CFG = lsGet(K_CFG, {}) || {};
  if (CFG.faceOn === undefined) CFG.faceOn = true;
  var FACES = lsGet(K_FACES, {}) || {};
  var PH = lsGet(K_PHOTOS, { ver: '', photos: {} }) || { ver: '', photos: {} };
  var PHOTOS = PH.photos || {};
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}

  var people = [], classes = [], date = '', wd = '', filter = '全部';
  var lastId = null, lastHow = '', timer = null, busy = false, retryFn = null, viewsTimer = null, cur = 'home';
  function find(id) { return people.filter(function (x) { return x.id === id; })[0]; }

  // LINE 等 App 的內建瀏覽器會把字再放大；量一排字的寬度，把整頁縮回設計的大小
  function fixTextZoom() {
    try {
      var probe = document.createElement('span'), root = 16;
      probe.textContent = '中中中中中中中中中中';
      probe.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;letter-spacing:0;line-height:1;font-size:1.25rem';
      document.body.appendChild(probe);
      for (var i = 0; i < 4; i++) {
        var r = probe.getBoundingClientRect().width / 200;
        if (!(r > 0) || Math.abs(r - 1) < 0.04) break;
        root = Math.min(24, Math.max(8, root / r));
        document.documentElement.style.fontSize = root + 'px';
      }
      probe.parentNode.removeChild(probe);
    } catch (e) {}
  }
  fixTextZoom();

  // ===== 連線設定（金鑰）=====
  function validApi(u) {
    if (/^https:\/\/script\.google\.com\/(a\/macros\/[\w.-]+\/|macros\/)s\/[\w-]+\/exec$/.test(u)) return true;
    return /^(127\.0\.0\.1|localhost)$/.test(location.hostname) && /^http:\/\/(127\.0\.0\.1|localhost):\d+\/api$/.test(u); // 只給電腦上測試用
  }
  function parseSetup(s) {
    var m = /#setup=([^&\s]+)&k=([A-Z2-9]{20})/.exec(s || '');
    if (!m) return null;
    var u = ''; try { u = decodeURIComponent(m[1]); } catch (e) { return null; }
    return validApi(u) ? { url: u, key: m[2] } : null;
  }
  function saveCfg() { lsSet(K_CFG, CFG); }
  function configured() { return !!(CFG.url && CFG.key); }
  function takeSetupFromLink() {
    var s = parseSetup(location.hash);
    if (location.hash) { try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {} }
    if (s) { CFG.url = s.url; CFG.key = s.key; saveCfg(); showErr(''); }
    return !!s;
  }
  takeSetupFromLink();
  window.addEventListener('hashchange', function () { if (takeSetupFromLink()) start(); });

  // 呼叫試算表；25 秒沒有回應就當作失敗
  function call(name, args) {
    return new Promise(function (ok, fail) {
      if (!configured()) { fail(new Error('這台 iPad 還沒設定')); return; }
      var ctl = window.AbortController ? new AbortController() : null;
      var t = setTimeout(function () { if (ctl) ctl.abort(); fail(new Error('等太久沒有回應')); }, 25000);
      fetch(CFG.url, { method: 'POST', body: JSON.stringify({ key: CFG.key, fn: name, args: args || [] }), cache: 'no-store', redirect: 'follow', signal: ctl ? ctl.signal : undefined })
        .then(function (r) { return r.text(); })
        .then(function (txt) {
          clearTimeout(t);
          var o; try { o = JSON.parse(txt); } catch (e) { throw new Error('試算表沒有回應正確的資料（請確認部署的存取權是「任何人」）'); }
          if (o.ok) ok(o.data);
          else if (o.error === 'KEY') { showErr('金鑰不對或已更換，請工作人員重新設定這台 iPad'); fail(new Error('金鑰不對')); }
          else fail(new Error(o.error || '未知的錯誤'));
        })
        .catch(function (e) { clearTimeout(t); fail(e && e.name === 'AbortError' ? new Error('等太久沒有回應') : e); });
    });
  }

  function setClock() {
    if (!date) return;
    var d = date.slice(0, 4) + '年' + Number(date.slice(5, 7)) + '月' + Number(date.slice(8)) + '日', t = hhmm();
    $('date').textContent = d; $('time').textContent = t; $('date2').textContent = d; $('time2').textContent = t;
  }
  function showErr(t) { $('err').textContent = t; $('err').hidden = !t; }

  function show(v) {
    if (cur !== v) resetGate();
    cur = v;
    ['setup', 'home', 'pick', 'done', 'board', 'admin'].forEach(function (n) { $('v-' + n).hidden = n !== v; });
    $('bar').hidden = v === 'home' || v === 'setup';
    $('barname').textContent = v === 'pick' ? '👇 請點您的名字' : '🧡 民生日照中心';
    camWanted();
  }
  function goHome() { if (busy) return; clearTimeout(timer); filter = '全部'; boardCls = null; enr = null; show('home'); }

  // ===== 班級看板 =====
  var boardCls = null;
  function openBoard(c) { boardCls = c; drawBoard(); show('board'); clearTimeout(timer); timer = setTimeout(goHome, 60000); }
  function drawBoard() {
    if (!boardCls) return;
    var ps = people.filter(function (p) { return p.cls === boardCls; });
    var here = ps.filter(function (p) { return p.time; }).sort(function (a, b) { return a.time < b.time ? -1 : 1; });
    var miss = ps.filter(function (p) { return p.due && !p.time; });
    $('b-title').textContent = boardCls + '班 即時看板';
    $('b-inlab').textContent = '✅ 已簽到 ' + here.length + ' 人';
    $('b-outlab').textContent = '⏳ 未到 ' + miss.length + ' 人';
    [['b-in', here, 'y'], ['b-out', miss, 'n']].forEach(function (x) {
      var box = $(x[0]); box.innerHTML = '';
      if (!x[1].length) { var e = document.createElement('p'); e.className = 'none'; e.textContent = '（無）'; box.appendChild(e); }
      x[1].forEach(function (p) {
        var d = document.createElement('div'), b = document.createElement('b'); d.className = 'bp ' + x[2];
        d.appendChild(avatar(p)); b.textContent = p.name; d.appendChild(b);
        if (p.time) { var t = document.createElement('small'); t.textContent = p.time; d.appendChild(t); }
        box.appendChild(d);
      });
    });
  }

  function render() {
    setClock();
    drawBoard();
    $('counts').innerHTML = '';
    classes.forEach(function (c) {
      var box = document.createElement('button'), l = document.createElement('span'), n = document.createElement('b'), u = document.createElement('i');
      l.textContent = c + '班';
      n.textContent = people.filter(function (p) { return p.cls === c && p.time; }).length;
      u.textContent = '人';
      box.appendChild(l); box.appendChild(n); box.appendChild(u); $('counts').appendChild(box);
      box.onclick = function () { openBoard(c); };
    });

    $('chips').innerHTML = '';
    ['全部'].concat(classes).forEach(function (c) {
      var b = document.createElement('button');
      b.className = 'chip' + (c === filter ? ' on' : '');
      b.textContent = c;
      b.onclick = function () { filter = c; render(); $('grid').scrollTop = 0; pager(); };
      $('chips').appendChild(b);
    });

    var keep = $('grid').scrollTop;
    $('grid').innerHTML = '';
    people.filter(function (p) { return filter === '全部' || p.cls === filter; }).forEach(function (p) {
      var b = document.createElement('button');
      b.className = 'person' + (p.time ? ' in' : '');
      b.appendChild(avatar(p));
      var nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = p.name;
      b.appendChild(nm);
      if (p.time) { var st = document.createElement('span'); st.className = 'st'; st.textContent = '✓ ' + p.time; b.appendChild(st); }
      b.onclick = function () { checkIn(p.id, '點選姓名'); };
      $('grid').appendChild(b);
    });
    for (var k = $('grid').children.length; k % 6; k++) { var f = document.createElement('div'); f.className = 'filler'; $('grid').appendChild(f); }
    $('grid').scrollTop = keep;
    pager();
    if (cur === 'admin') renderAdmin();
    rebuildGallery();
  }

  // 換頁：一頁就是畫面上看得到的那幾排
  function pageH() { return $('grid').clientHeight; }
  var rowH = 0, lastPageH = 0;
  function layout() {
    var g = $('grid'), rows = window.matchMedia('(orientation: portrait)').matches ? 3 : 2;
    var gap = parseFloat(getComputedStyle(g).rowGap) || 14;
    if (!g.clientHeight) return;
    var h = (g.clientHeight - gap * rows) / rows;
    if (Math.abs(h - rowH) > 0.5) {
      var p = lastPageH ? Math.round(g.scrollTop / lastPageH) : 0;
      rowH = h; g.style.gridAutoRows = h + 'px';
      lastPageH = pageH();
      g.scrollTop = p * lastPageH;
    }
  }
  function pager() {
    var g = $('grid');
    if (!g.clientHeight) return;
    layout();
    var pages = Math.max(1, g.children.length / 6), c = Math.min(pages, Math.round(g.scrollTop / pageH()) + 1);
    $('pg').textContent = c + ' / ' + pages;
    $('prev').disabled = c <= 1; $('next').disabled = c >= pages;
  }
  function turn(d) {
    var g = $('grid'), c = Math.round(g.scrollTop / pageH());
    g.scrollTo({ top: (c + d) * pageH(), behavior: 'smooth' });
  }

  // 有照片顯示照片，沒有就顯示名字最後一個字
  function avatar(p, lg) {
    var a = document.createElement('span'); a.className = 'av' + (lg ? ' lg' : '');
    var src = PHOTOS[p.name];
    if (src && /^data:image\//.test(src)) { var i = document.createElement('img'); i.src = src; i.alt = ''; a.appendChild(i); }
    else a.textContent = p.name.slice(-1);
    return a;
  }

  function load() {
    if (busy || !configured()) return;
    call('getState').then(function (s) {
      if (busy) return;
      people = s.people; classes = s.classes; date = s.date; wd = s.wd;
      showErr('');
      render();
    }).catch(function (e) { if (!/金鑰/.test(e && e.message)) showErr('連不上網路，請告知工作人員'); });
  }
  function loadPhotos() {
    if (!configured()) return;
    call('getPhotos', [PH.ver || '']).then(function (r) {
      if (r.same || !r.photos) return;
      PH = { ver: r.ver, photos: r.photos }; PHOTOS = r.photos; lsSet(K_PHOTOS, PH); render();
    }).catch(function () {});
  }

  // 結果頁。state: wait 處理中 / ok 成功 / fail 失敗
  function result(p, state, msg, sub, buttons, autoHomeMs) {
    $('v-done').setAttribute('data-state', state);
    var av = avatar(p, true); av.id = 'd-av'; $('d-av').replaceWith(av);
    $('d-badge').textContent = state === 'ok' ? '✓' : state === 'fail' ? '✕' : '⋯';
    $('d-who').textContent = p.name;
    $('d-msg').textContent = msg;
    $('d-sub').textContent = sub || '';
    ['retry', 'undo', 'home2'].forEach(function (b) { $(b).hidden = buttons.indexOf(b) < 0; });
    $('undo').textContent = lastHow === '刷臉' ? '🙅 不是我，取消簽到' : '按錯了，取消簽到';
    show('done');
    if (state === 'ok') $('d-av').classList.add('pop');
    clearTimeout(timer);
    if (autoHomeMs) timer = setTimeout(goHome, autoHomeMs);
  }

  function refreshViewsLater() {
    clearTimeout(viewsTimer);
    viewsTimer = setTimeout(function () { call('refreshViews').catch(function () {}); }, 3000);
  }

  // 簽到：先顯示「處理中」，試算表確認寫入後才顯示「簽到成功」
  function checkIn(id, how) {
    var p = find(id);
    if (busy || !p) return;
    lastId = id; lastHow = how;
    if (p.time) { result(p, 'ok', '今天 ' + p.time + ' 已經簽到過了', '', ['undo', 'home2'], 5000); return; }
    busy = true;
    result(p, 'wait', '簽到處理中…', '請稍等，不要離開', []);
    call('checkIn', [id, how]).then(function (r) {
      if (!r.ok) throw new Error(r.error);
      busy = false; p.time = r.time; showErr(''); render();
      var sub = r.time + ' 已記錄' + (how === '刷臉' ? '（刷臉）' : '');
      result(p, 'ok', r.already ? '今天 ' + r.time + ' 已經簽到過了' : '🎉 簽到成功', sub, ['undo', 'home2'], how === '刷臉' ? 7000 : 5000);
      refreshViewsLater();
    }).catch(function (e) {
      busy = false;
      retryFn = function () { checkIn(id, how); };
      result(p, 'fail', '還沒有簽到成功', '請按「再試一次」，或告知工作人員（' + (e && e.message || '網路問題') + '）', ['retry', 'home2'], 20000);
      load();
    });
  }

  // 取消簽到：同樣等試算表確認後才顯示「已取消」
  function undo() {
    var p = find(lastId);
    if (busy || !p) return;
    if (!p.time) { goHome(); return; }
    var byFace = lastHow === '刷臉';
    busy = true;
    result(p, 'wait', '取消處理中…', '請稍等', []);
    call('undoCheckIn', [p.id]).then(function (r) {
      if (!r.ok) throw new Error(r.error);
      busy = false; p.time = ''; showErr(''); render();
      if (byFace) blocked[p.id] = Date.now() + BLOCK_AFTER_UNDO;
      result(p, 'ok', '已取消簽到', byFace ? '請回首頁，點自己的名字簽到' : '可以回首頁重新點選正確的名字', ['home2'], 5000);
      refreshViewsLater();
    }).catch(function (e) {
      busy = false;
      retryFn = undo;
      result(p, 'fail', '還沒有取消成功', '請按「再試一次」，或告知工作人員（' + (e && e.message || '網路問題') + '）', ['retry', 'home2'], 20000);
      load();
    });
  }

  // QR 掃描器會像鍵盤一樣打出編號再按 Enter
  var buf = '', bufTimer = null;
  document.addEventListener('keydown', function (e) {
    if (!QR_ENABLED || cur === 'setup' || cur === 'admin') return;
    var m = /^(?:Digit|Numpad)(\d)$/.exec(e.code || ''), ch = m ? m[1] : (/^\d$/.test(e.key) ? e.key : '');
    if (ch) { buf += ch; clearTimeout(bufTimer); bufTimer = setTimeout(function () { buf = ''; }, 1500); return; }
    if (e.key === 'Enter' && buf) {
      var id = buf; buf = '';
      if (busy) return;
      if (find(id)) checkIn(id, 'QR 卡'); else showErr('找不到這張卡（編號 ' + id + '），請改用點選姓名');
    }
  });

  // 手會抖、按很久、手指滑一下都算按到；在名單上往上或往下滑超過約 1 公分就換頁。
  var SLOP = 52;
  var g0 = null, lastDown = 0, firing = false;
  function btnFrom(el) { return el && el.closest ? el.closest('button') : null; }
  function fire(b) {
    if (!b || b.disabled) return;
    firing = true;
    try { b.click(); } finally { firing = false; }
  }
  function pageCount() { return Math.max(1, $('grid').children.length / 6); }
  function goPage(p) {
    p = Math.max(0, Math.min(pageCount() - 1, p));
    $('grid').scrollTo({ top: p * pageH(), behavior: 'smooth' });
  }
  function dragShift(dy) { return dy > SLOP ? dy - SLOP : dy < -SLOP ? dy + SLOP : 0; }
  document.addEventListener('pointerdown', function (e) {
    if (btnFrom(e.target) === $('camRetry')) { g0 = null; return; }
    lastDown = Date.now();
    if (!e.isPrimary) { if (g0 && g0.drag) goPage(g0.page); g0 = null; return; }
    var g = $('grid'), inGrid = !$('v-pick').hidden && !!(e.target.closest && e.target.closest('#grid'));
    g0 = { x: e.clientX, y: e.clientY, btn: btnFrom(e.target), inGrid: inGrid,
           top: g.scrollTop, page: Math.round(g.scrollTop / (pageH() || 1)), drag: false };
  }, true);
  document.addEventListener('pointermove', function (e) {
    var s = g0;
    if (!s || !e.isPrimary || !s.inGrid) return;
    var dx = e.clientX - s.x, dy = e.clientY - s.y;
    if (!s.drag && Math.abs(dy) > SLOP && Math.abs(dy) > Math.abs(dx)) s.drag = true;
    if (s.drag) $('grid').scrollTop = s.top - dragShift(dy);
  }, true);
  document.addEventListener('pointercancel', function () { if (g0 && g0.drag) goPage(g0.page); g0 = null; }, true);
  document.addEventListener('pointerup', function (e) {
    var s = g0; g0 = null;
    if (!s || !e.isPrimary) return;
    var dx = e.clientX - s.x, dy = e.clientY - s.y;
    if (s.drag) { goPage(s.page + (dy < -SLOP ? 1 : dy > SLOP ? -1 : 0)); return; }
    if (Math.sqrt(dx * dx + dy * dy) <= SLOP) { fire(s.btn); return; }
    if (btnFrom(document.elementFromPoint(e.clientX, e.clientY)) === s.btn) fire(s.btn);
  }, true);
  document.addEventListener('click', function (e) {
    if (btnFrom(e.target) === $('camRetry')) return;
    if (!firing && e.detail > 0 && Date.now() - lastDown < 5000) { e.stopPropagation(); e.preventDefault(); }
  }, true);
  document.addEventListener('contextmenu', function (e) { e.preventDefault(); });

  // =====================================================================
  // 刷臉
  // =====================================================================
  var stream = null, camStarting = false, camErr = '', modelsReady = false, modelsLoading = null, camGen = 0, detErrs = 0;
  var G = [], hist = [], lastSeen = 0, blocked = {}, msgTimer = null, times = [], enr = null;

  function enrolledIds() { return Object.keys(FACES).filter(function (id) { return FACES[id] && FACES[id].d && FACES[id].d.length; }); }
  function hours() { return CFG.allDay ? FACE_HOURS_ALL : FACE_HOURS; }
  function inHours() { var t = hhmm(), h = hours(); return t >= h[0] && t < h[1]; }
  function faceActive() { return CFG.faceOn && inHours() && enrolledIds().length > 0 && !!window.faceapi; }
  function rebuildGallery() {
    G = [];
    var known = {}; people.forEach(function (p) { known[p.id] = 1; });
    enrolledIds().forEach(function (id) {
      if (people.length && !known[id]) return;   // 已經不在名單上的人不比對
      FACES[id].d.forEach(function (d) { G.push({ id: id, d: d }); });
    });
  }
  function saveFaces() { if (!lsSet(K_FACES, FACES)) adminMsg('⚠ 這台 iPad 存不下資料（可能開了私密瀏覽）', 'warn'); }
  function dist(a, b) { var s = 0; for (var i = 0; i < 128; i++) { var x = a[i] - b[i]; s += x * x; } return Math.sqrt(s); }
  function match(desc) {
    var best = {};
    for (var i = 0; i < G.length; i++) {
      var g = G[i], d = dist(desc, g.d);
      if (!best[g.id] || d < best[g.id].d) best[g.id] = { id: g.id, d: d };
    }
    var arr = Object.keys(best).map(function (k) { return best[k]; }).sort(function (a, b) { return a.d - b.d; });
    if (!arr.length) return null;
    var a = arr[0], b = arr[1] || { d: 9 };
    return { a: a, m: b.d - a.d, pass: a.d <= TH && b.d - a.d >= MG };
  }

  function camMsg(t, ok, holdMs) {
    if (msgTimer && !holdMs) return;           // 「已簽到」這類訊息先顯示完
    clearTimeout(msgTimer); msgTimer = null;
    $('camMsg').textContent = t; $('camMsg').className = ok ? 'ok' : '';
    if (holdMs) msgTimer = setTimeout(function () { msgTimer = null; $('camMsg').textContent = '📷 站進白框、看著鏡頭也能簽到'; $('camMsg').className = ''; }, holdMs);
  }

  // 應用程式回到前景才開鏡頭。權限被拒時，保留點姓名與手動重開。
  var cameraTicket = 0, pending = null, retryAt = 0, permissionBlocked = false;
  var retryTimer = null, activeVideo = null, permissionHint = false;
  var lastFrameTime = -1, lastFrameAt = 0, playPending = false, lastModelTry = -1e20;
  function wantCamera() {
    return !document.hidden && (cur === 'admin' ||
      (configured() && faceActive() && ['home', 'pick', 'done', 'board'].indexOf(cur) >= 0));
  }
  function visibleVideo() { return cur === 'admin' ? $('v2') : cur === 'home' ? $('v') : null; }
  function retryButton(on) { $('camRetry').hidden = !on; }
  function cameraMessage(s) { camErr = s; camMsg(s, false, 0); logEv(s); }
  // 有新的影格才算有畫面。iPad Safari 15.4 以上用 requestVideoFrameCallback（影格真的送到才會叫），
  // 不支援的才看影片時間有沒有在走。
  var frameSeq = 0, lastCbAt = 0, steadySince = 0;
  function watchFrames(v, mine) {
    frameSeq = 0; lastCbAt = 0;
    if (!v.requestVideoFrameCallback) return;
    var cb = function () {
      if (mine !== stream || v !== activeVideo) return;
      var now = Date.now();
      if (now - lastCbAt > 1500) steadySince = now;   // 中間斷了超過 1.5 秒，「連續正常」重新算
      lastCbAt = now; frameSeq++;
      v.requestVideoFrameCallback(cb);
    };
    v.requestVideoFrameCallback(cb);
  }
  function frameMark(v) { return v.requestVideoFrameCallback ? frameSeq : v.currentTime; }
  function syncVideo() {
    var v = visibleVideo();
    if (activeVideo !== v) {
      if (activeVideo) activeVideo.srcObject = null;
      activeVideo = v; playPending = false; permissionHint = false;
      lastFrameTime = -1; lastFrameAt = Date.now();
    }
    if (!v || !stream || document.hidden) return;
    if (v.srcObject !== stream) {
      v.muted = true; v.playsInline = true; v.srcObject = stream;
      watchFrames(v, stream);
    }
    if (!v.paused || playPending || permissionHint) return;
    var mine = stream;
    playPending = true;
    Promise.resolve().then(function () {
      if (stream !== mine || activeVideo !== v || document.hidden || permissionHint) return;
      return v.play();
    }).then(function () {
      if (stream === mine && v === activeVideo) playPending = false;
    }, function (e) {
      if (stream !== mine || v !== activeVideo || !wantCamera()) return;
      playPending = false;
      if (e && e.name === 'NotAllowedError') {
        permissionHint = true; retryButton(true);
        cameraMessage('影片無法自動播放：點一下螢幕，或點「重新開鏡頭」，也可以點姓名簽到');
        // 先自動試一次：重新整理網頁（這個網頁只試一次，而且 2 分鐘內最多重新整理一次）。
        // Safari 還是要人點的話（例如省電模式），就等有人點螢幕任何地方。
        if (!playRevived) {
          playRevived = true;
          setTimeout(function () { if (permissionHint && stream === mine) revive('影片無法自動播放', true); }, 3000);
        }
      } else logEv('影片播放失敗：' + (e && e.name || '未知'));
    });
  }
  // 有人點螢幕任何地方，就在這個點擊裡直接播放（Safari 只在使用者操作時放行）。
  // 觸控要等手指「放開」才算使用者操作（pointerup／touchend），滑鼠是「按下」就算；
  // 同一下會試兩三次（哪個事件先算數不一定），任何一次成功就好。
  var playRevived = false, tapPlay = null;
  function playFromTap() {
    var v = activeVideo, mine = stream;
    if (!(mine && v)) return false;
    var same = tapPlay && tapPlay.state === 'pending' && Date.now() - tapPlay.at < 1000;
    if (!permissionHint && !same) return false;
    permissionHint = false;
    var me = same ? tapPlay : (tapPlay = { at: Date.now(), state: 'pending', tries: 0 });
    me.tries++;
    function blocked() {
      if (--me.tries > 0 || me.state === 'ok') return;          // 同一下的其他嘗試還在跑，或已經成功
      me.state = 'fail';
      if (mine === stream && v === activeVideo && v.paused) { permissionHint = true; cameraMessage('無法播放，請再點一次，或改點姓名簽到'); }
    }
    try {
      Promise.resolve(v.play()).then(function () {
        me.tries--;
        if (me.state === 'ok') return;
        me.state = 'ok';
        if (mine === stream && v === activeVideo) { camErr = ''; retryButton(false); logEv('點一下後影片開始播放'); }
      }, blocked);
    } catch (e) { blocked(); }
    return true;
  }
  document.addEventListener('pointerup', function (e) { if (e.pointerType !== 'mouse') playFromTap(); }, true);
  document.addEventListener('touchend', playFromTap, true);
  document.addEventListener('pointerdown', function (e) { if (e.pointerType === 'mouse') playFromTap(); }, true);
  function camWanted() {
    var big = faceActive() && configured();
    $('cam').hidden = !big; $('v-home').classList.toggle('cammode', big);
    if (!wantCamera()) {
      if (stream || pending || retryTimer) stopCam();
      return;
    }
    if (stream) syncVideo(); else if (!retryTimer) startCam();
  }
  function stopTracks(s) { if (s) s.getTracks().forEach(function (t) { t.stop(); }); }
  function startCam() {
    if (!wantCamera() || stream || pending || permissionBlocked || Date.now() < retryAt) return;
    if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) {
      if (!permissionBlocked) cameraMessage('請用 iPad 的 Safari 開啟 HTTPS 簽到頁');
      permissionBlocked = true; retryButton(true); return;
    }
    var ticket = ++cameraTicket, timeout;
    try { pending = navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false
    }); } catch (e) { pending = Promise.reject(e); }
    function current() { return ticket === cameraTicket; }
    timeout = setTimeout(function () {
      if (!current()) return;
      ++cameraTicket; pending = null;
      camFail('相機沒有回應');
    }, 12000);
    Promise.resolve(pending).then(function (s) {
      clearTimeout(timeout);
      if (!current()) { stopTracks(s); return; }
      pending = null;
      if (!wantCamera()) { stopTracks(s); return; }
      stream = s; camErr = ''; retryAt = 0; deniedFails = 0; retryButton(false);
      s.getVideoTracks().forEach(function (t) {
        t.addEventListener('ended', function () {
          if (s === stream && wantCamera()) { logEv('鏡頭中斷，重開'); restartCam(); }
        });
      });
      logEv('鏡頭開啟'); camMsg('正在恢復相機畫面…', false, 0);
      syncVideo(); ensureModels(); loop(++camGen);
      if (cur === 'admin') renderAdminStat();
    }, function (e) {
      clearTimeout(timeout);
      if (!current()) return;
      pending = null;
      camFail(e && e.name || '未知');
    });
  }
  // 鏡頭打不開：5 秒後自動再試；連續 2 次就重新整理網頁（剛打開網頁時最穩，2 分鐘內最多一次）。
  // 只有「連續」3 次權限被拒才停下來，等工作人員到 Safari 設定允許相機、再點「重新開鏡頭」；
  // 中間夾著忙碌、逾時這類暫時的故障，就不算連續。
  var camFails = 0, deniedFails = 0;
  function camFail(name) {
    var denied = name === 'NotAllowedError' || name === 'SecurityError';
    camFails++; deniedFails = denied ? deniedFails + 1 : 0;
    retryAt = Date.now() + 5000; retryButton(true);
    cameraMessage(denied ? '相機權限被拒絕：請在 Safari「網站設定」把相機設成「允許」'
      : '鏡頭打不開（' + name + '），自動重試中，也可以點姓名簽到');
    if (deniedFails >= 3) permissionBlocked = true;
    else if (camFails >= 2) revive('鏡頭打不開', true);
    if (cur === 'admin') renderAdminStat();
  }
  function stopCam() {
    resetGate();
    if (enr) abortEnrollment('相機中斷，本輪未儲存。請重新按「登錄」。');
    ++cameraTicket; ++camGen; pending = null; clearTimeout(retryTimer); retryTimer = null; detRun = null; firstFrameAt = 0;
    var old = stream; stream = null; stopTracks(old);
    ['v', 'v2'].forEach(function (id) { $(id).srcObject = null; });
    activeVideo = null; playPending = false; permissionHint = false;
    lastFrameTime = -1; lastFrameAt = 0; hist = []; lastSeen = 0; detErrs = 0;
    clearTimeout(msgTimer); msgTimer = null;
    [$('ov'), $('ov2')].forEach(function (c) { var ctx = c.getContext('2d'); if (ctx) ctx.clearRect(0, 0, c.width, c.height); });
    $('camv').classList.remove('seen');
  }
  function restartCam() {
    stopCam();
    if (wantCamera()) retryTimer = setTimeout(function () { retryTimer = null; camWanted(); }, 350);
  }
  $('camRetry').onclick = function () {
    if (!wantCamera()) return;
    // 這一下已經在試著播放（還在等結果或已成功）就不要關掉鏡頭；上次失敗了就照樣再試
    if (tapPlay && tapPlay.state !== 'fail' && Date.now() - tapPlay.at < 1500) return;
    if (stream && permissionHint && activeVideo) { playFromTap(); return; }
    stopCam(); permissionBlocked = false; retryAt = 0; camFails = 0; deniedFails = 0; startCam();
  };
  // 沒有第一幀也算故障，不能只檢查「曾經播過、後來卡住」。
  // 重開鏡頭 1 分鐘內 2 次都沒畫面，就重新整理網頁。
  var lastHealthAt = 0, noFrame = [], firstFrameAt = 0, detRun = null;
  function camHealth() {
    var now = Date.now(), late = lastHealthAt && now - lastHealthAt > 5000; lastHealthAt = now;
    if (!wantCamera() || retryTimer) return;
    if (!stream) { startCam(); return; }
    var tr = stream.getVideoTracks()[0], v = visibleVideo();
    if (!tr || tr.readyState !== 'live') { logEv('鏡頭斷了，重開'); restartCam(); return; }
    if (!v) return;
    syncVideo();
    if (permissionHint) return;
    if (!modelsReady && !modelsLoading && Date.now() - lastModelTry >= 8000) ensureModels();
    if (!modelsReady && modelsLoading) {
      // 下載中：網路慢沒關係，40 秒完全沒收到資料才重新下載（不重新整理網頁，已下載的檔案留著）
      if (dl.phase === 'dl' && now - dl.lastByteAt > 40000) {
        logEv('辨識檔下載 40 秒沒有進度，重新下載');
        try { dl.ctrl && dl.ctrl.abort(); } catch (e) {}
        dl = { phase: '' }; modelsLoading = null; lastModelTry = now - 8000;
        return;
      }
      // 檔案都到了，啟動辨識程式卻 45 秒沒回來 → 重新整理（2 分鐘內最多一次）
      if (dl.phase === 'init' && now - dl.initAt > 45000) { modelsLoading = null; dl = { phase: '' }; revive('辨識程式啟動沒有回應', true); return; }
      if (!camErr && !permissionHint && !msgTimer) camMsg(modelText(), false, 0);
    }
    if (late) { lastFrameAt = now; return; }   // 這次檢查本身遲到了（辨識程式暖機會卡住畫面幾秒），不算沒畫面
    // 鏡頭有畫面，但辨識超過 20 秒沒回來（綠框不會出現）→ 重新整理（會等簽到寫完）
    if (detRun && detRun.gen === camGen && now - detRun.at > 20000) { detRun = null; revive('辨識沒有回應', true); return; }
    var t = frameMark(v);
    if (!tr.muted && !v.paused && v.readyState >= 2 && v.videoWidth && t > 0 && t !== lastFrameTime) {
      var first = lastFrameTime === -1;
      lastFrameTime = t; lastFrameAt = now;
      if (first) {
        firstFrameAt = now; if (!v.requestVideoFrameCallback) steadySince = now;
        camErr = ''; retryButton(false); logEv('相機畫面已恢復');
        camMsg(modelsReady ? '📷 站進白框、看著鏡頭也能簽到' : modelText(), false, 0);
      } else if (now - steadySince >= 10000 && (camFails || noFrame.length)) {
        camFails = 0; noFrame = [];     // 畫面「連續」正常 10 秒（中間沒斷），才把之前的故障紀錄清掉
      }
    } else {
      if (!v.requestVideoFrameCallback) steadySince = now;   // 這 3 秒沒有新畫面：連續正常重新算
      if (now - lastFrameAt > 6500) {
        noFrame = noFrame.filter(function (x) { return now - x < 60000; }); noFrame.push(now);
        if (noFrame.length >= 2) { noFrame = []; revive('鏡頭一直沒有畫面', true); return; }
        logEv('鏡頭無新影格，重開'); restartCam();
      }
    }
  }
  // 辨識檔約 12.5 MB。下載好的存在 iPad 裡（Cache Storage），之後開機不用再下載。
  // 網路慢不算卡住：只有「40 秒完全沒有收到資料」才重新下載，已下載好的檔案不會重下。
  var MODEL_CACHE = 'minsheng-door-models-v1', MODEL_BYTES = 12474162;
  var MODELS = [['ssdMobilenetv1', 'ssd_mobilenetv1_model'], ['faceLandmark68Net', 'face_landmark_68_model'], ['faceRecognitionNet', 'face_recognition_model']];
  var dl = { phase: '', got: 0, cached: 0, lastByteAt: 0, initAt: 0, ctrl: null, t0: 0 };
  function modelText() {
    if (dl.phase === 'dl' && dl.got > 0) return '下載辨識檔 ' + Math.min(99, Math.round((dl.got + dl.cached) * 100 / MODEL_BYTES)) + '%（第一次比較久，請稍等）';
    if (dl.phase === 'init') return '辨識程式啟動中…';
    return '載入辨識程式…';
  }
  async function openModelCache() { try { return window.caches ? await caches.open(MODEL_CACHE) : null; } catch (e) { return null; } }
  async function modelFile(cache, url, binary) {
    if (cache) {
      try { var hit = await cache.match(url); if (hit) { var b0 = await hit.arrayBuffer(); dl.cached += b0.byteLength; return b0; } } catch (e) {}
    }
    var res = await fetch(url, dl.ctrl ? { signal: dl.ctrl.signal } : {});
    if (!res.ok) throw new Error('HTTP ' + res.status + '：' + url.split('/').pop());
    var want = +(res.headers.get('content-length') || 0), buf;
    if (res.body && res.body.getReader) {
      var reader = res.body.getReader(), parts = [], n = 0;
      for (;;) {
        var r = await reader.read();
        if (r.done) break;
        parts.push(r.value); n += r.value.length; dl.got += r.value.length; dl.lastByteAt = Date.now();
      }
      var u = new Uint8Array(n), o = 0;
      parts.forEach(function (c) { u.set(c, o); o += c.length; });
      buf = u.buffer;
    } else { buf = await res.arrayBuffer(); dl.got += buf.byteLength; dl.lastByteAt = Date.now(); }
    // 有些伺服器傳壓縮過的檔案，content-length 會比實際小；只擋「收到的比較少」
    if (want && buf.byteLength < want) throw new Error('檔案沒有下載完整：' + url.split('/').pop());
    if (cache) { try { await cache.put(url, new Response(buf.slice(0), { headers: { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' } })); } catch (e) {} }
    return buf;
  }
  function ensureModels() {
    if (modelsReady || modelsLoading || !window.faceapi) return modelsLoading;
    lastModelTry = Date.now();
    var base = new URL('.', location.href).href;
    dl = { phase: 'dl', got: 0, cached: 0, lastByteAt: Date.now(), initAt: 0, ctrl: window.AbortController ? new AbortController() : null, t0: Date.now() };
    var mine = dl, canMap = !!(faceapi.tf && faceapi.tf.io && faceapi.tf.io.decodeWeights && faceapi.nets.ssdMobilenetv1.loadFromWeightMap);
    modelsLoading = (async function () {
      if (!canMap) {   // 舊版 face-api 沒有這些功能：照原本的方式載入
        mine.phase = 'init'; mine.initAt = Date.now();
        var b = base.replace(/\/$/, '');
        await Promise.all(MODELS.map(function (m) { return faceapi.nets[m[0]].loadFromUri(b); }));
        return;
      }
      var cache = await openModelCache(), maps = [];
      for (var i = 0; i < MODELS.length; i++) {
        var man = JSON.parse(new TextDecoder().decode(await modelFile(cache, base + MODELS[i][1] + '-weights_manifest.json', false)));
        var specs = [], bufs = [];
        for (var g = 0; g < man.length; g++) {
          specs = specs.concat(man[g].weights);
          for (var k = 0; k < man[g].paths.length; k++) bufs.push(new Uint8Array(await modelFile(cache, base + man[g].paths[k], true)));
        }
        var all = new Uint8Array(bufs.reduce(function (a, x) { return a + x.length; }, 0)), at = 0;
        bufs.forEach(function (x) { all.set(x, at); at += x.length; });
        maps.push([MODELS[i][0], specs, all.buffer]);
      }
      mine.phase = 'init'; mine.initAt = Date.now();
      try {
        maps.forEach(function (m) { faceapi.nets[m[0]].loadFromWeightMap(faceapi.tf.io.decodeWeights(m[2], m[1])); });
      } catch (e) {   // 存在 iPad 裡的檔案壞了：清掉，下次重新下載
        try { if (window.caches) await caches.delete(MODEL_CACHE); } catch (e2) {}
        throw e;
      }
    })().then(function () {
      if (dl !== mine) return;
      modelsReady = true; dl.phase = 'done';
      logEv('辨識程式載入完成（' + (mine.got ? '下載 ' + (mine.got / 1048576).toFixed(1) + ' MB' : '用 iPad 裡存好的檔案') + '，' + Math.round((Date.now() - mine.t0) / 1000) + ' 秒）');
      if (stream && !camErr) camMsg('📷 站進白框、看著鏡頭也能簽到');
      if (cur === 'admin') renderAdminStat();
    }).catch(function (e) {
      if (dl !== mine) return;   // 已經被看門狗換掉了
      modelsLoading = null; dl.phase = '';
      var msg = e && e.message || String(e);
      logEv('辨識檔載入失敗：' + msg.slice(0, 40));
      camMsg('辨識檔載入失敗，稍後自動再試');
      adminMsg('辨識模型載入失敗：' + msg, 'warn');
    });
    return modelsLoading;
  }

  async function loop(gen) {
    var opts = new faceapi.SsdMobilenetv1Options({ minConfidence: 0.5, maxResults: 4 });   // 最多同時看 4 張臉
    var analyzedVideo = null, analyzedFrame = -1;
    while (stream && gen === camGen && !document.hidden) {
      var admin = cur === 'admin', home = cur === 'home' && !busy && faceActive();
      if (!modelsReady || !(admin || home)) { await sleep(300); continue; }
      var v = $(admin ? 'v2' : 'v'), ov = $(admin ? 'ov2' : 'ov');
      if (v.paused || v.readyState < 2 || !v.videoWidth || !stream.getVideoTracks().some(function (t) { return t.readyState === 'live' && !t.muted; })) { await sleep(200); continue; }
      var mark = frameMark(v);
      if (!(mark > 0) || (v === analyzedVideo && mark === analyzedFrame)) { await sleep(100); continue; }
      analyzedVideo = v; analyzedFrame = mark;
      var t0 = performance.now(), f = null, selected, faces = [];
      try {
        detRun = { gen: gen, at: Date.now() };
        faces = await faceapi.detectAllFaces(v, opts).withFaceLandmarks().withFaceDescriptors();
        if (detRun && detRun.gen === gen) detRun = null;
        if (!stream || gen !== camGen || document.hidden) break;
        if (v !== visibleVideo() || v.paused || v.readyState < 2 ||
            !stream.getVideoTracks().some(function (t) { return t.readyState === 'live' && !t.muted; })) continue;
        if (!admin && (cur !== 'home' || busy || !faceActive())) continue;
        selected = selectZoneFace(faces, v.videoWidth, v.videoHeight, admin, Date.now());
        f = selected.face;
        var size = f ? f.detection.box.width / v.videoWidth : 0;
        drawBox(ov, v, f, selected.state);
        detErrs = 0;
      }
      catch (e) {   // 辨識一直出錯（iPad 睡眠後繪圖資源被收走）→ 重新整理頁面
        if (detRun && detRun.gen === gen) detRun = null;
        if (!stream || gen !== camGen || document.hidden) break;
        if (++detErrs >= 5) { detErrs = 0; revive('辨識程式出錯', true); }
        await sleep(1000); continue;
      }
      if (!stream || gen !== camGen) break;
      times.push(performance.now() - t0); if (times.length > 20) times.shift();
      if (cur === 'admin' && admin) applyEnrollmentFrame(selected, size);
      else if (cur === 'home' && home) applyZoneResult(selected);
      await sleep(f ? 60 : 250);
    }
  }
  // ===== 白框：只認站在框裡的那一位 =====
  // 框在畫面中央（左右對稱，鏡像不影響），現場把它對準地上的站立貼紙。
  // 簽到：框裡只有一位、同一張臉連續穩定出現，才開始比對；比對要連續 3 次都認成同一人才簽到。
  //       框裡同時兩位 → 清掉累積、不簽；其中一位離開後，留下的那位重新開始算。框外的人不管。
  // 登錄：畫面裡不只一位就暫停取樣；人換了或離開了，這一輪整個不存，要工作人員再按一次「登錄」。
  var ZONE = { x: .30, y: .13, w: .40, h: .75 };
  var ZONE_STABLE_MS = 650;    // 進框後要穩定這麼久才比對
  var ZONE_GAP_MS = 1200;      // 框裡的人偶爾一兩格沒偵測到（眨眼、轉頭），這段時間內當作他還在
  var SAME_FACE = 0.45;        // 跟上一格比，臉部特徵差這麼多以內才算同一個人（換人通常差 0.6 以上）
  var targetTrack = null;
  function resetGate() { targetTrack = null; hist = []; }
  function abortEnrollment(msg) { if (enr) { enr = null; adminMsg(msg, 'warn'); } }
  function inZone(box, w, h) {
    var cx = (box.x + box.width / 2) / w, cy = (box.y + box.height / 2) / h;
    return cx >= ZONE.x && cx <= ZONE.x + ZONE.w && cy >= ZONE.y && cy <= ZONE.y + ZONE.h;
  }
  function goodDesc(f) { return f.descriptor && f.descriptor.length === 128 && Array.prototype.every.call(f.descriptor, Number.isFinite); }
  function continuesTrack(track, face, now) {
    var a = track.box, b = face.detection.box, ratio = b.width / a.width;
    var dx = (b.x + b.width / 2) - (a.x + a.width / 2), dy = (b.y + b.height / 2) - (a.y + a.height / 2);
    return now - track.last <= ZONE_GAP_MS && ratio >= .60 && ratio <= 1.65 &&
      Math.hypot(dx, dy) < Math.max(a.width, b.width) * .72 && goodDesc(face) && dist(track.desc, face.descriptor) <= SAME_FACE;
  }
  function follow(track, face, now) { track.box = face.detection.box; track.desc = Array.from(face.descriptor); track.last = now; track.n++; }
  function selectZoneFace(faces, w, h, admin, now) {
    var none = function (state) { return { state: state, face: null }; };
    // 只算「真的像臉、而且不是遠處小小一張」的：遠處路人、海報、衣服花紋不算
    var real = (faces || []).filter(function (f) { return f && f.detection && f.detection.box && f.detection.score >= MIN_SCORE; });
    if (admin) {
      var near = real.filter(function (f) { return f.detection.box.width / w >= MIN_FACE; });
      if (near.length > 1) {
        // 登錄時畫面裡不只一位：暫停取樣；原本那位還在，就繼續跟著他（陪同者退開後可以接著拍）
        if (targetTrack) { var same = near.filter(function (f) { return continuesTrack(targetTrack, f, now); })[0]; if (same) follow(targetTrack, same, now); }
        return none('admin-multi');
      }
    }
    var inside = real.filter(function (f) { return inZone(f.detection.box, w, h) && f.detection.box.width / w >= MIN_FACE * 0.7; });
    if (!admin && inside.length > 1) { targetTrack = null; hist = []; return none('multi'); }
    if (!inside.length) {
      if (targetTrack && now - targetTrack.last <= ZONE_GAP_MS) return none('gap');
      var had = !!targetTrack; targetTrack = null; hist = [];
      return none(had ? 'lost' : 'empty');
    }
    var f = inside[0];
    if (!goodDesc(f)) return none('low-quality');
    if (targetTrack && !continuesTrack(targetTrack, f, now)) { targetTrack = null; hist = []; return none('changed'); }
    if (f.detection.box.width / w < MIN_FACE) {   // 在框裡但站太遠：先跟著，等他走近
      if (targetTrack) follow(targetTrack, f, now);
      return none('far');
    }
    if (!targetTrack) targetTrack = { box: f.detection.box, desc: Array.from(f.descriptor), since: now, last: now, n: 0 };
    follow(targetTrack, f, now);
    if (targetTrack.n < 3 || now - targetTrack.since < ZONE_STABLE_MS) return none('steady');
    return { state: 'ready', face: f };
  }
  function drawBox(ov, v, f, state) {
    ov.width = v.videoWidth; ov.height = v.videoHeight;
    var g = ov.getContext('2d'); if (!g) throw new Error('CanvasUnavailable');
    g.clearRect(0, 0, ov.width, ov.height);
    if (ov.id === 'ov') $('camv').classList.toggle('seen', state === 'ready');
    g.lineWidth = Math.max(4, ov.width / 165);
    g.strokeStyle = '#17202a';
    g.strokeRect(ZONE.x * ov.width, ZONE.y * ov.height, ZONE.w * ov.width, ZONE.h * ov.height);
    g.lineWidth = Math.max(2, ov.width / 330);
    g.strokeStyle = state === 'multi' || state === 'admin-multi' ? '#ffd34f' : '#ffffff';
    g.strokeRect(ZONE.x * ov.width, ZONE.y * ov.height, ZONE.w * ov.width, ZONE.h * ov.height);
    if (!f) return;
    var b = f.detection.box;
    g.lineWidth = Math.max(4, ov.width / 160); g.strokeStyle = '#2f9e5f';
    g.strokeRect(b.x, b.y, b.width, b.height);
  }
  function applyEnrollmentFrame(sel, size) {
    if (!enr) return;
    var n = enr.got.length;
    if ((sel.state === 'changed' || sel.state === 'lost') && n) {
      abortEnrollment('人換了或離開了，這一輪沒有儲存。請確認是本人後，再按一次「登錄」。'); return;
    }
    if (sel.state === 'admin-multi') { adminMsg('畫面裡不只一個人，先暫停：請陪同的人退到鏡頭外（' + n + '/5）', 'warn'); return; }
    if (sel.state === 'ready') { enrFrame(sel.face, size); return; }
    if (sel.state === 'steady' || sel.state === 'gap') return;
    if (sel.state === 'far') { adminMsg('請靠近一點（' + n + '/5）'); return; }
    enrFrame(null, 0);
  }
  var missSince = 0;
  function applyZoneResult(result) {
    if (result.state === 'gap') return;                 // 漏一格：什麼都不改，等下一格
    if (result.state !== 'ready') {
      missSince = 0; hist = [];
      if (result.state === 'multi') camMsg('一次一位：請一位先退出白框');
      else if (result.state === 'changed') camMsg('換人了，請看著鏡頭稍等一下');
      else if (result.state === 'steady') camMsg('請看著鏡頭，稍等一下');
      else if (result.state === 'far') camMsg('請靠近一點');
      else if (result.state === 'low-quality') camMsg('請對準白框看鏡頭，或點姓名簽到');
      else camMsg('📷 站進白框、看著鏡頭也能簽到');
      return;
    }
    var now = Date.now(), r = match(Array.from(result.face.descriptor));
    if (!r || !r.pass) {
      hist = [];
      if (!missSince) missSince = now;
      if (now - missSince > 2500) camMsg('還認不出來：請看著鏡頭，或點自己的名字簽到');
      return;
    }
    missSince = 0;
    var key = r.a.id;
    if (hist.length && hist[hist.length - 1] !== key) hist = [];
    hist.push(key);
    if (hist.length < NEED) return;
    hist = [];
    var p = find(key);
    if (!p) return;
    if (blocked[p.id] && now < blocked[p.id]) { camMsg('請點自己的名字簽到', false, 4000); return; }
    if (p.time) { camMsg('✓ ' + p.name + ' 今天 ' + p.time + ' 已經簽到了', true, 4000); return; }
    checkIn(p.id, '刷臉');
  }

  // ===== 工作人員設定：在首頁「民生日照中心」那行字上「連點 3 下」，或「按住 3 秒」（手指滑動也沒關係）=====
  var pressT = null, taps = [], tt = $('title');
  tt.addEventListener('pointerdown', function (e) {
    clearTimeout(pressT); pressT = setTimeout(openAdmin, 3000);
    try { tt.setPointerCapture(e.pointerId); } catch (x) {}   // 手指滑出字的範圍也繼續算
  });
  tt.addEventListener('pointerup', function () {
    clearTimeout(pressT);
    if (cur !== 'home') return;
    var now = Date.now();
    taps = taps.filter(function (t) { return now - t < 3000; }); taps.push(now);
    if (taps.length >= 3) { taps = []; openAdmin(); }
  });
  tt.addEventListener('pointercancel', function () { clearTimeout(pressT); });
  var aFilter = '全部', aSel = null;
  function openAdmin() { if (busy) return; clearTimeout(timer); enr = null; aSel = null; show('admin'); renderAdmin(); adminMsg('先確認本人，畫面只留一位，再按「登錄」。需要戴口罩時可改點姓名。'); }
  function adminMsg(t, cls) { var el = $('aMsg'); el.textContent = t; el.className = 'amsg' + (cls ? ' ' + cls : ''); }
  function renderAdminStat() {
    var ids = enrolledIds(), inRoster = people.filter(function (p) { return FACES[p.id] && FACES[p.id].d.length; }).length;
    var avg = times.length ? Math.round(times.reduce(function (a, b) { return a + b; }, 0) / times.length) : 0;
    $('faceTog').textContent = CFG.faceOn ? '開' : '關'; $('faceTog').classList.toggle('on', !!CFG.faceOn);
    $('hourTog').textContent = CFG.allDay ? '全天' : '只有上午'; $('hourTog').classList.toggle('on', true);
    $('aStat').textContent = [
      '已登錄 ' + inRoster + ' / ' + people.length + ' 位學員' + (ids.length > inRoster ? '（另有 ' + (ids.length - inRoster) + ' 位已不在名單上）' : ''),
      '刷臉時段 ' + hours()[0] + '–' + hours()[1] + '（現在' + (inHours() ? '在' : '不在') + '時段內）',
      '鏡頭：' + (stream ? '已開啟' : camErr || '未開啟') + '；辨識程式：' + (modelsReady ? '已載入' : !window.faceapi ? '程式檔沒有載入（已重試 ' + faTries + ' 次）' : modelText()) + (avg ? '；每次約 ' + avg + ' 毫秒' : ''),
      '標準：距離 ≤ ' + TH + '、差距 ≥ ' + MG + '、5 次中 ' + NEED + ' 次',
      '程式版本：' + VERSION + '（' + browserVer() + '）　上次自動重新整理：' + (ssGet('door_revive') || '沒有'),
      '最近紀錄：' + ((lsGet('minsheng-door-events', []) || []).slice(-6).join('、') || '沒有')
    ].join('\n');
    var t = testImportable();
    $('import').hidden = !t.match.length;
    $('import').textContent = '匯入測試頁的登錄資料（' + t.match.length + ' 位）';
  }
  function renderAdmin() {
    renderAdminStat();
    $('achips').innerHTML = '';
    ['全部'].concat(classes).forEach(function (c) {
      var b = document.createElement('button'); b.className = 'chip' + (c === aFilter ? ' on' : ''); b.textContent = c;
      b.onclick = function () { aFilter = c; renderAdmin(); }; $('achips').appendChild(b);
    });
    var box = $('alist'), keep = box.scrollTop; box.innerHTML = '';
    people.filter(function (p) { return aFilter === '全部' || p.cls === aFilter; }).forEach(function (p) {
      var n = FACES[p.id] ? FACES[p.id].d.length : 0;
      var row = document.createElement('div'); row.className = 'ap' + (aSel === p.id ? ' cur' : '');
      var nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = p.name;
      var st = document.createElement('span'); st.className = 'st' + (n ? ' y' : ''); st.textContent = n ? '✓ 已登錄 ' + n + ' 筆' : '未登錄';
      var go = document.createElement('button'); go.className = 'ghost sm'; go.textContent = n ? '再登錄' : '登錄';
      go.onclick = function () { enrStart(p); };
      row.appendChild(avatar(p)); row.appendChild(nm); row.appendChild(st); row.appendChild(go);
      if (n) {
        var del = document.createElement('button'); del.className = 'ghost sm danger'; del.textContent = '刪除';
        del.onclick = function () { twoStep(del, '刪除', function () { delete FACES[p.id]; saveFaces(); rebuildGallery(); renderAdmin(); camWanted(); adminMsg('已刪除 ' + p.name + ' 的臉部資料', 'ok'); }); };
        row.appendChild(del);
      }
      box.appendChild(row);
    });
    box.scrollTop = keep;
  }
  function twoStep(btn, label, fn) {
    if (!btn.classList.contains('arm')) {
      btn.classList.add('arm'); btn.textContent = '再按一次確認';
      setTimeout(function () { btn.classList.remove('arm'); btn.textContent = label; }, 3000);
      return;
    }
    btn.classList.remove('arm'); btn.textContent = label; fn();
  }
  function frontal(f) {
    var p = f.landmarks.positions, le = p[36], re = p[45], nose = p[30];
    var mid = (le.x + re.x) / 2, w = Math.abs(re.x - le.x);
    return w > 0 && Math.abs(nose.x - mid) / w < 0.18;
  }
  function enrStart(p) {
    if (!stream) { adminMsg('鏡頭還沒開啟：' + (camErr || '請稍等幾秒再按'), 'warn'); startCam(); return; }
    if (!modelsReady) { adminMsg('辨識程式還在載入，請稍等幾秒再按', 'warn'); return; }
    resetGate();
    enr = { id: p.id, name: p.name, got: [], last: 0, start: Date.now() };
    aSel = p.id; renderAdmin();
    adminMsg('請 ' + p.name + ' 正對 iPad、看著螢幕…（0/5）');
  }
  function enrFrame(f, size) {
    if (!enr) return;
    var now = Date.now(), avg = times.length ? times.reduce(function (a, b) { return a + b; }, 0) / times.length : 0;
    if (now - enr.start > Math.max(25000, 12 * avg)) { finishEnr(); return; }
    if (!f) { adminMsg('沒有看到臉，請 ' + enr.name + ' 站到 iPad 前面（' + enr.got.length + '/5）'); return; }
    if (size < MIN_FACE * 1.3) { adminMsg('請靠近一點（' + enr.got.length + '/5）'); return; }
    if (f.detection.score < 0.8 || !frontal(f)) { adminMsg('請看著螢幕、頭擺正（' + enr.got.length + '/5）'); return; }
    if (now - enr.last < 600) return;
    enr.got.push(Array.from(f.descriptor).map(function (x) { return Math.round(x * 10000) / 10000; }));
    enr.last = now;
    adminMsg('拍到 ' + enr.got.length + ' / 5，請 ' + enr.name + ' 繼續看著螢幕', 'ok');
    if (enr.got.length >= 5) finishEnr();
  }
  function finishEnr() {
    var e = enr; enr = null;
    if (!e || e.got.length < 3) { adminMsg('時間到，只拍到 ' + (e ? e.got.length : 0) + ' 次，沒有存。請再按一次「登錄」。', 'warn'); return; }
    // 先檢查：這張臉是不是跟別人很像（可能選錯人）
    var near = null;
    Object.keys(FACES).forEach(function (id) {
      if (id === e.id) return;
      FACES[id].d.forEach(function (d) { e.got.forEach(function (x) { var v = dist(x, d); if (!near || v < near.d) near = { id: id, d: v }; }); });
    });
    if (near && near.d < TH) {
      adminMsg('這批臉部資料與其他人太像，未儲存；舊資料不變。請確認身分後重新登錄。', 'warn');
      return;
    }
    var old = FACES[e.id] ? FACES[e.id].d : [];
    FACES[e.id] = { n: e.name, d: old.concat(e.got).slice(-MAX_PER_PERSON) };
    saveFaces(); rebuildGallery(); renderAdmin(); camWanted();
    adminMsg('✔ ' + e.name + ' 登錄完成（共 ' + FACES[e.id].d.length + ' 筆）', 'ok');
  }
  // 測試頁（facetest）登錄過的人：姓名和名單完全相同才匯入
  function testImportable() {
    var t = lsGet(K_TEST, null), match = [], skip = [];
    if (!t || !t.faces) return { match: match, skip: skip };
    Object.keys(t.faces).forEach(function (name) {
      var p = people.filter(function (x) { return x.name === name; })[0];
      if (p && !(FACES[p.id] && FACES[p.id].imported)) match.push({ p: p, d: t.faces[name] }); else if (!p) skip.push(name);
    });
    return { match: match, skip: skip };
  }
  $('import').onclick = function () {
    var t = testImportable();
    t.match.forEach(function (m) {
      var old = FACES[m.p.id] ? FACES[m.p.id].d : [];
      FACES[m.p.id] = { n: m.p.name, d: old.concat(m.d).slice(-MAX_PER_PERSON), imported: 1 };
    });
    saveFaces(); rebuildGallery(); renderAdmin(); camWanted();
    adminMsg('✔ 已匯入：' + t.match.map(function (m) { return m.p.name; }).join('、') + (t.skip.length ? '。不在名單上、沒有匯入：' + t.skip.join('、') : ''), 'ok');
  };
  $('faceTog').onclick = function () { CFG.faceOn = !CFG.faceOn; saveCfg(); renderAdminStat(); camWanted(); };
  $('hourTog').onclick = function () { CFG.allDay = !CFG.allDay; saveCfg(); renderAdminStat(); camWanted(); };
  $('wipe').onclick = function () {
    var b = $('wipe');
    twoStep(b, '全部清除臉部資料', function () { FACES = {}; try { localStorage.removeItem(K_FACES); } catch (e) {} rebuildGallery(); renderAdmin(); camWanted(); adminMsg('已清除這台 iPad 上所有臉部資料', 'ok'); });
  };
  $('unset').onclick = function () {
    var b = $('unset');
    twoStep(b, '清除這台 iPad 的連線設定', function () { CFG = { faceOn: CFG.faceOn }; saveCfg(); try { localStorage.removeItem(K_PHOTOS); } catch (e) {} PHOTOS = {}; PH = { ver: '', photos: {} }; people = []; show('setup'); });
  };
  $('ahome').onclick = function () { enr = null; goHome(); };

  // ===== 第一次設定（貼上連結）=====
  $('setupSave').onclick = function () {
    var s = parseSetup($('setupLink').value.trim());
    if (!s) { $('setupMsg').textContent = '連結不對，請貼上信裡完整的設定連結'; return; }
    CFG.url = s.url; CFG.key = s.key; saveCfg(); $('setupLink').value = '';
    start();
  };

  // 鏡頭框的長寬比跟著鏡頭畫面（iPad 直放時畫面是直的），整個畫面都看得到
  ['v', 'v2'].forEach(function (id) {
    var v = $(id), box = v.parentNode;
    var fit = function () { if (v.videoWidth && v.videoHeight) box.style.setProperty('--camar', (v.videoWidth / v.videoHeight).toFixed(4)); };
    v.addEventListener('loadedmetadata', fit); v.addEventListener('resize', fit);
  });

  // ===== 開始 =====
  $('go').onclick = function () { render(); show('pick'); $('grid').scrollTop = 0; pager(); };
  $('prev').onclick = function () { turn(-1); }; $('next').onclick = function () { turn(1); };
  $('grid').addEventListener('scroll', pager);
  window.addEventListener('resize', pager);
  $('back').onclick = goHome; $('home2').onclick = goHome; $('bhome').onclick = goHome; $('undo').onclick = undo;
  $('retry').onclick = function () { if (retryFn) retryFn(); };
  // ===== iPad 鎖定／喚醒：重新開鏡頭，不在每次切回前景時重整網頁 =====
  var beat = Date.now(), lastResume = -1e20, reloading = false;
  function ssGet(k) { try { return sessionStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function revive(why, guard) {
    if (reloading || document.hidden) return;
    if (busy) { setTimeout(function () { revive(why, guard); }, 1000); return; }   // 正在簽到就等它送完
    var last = +ssGet('door_revive_at') || 0;
    // 不會一直重新整理：1 分鐘內最多一次（出錯造成的 2 分鐘一次），太密就只重開鏡頭
    if (Date.now() - last < (guard ? 120000 : 60000)) { logEv(why + '，重開鏡頭'); restartCam(); return; }
    reloading = true;
    logEv(why + ' → 重新整理');
    try {
      sessionStorage.setItem('door_revive_at', String(Date.now()));
      sessionStorage.setItem('door_revive', hhmm() + '（' + why + '）');
    } catch (e) {}
    location.reload();
  }
  function resumeCamera(reason, forceRestart) {
    if (document.hidden) return;
    var now = Date.now();
    if (forceRestart && now - lastResume < 750) return;
    lastResume = now; beat = now;
    logEv(reason);
    if (forceRestart && (stream || pending)) restartCam(); else camWanted();
    load(); keepAwake();
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { logEv('畫面關上'); stopCam(); releaseAwake(); return; }
    resumeCamera('畫面打開', false);
  });
  window.addEventListener('pagehide', function () { stopCam(); releaseAwake(); });
  window.addEventListener('pageshow', function (e) { if (e.persisted) resumeCamera('回到簽到頁', false); });
  window.addEventListener('focus', function () {
    if (Date.now() - beat > 15000) resumeCamera('從睡眠醒來', true);
    else if (!document.hidden && !retryTimer) camWanted();
  });
  setInterval(function () {
    var now = Date.now(), gap = now - beat; beat = now;
    if (gap > 15000) resumeCamera('從睡眠醒來', true);
  }, 2000);
  setInterval(camHealth, 3000);

  // 刷臉時段內讓螢幕不要自動變暗、鎖定（iPad 支援才有效）
  var wake = null;
  function keepAwake() {
    if (wake || document.hidden || !faceActive() || !(navigator.wakeLock && navigator.wakeLock.request)) return;
    navigator.wakeLock.request('screen').then(function (w) {
      wake = w; w.addEventListener('release', function () { if (wake === w) wake = null; });
    }).catch(function () {});
  }
  function releaseAwake() { if (wake) { try { wake.release(); } catch (e) {} wake = null; } }
  document.addEventListener('pointerdown', keepAwake);

  function start() {
    if (!configured()) { show('setup'); return; }
    show('home'); load(); loadPhotos();
  }
  start();
  setInterval(load, 60000);
  setInterval(function () {
    setClock(); camWanted();
    if (faceActive()) keepAwake(); else releaseAwake();
    if (cur === 'admin') renderAdminStat();
  }, 10000);
  setInterval(loadPhotos, 6 * 3600000);
})();
