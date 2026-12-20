/* 勤洋金流 App（PWA）
 * 資料都在 Google Sheet，透過 Apps Script API 讀寫；計算邏輯在 calc.js（與後端共用）。
 */
(function () {
  'use strict';

  var LS = { url: 'qy_api_url', token: 'qy_token', cache: 'qy_cache', stocks: 'qy_stocklist' };
  var PAGE = 30;
  var S = {
    cfg: { url: localStorage.getItem(LS.url) || '', token: localStorage.getItem(LS.token) || '' },
    data: null, tab: localStorage.getItem('qy_tab') || 'dashboard', broker: null, stockView: 'open',
    filters: {}, shown: {}, offline: false, loading: false, syncedAt: null, stockList: null,
    reportYear: null, reportTable: false
  };
  var TABS = [
    ['dashboard', '📊', '總覽'], ['loan', '🏦', '放貸'], ['interest', '💰', '利息'],
    ['account', '🧾', '帳目'], ['stock', '📈', '證券'], ['report', '📑', '報表'], ['fund','📅','用款']
  ];
  var CAT = Calc.CATEGORY_LABELS;

  // ========================= 小工具 =========================
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function n(v) { return Calc.num(v); }
  function money(v, sign) {
    var x = Math.round(n(v));
    var s = Math.abs(x).toLocaleString('zh-TW');
    if (x < 0) return '-' + s;
    return (sign && x > 0 ? '+' : '') + s;
  }
  function pct(v) { return (v > 0 ? '+' : '') + v.toFixed(1) + '%'; }
  function tone(v) { return v > 0 ? 'pos' : v < 0 ? 'neg' : ''; }
  function localToday() {
    return taipei(new Date());
  }
  function today() { return localToday(); }
  function settings() { return (S.data && S.data.settings) || {}; }
  function threshold() { return n(settings().maintThreshold) || 130; }
  function brokers() { return (S.data && S.data.brokers) || []; }
  function brokerName(id) { var b = brokers().filter(function (x) { return x.id === id; })[0]; return b ? b.name : id; }
  function priceOf(code) { var p = code && S.data.prices && S.data.prices[code]; return p ? p.price : null; }
  function qtyText(r) { return (r.qty === null || r.qty === '' ? '' : r.qty) + (r.unit || ''); }

  var toastTimer;
  function toast(msg, err) {
    var t = $('#toast');
    t.textContent = msg;
    t.className = 'toast show' + (err ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = 'toast'; }, err ? 4200 : 2200);
  }
  function busy(on, text) {
    var el = $('#busy');
    if (!on) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement('div');
      el.id = 'busy'; el.className = 'busy';
      document.body.appendChild(el);
    }
    el.innerHTML = '<div class="box"><span class="spinner"></span>' + esc(text || '處理中…') + '</div>';
  }

  // ========================= API =========================
  function api(action) {
    var args = Array.prototype.slice.call(arguments, 1);
    if (window.__mockApi) return window.__mockApi(action, args, S.cfg.token);
    return fetch(S.cfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token: S.cfg.token, action: action, args: args })
    }).then(function (res) {
      if (!res.ok) throw new Error('連線失敗（' + res.status + '）');
      return res.json();
    }).then(function (j) {
      if (!j.ok) { var e = new Error(j.error || '發生錯誤'); e.code = j.code; throw e; }
      return j;
    });
  }

  function setData(data) {
    if(data.guest){
      if(S.data?.member?.rev!==data.member?.rev)closeSheet();
      if(!S.data?.guest)S.tab='fund';
      localStorage.removeItem(LS.cache);
    }
    S.data = data;
    S.syncedAt = new Date();
    S.offline = false;
    if(!data.guest) try { localStorage.setItem(LS.cache, JSON.stringify({ at: Date.now(), data: data })); } catch (e) { /* 空間不足就算了 */ }
    if (!S.broker || !brokers().some(function (b) { return b.id === S.broker; })) S.broker = brokers()[0] ? brokers()[0].id : null;
  }

  function refresh(showBusy) {
    if (S.loading) return Promise.resolve();
    S.loading = true;
    if (showBusy) busy(true, '讀取資料…');
    renderStatus();
    return api('getAll').then(function (j) {
      setData(j.data);
      render();
    }).catch(function (e) {
      if (e.code === 'AUTH') { closeSheet();S.data=null;localStorage.removeItem(LS.cache); toast('存取金鑰錯誤，請重新設定', true); S.cfg.token = ''; localStorage.removeItem(LS.token); render(); return; }
      S.offline = true;
      toast('無法連線：' + e.message, true);
    }).then(function () {
      S.loading = false;
      busy(false);
      renderStatus();
    });
  }

  /** 寫入動作：成功後用回傳的最新資料重畫畫面 */
  function write(action, args, okMsg) {
    busy(true, '儲存中…');
    return api.apply(null, [action].concat(args)).then(function (j) {
      setData(j.data);
      closeSheet();
      render();
      if (okMsg) toast(okMsg);
      return j.result;
    }).catch(function (e) {
      toast(e.message, true);
      throw e;
    }).then(function (r) { busy(false); return r; }, function (e) { busy(false); throw e; });
  }

  function loadStockList() {
    if (S.stockList) return Promise.resolve(S.stockList);
    try {
      var c = JSON.parse(localStorage.getItem(LS.stocks) || 'null');
      if (c && Date.now() - c.at < 7 * 86400000 && c.list.length) { S.stockList = c.list; return Promise.resolve(c.list); }
    } catch (e) { /* 忽略 */ }
    return api('stockList').then(function (j) {
      S.stockList = j.data;
      try { localStorage.setItem(LS.stocks, JSON.stringify({ at: Date.now(), list: j.data })); } catch (e) { /* 忽略 */ }
      return j.data;
    }).catch(function () { return []; });
  }

  // ========================= 底部彈出視窗 =========================
  function openSheet(title, html, mount) {
    closeSheet();
    var bd = document.createElement('div');
    bd.className = 'sheet-backdrop';
    bd.id = 'sheet';
    bd.innerHTML = '<div class="sheet" role="dialog" aria-label="' + esc(title) + '"><div class="sheet-head"><div class="t">' +
      esc(title) + '</div><button type="button" data-close aria-label="關閉">✕</button></div><div class="sheet-body">' + html + '</div></div>';
    bd.addEventListener('click', function (e) { if (e.target === bd || e.target.hasAttribute('data-close')) closeSheet(); });
    document.body.appendChild(bd);
    document.body.style.overflow = 'hidden';
    if (mount) mount($('.sheet-body', bd));
    if(S.data&&!S.data.guest){
      $$('input[type=number]',bd).filter(el=>/amount|margin|fee|tax|principal/i.test(el.name)).forEach(el=>{
        const hint=document.createElement('small');hint.className='hint';el.after(hint);
        const update=()=>hint.textContent=el.value?Number(el.value).toLocaleString('zh-TW',{maximumFractionDigits:6})+' 元':'';
        el.addEventListener('input',update);update();
      });
    }
  }
  function closeSheet() {
    var s = $('#sheet');
    if (s) s.remove();
    document.body.style.overflow = '';
  }

  // ========================= 表單元件 =========================
  function F(label, name, type, value, extra, help) {
    var v = value === null || value === undefined ? '' : value;
    var attrs = extra || '';
    if (type === 'number' && attrs.indexOf('step') < 0) attrs += ' step="any" inputmode="decimal"';
    return '<div class="field"><label for="f-' + name + '">' + esc(label) + '</label>' +
      '<input id="f-' + name + '" name="' + name + '" type="' + (type || 'text') + '" value="' + esc(v) + '" ' + attrs + '>' +
      (help ? '<div class="help">' + help + '</div>' : '') + '</div>';
  }
  function Sel(label, name, opts, value, extra, help) {
    return '<div class="field"><label for="f-' + name + '">' + esc(label) + '</label><select id="f-' + name + '" name="' + name + '" ' + (extra || '') + '>' +
      opts.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(value) ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') +
      '</select>' + (help ? '<div class="help">' + help + '</div>' : '') + '</div>';
  }
  function Seg(name, opts, value) {
    return '<input type="hidden" name="' + name + '" value="' + esc(value) + '"><div class="seg" data-seg="' + name + '">' +
      opts.map(function (o) { return '<button type="button" data-v="' + esc(o[0]) + '" class="' + (o[0] === value ? 'active' : '') + '">' + esc(o[1]) + '</button>'; }).join('') + '</div>';
  }
  function bindSeg(root, onChange) {
    $$('[data-seg]', root).forEach(function (seg) {
      seg.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-v]');
        if (!b) return;
        $$('button', seg).forEach(function (x) { x.classList.toggle('active', x === b); });
        var input = $('input[name="' + seg.getAttribute('data-seg') + '"]', root);
        input.value = b.getAttribute('data-v');
        if (onChange) onChange(input.name, input.value);
      });
    });
  }
  function formObj(form) {
    var o = {};
    $$('input[name], select[name], textarea[name]', form).forEach(function (el) {
      if (el.type === 'checkbox') { if (el.checked) (o[el.name] = o[el.name] || []).push(el.value); }
      else o[el.name] = el.value.trim();
    });
    return o;
  }
  function onSubmit(root, fn) {
    var form = $('form', root);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var btn = $('button[type="submit"]', form);
      if (btn) btn.disabled = true;
      Promise.resolve().then(function () { return fn(formObj(form), form); })
        .catch(function () { /* 已顯示錯誤 */ })
        .then(function () { if (btn) btn.disabled = false; });
    });
  }
  function confirmDelete(msg, action, args) {
    if (!window.confirm(msg + '\n\n刪除後可以到「設定 → 回收桶」復原。')) return;
    write(action, args, '已刪除，可在回收桶復原').catch(function () { /* 已顯示錯誤 */ });
  }

  // ========================= 篩選 =========================
  function filterState(key) {
    if (!S.filters[key]) S.filters[key] = { q: '', from: '', to: '', cat: '', open: false };
    return S.filters[key];
  }
  function filterBar(key, extraHtml) {
    var f = filterState(key);
    var active = f.from || f.to || f.cat;
    return '<div class="filter-bar"><input type="search" placeholder="搜尋…" data-filter="' + key + '" data-k="q" value="' + esc(f.q) + '">' +
      '<button type="button" data-filter-toggle="' + key + '" class="' + (active ? 'on' : '') + '">篩選' + (active ? '・已套用' : '') + '</button></div>' +
      '<div class="filter-more" data-filter-more="' + key + '"' + (f.open ? '' : ' hidden') + '>' +
      '<div class="row2"><div class="field"><label>開始日期</label><input type="date" data-filter="' + key + '" data-k="from" value="' + esc(f.from) + '"></div>' +
      '<div class="field"><label>結束日期</label><input type="date" data-filter="' + key + '" data-k="to" value="' + esc(f.to) + '"></div></div>' +
      (extraHtml || '') +
      '<div class="btn-row" style="margin:0 0 10px"><button type="button" class="btn btn-outline btn-sm" data-filter-clear="' + key + '">清除篩選</button></div></div>';
  }
  function bindFilters(root, key, rerender) {
    $$('[data-filter="' + key + '"]', root).forEach(function (el) {
      el.addEventListener(el.tagName === 'SELECT' || el.type === 'date' ? 'change' : 'input', function () {
        filterState(key)[el.getAttribute('data-k')] = el.value;
        S.shown[key] = PAGE;
        rerender();
        var btn = $('[data-filter-toggle="' + key + '"]', root);
        var f = filterState(key);
        var active = f.from || f.to || f.cat;
        btn.classList.toggle('on', !!active);
        btn.textContent = '篩選' + (active ? '・已套用' : '');
      });
    });
    var t = $('[data-filter-toggle="' + key + '"]', root);
    if (t) t.addEventListener('click', function () {
      var f = filterState(key); f.open = !f.open;
      $('[data-filter-more="' + key + '"]', root).hidden = !f.open;
    });
    var c = $('[data-filter-clear="' + key + '"]', root);
    if (c) c.addEventListener('click', function () {
      S.filters[key] = { q: '', from: '', to: '', cat: '', open: true };
      renderView();
    });
  }
  function applyFilter(rows, key, opts) {
    var f = filterState(key);
    var q = f.q.toLowerCase();
    return rows.filter(function (r) {
      var d = r[opts.date] || '';
      if (f.from && d < f.from) return false;
      if (f.to && d > f.to) return false;
      if (f.cat && opts.cat && !opts.cat(r, f.cat)) return false;
      if (q) {
        var hay = opts.text.map(function (k) { return r[k]; }).join(' ').toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }
  function pagedList(key, rows, itemFn, emptyText) {
    var shown = S.shown[key] || PAGE;
    if (!rows.length) return '<div class="empty-hint">' + (emptyText || '沒有紀錄') + '</div>';
    var html = rows.slice(0, shown).map(itemFn).join('');
    if (rows.length > shown) {
      html += '<button type="button" class="btn btn-outline btn-block more-btn" data-more="' + key + '">顯示更多（還有 ' + (rows.length - shown) + ' 筆）</button>';
    }
    return html;
  }
  function bindMore(root, key, rerender) {
    root.addEventListener('click', function (e) {
      var b = e.target.closest('[data-more="' + key + '"]');
      if (!b) return;
      S.shown[key] = (S.shown[key] || PAGE) + PAGE;
      rerender();
    });
  }
  function byDateDesc(field) { return function (a, b) { return (a[field] || '') < (b[field] || '') ? 1 : (a[field] || '') > (b[field] || '') ? -1 : 0; }; }

  // ========================= 主畫面 =========================
  var root = document.getElementById('app');

  function glyph(key){
    const paths={
      dashboard:'M3 10 12 3l9 7v11h-6v-7H9v7H3Z',
      stock:'M3 3v18h18M6 15l5-6 4 3 6-8',
      quick:'M5 12h14M12 5v14',more:'M4 6h16M4 12h16M4 18h16',
      fund:'M3 6h18v15H3zM3 10h18M8 3v5M16 3v5M8 15h3',
      loan:'M2 9l10-6 10 6H2M5 12v6m7-6v6m7-6v6M3 21h18',
      interest:'M5 19 19 5M10 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0M20 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
      account:'M5 3h14v18l-4-2-3 2-3-2-4 2zM9 8h6M9 13h4',
      report:'M4 20V9h4v11zm6 0V3h4v17zm6 0V6h4v14z',
      eye:'M2 12Q12-4 22 12Q12 28 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
      sync:'M20 10A8 8 0 1 0 19 16M20 4v6h-6',
      settings:'M4 7h4m4 0h8M4 17h8m4 0h4M12 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M16 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
      bell:'M4 18h16l-2-4V9a6 6 0 0 0-12 0v5zM10 21h4'
    };
    return '<svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="'+paths[key]+'"/></svg>';
  }
  function brand(){
    return '<span class="brand"><svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="10" fill="#087969"/><path d="M6 19Q11 9 16 14T26 8M6 25Q11 15 16 20T26 14" stroke="#a0f6d9" stroke-width="3" fill="none"/></svg>勤洋金流</span>';
  }
  function rail(){
    if(S.data.guest)return '';
    return '<aside class="rail">'+brand()+'<button data-route="quick">'+glyph('quick')+'新增紀錄</button>'+
      ['dashboard','stock','fund','loan','interest','account','report'].map(k=>{
        const title={dashboard:'資金總覽',stock:'證券管理',fund:'用款管理',loan:'放貸帳戶',interest:'貸款利息',account:'帳目明細',report:'統計報表'}[k];
        return '<button data-route="'+k+'" class="'+(S.tab===k?'selected':'')+'">'+glyph(k)+title+(k==='fund'?unread():'')+'</button>';
      }).join('')+'<button data-route="more">'+glyph('more')+'更多功能</button></aside>';
  }
  function render() {
    if (!S.cfg.url || !S.cfg.token) { renderSetup(); return; }
    if (!S.data) {
      root.innerHTML = topbarHtml() + '<div class="view"><div class="empty-hint">讀取中…</div></div>';
      bindTopbar();
      return;
    }
    const shared=S.data.guest?memberTabs(S.data):[];
    if(S.data.guest&&!shared.some(t=>t[0]===S.tab))S.tab=shared[0]?.[0]||'closed';
    root.innerHTML = rail()+topbarHtml() + '<div class="status-line" id="status-line"></div><main class="view" id="view"></main>' +
      (!S.data.guest && S.tab!=='stock' && fabFor(S.tab) ? '<button type="button" class="fab" id="fab" aria-label="新增">＋</button>' : '') +
      '<nav class="bottom-nav"'+(S.data.guest?' style="overflow-x:auto"':'')+'>' + (S.data.guest?shared:[['dashboard','🏠','首頁'],TABS[4],['quick','＋','新增'],['fund','📅','用款'+unread()],['more','☰','更多']]).map(function (t) {
        return '<button type="button" '+(S.data.guest?'style="min-width:68px" ':'')+'data-tab="' + t[0] + '" class="' + (S.tab === t[0] ? 'active' : '') + '"><span class="icon">' + glyph(({share:'interest',payments:'fund'})[t[0]]||t[0]) + '</span>' + t[2] + '</button>';
      }).join('') + '</nav>';
    bindTopbar();
    $$('[data-route]',root).forEach(b=>b.onclick=()=>{const k=b.dataset.route;if(k==='quick'||k==='more')shortcuts(k==='quick');else switchTab(k);});
    $$('.bottom-nav button', root).forEach(function (b) {
      b.addEventListener('click', function () { const k=b.dataset.tab;if(k==='more'||k==='quick')shortcuts(k==='quick');else switchTab(k); });
    });
    var fab = $('#fab');
    if (fab) fab.addEventListener('click', fabFor(S.tab));
    renderStatus();
    renderView();
  }

  function topbarHtml() {
    return '<header class="topbar"><span class="title">'+brand()+'</span>' +
      (S.data&&!S.data.guest?'<button class="icon-btn" id="privacy" aria-label="隱藏畫面">'+glyph('eye')+'</button>':'')+
      '<button type="button" class="icon-btn" id="btn-refresh" aria-label="重新整理">'+glyph('sync')+'</button>' +
      '<button type="button" class="icon-btn" id="btn-settings" aria-label="設定">'+glyph('settings')+'</button></header>';
  }
  function bindTopbar() {
    if($('#privacy'))$('#privacy').onclick=()=>{
      const cover=document.createElement('button');cover.className='screen-cover';
      cover.textContent='金額已隱藏 · 點一下返回';
      cover.onclick=()=>cover.remove();
      document.body.appendChild(cover);cover.focus();
    };
    var r = $('#btn-refresh'), s = $('#btn-settings');
    if (r) r.addEventListener('click', function () { refresh(true); });
    if (s) s.addEventListener('click', ()=>S.data&&S.data.guest?renderSetupSheet():openSettings());
  }
  function renderStatus() {
    var el = $('#status-line');
    if (!el) return;
    if (S.loading) { el.className = 'status-line'; el.textContent = '同步中…'; return; }
    if (S.offline) { el.className = 'status-line offline'; el.textContent = '目前離線，顯示的是上次同步的資料，無法新增或修改'; return; }
    el.className = 'status-line';
    el.textContent = S.syncedAt ? '已同步 ' + S.syncedAt.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' }) : '';
  }
  function switchTab(tab) {
    S.tab = tab;
    localStorage.setItem('qy_tab', tab);
    render();
    window.scrollTo(0, 0);
  }
  function fabFor(tab) {
    return { loan: function () { loanForm(); }, interest: function () { interestForm(); }, account: function () { accountForm(); }, stock: stockMenu }[tab] || null;
  }
  function renderView() {
    var v = $('#view');
    if (!v) return;
    v.dataset.page=S.tab;
    if(S.data.guest)return memberPage(v);
    if(!S.data.guest)$('.topbar .title').dataset.title=({dashboard:"資金總覽",stock:"證券管理",fund:"用款管理",loan:"放貸帳戶",account:"帳目明細",interest:"貸款利息",report:"統計報表"})[S.tab]||"勤洋金流";
    ({ fund:viewFunds, dashboard: viewDashboard, loan: viewLoan, interest: viewInterest, account: viewAccount, stock: viewStock, report: viewReport }[S.tab] || viewDashboard)(v);
  }

  // ========================= 第一次設定 =========================
  function renderSetup() {
    root.innerHTML = '<div class="setup"><h1>'+brand()+'</h1><p class="hint">第一次使用，請輸入 Apps Script 部署後的「網頁應用程式網址」與「存取金鑰」。這兩個值只會存在這台裝置上。</p>' +
      '<form class="card" id="setup-form">' +
      F('API 網址', 'url', 'url', S.cfg.url, 'required placeholder="https://script.google.com/macros/s/…/exec"') +
      F('存取金鑰', 'token', 'password', '', 'required autocomplete="off"') +
      '<button class="btn btn-primary btn-block" type="submit">連線</button></form></div>';
    onSubmit(root, function (o) {
      S.cfg = { url: o.url, token: o.token };
      busy(true, '連線中…');
      return api('getAll').then(function (j) {
        localStorage.setItem(LS.url, o.url);
        localStorage.setItem(LS.token, o.token);
        setData(j.data);
        busy(false);
        render();
        toast('連線成功');
      }).catch(function (e) {
        busy(false);
        S.cfg.token = '';
        toast(e.code === 'AUTH' ? '存取金鑰錯誤' : '無法連線：' + e.message, true);
      });
    });
  }

  // ========================= 總覽 =========================
  function stat(label, value, cls, sub, wide) {
    return '<div class="stat' + (wide ? ' wide' : '') + '"><div class="label">' + esc(label) + '</div><div class="value ' + (cls || '') + '">' + value + '</div>' +
      (sub ? '<div class="sub">' + sub + '</div>' : '') + '</div>';
  }

  // Store returns calendar days in the spreadsheet's time zone.
  function tradeDay(day) {
    if (/^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/.test(day)) {
      const d=new Date(day);
      return Number.isFinite(d.getTime()) ? taipei(d) : '日期待核對';
    }
    return day ? (validDay(day) ? day : '日期待核對') : '';
  }
  function taipei(d) {
    return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Taipei'}).format(d);
  }
  function validDay(day) {
    if (typeof day!=='string' || !/^\d{4}-\d\d-\d\d$/.test(day)) return false;
    const d=new Date(day+'T00:00:00Z');
    return Number.isFinite(d.getTime()) && d.toISOString().slice(0,10)===day;
  }
  function linkedLoan(r) {
    return S.data.stocks.some(c=>c.broker===r.broker && c.method==='現股' &&
      decodeLinks(c).links.some(x=>x.id===String(r.id)));
  }
  function saleBlocked(r) {
    return r.method==='現股' && (r.pledges===undefined || locked(r)>0 || decodeLinks(r).broken);
  }
  function decodeLinks(r) {
    try {
      const links = JSON.parse(r.pledges || '[]');
      if (!Array.isArray(links) || links.some(x => !x || typeof x.id !== 'string' ||
        !Number.isSafeInteger(x.qty) || x.qty <= 0 || !x.id.trim() || !validDay(x.day))) throw Error();
      return {links};
    } catch (_) { return { links:[], broken:true }; }
  }
  function locked(r) { return decodeLinks(r).links.reduce((s,x)=>s+x.qty,0); }
  function marginBook(id) {
    const rows = S.data.stocks.filter(r=>r.broker===id && r.kind==='股票' && r.status==='持有中');
    const cash = rows.filter(r=>r.method==='現股');
    const loans = rows.filter(r=>r.method==='融資');
    const items = [], issues = new Set(), extra = new Map();
    let debt=0, base=0, deposit=0, pledged=0;
    if (rows.some(r=>r.pledges===undefined)) issues.add('請先同步新版抵繳資料');
    const ids=new Set();
    for (const r of rows) {
      if (!r.id || ids.has(String(r.id))) issues.add('交易 ID 缺漏或重複');
      ids.add(String(r.id));
    }
    loans.forEach(r=>{
      if (!Number.isSafeInteger(Calc.sharesOf(r)) || !Number.isFinite(Number(r.marginTopup ?? 0)) ||
          n(r.marginTopup)<0) issues.add(r.name+' 股數或保證金異常');
      if (!(n(r.marginAmount)>0) || !(Calc.sharesOf(r)>0)) issues.add(r.name+' 缺融資餘額或股數');
      if (!(priceOf(r.code)>0)) issues.add(r.name+' 缺股價');
      debt+=n(r.marginAmount);
      base+=Calc.sharesOf(r)*n(priceOf(r.code));
      deposit+=n(r.marginTopup);
    });
    cash.forEach(r=>{
      const info=decodeLinks(r);
      if (info.broken || (info.links.length && !Number.isSafeInteger(Calc.sharesOf(r))) || locked(r)>Calc.sharesOf(r)) issues.add(r.name+' 抵繳紀錄異常，請核對抵繳明細');
      info.links.forEach((x,i)=>{
        const loan=loans.find(t=>String(t.id)===x.id);
        if (x.day>today() || x.day<tradeDay(r.buyDate) || (loan && x.day<tradeDay(loan.buyDate))) issues.add(r.name+' 抵繳日期異常');
        const value=priceOf(r.code)>0 ? priceOf(r.code)*x.qty : null;
        items.push({r,x,i,loan,value});
        if (!loan) return; // pending release: still locked, no longer counted
        if (value===null) issues.add(r.name+' 缺擔保品股價');
        pledged+=value||0;
        extra.set(loan,(extra.get(loan)||0)+(value||0));
      });
    });
    const ratio=debt>0 && Number.isFinite(debt+base+deposit+pledged) && !issues.size ? 100*(base+deposit+pledged)/debt : null;
    return {cash,loans,items,debt,base,deposit,pledged,extra,ratio,issue:Array.from(issues).join('、')};
  }
  function marginAlerts() {
    return brokers().map(b=>({name:b.name,book:marginBook(b.id)}))
      .filter(a=>a.book.loans.length && (a.book.ratio===null || a.book.ratio<threshold()));
  }
  function lotLabel(r) {
    const price=Number(r.buyPrice);
    const label=Number.isFinite(price) && price>0
      ? '買進均價 '+price.toLocaleString('zh-TW',{maximumFractionDigits:6})+' 元'
      : '買進均價未填';
    return r.name+' '+tradeDay(r.buyDate)+' · '+qtyText(r)+(r.method==='融資'?' · 借款 '+money(r.marginAmount):'')+' · '+label;
  }
  function marginCard(t) {
    const ratio=t.ratio===null ? (t.loans.length?'待核對':'無融資') : t.ratio.toFixed(2)+'%';
    const low=t.ratio!==null&&t.ratio<threshold();
    const line=(title,value)=>'<div class="kv"><span>'+title+'</span><b>'+value+'</b></div>';
    return '<section class="card coverage"><div class="cover-line"><b>整戶維持率（估）</b><strong class="'+(low?'warn-text':'')+'">'+ratio+'</strong>'+
      '<button class="btn btn-secondary btn-sm" id="pledges">擔保品管理 · '+t.items.length+'</button></div>'+
      (t.issue?'<div class="warn-box">'+esc(t.issue)+'</div>':'')+
      (low?'<div class="danger-box">低於警戒值 '+threshold()+'%，請向券商確認。</div>':'')+
      (t.loans.length?'<details><summary>明細與壓力測試'+(t.ratio===null?'':' · 警戒值 '+threshold()+'%')+'</summary>'+
      (t.issue?'':line('融資市值',money(t.base))+line('保證金',money(t.deposit))+line('現股抵繳',money(t.pledged))+line('融資餘額',money(t.debt))+
      (t.ratio!==null?line('未含現股維持率',((t.base+t.deposit)*100/t.debt).toFixed(2)+'%'):''))+
      '<div class="hint">依最近股價估算，實際認列與追繳以券商為準。</div>'+stress(t)+'</details>':'')+'</section>';
  }
  function manageLinks() {
    if (brokerRows().some(r=>r.kind==='股票' && r.pledges===undefined)) return toast('請先同步新版資料',true);
    const snapshot=S.data, id=S.broker, t=marginBook(id);
    const free=r=>Calc.sharesOf(r)-locked(r);
    const sources=t.cash.filter(r=>r.id && free(r)>0 && !decodeLinks(r).broken);
    const targets=t.loans.filter(r=>r.id && n(r.marginAmount)>0);
    const list=t.items.map(({r,x,loan,value},i)=>
      '<div class="card"><b>'+esc(lotLabel(r))+'</b><br>'+x.day+' 抵繳 '+x.qty+' 股 · '+(value===null?'缺股價':money(value))+
      '<div>→ '+(loan?esc(lotLabel(loan)):'融資已結清或找不到，待確認退回')+'</div>'+
      (x.qty>1?'<button class="chip" data-part="'+i+'">部分解除</button> ':'')+
      '<button class="chip" data-release="'+i+'">登記解除</button></div>').join('');
    const form=sources.length && targets.length ? '<form>'+
      Sel('現股批次','source',sources.map((r,i)=>[i,lotLabel(r)+' · 可登記 '+free(r)+' 股']),0)+
      Sel('對應融資','target',targets.map((r,i)=>[i,lotLabel(r)]),0)+
      F('抵繳股數（股）','qty','number','','required min="1" step="1"')+
      F('抵繳日期','day','date',today(),'required max="'+today()+'"')+
      '<div class="hint" id="preview"></div><button class="btn btn-primary btn-block" type="submit">登記已抵繳現股</button></form>':
      '<div class="hint">沒有可用現股或未結清融資。</div>';
    openSheet(brokerName(id)+' · 擔保品管理','<p class="hint">只記錄券商已確認的抵繳與退回。資料同步至證券表的「抵繳明細」。股數不另計入資產。</p>'+list+form,b=>{
      async function save(r,op) {
        if (S.data!==snapshot || S.broker!==id || S.offline || S.loading) return toast('請同步後重新開啟',true);
        await write('setPledges',[r.id,r.pledges||'',op]);
        const after=S.data.stocks.find(z=>z.id===r.id && z.broker===id);
        if (!after || after.pledges===r.pledges) return toast('抵繳明細未更新，請核對試算表',true);
        toast('擔保紀錄已更新');
      }
      $$('[data-part]',b).forEach(btn=>btn.onclick=()=>{
        const {r,i,x}=t.items[btn.dataset.part];
        openSheet('部分解除抵繳','<form><p>'+esc(lotLabel(r))+' · 本筆抵繳 '+x.qty+' 股</p>'+
          F('券商實際退回股數','returned','number','','required min="1" step="1" max="'+(x.qty-1)+'"')+
          '<p class="hint">仍有抵繳的批次維持整批鎖定。換股請依實際狀況另外登記新擔保品。</p><button type="submit" class="btn btn-primary">確認已退回</button></form>',
          panel=>onSubmit(panel,d=>save(r,{release:i,returned:Number(d.returned)})));
      });
      $$('[data-release]',b).forEach(btn=>btn.onclick=async()=>{
        const {r,i,x}=t.items[btn.dataset.release];
        if (!window.confirm('確認券商已退回 '+r.name+' '+x.qty+' 股？')) return;
        btn.disabled=true;
        try {await save(r,{release:i});}
        catch(e){toast(e.message,true);} finally {btn.disabled=false;}
      });
      const f=$('form',b);
      if (!f) return;
      f.oninput=()=>{
        const r=sources[f.elements.source.value], q=f.elements.qty, price=priceOf(r.code);
        q.max=free(r);
        f.elements.day.min=[tradeDay(r.buyDate),tradeDay(targets[f.elements.target.value].buyDate)].sort()[1];
        $('#preview',b).textContent='可登記 '+free(r)+' 股'+(price>0?' · 抵繳市值 '+money(price*n(q.value)):' · 缺股價');
      };
      f.oninput();
      onSubmit(b,o=>{
        const r=sources[o.source], target=targets[o.target], qty=Number(o.qty);
        if (!Number.isSafeInteger(qty)||qty<1||qty>free(r)||!validDay(o.day)||o.day<f.elements.day.min||o.day>today()) return toast('請確認股數及日期',true);
        return save(r,{id:String(target.id),qty,day:o.day}).catch(e=>toast(e.message,true));
      });
    });
  }


  function latestPriceTime() {
    var t = '';
    Object.keys(S.data.prices || {}).forEach(function (k) { var p = S.data.prices[k]; if (p.time > t) t = p.time; });
    return t;
  }

  function fundKey(size) {
    return Array.from(crypto.getRandomValues(new Uint8Array(size)),x=>x.toString(16).padStart(2,'0')).join('');
  }
  function fundWrite(op,d) {
    if(S.offline||S.loading)return toast('請先連線同步',true);
    return write('fund',[op,d],'用款資料已更新').catch(e=>{
      if(op==='pay'||op==='resume'||op==='reverse'){closeSheet();refresh(true);toast('請同步核對撥款結果，勿重複登記。'+e.message,true);}
      throw e;
    });
  }
  function fundOpen(r){return !r.cancelled && r.paid<r.amount;}
  function fundRows(){
    return S.data.funds.rows.slice().sort((a,b)=>Number(fundOpen(b))-Number(fundOpen(a))||a.day.localeCompare(b.day));
  }
  function fundSummary(){
    if(!S.data.funds)return '';
    const rows=fundRows().filter(fundOpen),next=rows[0],now=Date.parse(today());
    const sum=days=>rows.reduce((v,r)=>v+(Date.parse(r.day)-now<=days*86400000?r.amount-r.paid:0),0);
    return '<div class="card"><div class="card-title">待撥款合計 <b>'+money(sum(Infinity))+'</b></div>'+
      (next?'<div class="'+(next.day<today()?'warn-text':'sub')+'">'+(next.day<today()?'已逾期':'下一筆')+' · '+esc(next.day)+' · '+esc(next.purpose||'未填用途')+' · '+money(next.amount-next.paid)+'</div>'+
      [3,7,30].map(d=>'<div class="kv"><span class="k">'+d+' 天內（含逾期）</span><b>'+money(sum(d))+'</b></div>').join(''):
      '<p class="hint">目前沒有待撥款需求</p>')+
      (S.tab==='dashboard'?'<button id="go-fund" class="btn btn-block">查看用款需求</button>':'')+'</div>';
  }
  function fundCenter(){
    localStorage.setItem(readKey(),eventStamp());
    $$('.unread').forEach(el=>el.remove());
    const events=fundRows().flatMap(r=>r.events.map(e=>({r,e}))).sort((a,b)=>b.e.at.localeCompare(a.e.at));
    openSheet('用款通知中心',events.map(({r,e})=>'<div class="card"><div class="sub">'+esc(e.at)+'</div><b>'+esc(e.title)+'</b><div>'+esc(r.day)+' · '+esc(r.purpose||'未填用途')+' · '+money(r.amount)+'</div></div>').join('')||'<p>目前沒有通知</p>');
  }
  function fundForm(r){
    const id=r?r.id:'rq_'+fundKey(16);
    openSheet(r?'修改用款':'新增用款需求','<form>'+
      F('預計用款日期','day','date',r?r.day:today(),'required')+
      F('需求金額（元）','amount','number',r?r.amount:'','required min="1" step="1"')+
      F('用途（選填）','purpose','text',r?r.purpose:'','maxlength="80"')+
      F('備註（選填）','note','text',r?r.note:'','maxlength="300"')+
      '<p class="hint">登記需求不扣款。尚未撥款前可修改或取消。</p><button class="btn btn-primary btn-block" type="submit">儲存需求</button></form>',
      b=>onSubmit(b,d=>fundWrite(r?'edit':'create',{...d,id,amount:Number(d.amount),rev:r?r.rev:0})));
  }
  function fundPay(r){
    const max=r.amount-r.paid;
    const q=eligibility();
    const sources=[['','請選擇扣款帳戶'],...q.accounts.map(a=>[a.id,a.name+' · 今日可撥 '+money(a.available)])];
    openSheet('登記實際撥款','<form><p>'+esc(r.day)+' · '+esc(r.purpose||'未填用途')+' · 尚需 '+money(max)+'</p>'+
      Sel('資金來源','source',sources,'','required')+F('實際撥款日期','day','date',today(),'required max="'+today()+'"')+
      F('本次金額（元）','amount','number',max,'required min="1" step="1" max="'+max+'"')+
      '<p class="hint">跨戶請分次登記。只記錄已完成的匯款。自動扣來源並登記勤洋營運資金，請勿另行重複記帳。確認後不能單獨修改連動帳目。</p>'+
      '<button type="submit" class="btn btn-primary btn-block">確認已撥款</button></form>',b=>onSubmit(b,d=>{
        const limit=Math.min(q.by.get(d.source).available,eligibility(d.day).by.get(d.source).available);
        if(Number(d.amount)>limit)return toast('超出可撥款金額，當日及目前可用上限 '+money(limit)+' 元，請核對交割與轉帳。',true);
        const src=sources.find(x=>x[0]===d.source);
        if(src&&d.source&&confirm(d.day+' 已從'+src[1]+'撥款 '+money(d.amount)+' 元？僅記帳，不會轉帳。'))return fundWrite('pay',{...d,amount:Number(d.amount),id:r.id,rev:r.rev});
      }));
  }
  function fundSettings(){
    const p=S.data.funds;
    if(!p)return toast('請先同步新版資料',true);
    const opts=[['yes','開啟'],['no','關閉']];
    openSheet('用款提醒與權限','<form>'+
      F('提前提醒天數（0 為當天）','days','text',p.days.join(','),'','留空預設 7、3、1 天及當天。每天台北時間早上 8 點後檢查。')+
      Sel('逾期每日提醒','overdue',opts,p.overdue?'yes':'no')+
      Sel('用款 Email 通知','mail',opts,p.mail?'yes':'no')+
      '<p class="hint">管理者通知寄至 Apps Script 執行帳號。申請者僅在開放期間收到自己申請的撥款通知。</p>'+
      F('申請者收件信箱（留空不寄）','email','email',p.email,'maxlength="150"')+
      '<button class="btn btn-primary btn-block" type="submit">儲存通知設定</button></form>'+
      '<div class="card"><b>勤洋申請者 · '+(p.enabled?'已開放':'尚未開放')+'</b><p class="hint">請到「使用者權限管理」核對開放頁面。停用會重設為原有用款權限。請勿提供管理者金鑰。變更通知設定請先儲存。</p>'+
      '<button class="btn btn-block" id="access">'+(p.enabled?'停用並作廢申請者金鑰':'開放並產生申請者金鑰')+'</button></div>',b=>{
        onSubmit(b,d=>fundWrite('prefs',{...d,mail:d.mail==='yes',overdue:d.overdue==='yes'}));
        if(!S.data.guest&&S.data.member){
          const manage=document.createElement('button');manage.className='btn btn-block btn-secondary';manage.textContent='使用者權限管理 · 弟弟';manage.onclick=accessForm;b.appendChild(manage);
        }
        $('#access',b).onclick=async()=>{
          if(!confirm(p.enabled?'確定停用申請者？':'確認開放申請者？金鑰將可存取以下頁面，包含歷史資料。請先核對操作權限。\n'+(S.data.member?memberTabs(S.data).map(t=>memberPages[t[0]][0]).join('、')||'尚無開放頁面':'自己的用款申請')))return;
          if(S.offline||S.loading)return toast('請先同步',true);
          const key='qyreq_'+fundKey(32);
          try{
            await fundWrite(p.enabled?'disable':'enable',p.enabled?{}:{key,memberRev:S.data.member?.rev});
            if(!p.enabled&&S.data.funds.enabled)openSheet('申請者專用連線資料','<p>金鑰只顯示一次。請私下提供以下資料，遺失時先停用再重新開放。</p>'+F('App 網址','app','text',location.origin+location.pathname,'readonly')+F('API 網址','url','text',S.cfg.url,'readonly')+F('申請者金鑰','key','text',key,'readonly'));
          }catch(e){toast(e.message,true);}
        };
      });
  }
  function viewFunds(v){
    if(!S.data.funds){v.innerHTML='<div class="card">請連線並重新同步用款資料。</div>';return;}
    const rows=fundRows(),guest=S.data.guest;
    v.innerHTML='<div class="card-title">'+(guest?'我的用款申請':'勤洋用款管理')+'<button class="chip" id="inbox">'+glyph('bell')+' 通知中心'+(guest?'':unread())+'</button></div>'+
      fundSummary()+'<button class="btn btn-primary btn-block" id="request">＋ 新增用款需求</button>'+
      (guest?'':'<button class="btn btn-block" id="prefs">提醒與申請者權限 · '+(S.data.funds.enabled?'已開放':'尚未開放')+'</button>')+
      '<div class="requests">'+rows.map((r,i)=>{
        const state=r.cancelled?'已取消':r.pending?'帳務待補齊':r.paid===r.amount?'已完成':r.paid?'部分撥款':'待撥款';
        return '<div class="card fund-entry" style="margin-top:12px;overflow-wrap:anywhere"><div class="card-title">'+esc(r.day)+'<span class="badge">'+state+'</span></div>'+
          '<b>'+esc(r.purpose||'未填用途')+' · '+money(r.amount)+'</b>'+(r.byGuest&&!guest?' · 申請者登記':'')+
          (r.note?'<p class="sub">'+esc(r.note)+'</p>':'')+
          '<div class="kv"><span>已撥 '+money(r.paid)+'</span><b>尚需 '+money(r.cancelled?0:r.amount-r.paid)+'</b></div>'+
          r.payments.map((x,j)=>'<div class="sub">'+esc(x.day)+' · '+(x.amount<0?'沖銷 ':'')+money(x.amount)+(guest?'':' · '+esc(x.source==='loan'?'放貸':brokerName(x.source))+
            (x.reason?' · '+esc(x.recorded)+' '+esc(x.reason):r.payments.some(y=>y.reverses===x.id)?' · 已沖銷':!r.pending&&x.amount>0?'<button class="chip" data-f="reverse" data-index="'+j+'">沖銷</button>':''))+'</div>').join('')+
          (r.pending?'<button class="btn" data-f="resume">補齊連動帳務 '+money(r.pending.amount)+'</button>':fundOpen(r)?
          (!r.paid?'<button class="chip" data-f="edit">修改</button> <button class="chip" data-f="cancel">取消需求</button> ':'')+
          (guest?'':'<button class="chip" data-f="pay">登記撥款</button>'):'')+'</div>';
      }).join('')+'</div>';
    $('#request',v).onclick=()=>fundForm();
    $('#inbox',v).onclick=fundCenter;
    if(!guest)$('#prefs',v).onclick=fundSettings;
    $$('.fund-entry',v).forEach((card,i)=>$$('[data-f]',card).forEach(btn=>btn.onclick=()=>{
      const op=btn.dataset.f,r=rows[i];
      if(op==='reverse')return reverseForm(r,r.payments[btn.dataset.index]);
      if(op==='edit')return fundForm(r);
      if(op==='pay')return fundPay(r);
      if(confirm(op==='cancel'?'確定取消這筆需求？':'只補齊已登記的撥款帳務，確定繼續？'))fundWrite(op,{id:r.id,rev:r.rev}).catch(()=>{});
    }));
  }

  // 交割試算只排除週末，實際仍以券商為準。
  function settleDay(day){
    let ms=Date.parse(day);
    if(!Number.isFinite(ms))return '';
    for(let left=2;left;){
      ms+=86400000;
      if(![0,6].includes(new Date(ms).getUTCDay()))left--;
    }
    return new Date(ms).toISOString().slice(0,10);
  }
  // 只重算管理者畫面。連動的兩列當成同一次轉帳，交割按台北日期入帳。
  function eligibility(now=today()){
    const accounts=[{id:'loan',name:'放貸帳戶'},...brokers().map(({id,name})=>({id,name}))];
    const by=new Map(accounts.map(a=>[a.id,Object.assign(a,{locked:0,free:0,hold:0})]));
    const bank=by.get('loan'), queue=[], log=[], events=[], issues=new Set();
    const loans=S.data.loans||[], links=new Map(loans.map(r=>[r.id,r])), paired=new Set();
    const principal=Math.max(0,n(settings().loanPrincipal));
    let used=0;
    function add(day,rank,run){
      if(!day||!Number.isFinite(Date.parse(day)))issues.add('日期不完整，請核對原始紀錄');
      else if(day<=now)queue.push({day,rank,run});
    }
    function take(a,v,lockedFirst){
      const locked=Math.min(a.locked,lockedFirst?v:Math.max(0,v-Math.max(0,a.free)));
      a.locked-=locked;
      a.free-=v-locked;
      if(a.free<0)issues.add(a.name+' 曾有資金不足，請核對交割日及轉帳順序');
      return locked;
    }
    for(const r of S.data.stocks){
      if(r.kind==='融資還款')continue;
      const a=by.get(r.broker),v=n(r.buyAmount),day=r.buyDate;
      if(!a){issues.add('有交易找不到證券戶');continue;}
      if(r.kind==='股票'){
        add(day,3,()=>{
          const cost=Math.max(0,-v), locked=take(a,cost,true);
          used+=locked;
          log.push([day,a.name+' 買進 '+(r.name||'')+' · 計入進度',locked]);
        });
        if(r.status==='已出場'&&!r.sellDate)issues.add('賣出日期待核對');
        if(r.status==='已出場'&&r.sellDate<=now){
          const due=settleDay(r.sellDate),amount=n(r.sellAmount);
          if(!due){issues.add('賣出日期待核對');continue;}
          if(due>now&&amount>0){
            a.hold+=amount;
            events.push({day:due,label:a.name+' 預估交割',amount,account:a});
          }else add(amount<0?r.sellDate:due,0,()=>{
            a.free+=amount;
            log.push([due,a.name+' '+(r.name||'')+' 賣出淨額',amount]);
          });
        }
        continue;
      }
      const l=r.linkType==='loan'&&r.linkId&&links.get(r.linkId),fee=Math.abs(n(r.fee));
      if(l&&!paired.has(l)&&l.date===day&&n(l.amount)===-v-fee&&(!l.srcId||l.srcId===r.id)){
        paired.add(l);
        add(day,2,()=>{
          const [from,to]=v>0?[bank,a]:[a,bank],amount=Math.abs(v);
          // 缺少來源的差額不能在目的戶變成可撥款。
          const shortage=Math.max(0,amount-from.locked-Math.max(0,from.free));
          const locked=take(from,amount,v>0)+shortage;
          to.locked+=locked;
          to.free+=amount-locked;
          if(fee)take(bank,fee,false);
          log.push([day,from.name+' → '+to.name+' · 自由資金',amount-locked]);
        });
      }else{
        if(r.linkType==='loan')issues.add('放貸連動資料不符，請核對轉帳');
        if(v<0&&r.linkType!=='account')issues.add('未連動轉出先扣自由資金，請核對用途');
        if(v>0&&r.method!=='撥款沖銷')issues.add('未連動的證券入帳暫列限投資');
        add(day,r.method==='撥款沖銷'?4:v>0?1:4,()=>{
          if(v>0&&r.method!=='撥款沖銷')a.locked+=v;
          else if(v<0&&r.linkType!=='account')take(a,-v,false);
          else a.free+=v;
          log.push([day,a.name+' '+(r.method||r.name||'資金異動')+(v>0&&r.method!=='撥款沖銷'?' · 限投資':''),v]);
        });
      }
    }
    for(const l of loans){
      if(paired.has(l))continue;
      const v=n(l.amount);
      if(l.srcType==='stock')issues.add('放貸紀錄缺少對應證券交易');
      add(l.date,l.srcType==='fund'?4:v>0?1:4,()=>{
        if(l.srcType==='fund')bank.free+=v;
        else if(v>0)bank.locked+=v;
        else take(bank,-v,false);
        log.push([l.date,'放貸 '+(l.note||'資金異動')+(v>0&&l.srcType!=='fund'?' · 限投資':''),v]);
      });
    }
    queue.sort((a,b)=>a.day.localeCompare(b.day)||a.rank-b.rank).forEach(x=>x.run());
    let cash=0;
    for(const a of accounts){
      a.book=a.locked+a.free+a.hold;
      a.available=Math.max(0,a.free);
      a.buy=Math.max(0,a.book-a.hold);
      if(a.free<0)issues.add(a.name+' 有未核對的支出 '+money(-a.free)+' 元');
      cash+=a.available;
    }
    const deficit=new Map(accounts.map(a=>[a,Math.max(0,-a.free)]));
    for(const x of events.sort((a,b)=>a.day.localeCompare(b.day))){
      const offset=Math.min(x.amount,deficit.get(x.account));
      deficit.set(x.account,deficit.get(x.account)-offset);
      x.amount-=offset;
    }
    if(principal&&used>principal)issues.add('累計買進超過設定額度，請核對未連動入帳');
    return {by,accounts,cash,events:events.filter(x=>x.amount),principal,used,log,issues:[...issues]};
  }
  function progressPanel(q){
    const total=q.principal,done=Math.min(total,q.used);
    return '<section class="card progress-card"><b>貸款資金使用進度 · 全部證券戶</b>'+
      (total?'<progress style="width:100%" max="'+total+'" value="'+done+'"></progress><div class="kv">已買進 '+money(done)+' / '+money(total)+'<b>'+Math.floor(done*100/total)+'%</b></div>尚需買進 '+money(total-done):'<p>請至設定填寫放款額度</p>')+
      '<p class="hint">只計限投資資金的首次買進。交割採 T+2，僅排除週末，撥款前請確認實際入帳。</p>'+
      q.issues.map(s=>'<div class="warn-box">'+esc(s)+'</div>').join('')+
      '<details><summary>資金資格明細</summary><p class="hint">同日先計交割及入帳，依登記順序調度，再買股及撥款。轉入證券優先用限投資款，還回放貸優先用自由款。放貸一般入帳列限投資，利息與手續費優先扣自由款。</p>'+
      q.log.reverse().map(([day,label,v])=>'<div class="kv"><span>'+esc(day)+'<br>'+esc(label)+'</span><b>'+money(v)+'</b></div>').join('')+'</details></section>';
  }
  function outlook(d,plan){
    const now=today(),q=eligibility(now),{cash,events}=q,pending=S.data.funds.rows.some(r=>r.pending);
    for(const r of fundRows().filter(fundOpen))events.push({day:r.day,label:r.purpose||'勤洋用款',amount:r.paid-r.amount});
    if(plan.configured&&!plan.paidThisPeriod)events.push({day:plan.nextPayDate,label:'下一期預估利息',amount:-plan.estimate});
    events.sort((a,b)=>a.day.localeCompare(b.day)||a.amount-b.amount);
    let balance=cash,month=cash,first=null;
    for(const x of events){
      x.balance=balance+=x.amount;
      if(balance<0&&!first)first=x;
      if(Date.parse(x.day)-Date.parse(now)<=30*86400000)month=balance;
    }
    return {...q,first,month,pending};
  }
  function homePanel(d,plan,ps){
    if(!S.data.funds)return '';
    const o=outlook(d,plan),f=o.first;
    const dueEvents=o.events.filter(x=>x.amount<0).slice(0,3);
    const waves='<svg class="waves" aria-hidden="true" viewBox="0 0 400 180" preserveAspectRatio="none">'+
      Array.from({length:22},(_,i)=>'<path d="M0 '+(182+i*3)+' C190 '+(170-i*5)+' 242 '+(260-i*3)+' 410 '+(12+i*6)+'"/>').join('')+'</svg>';
    return '<div class="overview"><div><section class="card horizon">'+waves+
      '<div class="hero-line">勤洋可撥款金額（估）<button class="link" id="calendar">'+glyph('fund')+'行事曆</button></div>'+
      (o.pending?'<h2>撥款帳務待補齊</h2><p>請先到用款頁核對，再查看預估。</p>':
      '<strong><small>NT$</small> '+money(o.cash)+'</strong>'+
      '<div class="hero-line">30 天後預估餘額 <b>'+money(o.month)+'</b></div>'+
      (o.cash<0||f?'<div class="shortfall">'+(o.cash<0?'目前':esc(f.day))+' 預估缺口 '+money(o.cash<0?-o.cash:-f.balance)+' 元</div>':''))+
      '</section><section class="card balances"><h2>帳戶分布 <small>可撥款金額</small></h2>'+
      (o.pending?'<p>等待核對</p>':o.accounts.map(a=>'<div class="balance"><span>'+esc(a.name)+'</span><b>'+money(a.available)+'</b><small>限投資 '+money(a.locked)+(a.hold?' · 待交割 '+money(a.hold):'')+'</small></div>').join(''))+
      '</section></div><div><section class="card schedule"><h2>近期用款 <button id="go-fund">用款與撥款 ›</button></h2>'+
      '<div class="periods">'+[3,7,30].map(days=>{
        const due=fundRows().filter(r=>fundOpen(r)&&Date.parse(r.day)-Date.parse(today())<=days*86400000).reduce((a,r)=>a+r.amount-r.paid,0);
        return '<div><small>'+days+' 天內待撥</small><b>'+money(due)+'</b></div>';
      }).join('')+'</div>'+
      (o.pending?'':dueEvents.map(x=>'<div class="deadline"><time>'+esc(x.day)+'</time><span>'+esc(x.label)+'</span><b>'+money(-x.amount)+'</b></div>').join('')||'<p class="hint">目前沒有待撥款或預計繳息的項目</p>')+
      '<div class="tools"><button id="efficiency">'+glyph('interest')+'貸款成本</button><button id="notify">'+glyph('bell')+'通知中心'+unread()+'</button></div></section>'+
      progressPanel(o)+'</div></div><div class="card profits">'+
      d.brokers.map(b=>{const t=marginBook(b.id);return t.loans.length?'<div class="kv">'+esc(b.name)+' 維持率 <b>'+(t.ratio===null?'待核對':t.ratio.toFixed(2)+'%'+(t.ratio<threshold()?' ⚠':''))+'</b></div>':'';}).join('')+
      '<div class="kv">累計可分潤淨利 <b>'+money(ps.netProfit,true)+'</b></div></div>';
  }
  function calendarView(){
    if(!S.data.funds)return toast('請先同步新版資料',true);
    const d=Calc.dashboard(S.data),p=Calc.interestPlan(S.data,settings(),today()),o=outlook(d,p);
    if(o.pending){switchTab('fund');return;}
    openSheet('資金行事曆','<div class="card"><div class="kv">放貸帳面（含限投資） <b>'+money(d.loanBalance)+'</b></div>'+
      o.accounts.map(a=>'<div class="kv">'+esc(a.name)+' 可撥款 <b>'+money(a.available)+'</b></div><div class="hint">帳面 '+money(a.book)+' · 待交割賣款 '+money(a.hold)+'</div>').join('')+
      '<div class="kv">目前合計 <b>'+money(o.cash)+'</b></div></div>'+
      '<p class="hint">依已登記用款、下一期利息及可轉出額度估算。賣款採 T+2，僅排除週末，未計休市日。同日先扣款再計入交割，請以實際入帳為準。</p>'+
      (o.events.map(x=>'<div class="card"><div class="sub">'+esc(x.day)+(x.day<today()?' · 已逾期':'')+'</div><div class="kv">'+esc(x.label)+'<b>'+money(x.amount,true)+'</b></div><div class="'+(x.balance<0?'warn-text':'hint')+'">預估餘額 '+money(x.balance)+'</div></div>').join('')||'<p>目前沒有預定收支</p>'));
  }
  function costView(){
    const s=settings(),p=Calc.interestPlan(S.data,s,today()),ps=Calc.profitShare(S.data,s.profitShareMine);
    const used=Math.max(0,n(s.loanPrincipal)-Calc.dashboard(S.data).loanBalance);
    const rate=n(s.loanRate),base=s.loanMethod==='drawn'?used:n(s.loanPrincipal);
    const kv=(k,v)=>'<div class="kv"><span>'+k+'</span><b>'+v+'</b></div>';
    openSheet('貸款成本與收益','<div class="card">'+(p.configured?
      kv('動用率',(used*100/n(s.loanPrincipal)).toFixed(1)+'%')+kv('目前估計每日利息',money(base*rate/36500))+
      kv('目前估計每月利息',money(base*rate/1200))+
      kv('已實現損益／貸款額度',(ps.totalRealizedPnl*100/s.loanPrincipal).toFixed(2)+'%')+
      kv('可分潤淨利／貸款額度',(ps.netProfit*100/s.loanPrincipal).toFixed(2)+'%'):'請先設定貸款條件')+
      '<p class="hint">以目前本金與利率粗估日、月成本。累計收益比例以貸款額度為分母，未年化。</p></div><div class="card">'+
      kv('已實現損益',money(ps.totalRealizedPnl))+kv('累計利息',money(ps.totalInterest))+kv('借款費用',money(ps.totalLoanFee))+
      kv('累計可分潤淨利',money(ps.netProfit))+kv('我',money(ps.myAmount))+kv('勤洋',money(ps.partnerAmount))+
      '<p class="hint">沿用分潤公式。未另計股息或未登記的融資利息，避免重複扣除交易成本。</p></div><button id="terms" class="btn btn-block">放款條件</button>',b=>$('#terms',b).onclick=loanTermsForm);
  }
  function readKey(){return 'qy_seen_'+(S.data.guest?'guest':'owner');}
  function eventStamp(){
    return (S.data.funds?.rows||[]).map(r=>[r.id,r.rev,r.events[0]?.at,r.events[0]?.title?.length]).sort().map(x=>x.join('/')).join('|');
  }
  function unread(){
    const stamp=eventStamp();
    return stamp&&localStorage.getItem(readKey())!==stamp?'<span class="unread" aria-label="有新通知"> ●</span>':'';
  }
  function shortcuts(quick){
    if(S.data.guest)return;
    const actions=quick?[
      ['新增用款',()=>fundForm()],['登記撥款',()=>switchTab('fund')],['新增放貸',()=>loanForm()],['登記利息',()=>interestForm()],['新增帳目',()=>accountForm()],
      ...[ ['股票買進',buyForm],['股票賣出',sellForm],['資金轉入／轉出',()=>cashForm()],['融資還款',repayForm] ].map(([label,fn])=>[label,()=>{
        if(!brokers().length)return brokerManage();
        openSheet(label+' · 請選帳戶',brokers().map(b=>'<button class="btn btn-block">'+esc(b.name)+'</button>').join(''),b=>$$('button',b).forEach((el,i)=>el.onclick=()=>{S.broker=brokers()[i].id;closeSheet();switchTab('stock');fn();}));
      }])
    ]:[['搜尋紀錄',searchAll],['資金行事曆',calendarView],['放貸',()=>switchTab('loan')],['利息',()=>switchTab('interest')],['帳目',()=>switchTab('account')],['報表',()=>switchTab('report')],['貸款成本',costView],['設定',openSettings]];
    openSheet(quick?'快速新增':'更多功能','<div class="menu-list">'+actions.map(a=>'<button class="btn">'+a[0]+'<span class="d">›</span></button>').join('')+'</div>',b=>$$('button',b).forEach((el,i)=>el.onclick=()=>{closeSheet();actions[i][1]();}));
  }
  function searchAll(){
    const choices=[];
    for(const [key,label,fn] of [['accounts','帳目',accountForm],['loans','放貸',loanForm],['interests','利息',interestForm],['stocks','證券',stockDetail],['requests','用款',()=>switchTab('fund')]]){
      for(const r of (key==='requests'?(S.data.funds?.rows||[]):S.data[key])){
        const text=[label,r.date||r.buyDate||r.day,r.sellDate,r.code,r.name,r.purpose,r.note,r.amount??r.buyAmount,r.sellAmount].filter(Boolean).join(' · ');
        choices.push({text,open:()=>{if(r.broker){S.broker=r.broker;switchTab('stock');}fn(r);}});
      }
    }
    openSheet('搜尋紀錄',F('名稱、代號、日期、金額或備註','query','search','','autocomplete="off"')+'<div id="results"></div>',b=>{
      const input=$('input',b),box=$('#results',b);
      input.oninput=()=>{
        const q=input.value.trim().toLowerCase(),hits=q?choices.filter(c=>c.text.toLowerCase().includes(q)).slice(0,60):[];
        box.innerHTML=hits.map(c=>'<button class="btn btn-block" style="white-space:normal;text-align:left">'+esc(c.text)+'</button>').join('')||(q?'沒有符合的紀錄':'');
        $$('button',box).forEach((el,i)=>el.onclick=()=>{closeSheet();hits[i].open();});
      };
      input.focus();
    });
  }
  function reverseForm(r,x){
    if(S.data.guest)return;
    const label=x.day+' · '+(x.source==='loan'?'放貸':brokerName(x.source))+' · '+money(x.amount)+' 元';
    openSheet('沖銷誤登的撥款','<form><b>'+esc(label)+'</b><p>將以原日期新增反向帳目並恢復待撥金額，原紀錄保留。不會實際退款。若已匯款，請先核對銀行紀錄。</p>'+
      F('沖銷原因（管理者可見）','reason','text','','required maxlength="100"')+'<button class="btn btn-danger btn-block" type="submit">確認沖銷</button></form>',b=>onSubmit(b,d=>{
        if(confirm('確認沖銷 '+label+'？'))return fundWrite('reverse',{id:r.id,rev:r.rev,payment:x.id,reason:d.reason});
      }));
  }
  function backupMenu(){
    const p=S.data.backup;
    if(!p)return toast('請先同步新版資料',true);
    openSheet('每週備份','<div class="card">狀態 · '+(p.enabled?'開啟':'關閉')+'<p>上次備份 · '+esc(p.last||'尚無')+'</p>'+(p.failed?'上次備份失敗，請檢查雲端硬碟空間及權限。':'')+
      '<p class="hint">開啟後由排程每七天在管理者雲端硬碟根目錄保留一份完整試算表。會占用儲存空間，不自動刪除。未包含指令碼設定。</p><button class="btn btn-block" id="weekly">'+(p.enabled?'停用':'開啟每週備份')+'</button></div>',b=>$('#weekly',b).onclick=()=>{
        if(confirm(p.enabled?'停止未來備份？':'允許建立含完整帳務的私人副本？'))write('toggleWeeklyCopy',[!p.enabled],'已更新備份設定').catch(()=>{});
      });
  }
  function stress(t){
    if(t.ratio===null)return '';
    return '<details class="risk"><summary>距警戒值 '+(t.ratio-threshold()).toFixed(2)+' 個百分點 · 壓力測試</summary><p class="hint">假設融資股票與有效擔保品同步下跌，保證金及借款不變，實際以券商為準。</p>'+
      [5,10,15,20].map(drop=>{
        const v=100*((t.base+t.pledged)*(1-drop/100)+t.deposit)/t.debt;
        return '<div class="kv"><span>下跌 '+drop+'%</span><b class="'+(v<threshold()?'warn-text':'')+'">'+v.toFixed(2)+'%'+(v<threshold()?' ⚠':'')+'</b></div>';
      }).join('')+'</details>';
  }

  function viewDashboard(v) {
    var D = S.data, d = Calc.dashboard(D), set = settings(), rights=eligibility();
    var ps = Calc.profitShare(D, set.profitShareMine);
    var plan = Calc.interestPlan(D, set, today());
    var alerts = marginAlerts();
    var unpriced = d.brokers.reduce(function (s, b) { return s + b.unpricedCount; }, 0);
    var html = '';

    if (alerts.length) {
      html += '<div class="danger-box"><b>整戶維持率提醒</b><br>'+alerts.map(a=>esc(a.name)+' · '+
        (a.book.issue?esc(a.book.issue):a.book.ratio.toFixed(2)+'% 低於 '+threshold()+'%')).join('<br>')+'</div>';
    }
    if (plan.configured && !plan.paidThisPeriod && plan.daysUntil <= 7) {
      html += '<div class="warn-box">💰 ' + (plan.daysUntil === 0 ? '今天' : plan.daysUntil + ' 天後（' + plan.nextPayDate + '）') +
        '要繳放款利息，預估 ' + money(plan.estimate) + ' 元 <button type="button" class="btn btn-secondary btn-sm" id="dash-pay" style="margin-left:6px">記錄</button></div>';
    }

    html += '<div class="section-label">證券部位</div><div class="stat-grid">' +
      stat('持股淨市值', money(d.totalNetMarketValue), '', unpriced ? unpriced + ' 筆沒有股價，未計入' : '市值扣除融資金額') +
      stat('未實現損益', money(d.totalUnrealized, true), tone(d.totalUnrealized), d.totalOpenCost ? '持有成本 ' + money(d.totalOpenCost) : '') +
      stat('已實現損益', money(d.totalRealizedPnl, true), tone(d.totalRealizedPnl)) +
      stat('可買股金額', money(rights.accounts.slice(1).reduce((v,a)=>v+a.buy,0)), '', '全部證券戶，未含待交割款') +
      '</div>';

    html += d.brokers.map(function (b) {
      return '<div class="list-item" data-broker="' + esc(b.id) + '"><div class="row"><div class="main">' + esc(b.name) +
        '<span class="badge">持有 ' + b.openCount + ' 筆</span></div><div class="amount ' + tone(b.unrealized) + '">' + money(b.unrealized, true) + '</div></div>' +
        '<div class="sub">可撥給勤洋 ' + money(rights.by.get(b.id).available) + ' · 可買股 <span class="' + (b.availableCash < 0 ? 'warn-text' : '') + '">' + money(rights.by.get(b.id).buy) + '</span> · 已實現 ' + money(b.realizedPnl, true) + '</div></div>';
    }).join('');
    var pt = latestPriceTime();
    html += '<div class="hint" style="margin:2px 4px 0">股價時間：' + (pt || '尚未取得') + '　<button type="button" class="card-title link" id="dash-prices" style="display:inline">更新股價</button></div>';

    html += '<div class="section-label">放貸與費用</div><div class="stat-grid">' +
      stat('放貸帳戶餘額', money(d.loanBalance)) +
      stat('累計已付利息', money(d.totalInterest)) +
      stat('借款相關費用', money(d.accountByCategory.loanfee), '', '其他費用 ' + money(d.accountByCategory.other)) +
      stat('撥給勤洋營運資金', money(d.accountByCategory.ops)) +
      (d.totalFee || d.totalTax ? stat('交易成本（參考）', money(d.totalFee + d.totalTax), '', '手續費 ' + money(d.totalFee) + ' · 證交稅 ' + money(d.totalTax), true) : '') +
      '</div>';

    html += '<div class="card"><div class="card-title">分潤試算<button type="button" class="link" id="ps-edit">調整比例</button></div>' +
      '<div class="kv"><span class="k">已實現損益（台新＋彰銀…）</span><span class="v ' + tone(ps.totalRealizedPnl) + '">' + money(ps.totalRealizedPnl, true) + '</span></div>' +
      '<div class="kv"><span class="k">－ 累計已付利息</span><span class="v">' + money(ps.totalInterest) + '</span></div>' +
      '<div class="kv"><span class="k">－ 借款相關費用</span><span class="v">' + money(ps.totalLoanFee) + '</span></div>' +
      '<div class="kv"><span class="k"><b>可分潤淨利</b></span><span class="v ' + tone(ps.netProfit) + '">' + money(ps.netProfit, true) + '</span></div>' +
      '<div class="kv"><span class="k">我（' + ps.myShare + '%）</span><span class="v ' + tone(ps.myAmount) + '">' + money(ps.myAmount, true) + '</span></div>' +
      '<div class="kv"><span class="k">勤洋（' + ps.partnerShare + '%）</span><span class="v ' + tone(ps.partnerAmount) + '">' + money(ps.partnerAmount, true) + '</span></div>' +
      '<div class="hint" style="margin-top:8px">只算已經賣掉變現的損益；利息與借款相關費用先還給你，剩下才依比例分配。</div></div>';

    v.innerHTML = homePanel(d,plan,ps)+html;
    if($('#calendar',v)){
      $('#calendar',v).onclick=calendarView;
      $('#efficiency',v).onclick=costView;
      $('#notify',v).onclick=fundCenter;
    }
    if($('#go-fund',v))$('#go-fund',v).onclick=()=>switchTab('fund');
    $$('[data-broker]', v).forEach(function (el) {
      el.addEventListener('click', function () { S.broker = el.getAttribute('data-broker'); switchTab('stock'); });
    });
    var pay = $('#dash-pay', v);
    if (pay) pay.addEventListener('click', function () { interestForm(null, plan); });
    $('#dash-prices', v).addEventListener('click', function () { write('refreshPrices', [], '股價已更新'); });
    $('#ps-edit', v).addEventListener('click', function () {
      openSheet('分潤比例', '<form>' + F('我的分潤比例（%）', 'mine', 'number', set.profitShareMine, 'min="0" max="100" required', '勤洋的比例 = 100 − 我的比例') +
        '<button class="btn btn-primary btn-block" type="submit">儲存</button></form>', function (b) {
        onSubmit(b, function (o) { return write('saveSettings', [{ profitShareMine: o.mine }], '已儲存'); });
      });
    });
  }

  // ========================= 放貸 =========================
  function viewLoan(v) {
    var rows = S.data.loans.slice().sort(byDateDesc('date'));
    var inSum = 0, outSum = 0;
    rows.forEach(function (r) { if (n(r.amount) > 0) inSum += n(r.amount); else outSum += -n(r.amount); });
    v.innerHTML = '<div class="stat-grid">' + stat('放貸帳戶餘額', money(inSum - outSum), '', '', true) +
      stat('入帳合計', money(inSum)) + stat('出帳合計', money(outSum)) + '</div>' +
      filterBar('loan', Sel('類型', 'cat', [['', '全部'], ['in', '入帳'], ['out', '出帳'], ['interest', '利息連動'], ['stock', '證券同步']], filterState('loan').cat, 'data-filter="loan" data-k="cat"')) +
      '<div id="list"></div>';
    var list = $('#list', v);
    function draw() {
      var fr = applyFilter(rows, 'loan', {
        date: 'date', text: ['note', 'amount'], cat: function (r, c) {
          return c === 'in' ? n(r.amount) > 0 : c === 'out' ? n(r.amount) < 0 : r.srcType === c;
        }
      });
      list.innerHTML = filterSummary(fr, 'amount') + pagedList('loan', fr, function (r) {
        var badge = r.srcType === 'interest' ? '<span class="badge">利息連動</span>' : r.srcType === 'stock' ? '<span class="badge">證券同步</span>' : '';
        return '<div class="list-item" data-id="' + esc(r.id) + '"><div class="row"><div class="main">' + esc(r.note || '放貸金流') + badge + '</div>' +
          '<div class="amount ' + tone(r.amount) + '">' + money(r.amount, true) + '</div></div><div class="sub">' + r.date + '</div></div>';
      });
    }
    draw();
    bindFilters(v, 'loan', draw);
    bindMore(list, 'loan', draw);
    list.addEventListener('click', function (e) {
      var it = e.target.closest('.list-item');
      if (!it) return;
      var r = S.data.loans.filter(function (x) { return x.id === it.getAttribute('data-id'); })[0];
      if (r) loanForm(r);
    });
  }
  function filterSummary(rows, field) {
    var total = rows.reduce(function (s, r) { return s + n(r[field]); }, 0);
    return '<div class="filter-summary">共 ' + rows.length + ' 筆，合計 ' + money(total) + '</div>';
  }

  function loanForm(r) {
    if(r&&String(r.id).startsWith('fp_'))return switchTab('fund');
    if (r && r.srcType) {
      var where = r.srcType === 'interest' ? '利息' : '證券';
      openSheet('放貸紀錄', '<div class="card"><div class="kv"><span class="k">日期</span><span class="v">' + r.date + '</span></div>' +
        '<div class="kv"><span class="k">金額</span><span class="v">' + money(r.amount, true) + '</span></div>' +
        '<div class="kv"><span class="k">備註</span><span class="v">' + esc(r.note) + '</span></div></div>' +
        '<div class="warn-box">這筆是「' + where + '」頁面自動產生的連動紀錄，請到' + where + '頁面修改或刪除。</div>' +
        '<button type="button" class="btn btn-secondary btn-block" id="go">前往' + where + '頁面</button>', function (b) {
        $('#go', b).addEventListener('click', function () {
          closeSheet();
          if (r.srcType === 'stock') {
            var s = S.data.stocks.filter(function (x) { return x.id === r.srcId; })[0];
            if (s) S.broker = s.broker;
            S.stockView = 'history';
          }
          switchTab(r.srcType === 'interest' ? 'interest' : 'stock');
        });
      });
      return;
    }
    var amt = r ? n(r.amount) : 0;
    openSheet(r ? '修改放貸紀錄' : '新增放貸金流', '<form>' +
      Seg('dir', [['in', '入帳（+）'], ['out', '出帳（−）']], amt < 0 ? 'out' : 'in') +
      F('日期', 'date', 'date', r ? r.date : today(), 'required') +
      F('金額', 'amount', 'number', r ? Math.abs(amt) : '', 'required min="0" placeholder="例如 5000000"') +
      F('備註', 'note', 'text', r ? r.note : '', 'placeholder="例如：轉提台新證券戶"') +
      '<button class="btn btn-primary btn-block" type="submit">' + (r ? '儲存' : '新增') + '</button>' +
      (r ? '<button type="button" class="btn btn-danger btn-block" id="del" style="margin-top:8px">刪除</button>' : '') + '</form>', function (b) {
      bindSeg(b);
      onSubmit(b, function (o) {
        var data = { date: o.date, amount: (o.dir === 'out' ? -1 : 1) * Math.abs(Number(o.amount)), note: o.note };
        return r ? write('updateLoan', [r.id, data], '已儲存') : write('addLoan', [data], '已新增');
      });
      if (r) $('#del', b).addEventListener('click', function () { confirmDelete('確定刪除這筆放貸紀錄？', 'deleteLoan', [r.id]); });
    });
  }

  // ========================= 利息 =========================
  function viewInterest(v) {
    var set = settings();
    var plan = Calc.interestPlan(S.data, set, today());
    var rows = S.data.interests.slice().sort(byDateDesc('date'));
    var total = rows.reduce(function (s, r) { return s + n(r.amount); }, 0);
    var html = '<div class="card"><div class="card-title">繳息試算<button type="button" class="link" id="plan-set">設定</button></div>';
    if (plan.configured) {
      html += '<div class="kv"><span class="k">下次繳息日</span><span class="v">' + plan.nextPayDate + (plan.daysUntil === 0 ? '（今天）' : '（' + plan.daysUntil + ' 天後）') + '</span></div>' +
        '<div class="kv"><span class="k">預估利息</span><span class="v">' + money(plan.estimate) + '</span></div>' +
        '<div class="kv"><span class="k">計息期間</span><span class="v">' + plan.periodStart + ' ～ ' + plan.nextPayDate + '（' + plan.periodDays + ' 天）</span></div>' +
        '<div class="kv"><span class="k">本期狀態</span><span class="v">' + (plan.paidThisPeriod ? '<span class="badge closed">已記錄</span>' : '<span class="badge open">尚未記錄</span>') + '</span></div>';
      if (!plan.paidThisPeriod) html += '<button type="button" class="btn btn-primary btn-block" id="plan-pay" style="margin-top:10px">記錄本期利息（帶入預估金額）</button>';
    } else {
      html += '<div class="hint">輸入放款額度、年利率和每月繳息日，就能預估每期利息，並在繳息日前寄 Email 提醒。</div>';
    }
    if (plan.method === 'drawn' && plan.drawnNow != null && n(set.loanPrincipal)) {
      html += '<div class="kv"><span class="k">目前動用金額</span><span class="v">' + money(plan.drawnNow) + '</span></div>';
    }
    if (plan.history && plan.history.length && plan.method === 'drawn') {
      // 歷次利息：實付 vs. 依設定利率試算，並反推當期實際年利率
      html += '<div class="card-title" style="margin-top:14px">歷次利息對照</div><div class="table-wrap"><table class="data"><thead><tr><th>繳息日</th><th>天數</th><th>實付</th><th>試算</th><th>推算年利率</th></tr></thead><tbody>' +
        plan.history.slice().reverse().map(function (h) {
          return '<tr><td>' + h.date + '</td><td>' + h.days + '</td><td>' + money(h.amount) + '</td><td>' + (h.estimate != null ? money(h.estimate) : '—') +
            '</td><td>' + (h.impliedRate ? h.impliedRate.toFixed(3) + '%' : '—') + '</td></tr>';
        }).join('') + '</tbody></table></div>' +
        '<div class="hint">推算年利率 = 實付利息 × 365 ÷（計息期間每天動用金額的加總）。若和銀行利率差很多，通常是放貸明細少記了某筆動用或還款。</div>';
    }
    html += '</div>';
    html += '<div class="stat-grid">' + stat('累計已付利息', money(total)) + stat('紀錄筆數', rows.length + ' 筆') + '</div>' +
      filterBar('interest') + '<div id="list"></div>';
    v.innerHTML = html;
    var list = $('#list', v);
    function draw() {
      var fr = applyFilter(rows, 'interest', { date: 'date', text: ['note', 'amount'] });
      list.innerHTML = filterSummary(fr, 'amount') + pagedList('interest', fr, function (r) {
        return '<div class="list-item" data-id="' + esc(r.id) + '"><div class="row"><div class="main">放款利息' + (r.note ? '<span class="badge">' + esc(r.note) + '</span>' : '') + '</div>' +
          '<div class="amount">' + money(r.amount) + '</div></div><div class="sub">' + r.date + (r.loanId ? ' · 已同步到放貸' : '') + '</div></div>';
      });
    }
    draw();
    bindFilters(v, 'interest', draw);
    bindMore(list, 'interest', draw);
    list.addEventListener('click', function (e) {
      var it = e.target.closest('.list-item');
      if (!it) return;
      var r = S.data.interests.filter(function (x) { return x.id === it.getAttribute('data-id'); })[0];
      if (r) interestForm(r);
    });
    $('#plan-set', v).addEventListener('click', loanTermsForm);
    var pay = $('#plan-pay', v);
    if (pay) pay.addEventListener('click', function () { interestForm(null, plan); });
  }

  function interestForm(r, plan) {
    openSheet(r ? '修改利息紀錄' : '新增放款利息', '<form>' +
      F('日期', 'date', 'date', r ? r.date : (plan && plan.nextPayDate && plan.daysUntil <= 7 ? plan.nextPayDate : today()), 'required') +
      F('利息金額', 'amount', 'number', r ? r.amount : (plan && plan.estimate ? plan.estimate : ''), 'required min="0"', plan && plan.estimate && !r ? '已帶入預估金額，請改成銀行實際扣款金額' : '') +
      F('備註（選填）', 'note', 'text', r ? r.note : '') +
      '<div class="hint" style="margin-bottom:10px">會自動在放貸明細新增（或同步修改）一筆對應的利息支出。</div>' +
      '<button class="btn btn-primary btn-block" type="submit">' + (r ? '儲存' : '新增') + '</button>' +
      (r ? '<button type="button" class="btn btn-danger btn-block" id="del" style="margin-top:8px">刪除</button>' : '') + '</form>', function (b) {
      onSubmit(b, function (o) {
        return r ? write('updateInterest', [r.id, o], '已儲存') : write('addInterest', [o], '已新增');
      });
      if (r) $('#del', b).addEventListener('click', function () { confirmDelete('確定刪除這筆利息？放貸明細中對應的紀錄也會一起刪除。', 'deleteInterest', [r.id]); });
    });
  }

  function loanTermsForm() {
    var s = settings();
    openSheet('放款條件', '<form>' +
      F('放款額度', 'loanPrincipal', 'number', s.loanPrincipal || '', 'min="0"', '銀行撥進放貸帳戶的總額') +
      F('年利率（%）', 'loanRate', 'number', s.loanRate || '', 'min="0" step="any"', '例如 2.9 代表年利率 2.9%，可輸入到小數點後 4 位') +
      F('每月繳息日', 'loanPayDay', 'number', s.loanPayDay || 20, 'min="1" max="31" step="1"', '月底沒有這一天時，用該月最後一天') +
      Sel('計息方式', 'loanMethod', [['drawn', '動用多少計多少（按日計息）'], ['daily', '整筆額度按日計息'], ['monthly', '整筆額度按月計息']], s.loanMethod || 'drawn') +
      '<div class="hint" style="margin-bottom:10px">「動用多少計多少」：每天的動用金額 = 放款額度 − 放貸帳戶當天的餘額，利息 = 每天動用金額加總 × 年利率 ÷ 365。繳息日遇週末順延，順延的天數也計息。</div>' +
      F('提前幾天寄 Email 提醒', 'interestRemindDays', 'number', s.interestRemindDays, 'min="0" max="15" step="1"') +
      '<button class="btn btn-primary btn-block" type="submit">儲存</button></form>', function (b) {
      onSubmit(b, function (o) { return write('saveSettings', [o], '已儲存'); });
    });
  }

  // ========================= 帳目 =========================
  function viewAccount(v) {
    var rows = S.data.accounts.slice().sort(byDateDesc('date'));
    var by = { ops: 0, loanfee: 0, other: 0 };
    rows.forEach(function (r) { by[CAT[r.category] ? r.category : 'other'] += n(r.amount); });
    v.innerHTML = '<div class="stat-grid">' + stat('勤洋營運資金', money(by.ops), '', '', true) +
      stat('借款相關費用', money(by.loanfee)) + stat('其他', money(by.other)) + '</div>' +
      filterBar('account', Sel('類別', 'cat', [['', '全部']].concat(Object.keys(CAT).map(function (k) { return [k, CAT[k]]; })), filterState('account').cat, 'data-filter="account" data-k="cat"')) +
      '<div id="list"></div>';
    var list = $('#list', v);
    function draw() {
      var fr = applyFilter(rows, 'account', { date: 'date', text: ['name', 'note', 'amount'], cat: function (r, c) { return (CAT[r.category] ? r.category : 'other') === c; } });
      list.innerHTML = filterSummary(fr, 'amount') + pagedList('account', fr, function (r) {
        return '<div class="list-item" data-id="' + esc(r.id) + '"><div class="row"><div class="main">' + esc(r.name) +
          '<span class="badge">' + esc(CAT[r.category] || '其他') + '</span>' + (r.srcType === 'stock' ? '<span class="badge">證券同步</span>' : '') + '</div>' +
          '<div class="amount">' + money(r.amount) + '</div></div><div class="sub">' + r.date + (r.note ? ' · ' + esc(r.note) : '') + '</div></div>';
      });
    }
    draw();
    bindFilters(v, 'account', draw);
    bindMore(list, 'account', draw);
    list.addEventListener('click', function (e) {
      var it = e.target.closest('.list-item');
      if (!it) return;
      var r = S.data.accounts.filter(function (x) { return x.id === it.getAttribute('data-id'); })[0];
      if (r) accountForm(r);
    });
  }

  function accountForm(r,copyFrom) {
    if(r&&String(r.id).startsWith('fp_'))return switchTab('fund');
    if (r && r.srcType === 'stock') {
      openSheet('帳目紀錄', '<div class="card"><div class="kv"><span class="k">名目</span><span class="v">' + esc(r.name) + '</span></div>' +
        '<div class="kv"><span class="k">日期</span><span class="v">' + r.date + '</span></div>' +
        '<div class="kv"><span class="k">金額</span><span class="v">' + money(r.amount) + '</span></div></div>' +
        '<div class="warn-box">這筆是證券「資金轉出」同步產生的，請到證券頁面的進出紀錄修改或刪除。</div>' +
        '<button type="button" class="btn btn-secondary btn-block" id="go">前往證券頁面</button>', function (b) {
        $('#go', b).addEventListener('click', function () {
          var s = S.data.stocks.filter(function (x) { return x.id === r.srcId; })[0];
          if (s) S.broker = s.broker;
          S.stockView = 'history';
          closeSheet();
          switchTab('stock');
        });
      });
      return;
    }
    openSheet(r ? '修改帳目' : '新增帳目', '<form>' +
      F('日期', 'date', 'date', r ? r.date : today(), 'required') +
      F('名目', 'name', 'text', r ? r.name : '', 'required placeholder="例如：土地抵押權設定代書費用"') +
      F('金額', 'amount', 'number', r ? r.amount : '', 'required') +
      Sel('類別', 'category', [['ops', '勤洋營運資金（撥給勤洋的錢）'], ['loanfee', '借款相關費用（代書費／帳管費等）'], ['other', '其他']], r ? r.category : 'other',
        '', '「借款相關費用」會在分潤試算時先扣除') +
      F('備註（選填）', 'note', 'text', r ? r.note : '') +
      '<button class="btn btn-primary btn-block" type="submit">' + (r ? '儲存' : '新增') + '</button>' +
      (r ? '<button type="button" class="btn btn-danger btn-block" id="del" style="margin-top:8px">刪除</button>' : '') + '</form>', function (b) {
      if(copyFrom){
        for(const key of ['name','amount','category','note'])$('form',b).elements[key].value=copyFrom[key]??'';
      }
      if(r&&(!S.data.guest||(S.data.member.rules.account&2))){
        const duplicate=document.createElement('button');
        duplicate.className='btn btn-block';duplicate.textContent='複製為今天的新帳目';
        duplicate.onclick=()=>accountForm(null,r);b.appendChild(duplicate);
      }
      onSubmit(b, function (o) { return r ? write('updateAccount', [r.id, o], '已儲存') : write('addAccount', [o], '已新增'); });
      if (r) $('#del', b).addEventListener('click', function () { confirmDelete('確定刪除這筆帳目？', 'deleteAccount', [r.id]); });
    });
  }

  // ========================= 證券 =========================
  function brokerRows() { return S.data.stocks.filter(function (r) { return r.broker === S.broker; }); }

  function viewStock(v) {
    if (!brokers().length) { v.innerHTML = '<div class="empty-hint">還沒有證券帳戶，請到設定新增</div>'; return; }
    var rows = brokerRows();
    var s = Calc.brokerSummary(rows);
    var bp = Calc.batchProgress(rows), q=eligibility(), a=q.by.get(S.broker);
    var open = rows.filter(function (r) { return r.kind === '股票' && r.status === '持有中'; });
    var mv = 0, unreal = 0, unpriced = 0;
    open.forEach(function (r) {
      var val = Calc.valuation(r, priceOf(r.code), threshold());
      if (val) { mv += val.marketValue - val.loan; unreal += val.unrealized; } else unpriced++;
    });
    var html = '<div class="chips">' + brokers().map(function (b) {
      return '<button type="button" class="chip' + (b.id === S.broker ? ' active' : '') + '" data-b="' + esc(b.id) + '">' + esc(b.name) + '</button>';
    }).join('') + '<button type="button" class="chip" id="broker-manage">管理帳戶</button></div>';
    html += '<div class="stat-grid portfolio">' +
      stat('可撥給勤洋（估）', money(a.available), '', '待交割 '+money(a.hold)) +
      stat('可買股金額', money(a.buy), '', '含限投資 '+money(a.locked)) +
      stat('持股淨市值', money(mv), '', unpriced ? unpriced + ' 筆沒有股價' : '市值扣除融資') +
      stat('未實現損益', money(unreal, true), tone(unreal), '已實現 ' + money(s.realizedPnl, true)) + '</div>';
    html += marginCard(marginBook(S.broker));
    if (s.availableCash < 0) html += '<div class="warn-box">⚠ 帳面餘額是負的，代表已經超買 ' + money(-s.availableCash) + '，需要從貸款帳戶轉錢進來補足。</div>';
    html += '<details class="card"' + (bp.overDeployed > 0 ? ' open' : '') + '><summary class="card-title" style="margin:0;cursor:pointer">本戶轉入進度' +
      '<span class="hint">剩 ' + money(bp.totalRemaining) + (bp.overDeployed > 0 ? '・超買 ' + money(bp.overDeployed) : '') + '</span></summary><div style="margin-top:12px">' + '<p class="hint">含再投入的轉入批次</p>' + batchHtml(bp) + '</div></details>';
    html += '<div class="trade-tabs"><div class="seg"><button type="button" data-view="open" class="' + (S.stockView === 'open' ? 'active' : '') + '">持有中（' + open.length + '）</button>' +
      '<button type="button" data-view="history" class="' + (S.stockView === 'history' ? 'active' : '') + '">進出紀錄</button></div><button class="btn btn-primary btn-sm" id="stock-add">＋ 交易</button></div><div id="stock-list"></div>';
    v.innerHTML = html;

    $$('.chip[data-b]', v).forEach(function (c) { c.addEventListener('click', function () { S.broker = c.getAttribute('data-b'); renderView(); }); });
    $('#stock-add',v).onclick=stockMenu;
    $('#pledges',v).onclick=manageLinks;
    $('#broker-manage', v).addEventListener('click', brokerManage);
    $$('[data-view]', v).forEach(function (b) { b.addEventListener('click', function () { S.stockView = b.getAttribute('data-view'); renderView(); }); });
    var box = $('#stock-list', v);
    if (S.stockView === 'open') drawOpen(box, open); else drawHistory(box, rows);
    box.addEventListener('click', function (e) {
      var it = e.target.closest('.list-item[data-id]');
      if (!it) return;
      var r = S.data.stocks.filter(function (x) { return x.id === it.getAttribute('data-id'); })[0];
      if (r) stockDetail(r);
    });
  }

  function batchHtml(data) {
    if (!data.batches.length && !(data.overDeployed > 0)) return '<div class="empty-hint">尚無轉入資金紀錄</div>';
    var html = '<div class="hint" style="margin-bottom:10px">每筆轉入算一批額度，買股票與融資還款依先後扣額度（先扣完較早轉入的那批）。</div>';
    html += data.batches.map(function (b, i) {
      var badge = b.done ? '<span class="badge closed">已買滿</span>' : (b.id === data.activeBatchId ? '<span class="badge open">扣款中</span>' : '<span class="badge">排隊中</span>');
      return '<div class="progress-row"><div class="ptop"><div class="pname">第 ' + (i + 1) + ' 筆 · ' + b.date + badge + '</div>' +
        '<div class="pamount">' + money(b.amount - b.remaining) + ' / ' + money(b.amount) + '</div></div>' +
        '<div class="progress-track"><div class="progress-fill' + (b.done ? ' done' : '') + '" style="width:' + b.usedPercent + '%"></div></div>' +
        (b.remaining > 0.0001 ? '<div class="progress-sub">還剩 ' + money(b.remaining) + ' 沒用</div>' : '') + '</div>';
    }).join('');
    if (data.overDeployed > 0.0001) {
      html += '<div class="progress-row"><div class="ptop"><div class="pname">超買<span class="badge warn">需轉入補足</span></div><div class="pamount">' + money(data.overDeployed) + '</div></div>' +
        '<div class="progress-track"><div class="progress-fill over" style="width:100%"></div></div>' +
        '<div class="progress-sub warn-text">已經花超過轉入總額 ' + money(data.overDeployed) + '，建議從貸款帳戶轉這筆錢過來</div></div>';
    }
    return html;
  }

  function holdingExtra(r) {
    var p = S.data.prices && S.data.prices[r.code];
    var v = Calc.valuation(r, p ? p.price : null, threshold());
    var lines = [];
    if (r.method==='現股' && locked(r)) lines.push('🔒 已抵繳 '+locked(r)+' 股 · 未抵繳 '+(Calc.sharesOf(r)-locked(r))+' 股');
    if(r.method==='現股'&&locked(r)){
      const book=marginBook(r.broker);
      book.items.filter(i=>i.r===r).forEach(i=>lines.push('↳ '+i.x.qty+' 股 → '+(i.loan?esc(lotLabel(i.loan)):'待確認退回')));
    }
    if (!r.code) lines.push('<span class="warn-text">沒有股票代號，無法抓股價（點開可補上）</span>');
    else if (!v) lines.push('股價：尚未取得');
    else {
      var chg = p.prevClose ? (p.price - p.prevClose) / p.prevClose * 100 : null;
      lines.push('現價 <b>' + p.price + '</b>' + (chg !== null ? ' <span class="' + tone(chg) + '">' + pct(chg) + '</span>' : '') + ' · 市值 ' + money(v.marketValue) +
        ' · 未實現 <b class="' + tone(v.unrealized) + '">' + money(v.unrealized, true) + (v.unrealizedPct !== null ? '（' + pct(v.unrealizedPct) + '）' : '') + '</b>');
    }
    if (r.method === '融資') {
      if (!n(r.marginAmount)) lines.push('<span class="warn-text">尚未記錄融資金額，無法計算維持率</span>');
      else {
        var m = '融資 ' + money(r.marginAmount);
        if (v && v.maintenance !== null) {
          const book=marginBook(r.broker);
          const add=book.extra.get(r)||0;
          m+=' · 原始單筆 '+v.maintenance.toFixed(1)+'%';
          if (book.issue) m+=' · 整戶資料待核對';
          else if (add) m+=' · 含抵繳 '+(v.maintenance+100*add/n(r.marginAmount)).toFixed(1)+'%';
        }
        lines.push(m);
      }
      if (n(r.marginPaid)) lines.push('原始買進 ' + money(-n(r.buyAmount)) + ' ＋ 已追加還款 ' + money(r.marginPaid));
    }
    return '<div class="extra">' + lines.join('<br>') + '</div>';
  }

  function drawOpen(box, open) {
    if (!open.length) { box.innerHTML = '<div class="empty-hint">目前沒有持有中的股票</div>'; return; }
    if(open.length>3){
      box.innerHTML='<input type="search" class="stock-query" aria-label="搜尋持股" placeholder="搜尋股票名稱或代號"><div class="positions"></div>';
      const input=$('.stock-query',box),list=$('.positions',box);
      input.oninput=()=>{
        const q=input.value.trim().toLowerCase();
        const matches=open.filter(r=>[r.name,r.code].some(x=>String(x||'').toLowerCase().includes(q)));
        if(matches.length)drawPositions(list,matches);
        else list.innerHTML='<div class="empty-hint">找不到符合的持股</div>';
      };
      input.oninput();
    }else drawPositions(box,open);
  }
  function drawPositions(box,open){
    var sorted = open.slice().sort(function (a, b) { return a.name === b.name ? (a.buyDate < b.buyDate ? -1 : 1) : a.name.localeCompare(b.name, 'zh-Hant'); });
    const groups=new Map();
    for(const r of sorted){
      const k=JSON.stringify([r.code||r.name,r.method]);
      if(!groups.has(k))groups.set(k,[]);
      groups.get(k).push(r);
    }
    const detail=function(r){
      return '<div class="list-item" data-id="' + esc(r.id) + '"><div class="row"><div class="main">' + esc(r.name) +
        (r.code ? ' <span class="hint">' + esc(r.code) + '</span>' : '') + '<span class="badge' + (r.method === '融資' ? ' open' : '') + '">' + esc(r.method) + '</span></div>' +
        '<div class="amount">' + money(-n(r.buyAmount) + n(r.marginPaid)) + '</div></div>' +
        '<div class="sub">' + tradeDay(r.buyDate) + ' 買進 · ' + qtyText(r) + (r.buyPrice ? ' · 均價 ' + r.buyPrice : '') + '</div>' + holdingExtra(r) + '</div>';
    };
    box.innerHTML=Array.from(groups.values()).map(rows=>{
      if(rows.length===1)return detail(rows[0]);
      const r=rows[0],shares=rows.reduce((a,x)=>a+Calc.sharesOf(x),0);
      const avg=shares&&rows.every(x=>x.buyPrice>0)?rows.reduce((a,x)=>a+x.buyPrice*Calc.sharesOf(x),0)/shares:null;
      const vals=rows.map(x=>Calc.valuation(x,priceOf(x.code),threshold()));
      const gain=vals.every(Boolean)?'未實現 '+money(vals.reduce((a,x)=>a+x.unrealized,0),true):'股價待核對';
      const lock=rows.reduce((a,x)=>a+locked(x),0);
      return '<details class="card"><summary><b>'+esc(r.name)+' · '+esc(r.method)+' · '+money(shares)+' 股</b><div class="sub">'+
        (avg?'買進均價 '+avg.toFixed(2)+' · ':'')+gain+(lock?' · 抵繳 '+money(lock)+' 股':'')+' · 展開 '+rows.length+' 筆</div></summary>'+rows.map(detail).join('')+'</details>';
    }).join('');
  }

  function drawHistory(box, rows) {
    var key = 'stock-' + S.broker;
    box.innerHTML = filterBar(key, Sel('類型', 'cat', [['', '全部'], ['closed', '已出場'], ['cash', '資金異動'], ['repay', '融資還款']], filterState(key).cat, 'data-filter="' + key + '" data-k="cat"')) + '<div id="hist"></div>';
    var hist = $('#hist', box);
    var all = rows.filter(function (r) { return !(r.kind === '股票' && r.status === '持有中'); }).map(function (r) {
      var c = Object.assign({}, r);
      c._date = r.kind === '股票' ? r.sellDate : r.buyDate;
      return c;
    }).sort(byDateDesc('_date'));
    function draw() {
      var fr = applyFilter(all, key, {
        date: '_date', text: ['name', 'code', 'note'], cat: function (r, c) {
          return c === 'closed' ? r.kind === '股票' : c === 'cash' ? r.kind === '資金' : r.kind === '融資還款';
        }
      });
      hist.innerHTML = pagedList(key, fr, historyItem, '沒有紀錄');
    }
    draw();
    bindFilters(box, key, draw);
    bindMore(hist, key, draw);
  }

  function historyItem(r) {
    if (r.kind === '股票') {
      return '<div class="list-item" data-id="' + esc(r.id) + '"><div class="row"><div class="main">' + esc(r.name) + '<span class="badge closed">已出場</span></div>' +
        '<div class="amount ' + tone(r.pnl) + '">' + money(r.pnl, true) + '</div></div>' +
        '<div class="sub">' + esc(r.method) + ' · ' + tradeDay(r.buyDate) + ' → ' + tradeDay(r.sellDate) + ' · ' + qtyText(r) + ' · 賣出 ' + money(r.sellAmount) + '</div></div>';
    }
    var badge = r.kind === '融資還款' ? '<span class="badge open">融資還款</span>' : '<span class="badge">資金</span>';
    if (r.linkType === 'account') badge += '<span class="badge">已同步帳目</span>';
    if (r.linkType === 'loan') badge += '<span class="badge">' + (n(r.buyAmount) > 0 ? '來自放貸' : '已同步放貸') + '</span>';
    return '<div class="list-item" data-id="' + esc(r.id) + '"><div class="row"><div class="main">' + esc(r.name || '資金異動') + badge + '</div>' +
      '<div class="amount ' + tone(r.buyAmount) + '">' + money(r.buyAmount, true) + '</div></div>' +
      '<div class="sub">' + tradeDay(r.buyDate) + (r.kind === '資金' && n(r.fee) ? ' · 匯費 ' + money(r.fee) : '') + (r.note ? ' · ' + esc(r.note) : '') + '</div></div>';
  }

  function stockMenu() {
    openSheet(brokerName(S.broker) + '：新增', '<div class="menu-list">' +
      '<button type="button" class="btn" data-m="buy">📥 買進<span class="d">現股／融資</span></button>' +
      '<button type="button" class="btn" data-m="sell">📤 賣出<span class="d">可一次賣出多筆</span></button>' +
      '<button type="button" class="btn" data-m="cash">💵 資金轉入／轉出<span class="d">可同步到帳目或放貸</span></button>' +
      '<button type="button" class="btn" data-m="repay">🔁 融資補繳還款<span class="d">一進一出</span></button></div>', function (b) {
      $$('[data-m]', b).forEach(function (btn) {
        btn.addEventListener('click', function () {
          ({ buy: buyForm, sell: sellForm, cash: function () { cashForm(); }, repay: repayForm })[btn.getAttribute('data-m')]();
        });
      });
    });
  }

  /** 股票名稱輸入框：從股票清單建議，選到後自動帶入代號 */
  function bindStockName(b) {
    var nameEl = $('[name="name"]', b), codeEl = $('[name="code"]', b), dl = $('#dl-stocks', b);
    if (!nameEl || !dl) return;
    if(S.data.guest)return;
    loadStockList().then(function (list) {
      function update() {
        var q = nameEl.value.trim();
        if (!q) { dl.innerHTML = ''; return; }
        var hits = list.filter(function (x) { return x[1].indexOf(q) >= 0 || x[0].indexOf(q) === 0; }).slice(0, 20);
        dl.innerHTML = hits.map(function (x) { return '<option value="' + esc(x[1]) + '">' + esc(x[0]) + '</option>'; }).join('');
        var exact = list.filter(function (x) { return x[1] === q || x[1].replace(/-KY$/, '') === q; });
        if (exact.length === 1 && codeEl) codeEl.value = exact[0][0];
      }
      nameEl.addEventListener('input', update);
      nameEl.addEventListener('change', update);
    });
  }

  function buyForm() {
    openSheet(brokerName(S.broker) + '：買進', '<form>' +
      Sel('證券帳戶', 'broker', brokers().map(function (b) { return [b.id, b.name]; }), S.broker) +
      '<div class="row2">' + F('股票名稱', 'name', 'text', '', 'required list="dl-stocks" autocomplete="off" placeholder="例如：台達電"') +
      F('代號', 'code', 'text', '', 'inputmode="numeric" placeholder="自動帶入"') + '</div><datalist id="dl-stocks"></datalist>' +
      '<div class="row2">' + Sel('買賣方式', 'method', [['現股', '現股'], ['融資', '融資']], '現股') + Sel('單位', 'unit', [['張', '張'], ['股', '股']], '張') + '</div>' +
      '<div class="row2">' + F('買進日期', 'buyDate', 'date', today(), 'required') + F('張數／股數', 'qty', 'number', '', 'required min="0"') + '</div>' +
      '<div class="row2">' + F('買進金額', 'buyAmount', 'number', '', 'required min="0"', '實際扣款金額（含手續費）') + F('買進均價', 'buyPrice', 'number', '', 'min="0"') + '</div>' +
      '<div id="margin-wrap" hidden>' + F('融資金額（券商貸款金額）', 'marginAmount', 'number', '', 'min="0"', '用來計算維持率') + '</div>' +
      F('其中手續費（選填，僅供統計）', 'fee', 'number', '', 'min="0"') +
      F('備註（選填）', 'note', 'text', '') +
      '<button class="btn btn-primary btn-block" type="submit">新增買進</button></form>', function (b) {
      var m = $('[name="method"]', b);
      m.addEventListener('change', function () { $('#margin-wrap', b).hidden = m.value !== '融資'; });
      bindStockName(b);
      onSubmit(b, function (o) { S.broker = o.broker; return write('addStockBuy', [o], '已新增買進'); });
    });
  }

  function sellForm() {
    var open = brokerRows().filter(function (r) { return r.kind === '股票' && r.status === '持有中'; })
      .sort(function (a, b) { return a.name === b.name ? (a.buyDate < b.buyDate ? -1 : 1) : a.name.localeCompare(b.name, 'zh-Hant'); });
    if (!open.length) { toast('這個帳戶沒有持有中的股票'); return; }
    var groups = {};
    open.forEach(function (r) { (groups[r.name] = groups[r.name] || []).push(r); });
    var listHtml = Object.keys(groups).map(function (name) {
      return '<div class="cb-group"><span>' + esc(name) + '</span><button type="button" data-all="' + esc(name) + '">全選這檔</button></div>' +
        groups[name].map(function (r) {
          return '<div class="cb-item"><input type="checkbox" '+(saleBlocked(r)?'disabled ':'')+'name="lotIds" value="' + esc(r.id) + '" id="cb-' + esc(r.id) + '" data-name="' + esc(name) + '">' +
            '<label for="cb-' + esc(r.id) + '">' + tradeDay(r.buyDate) + ' · ' + qtyText(r) + ' · ' + esc(r.method) + (saleBlocked(r)?' 🔒 請先同步或核對抵繳，無法整筆賣出':'') +
            '<div class="cb-sub">成本 ' + money(-n(r.buyAmount) + n(r.marginPaid)) + (r.buyPrice ? ' · 均價 ' + r.buyPrice : '') + '</div></label></div>';
        }).join('');
    }).join('');
    openSheet(brokerName(S.broker) + '：賣出', '<form><div class="hint" style="margin-bottom:10px">同一檔分好幾次買進、這次一起賣掉時，把涵蓋到的都勾起來，填這次實際收到的總金額，系統會依股數比例分攤並各自算損益。</div>' +
      '<div class="field"><label>勾選要賣出的持股</label><div class="checkbox-list">' + listHtml + '</div></div>' +
      '<div class="progress-sub" id="sell-sum" style="margin:-4px 0 10px">尚未勾選</div>' +
      F('賣出日期', 'sellDate', 'date', today(), 'required') +
      F('賣出總金額', 'sellAmount', 'number', '', 'required min="0"', '這次賣出實際入帳的金額（已扣手續費、證交稅；融資已扣還款）') +
      '<div class="row2">' + F('其中手續費（選填）', 'fee', 'number', '', 'min="0"') + F('其中證交稅（選填）', 'tax', 'number', '', 'min="0"') + '</div>' +
      '<button class="btn btn-primary btn-block" type="submit">確認賣出</button></form>', function (b) {
      function sum() {
        var checked = $$('input[name="lotIds"]:checked', b).map(function (c) { return open.filter(function (r) { return r.id === c.value; })[0]; });
        var shares = checked.reduce(function (s, r) { return s + Calc.sharesOf(r); }, 0);
        var cost = checked.reduce(function (s, r) { return s + (-n(r.buyAmount) + n(r.marginPaid)); }, 0);
        var amt = Number($('[name="sellAmount"]', b).value) || 0;
        $('#sell-sum', b).innerHTML = checked.length ? '已勾選 ' + checked.length + ' 筆，共 ' + shares.toLocaleString() + ' 股，成本 ' + money(cost) +
          (amt ? ' · 預估損益 <b class="' + tone(amt - cost) + '">' + money(amt - cost, true) + '</b>' : '') : '尚未勾選';
      }
      b.addEventListener('change', sum);
      $('[name="sellAmount"]', b).addEventListener('input', sum);
      $$('[data-all]', b).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var boxes = $$('input[data-name]:enabled', b).filter(x=>x.dataset.name===btn.dataset.all);
          var allOn = boxes.every(function (x) { return x.checked; });
          boxes.forEach(function (x) { x.checked = !allOn; });
          sum();
        });
      });
      onSubmit(b, function (o) {
        if (!o.lotIds || !o.lotIds.length) { toast('請至少勾選一筆', true); return; }
        if (brokerRows().some(r=>o.lotIds.includes(String(r.id)) && saleBlocked(r))) return toast('含已抵繳現股，不能整筆賣出',true);
        return write('sellStockBatch', [o], '已賣出 ' + o.lotIds.length + ' 筆');
      });
    });
  }

  function cashForm(r) {
    if(r&&String(r.id).startsWith('fp_'))return switchTab('fund');
    var amt = r ? n(r.buyAmount) : 0;
    var sync = r ? (r.linkType === 'account' || r.linkType === 'loan' ? r.linkType : 'none') : 'none';
    openSheet(r ? '修改資金異動' : brokerName(S.broker) + '：資金轉入／轉出', '<form>' +
      Seg('dir', [['in', '轉入（+）'], ['out', '轉出（−）']], amt < 0 ? 'out' : 'in') +
      F('名目', 'name', 'text', r ? r.name : '', 'required placeholder="例如：放款轉提台新證券戶"') +
      F('日期', 'date', 'date', r ? r.buyDate : today(), 'required') +
      F('金額', 'amount', 'number', r ? Math.abs(amt) : '', 'required min="0"', '證券戶實際收到／轉出的金額') +
      '<div class="field"><label for="f-syncTo">同步</label><select id="f-syncTo" name="syncTo"></select></div>' +
      '<div id="fee-wrap" hidden>' + F('匯款手續費（選填）', 'fee', 'number', r && n(r.fee) ? r.fee : '', 'min="0"',
        '不計入證券戶，只會多扣放貸帳戶的餘額') + '</div>' +
      F('備註（選填）', 'note', 'text', r ? r.note : '') +
      '<button class="btn btn-primary btn-block" type="submit">' + (r ? '儲存' : '新增') + '</button>' +
      (r ? '<button type="button" class="btn btn-danger btn-block" id="del" style="margin-top:8px">刪除</button>' : '') + '</form>', function (b) {
      var syncSel = $('[name="syncTo"]', b);
      // 轉入只能選「從放貸帳戶轉入」；轉出可同步到帳目或放貸
      function syncOptions(dir, value) {
        var opts = dir === 'out'
          ? [['none', '不同步'], ['account', '帳目明細（撥給勤洋的營運資金）'], ['loan', '放貸明細（還款到放貸帳戶）']]
          : [['none', '不同步'], ['loan', '從放貸帳戶轉入（放貸明細記一筆出帳）']];
        if(S.data.guest)opts=[['none','不同步']];
        syncSel.innerHTML = opts.map(function (o) { return '<option value="' + o[0] + '">' + esc(o[1]) + '</option>'; }).join('');
        syncSel.value = opts.some(function (o) { return o[0] === value; }) ? value : 'none';
        $('#fee-wrap', b).hidden = syncSel.value !== 'loan';
      }
      syncOptions(amt < 0 ? 'out' : 'in', sync);
      syncSel.addEventListener('change', function () { $('#fee-wrap', b).hidden = syncSel.value !== 'loan'; });
      bindSeg(b, function (k, val) { syncOptions(val, syncSel.value); });
      onSubmit(b, function (o) {
        var data = { broker: r ? r.broker : S.broker, name: o.name, date: o.date, note: o.note,
          amount: (o.dir === 'out' ? -1 : 1) * Math.abs(Number(o.amount)), syncTo: o.syncTo,
          fee: o.syncTo === 'loan' ? o.fee : '' };
        if(!r&&data.amount<0&&data.syncTo==='account'&&-data.amount>Math.min(eligibility(data.date).by.get(data.broker).available,eligibility().by.get(data.broker).available))return toast('超出可撥款金額，請先核對交割與資金來源',true);
        return r ? write('updateCash', [r.id, data], '已儲存') : write('addCash', [data], '已新增');
      });
      if (r) $('#del', b).addEventListener('click', function () {
        confirmDelete('確定刪除這筆資金異動？' + (sync !== 'none' ? '同步到' + (sync === 'account' ? '帳目' : '放貸') + '的那筆也會一起刪除。' : ''), 'deleteStock', [r.id]);
      });
    });
  }

  function repayForm() {
    var lots = brokerRows().filter(function (r) { return r.kind === '股票' && r.status === '持有中' && r.method === '融資'; });
    openSheet(brokerName(S.broker) + '：融資補繳還款', '<form><div class="hint" style="margin-bottom:10px">補繳後券商直接拿去還一部分融資時使用。會記一筆轉入、一筆轉出互相抵銷，不影響可轉出／可再投資餘額，但會扣「本戶轉入批次（含再投入）」的額度。</div>' +
      Sel('連結到哪一檔持股（選填）', 'stockId', [['', '不連結']].concat(lots.map(function (r) {
        return [r.id, r.name + '・' + tradeDay(r.buyDate) + '・' + qtyText(r) + (r.marginAmount ? '・融資 ' + money(r.marginAmount) : '')];
      })), '', '', '連結後金額會加進該持股的「累計已追加投入成本」，賣出時算進成本（原始買進金額不變）。') +
      F('名稱（選填）', 'name', 'text', '', 'placeholder="沒填就用持股名稱"') +
      F('日期', 'date', 'date', today(), 'required') +
      F('還款金額', 'amount', 'number', '', 'required min="0"') +
      F('還款後新的融資金額（選填）', 'newMargin', 'number', '', 'min="0"', '有填就會順便更新連結持股的融資金額（問券商才知道新的貸款餘額）') +
      F('備註（選填）', 'note', 'text', '') +
      '<button class="btn btn-primary btn-block" type="submit">記錄融資還款</button></form>', function (b) {
      onSubmit(b, function (o) {
        o.broker = S.broker;
        return write('addRepay', [o], '已記錄還款').then(function () {
          if (o.stockId && o.newMargin) {
            var r = S.data.stocks.filter(function (x) { return x.id === o.stockId; })[0];
            if (r) return write('updateStock', [r.id, stockPayload(r, { marginAmount: o.newMargin })], '已更新融資金額');
          }
        });
      });
    });
  }

  function stockPayload(r, patch) {
    var p = {
      name: r.name, code: r.code, method: r.method, buyDate: r.buyDate, qty: r.qty, unit: r.unit,
      buyAmount: Math.abs(n(r.buyAmount)), buyPrice: r.buyPrice, sellDate: r.sellDate, sellAmount: r.sellAmount === null ? '' : r.sellAmount,
      sellPrice: r.sellPrice, marginAmount: r.marginAmount, marginTopup: r.marginTopup, marginPaid: r.marginPaid,
      fee: r.fee, tax: r.tax, note: r.note
    };
    Object.keys(patch || {}).forEach(function (k) { p[k] = patch[k]; });
    Object.keys(p).forEach(function (k) { if (p[k] === null) p[k] = ''; });
    return p;
  }

  function stockDetail(r) {
    if(r&&String(r.id).startsWith('fp_'))return switchTab('fund');
    if (r.kind === '資金') { cashForm(r); return; }
    if (r.kind === '融資還款') {
      var pair = S.data.stocks.filter(function (x) { return x.pairId && x.pairId === r.pairId; });
      var link = pair.filter(function (x) { return x.linkType === 'holding'; })[0];
      var h = link ? S.data.stocks.filter(function (x) { return x.id === link.linkId; })[0] : null;
      openSheet('融資還款', '<div class="card">' +
        '<div class="kv"><span class="k">名稱</span><span class="v">' + esc(r.name) + '</span></div>' +
        '<div class="kv"><span class="k">日期</span><span class="v">' + tradeDay(r.buyDate) + '</span></div>' +
        '<div class="kv"><span class="k">金額</span><span class="v">' + money(Math.abs(n(r.buyAmount))) + '</span></div>' +
        '<div class="kv"><span class="k">連結持股</span><span class="v">' + (h ? esc(h.name) + '・' + tradeDay(h.buyDate) : '無') + '</span></div></div>' +
        '<div class="hint" style="margin-bottom:10px">融資還款是一進一出兩筆，要修改請刪除後重新記錄。' + (h ? '刪除時會自動扣回連結持股的累計已追加投入成本。' : '') + '</div>' +
        '<button type="button" class="btn btn-danger btn-block" id="del">刪除這次還款（兩筆）</button>', function (b) {
        $('#del', b).addEventListener('click', function () { confirmDelete('確定刪除這次融資還款？', 'deleteStock', [r.id]); });
      });
      return;
    }
    if (saleBlocked(r)) return toast('請先同步並核對現股抵繳狀態',true);
    var isMargin = r.method === '融資';
    var sold = r.status === '已出場';
    openSheet(r.name + (sold ? '（已出場）' : ''), '<form>' +
      '<div class="row2">' + F('股票名稱', 'name', 'text', r.name, 'required list="dl-stocks" autocomplete="off"') + F('代號', 'code', 'text', r.code, 'inputmode="numeric"') + '</div><datalist id="dl-stocks"></datalist>' +
      '<div class="row2">' + Sel('買賣方式', 'method', [['現股', '現股'], ['融資', '融資']], r.method) + Sel('單位', 'unit', [['張', '張'], ['股', '股']], r.unit || '張') + '</div>' +
      '<div class="row2">' + F('買進日期', 'buyDate', 'date', r.buyDate, 'required') + F('張數／股數', 'qty', 'number', r.qty, 'required') + '</div>' +
      '<div class="row2">' + F('買進金額', 'buyAmount', 'number', Math.abs(n(r.buyAmount)), 'required', '實際扣款') + F('買進均價', 'buyPrice', 'number', r.buyPrice) + '</div>' +
      '<div id="margin-wrap"' + (isMargin ? '' : ' hidden') + '>' +
      F('融資金額', 'marginAmount', 'number', r.marginAmount, 'min="0"', '券商目前的貸款餘額；補繳後券商直接還款的話，改成還款後的新餘額') +
      '<div class="row2">' + F('累計追繳保證金', 'marginTopup', 'number', r.marginTopup, 'min="0"', '只存保證金、貸款沒變少時用') +
      F('累計已追加投入成本', 'marginPaid', 'number', r.marginPaid, 'min="0"', '融資還款連結時自動累加') + '</div></div>' +
      '<div class="section-label" style="margin-top:4px">賣出（清空賣出金額＝改回持有中）</div>' +
      '<div class="row2">' + F('賣出日期', 'sellDate', 'date', r.sellDate) + F('賣出金額', 'sellAmount', 'number', r.sellAmount, 'min="0"', '實際入帳') + '</div>' +
      F('賣出均價', 'sellPrice', 'number', r.sellPrice) +
      '<div class="row2">' + F('手續費（參考）', 'fee', 'number', r.fee, 'min="0"') + F('證交稅（參考）', 'tax', 'number', r.tax, 'min="0"') + '</div>' +
      F('備註', 'note', 'text', r.note) +
      (sold ? '<div class="hint" style="margin-bottom:10px">損益 = 賣出金額 − 買進金額 − 累計已追加投入成本，儲存時自動重算（目前 ' + money(r.pnl, true) + '）。</div>' : '') +
      '<button class="btn btn-primary btn-block" type="submit">儲存</button>' +
      '<button type="button" class="btn btn-danger btn-block" id="del" style="margin-top:8px">刪除</button></form>', function (b) {
      var m = $('[name="method"]', b);
      m.addEventListener('change', function () { $('#margin-wrap', b).hidden = m.value !== '融資'; });
      bindStockName(b);
      onSubmit(b, function (o) {
        if (linkedLoan(r) && (o.method!==r.method || String(o.code)!==String(r.code))) return toast('已有抵繳紀錄，不可變更代號或買賣方式',true);
        if (o.sellAmount && !o.sellDate) { toast('有賣出金額時請填賣出日期', true); return; }
        return write('updateStock', [r.id, o], '已儲存');
      });
      $('#del', b).addEventListener('click', function () {
        if (linkedLoan(r)) return toast('此融資仍有抵繳紀錄，請先核對退回',true);
        confirmDelete('確定刪除「' + r.name + '」這筆紀錄？', 'deleteStock', [r.id]); });
    });
  }

  function brokerManage() {
    openSheet('證券帳戶', '<div class="card">' + brokers().map(function (b) {
      return '<div class="kv"><span class="k">' + esc(b.name) + '</span><span class="v"><button type="button" class="btn btn-outline btn-sm" data-ren="' + esc(b.id) + '">改名</button> ' +
        '<button type="button" class="btn btn-danger btn-sm" data-del="' + esc(b.id) + '">刪除</button></span></div>';
    }).join('') + '</div><form>' + F('新增證券帳戶', 'name', 'text', '', 'required placeholder="例如：元大證券"') +
      '<button class="btn btn-primary btn-block" type="submit">新增</button></form>', function (b) {
      onSubmit(b, function (o) { return write('addBroker', [o], '已新增帳戶'); });
      $$('[data-ren]', b).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var id = btn.getAttribute('data-ren');
          var name = window.prompt('新的名稱', brokerName(id));
          if (name) write('renameBroker', [id, { name: name }], '已改名');
        });
      });
      $$('[data-del]', b).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var id = btn.getAttribute('data-del');
          if (window.confirm('確定刪除「' + brokerName(id) + '」？（帳戶裡還有紀錄時無法刪除）')) write('deleteBroker', [id], '已刪除帳戶');
        });
      });
    });
  }

  // ========================= 報表 =========================
  function barChart(points, opts) {
    var W = 340, H = 170, padL = 46, padR = 6, padT = 10, padB = 24;
    var vals = points.map(function (p) { return p.value; });
    var max = Math.max(0, Math.max.apply(null, vals)), min = Math.min(0, Math.min.apply(null, vals));
    if (max === min) max = min + 1;
    var span = niceStep((max - min) / 3);
    max = Math.ceil(max / span) * span; min = Math.floor(min / span) * span;
    var y = function (v) { return padT + (max - v) / (max - min) * (H - padT - padB); };
    var bw = (W - padL - padR) / points.length;
    var barW = Math.max(3, Math.min(28, bw - 4));
    var svg = '<svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(opts.title) + '">';
    for (var t = min; t <= max + 1e-9; t += span) {
      svg += '<line class="' + (Math.abs(t) < 1e-9 ? 'zero' : 'grid') + '" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y(t) + '" y2="' + y(t) + '"/>' +
        '<text class="axis" x="' + (padL - 6) + '" y="' + (y(t) + 4) + '" text-anchor="end">' + shortMoney(t) + '</text>';
    }
    var labelEvery = Math.ceil(points.length / 6);
    points.forEach(function (p, i) {
      var x = padL + i * bw + (bw - barW) / 2;
      var top = y(Math.max(0, p.value)), bot = y(Math.min(0, p.value));
      var h = Math.max(p.value === 0 ? 0 : 1.5, bot - top);
      var color = opts.polarity ? (p.value >= 0 ? 'var(--red)' : 'var(--green)') : 'var(--primary-light)';
      var r = Math.min(4, barW / 2, h);
      // 只有遠離基準線的一端是圓角
      var path = p.value >= 0
        ? 'M' + x + ',' + (top + h) + 'V' + (top + r) + 'Q' + x + ',' + top + ' ' + (x + r) + ',' + top + 'H' + (x + barW - r) + 'Q' + (x + barW) + ',' + top + ' ' + (x + barW) + ',' + (top + r) + 'V' + (top + h) + 'Z'
        : 'M' + x + ',' + top + 'V' + (top + h - r) + 'Q' + x + ',' + (top + h) + ' ' + (x + r) + ',' + (top + h) + 'H' + (x + barW - r) + 'Q' + (x + barW) + ',' + (top + h) + ' ' + (x + barW) + ',' + (top + h - r) + 'V' + top + 'Z';
      svg += '<path class="bar" d="' + path + '" fill="' + color + '"/>';
      svg += '<rect class="hit" data-i="' + i + '" x="' + (padL + i * bw) + '" y="' + padT + '" width="' + bw + '" height="' + (H - padT - padB) + '"><title>' + esc(p.label + '：' + money(p.value, opts.polarity)) + '</title></rect>';
      if (i % labelEvery === 0) svg += '<text class="axis" x="' + (padL + i * bw + bw / 2) + '" y="' + (H - 6) + '" text-anchor="middle">' + esc(p.short) + '</text>';
    });
    return svg + '</svg>';
  }
  function niceStep(x) {
    var p = Math.pow(10, Math.floor(Math.log10(Math.max(x, 1))));
    var f = x / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  }
  function shortMoney(v) {
    var a = Math.abs(v);
    var s = a >= 1e8 ? (a / 1e8).toFixed(a % 1e8 ? 1 : 0) + '億' : a >= 1e4 ? (a / 1e4).toFixed(a % 1e4 ? 1 : 0) + '萬' : String(Math.round(a));
    return (v < 0 ? '-' : '') + s;
  }

  function viewReport(v) {
    var months = S.data.guest?S.data.months:Calc.monthly(S.data);
    var years = [];
    months.forEach(function (m) { var y = m.month.substring(0, 4); if (years.indexOf(y) < 0) years.push(y); });
    if (!S.reportYear || (S.reportYear !== 'all' && years.indexOf(S.reportYear) < 0)) S.reportYear = years[years.length - 1] || 'all';
    var sel = S.reportYear === 'all' ? months : months.filter(function (m) { return m.month.indexOf(S.reportYear) === 0; });
    // 選定年份補滿 12 個月，沒有資料的月份顯示 0
    if (S.reportYear !== 'all') {
      var full = [];
      for (var i = 1; i <= 12; i++) {
        var k = S.reportYear + '-' + ('0' + i).slice(-2);
        full.push(sel.filter(function (m) { return m.month === k; })[0] || { month: k, realizedPnl: 0, interest: 0, loanFee: 0, expense: 0, buy: 0, sell: 0, cashIn: 0, cashOut: 0, fee: 0, tax: 0, net: 0 });
      }
      sel = full;
    }
    function tot(f) { return sel.reduce(function (s, m) { return s + n(m[f]); }, 0); }
    var html = '<div class="chips">' + years.map(function (y) {
      return '<button type="button" class="chip' + (S.reportYear === y ? ' active' : '') + '" data-y="' + y + '">' + y + '</button>';
    }).join('') + '<button type="button" class="chip' + (S.reportYear === 'all' ? ' active' : '') + '" data-y="all">全部</button></div>';
    if (!months.length) { v.innerHTML = html + '<div class="empty-hint">還沒有資料</div>'; return; }
    html += '<div class="stat-grid">' + stat('已實現損益', money(tot('realizedPnl'), true), tone(tot('realizedPnl'))) +
      stat('淨利（扣利息與借款費用）', money(tot('net'), true), tone(tot('net'))) +
      stat('利息支出', money(tot('interest'))) + stat('借款相關費用', money(tot('loanFee'))) +
      stat('買進金額', money(tot('buy'))) + stat('賣出金額', money(tot('sell'))) +
      stat('資金轉入證券戶', money(tot('cashIn'))) + stat('資金轉出證券戶', money(tot('cashOut'))) + '</div>';
    var charts = [
      ['realizedPnl', '每月已實現損益', true],
      ['net', '每月淨利（已實現 − 利息 − 借款費用）', true],
      ['interest', '每月利息支出', false]
    ];
    html += '<div class="seg small"><button type="button" data-t="chart" class="' + (S.reportTable ? '' : 'active') + '">圖表</button><button type="button" data-t="table" class="' + (S.reportTable ? 'active' : '') + '">表格</button></div>';
    if (S.reportTable) {
      html += '<div class="card table-wrap"><table class="data"><thead><tr><th>月份</th><th>已實現</th><th>利息</th><th>借款費用</th><th>淨利</th><th>買進</th><th>賣出</th></tr></thead><tbody>' +
        sel.map(function (m) {
          return '<tr><td>' + m.month + '</td><td class="' + tone(m.realizedPnl) + '">' + money(m.realizedPnl, true) + '</td><td>' + money(m.interest) + '</td><td>' + money(m.loanFee) +
            '</td><td class="' + tone(m.net) + '">' + money(m.net, true) + '</td><td>' + money(m.buy) + '</td><td>' + money(m.sell) + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    } else {
      html += charts.map(function (c, ci) {
        return '<div class="card"><div class="card-title">' + c[1] + '</div>' +
          barChart(sel.map(function (m) { return { label: m.month, short: S.reportYear === 'all' ? m.month.substring(2).replace('-', '/') : String(Number(m.month.substring(5))) + '月', value: n(m[c[0]]) }; }), { title: c[1], polarity: c[2] }) +
          '<div class="chart-readout" data-readout="' + ci + '">點長條看數字</div></div>';
      }).join('');
    }
    v.innerHTML = html;
    $$('[data-y]', v).forEach(function (b) { b.addEventListener('click', function () { S.reportYear = b.getAttribute('data-y'); renderView(); }); });
    $$('[data-t]', v).forEach(function (b) { b.addEventListener('click', function () { S.reportTable = b.getAttribute('data-t') === 'table'; renderView(); }); });
    $$('.card', v).forEach(function (card) {
      var svg = $('svg', card), out = $('[data-readout]', card);
      if (!svg) return;
      var ci = Number(out.getAttribute('data-readout'));
      function show(e) {
        var t = e.target.closest('[data-i]');
        if (!t) return;
        var m = sel[Number(t.getAttribute('data-i'))];
        var val = n(m[charts[ci][0]]);
        out.innerHTML = m.month + '：<b class="' + (charts[ci][2] ? tone(val) : '') + '">' + money(val, charts[ci][2]) + '</b>';
      }
      svg.addEventListener('pointermove', show);
      svg.addEventListener('click', show);
    });
  }

  // ========================= 設定 =========================
  const memberPages={
    fund:['自己的用款申請','含本人的撥款進度。刪除為取消未撥款申請。'],
    account:['帳目明細','含全部營運、借款費用及其他帳目。'],
    loan:['放貸帳戶','含全部放貸流水、利息扣款與備註。'],
    interest:['貸款利息','寫入會連動放貸，兩頁須開放相同操作。'],
    stock:['證券紀錄','全部券商、持股及歷史交易。修改含登記賣出。'],
    dashboard:['資金總覽','放貸餘額、證券現金、淨市值及營運資金合計。',true],
    payments:['全體撥款紀錄','所有申請的撥款日期、用途與金額。',true],
    report:['統計報表','每月交易、損益、利息及費用彙總。',true],
    share:['分潤試算','淨利、分配比例及雙方金額。',true]
  };
  const memberOps=['查看','新增','修改','刪除'];
  function accessForm(){
    const c=S.data.member;
    if(!c)return toast('請同步新版後端',true);
    const enabled=S.data.funds.enabled;
    openSheet('使用者權限管理 · 弟弟','<form><div class="warn-box">'+
      (enabled?'儲存後，所有持有申請者金鑰的人都會套用這組權限。':'申請者尚未開放。可先設定，再從用款提醒頁開放金鑰。')+
      ' 新增、修改與刪除會變更正式帳務，包含既有紀錄。連動紀錄由管理者處理。</div>'+
      Object.entries(memberPages).map(([k,[label,desc,summary]])=>
        '<section class="card"><b>'+label+'</b><div class="hint">'+desc+'</div><div style="display:flex;flex-wrap:wrap;gap:4px">'+
        memberOps.slice(0,summary?1:4).map((op,i)=>'<label style="display:flex;align-items:center;min-height:44px;flex:1;font-size:14px;white-space:nowrap"><input type="checkbox" style="width:18px;height:18px" aria-label="'+label+op+'" data-pagekey="'+k+'" value="'+(1<<i)+'"'+(c.rules[k]&(1<<i)?' checked':'')+'>'+op+'</label>').join('')+'</div></section>').join('')+
      '<button class="btn btn-secondary btn-block" type="button" id="member-reset">只保留原有用款權限</button><button class="btn btn-primary btn-block" type="submit">儲存權限</button></form>',b=>{
      const boxes=$$('[data-pagekey]',b);
      for(const x of boxes)x.onchange=()=>{
        const group=boxes.filter(y=>y.dataset.pagekey===x.dataset.pagekey);
        if(x.checked)group[0].checked=true;
        else if(x.value==='1')group.forEach(y=>y.checked=false);
      };
      $('#member-reset',b).onclick=()=>boxes.forEach(y=>y.checked=y.dataset.pagekey==='fund');
      onSubmit(b,()=>{
        const rules={},lines=[];
        for(const k of Object.keys(memberPages)){
          const selected=boxes.filter(y=>y.dataset.pagekey===k&&y.checked);
          rules[k]=selected.reduce((v,y)=>v|Number(y.value),0);
          if(rules[k])lines.push(memberPages[k][0]+'　'+selected.map(y=>memberOps[Math.log2(Number(y.value))]).join('、'));
        }
        if((rules.interest&14)&~rules.loan)return toast('利息連動放貸，請勾選對應放貸權限',true);
        if(S.offline||S.loading)return toast('請先同步',true);
        if(confirm('確認儲存弟弟的權限？未列出的頁面不開放。\n'+(lines.join('\n')||'全部關閉')))return write('saveMember',[{rev:c.rev,rules}],'權限已更新');
      });
    });
  }
  function memberTabs(data){
    const rules=data.member?.rules||{fund:15};
    return Object.keys(memberPages).filter(k=>rules[k]&1).map(k=>[k,k,{fund:'用款',share:'分潤',payments:'撥款',dashboard:'總覽'}[k]||TABS.find(t=>t[0]===k)[2]]);
  }
  function memberPage(v){
    const d=S.data,k=S.tab,bits=d.member?.rules[k]??(k==='fund'?15:0);
    if(!(bits&1)){v.innerHTML='<div class="card">尚未開放頁面，請聯絡管理者。</div>';return;}
    if(k==='fund'){
      viewFunds(v);
      if(!(bits&2))$('#request',v)?.remove();
      if(!(bits&4))$$('[data-f=edit]',v).forEach(x=>x.remove());
      if(!(bits&8))$$('[data-f=cancel]',v).forEach(x=>x.remove());
      return;
    }
    if(k==='report')return viewReport(v);
    const head='<h3>'+memberPages[k][0]+'</h3>';
    const cards=items=>head+'<div class="stat-grid">'+items.map(([title,value])=>stat(title,money(value))).join('')+'</div>';
    if(k==='dashboard'){
      const a=d.overview;
      v.innerHTML=cards([['放貸帳面餘額',a.loan],['證券帳面現金',a.cash],['持股淨市值',a.net],['累計營運資金',a.ops]])+'<p class="hint">帳面金額含限投資及待交割款，實際可撥款請向管理者確認。</p>';return;
    }
    if(k==='share'){
      const a=d.share;
      v.innerHTML=cards([['可分潤淨利',a.netProfit],['管理者 '+a.myShare+'%',a.myAmount],['勤洋 '+a.partnerShare+'%',a.partnerAmount]]);return;
    }
    const rows=(d[k==='interest'?'interests':k==='loan'?'loans':k==='account'?'accounts':k==='stock'?'stocks':'payments']||[]).slice().reverse();
    const stock=k==='stock',canEdit=bits&4,canDelete=bits&8,canAdd=bits&2;
    const auth=r=>!r.srcType&&!r.linkType&&!r.pairId&&!String(r.id).startsWith('fp_')&&(!stock||['股票','資金'].includes(r.kind));
    const buttons=stock?[[canAdd,'buy','登記買進'],[canAdd,'cash','資金異動'],[canEdit,'sell','登記賣出']]:[[canAdd,'new','新增紀錄']];
    v.innerHTML=head+(stock?'<div class="chips">'+brokers().map(b=>'<button class="chip '+(b.id===S.broker?'active':'')+'" data-b="'+esc(b.id)+'">'+esc(b.name)+'</button>').join('')+'</div>':'')+
      '<div class="chips">'+buttons.filter(x=>x[0]&&(!stock||S.broker)).map(x=>'<button class="chip" data-create="'+x[1]+'">'+x[2]+'</button>').join('')+'</div>'+
      (rows.map((r,i)=>{
        if(stock&&r.broker!==S.broker)return '';
        return '<article class="card" style="overflow-wrap:anywhere"><div class="kv"><b>'+esc(r.name||r.purpose||memberPages[k][0])+'</b><b>'+money(stock?r.buyAmount:r.amount)+'</b></div>'+
          '<div>'+esc(r.date||r.day||r.buyDate)+' '+esc(stock?[r.code,r.method,r.status].join(' '):CAT[r.category]||'')+'</div>'+
          (stock&&r.kind==='股票'?'<p>'+esc(qtyText(r))+' · 買價 '+esc(r.buyPrice||'—')+(r.sellDate?' · '+esc(r.sellDate)+' 賣出 '+money(r.sellAmount)+' · 損益 '+money(r.pnl):holdingExtra(r))+'</p>':'')+
          '<p class="hint">'+esc(r.note||'')+'</p>'+
          (auth(r)&&canEdit?'<button class="chip" data-editrow="'+i+'">修改</button> ':'')+
          (auth(r)&&canDelete?'<button class="btn btn-sm btn-danger" data-drop="'+i+'">刪除</button>':'')+'</article>';
      }).join('')||'<p>目前沒有紀錄</p>');
    const form={loan:loanForm,interest:interestForm,account:accountForm,stock:stockDetail}[k];
    $$('[data-b]',v).forEach(x=>x.onclick=()=>{S.broker=x.dataset.b;renderView();});
    $$('[data-create]',v).forEach(x=>x.onclick=()=>({new:form,buy:buyForm,cash:cashForm,sell:sellForm})[x.dataset.create]());
    $$('[data-editrow]',v).forEach(x=>x.onclick=()=>{form(rows[x.dataset.editrow]);$('#del')?.remove();});
    $$('[data-drop]',v).forEach(x=>x.onclick=()=>{
      const r=rows[x.dataset.drop];
      confirmDelete('確定刪除 '+(r.date||r.buyDate)+' '+(r.name||memberPages[k][0])+' '+money(stock?r.buyAmount:r.amount)+'？'+(k==='interest'?'將同步刪除放貸扣款。':''),'delete'+k[0].toUpperCase()+k.slice(1),[r.id]);
    });
  }

  function openSettings() {
    if (!S.data) { renderSetupSheet(); return; }
    var s = settings();
    var issues = Calc.healthCheck(S.data);
    var errs = issues.filter(function (i) { return i.level === 'error'; }).length;
    openSheet('設定', '<div class="menu-list">' +
      '<button type="button" class="btn" data-s="member">使用者權限管理 · 弟弟</button>'+
      '<button type="button" class="btn" data-s="fund">📅 用款提醒與申請者權限</button>' +
      '<button type="button" class="btn" data-s="alerts">🔔 提醒通知<span class="d">' + (s.alertsEnabled ? '開啟' : '關閉') + '・門檻 ' + threshold() + '%</span></button>' +
      '<button type="button" class="btn" data-s="loan">🏦 放款條件<span class="d">' + (n(s.loanRate) ? s.loanRate + '%・每月 ' + s.loanPayDay + ' 號' : '尚未設定') + '</span></button>' +
      '<button type="button" class="btn" data-s="brokers">📈 證券帳戶<span class="d">' + brokers().length + ' 個</span></button>' +
      '<button type="button" class="btn" data-s="trash">🗑 回收桶<span class="d">' + S.data.trash.length + ' 組</span></button>' +
      '<button class="btn" data-s="weekly">每週備份<span class="d">'+(S.data.backup?.enabled?'開啟':'關閉')+'</span></button>'+
      '<button type="button" class="btn" data-s="health">🩺 資料健康檢查<span class="d">' + (errs ? errs + ' 個問題' : issues.length ? issues.length + ' 個提醒' : '正常') + '</span></button>' +
      '<button type="button" class="btn" data-s="conn">🔑 連線設定<span class="d">API 網址與金鑰</span></button></div>' +
      '<div class="hint" style="text-align:center;margin-top:6px">伺服器時間 ' + esc(S.data.serverTime || '') + '</div>', function (b) {
      $$('[data-s]', b).forEach(function (btn) {
        btn.addEventListener('click', function () {
          ({ member:accessForm, weekly:backupMenu, fund:fundSettings, alerts: alertsForm, loan: loanTermsForm, brokers: brokerManage, trash: trashView, health: healthView, conn: renderSetupSheet })[btn.getAttribute('data-s')]();
        });
      });
    });
  }

  function alertsForm() {
    var s = settings();
    openSheet('提醒通知', '<form>' +
      Sel('Email 提醒', 'alertsEnabled', [['1', '開啟'], ['', '關閉']], s.alertsEnabled ? '1' : '') +
      F('寄到哪個 Email', 'alertEmail', 'email', s.alertEmail, 'placeholder="' + esc(S.data.alertEmailDefault || '') + '"', '留空就寄到部署 Apps Script 的 Google 帳號') +
      F('融資維持率門檻（%）', 'maintThreshold', 'number', threshold(), 'min="100" max="300" step="1"', '平日盤中每 30 分鐘檢查一次，低於門檻寄信（同一帳戶一天最多一封）') +
      F('繳息日前幾天提醒', 'interestRemindDays', 'number', s.interestRemindDays, 'min="0" max="15" step="1"') +
      '<button class="btn btn-primary btn-block" type="submit">儲存</button>' +
      '<button type="button" class="btn btn-secondary btn-block" id="test" style="margin-top:8px">寄一封測試信</button></form>', function (b) {
      onSubmit(b, function (o) { o.alertsEnabled = !!o.alertsEnabled; return write('saveSettings', [o], '已儲存'); });
      $('#test', b).addEventListener('click', function () {
        write('testEmail', [], '').then(function (to) { toast('已寄出測試信到 ' + to); });
      });
    });
  }

  function trashView() {
    var t = S.data.trash;
    openSheet('回收桶', (t.length ? '<div class="hint" style="margin-bottom:10px">刪除的紀錄會保留 30 天，連動的紀錄會一起復原。</div>' + t.map(function (g) {
      return '<div class="list-item" style="cursor:default"><div class="row"><div class="main">' + esc(g.summary) + '</div></div>' +
        '<div class="sub">' + esc(g.deletedAt) + ' 刪除 · ' + g.count + ' 筆</div>' +
        '<div class="btn-row"><button type="button" class="btn btn-secondary btn-sm" data-restore="' + esc(g.id) + '">復原</button>' +
        '<button type="button" class="btn btn-outline btn-sm" data-purge="' + esc(g.id) + '">永久刪除</button></div></div>';
    }).join('') + '<button type="button" class="btn btn-danger btn-block" id="purge-all">清空回收桶</button>' : '<div class="empty-hint">回收桶是空的</div>'), function (b) {
      $$('[data-restore]', b).forEach(function (btn) {
        btn.addEventListener('click', function () { write('restoreTrash', [btn.getAttribute('data-restore')], '已復原').then(trashView); });
      });
      $$('[data-purge]', b).forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (window.confirm('永久刪除後無法復原，確定？')) write('purgeTrash', [btn.getAttribute('data-purge')], '已永久刪除').then(trashView);
        });
      });
      var all = $('#purge-all', b);
      if (all) all.addEventListener('click', function () {
        if (window.confirm('清空回收桶後全部無法復原，確定？')) write('purgeTrash', [''], '已清空').then(trashView);
      });
    });
  }

  function healthView() {
    var issues = Calc.healthCheck(S.data);
    openSheet('資料健康檢查', '<div class="hint" style="margin-bottom:10px">檢查各分頁之間的連動有沒有對不起來（通常是直接在 Google Sheet 上手動改動或刪除造成的）。只檢查，不會修改資料。</div>' +
      (issues.length ? issues.map(function (i) {
        return '<div class="' + (i.level === 'error' ? 'danger-box' : 'warn-box') + '"><b>' + esc(i.sheet) + '</b> · ' + esc(i.id) + '<br>' + esc(i.detail) + '</div>';
      }).join('') : '<div class="card" style="text-align:center">✅ 沒有發現問題</div>'));
  }

  function renderSetupSheet() {
    openSheet('連線設定', '<form>' + F('API 網址', 'url', 'url', S.cfg.url, 'required') +
      F('存取金鑰', 'token', 'password', '', 'autocomplete="off" placeholder="不改就留空"') +
      '<button class="btn btn-primary btn-block" type="submit">儲存並重新連線</button>' +
      '<button type="button" class="btn btn-danger btn-block" id="logout" style="margin-top:8px">清除這台裝置上的設定與資料</button></form>', function (b) {
      onSubmit(b, function (o) {
        if(o.url!==S.cfg.url&&!o.token)return toast('變更網址時請重新輸入金鑰',true);
        localStorage.removeItem(LS.cache);
        S.data=null;S.tab='dashboard';S.stockList=null;
        S.cfg.url = o.url;
        if (o.token) S.cfg.token = o.token;
        localStorage.setItem(LS.url, S.cfg.url);
        localStorage.setItem(LS.token, S.cfg.token);
        closeSheet();
        render();return refresh(true);
      });
      $('#logout', b).addEventListener('click', function () {
        if (!window.confirm('會清除這台裝置上的 API 網址、金鑰與快取資料（Google Sheet 上的資料不受影響），確定？')) return;
        [LS.url, LS.token, LS.cache, LS.stocks, 'qy_tab','qy_seen_owner','qy_seen_guest'].forEach(function (k) { localStorage.removeItem(k); });
        location.reload();
      });
    });
  }

  // ========================= 啟動 =========================
  function boot() {
    try {
      var c = JSON.parse(localStorage.getItem(LS.cache) || 'null');
      if (c && c.data && S.cfg.token && !S.cfg.token.startsWith('qyreq_')) { setData(c.data); S.syncedAt = new Date(c.at); }
    } catch (e) { /* 快取壞掉就重抓 */ }
    render();
    if (S.cfg.url && S.cfg.token) refresh(!S.data);
    // 從背景回到前景時，超過 5 分鐘就自動重新同步
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && S.cfg.token && (!S.syncedAt || Date.now() - S.syncedAt > 5 * 60 * 1000)) refresh(false);
    });
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost') && !window.__mockApi) {
      const sw=navigator.serviceWorker;
      if(sw.controller)sw.addEventListener('controllerchange',()=>{
        const banner=document.createElement('button');banner.className='upgrade-tip';
        banner.textContent='新版本已備妥 · 點此重新載入';
        banner.onclick=()=>{if(!$('#sheet')||confirm('重新載入會捨棄尚未儲存的內容，繼續？'))location.reload();};
        document.body.appendChild(banner);
      },{once:true});
      navigator.serviceWorker.register('sw.js').catch(function () { /* 不支援就算了 */ });
    }
  }
  boot();
})();
