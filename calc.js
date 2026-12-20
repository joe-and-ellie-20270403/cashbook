/* 此檔由 build.py 從 backend/Calc.gs 複製產生，請改 Calc.gs 不要改這裡 */
/**
 * Calc.gs — 共用計算模組
 * 這個檔案同時給後端 Apps Script 與手機 App 使用（build.py 會複製一份成 app/calc.js），
 * 請只寫「純計算」，不要用到 SpreadsheetApp 或瀏覽器的東西。
 *
 * 計算規則沿用舊版系統，沒有改變：
 *  - 可再投資餘額 = 轉入資金 - 買進成本 + 賣出收回 - 轉出資金（融資還款一進一出不計）
 *  - 可轉出餘額 = 已出場賣出金額 - 已轉出資金，且不超過可再投資餘額
 *  - 轉入資金分批進度：FIFO，買股票與融資還款的轉出那筆會消耗額度
 *  - 分潤：已實現損益 - 利息 - 借款相關費用，再依比例分配
 */
var Calc = (function () {
  var CATEGORY_LABELS = { ops: '勤洋營運資金', loanfee: '借款相關費用', other: '其他' };

  function num(v) {
    if (v === '' || v === null || v === undefined) return 0;
    var n = Number(v);
    return isNaN(n) ? 0 : n;
  }

  function sharesOf(r) {
    return r.unit === '張' ? num(r.qty) * 1000 : num(r.qty);
  }

  function sum(rows, fn) {
    return rows.reduce(function (s, r) { return s + num(fn(r)); }, 0);
  }

  function byBroker(stocks, brokerId) {
    return stocks.filter(function (r) { return r.broker === brokerId; });
  }

  /** 單一證券帳戶的餘額與損益統計 */
  function brokerSummary(rows) {
    var openCost = 0, realizedPnl = 0, availableCash = 0, openCount = 0, closedCount = 0;
    var realizedSellTotal = 0, cashOut = 0;
    rows.forEach(function (r) {
      if (r.kind === '融資還款') return; // 一進一出互相抵銷，不計入餘額
      var buy = num(r.buyAmount);
      var sell = num(r.sellAmount);
      availableCash += buy + sell;
      if (r.status === '持有中') {
        openCost += -buy + num(r.marginPaid); // 目前真正投入的總額（正數）
        openCount++;
      } else if (r.status === '已出場') {
        realizedPnl += num(r.pnl);
        closedCount++;
        realizedSellTotal += sell;
      } else if (r.status === '資金') {
        if (buy < 0 || r.method==='撥款沖銷') cashOut += -buy;
      }
    });
    return {
      openCost: openCost,
      realizedPnl: realizedPnl,
      availableCash: availableCash,
      transferableCash: Math.max(0, Math.min(availableCash, realizedSellTotal - cashOut)),
      openCount: openCount,
      closedCount: closedCount
    };
  }

  /** 轉入資金分批使用進度（FIFO） */
  function batchProgress(rows) {
    var inflows = [];
    var totalOut = 0;
    rows.forEach(function (r) {
      var buy = num(r.buyAmount);
      if (r.kind === '融資還款') {
        if (buy < 0) totalOut += -buy; // 轉出那筆算消耗，轉入那筆只是過水
        return;
      }
      if (r.status === '資金') {
        if (buy > 0 && r.method!=='撥款沖銷') inflows.push({ id: r.id, date: r.buyDate, amount: buy });
      } else if ((r.status === '持有中' || r.status === '已出場') && buy < 0) {
        totalOut += -buy;
      }
    });
    inflows.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    var need = totalOut;
    var batches = inflows.map(function (b) {
      var take = Math.min(b.amount, Math.max(0, need));
      need -= take;
      var remaining = b.amount - take;
      return {
        id: b.id, date: b.date, amount: b.amount, remaining: remaining,
        usedPercent: b.amount > 0 ? Math.min(100, Math.round(take / b.amount * 100)) : 100,
        done: remaining <= 0.0001
      };
    });
    var active = batches.filter(function (b) { return b.remaining > 0.0001; })[0] || null;
    return {
      batches: batches,
      totalIn: sum(batches, function (b) { return b.amount; }),
      totalRemaining: sum(batches, function (b) { return Math.max(0, b.remaining); }),
      overDeployed: Math.max(0, need),
      activeBatchId: active ? active.id : null
    };
  }

  /** 持股估值（需要股價）。price 為 null 時回傳 null */
  function valuation(r, price, threshold) {
    if (!price || price <= 0) return null;
    var shares = sharesOf(r);
    var mv = price * shares;
    var cost = -num(r.buyAmount) + num(r.marginPaid);
    var loan = r.method === '融資' ? num(r.marginAmount) : 0;
    var topup = r.method === '融資' ? num(r.marginTopup) : 0;
    var out = {
      price: price, shares: shares, marketValue: mv, cost: cost, loan: loan,
      unrealized: mv - loan - cost,
      unrealizedPct: cost > 0 ? (mv - loan - cost) / cost * 100 : null,
      maintenance: null, needed: 0
    };
    if (loan > 0) {
      var collateral = mv + topup;
      out.maintenance = collateral / loan * 100;
      out.needed = Math.max(0, loan * (threshold || 130) / 100 - collateral);
    }
    return out;
  }

  /** 總覽 */
  function dashboard(data) {
    var byCat = { ops: 0, loanfee: 0, other: 0 };
    data.accounts.forEach(function (r) {
      var c = CATEGORY_LABELS[r.category] ? r.category : 'other';
      byCat[c] += num(r.amount);
    });
    var brokers = data.brokers.map(function (b) {
      var rows = byBroker(data.stocks, b.id);
      var s = brokerSummary(rows);
      s.id = b.id; s.name = b.name;
      var mv = 0, unreal = 0, priced = 0, unpriced = 0;
      rows.forEach(function (r) {
        if (r.status !== '持有中' || r.kind !== '股票') return;
        var p = data.prices && r.code && data.prices[r.code] ? data.prices[r.code].price : null;
        var v = valuation(r, p);
        if (v) { mv += v.marketValue - v.loan; unreal += v.unrealized; priced++; } else { unpriced++; }
      });
      s.netMarketValue = mv; s.unrealized = unreal; s.pricedCount = priced; s.unpricedCount = unpriced;
      return s;
    });
    return {
      loanBalance: sum(data.loans, function (r) { return r.amount; }),
      totalExpense: byCat.loanfee + byCat.other,
      totalInterest: sum(data.interests, function (r) { return r.amount; }),
      accountByCategory: byCat,
      brokers: brokers,
      totalOpenCost: sum(brokers, function (b) { return b.openCost; }),
      totalRealizedPnl: sum(brokers, function (b) { return b.realizedPnl; }),
      totalUnrealized: sum(brokers, function (b) { return b.unrealized; }),
      totalNetMarketValue: sum(brokers, function (b) { return b.netMarketValue; }),
      totalCash: sum(brokers, function (b) { return b.availableCash; }),
      // 交易成本只算股票買賣；資金異動的「手續費」是匯款手續費，只影響放貸帳戶
      totalFee: sum(data.stocks, function (r) { return r.kind === '股票' ? r.fee : 0; }),
      totalTax: sum(data.stocks, function (r) { return r.kind === '股票' ? r.tax : 0; })
    };
  }

  /** 分潤試算：利息、借款相關費用先還，剩下再分 */
  function profitShare(data, myShare) {
    var realized = sum(data.brokers, function (b) { return brokerSummary(byBroker(data.stocks, b.id)).realizedPnl; });
    var interest = sum(data.interests, function (r) { return r.amount; });
    var loanFee = sum(data.accounts.filter(function (r) { return r.category === 'loanfee'; }), function (r) { return r.amount; });
    var net = realized - interest - loanFee;
    var mine = num(myShare);
    return {
      totalRealizedPnl: realized, totalInterest: interest, totalLoanFee: loanFee, netProfit: net,
      myShare: mine, partnerShare: 100 - mine,
      myAmount: net * mine / 100, partnerAmount: net * (100 - mine) / 100
    };
  }

  /** 合併賣出：依股數比例分攤，最後一筆用減的，確保加總等於輸入金額 */
  function allocate(sharesList, total) {
    var totalShares = sharesList.reduce(function (s, x) { return s + x; }, 0);
    var allocated = 0;
    return sharesList.map(function (s, i) {
      var v = i === sharesList.length - 1 ? total - allocated : Math.round(total * s / totalShares);
      allocated += v;
      return v;
    });
  }

  /** 已出場損益 = 買進金額(負) - 累計已追加投入成本 + 賣出金額 */
  function pnlOf(buyAmount, marginPaid, sellAmount) {
    return num(buyAmount) - num(marginPaid) + num(sellAmount);
  }

  /** 資料健康檢查（純檢查，不修改） */
  function healthCheck(data) {
    var issues = [];
    function add(sheet, id, detail, level) { issues.push({ sheet: sheet, id: id, detail: detail, level: level || 'error' }); }
    function idSet(rows) { var s = {}; rows.forEach(function (r) { s[r.id] = r; }); return s; }
    var sets = {
      account: idSet(data.accounts), loan: idSet(data.loans), interest: idSet(data.interests),
      stock: idSet(data.stocks), broker: idSet(data.brokers)
    };
    [['帳目', data.accounts], ['放貸', data.loans], ['利息', data.interests], ['證券', data.stocks]].forEach(function (p) {
      var seen = {};
      p[1].forEach(function (r) {
        if (seen[r.id]) add(p[0], r.id, 'ID 重複');
        seen[r.id] = true;
      });
    });
    data.interests.forEach(function (r) {
      if (r.loanId && !sets.loan[r.loanId]) add('利息', r.id, '連動的放貸紀錄 (' + r.loanId + ') 不存在');
    });
    data.loans.forEach(function (r) {
      if (r.srcType === 'interest') {
        var it = sets.interest[r.srcId];
        if (!it) add('放貸', r.id, '連動的利息紀錄 (' + r.srcId + ') 不存在');
        else if (it.loanId !== r.id) add('放貸', r.id, '與利息紀錄 (' + r.srcId + ') 的連動不一致');
      }
      if (r.srcType === 'stock' && !sets.stock[r.srcId]) add('放貸', r.id, '連動的證券資金紀錄 (' + r.srcId + ') 不存在');
    });
    data.accounts.forEach(function (r) {
      if (r.srcType === 'stock' && !sets.stock[r.srcId]) add('帳目', r.id, '連動的證券資金紀錄 (' + r.srcId + ') 不存在');
    });
    data.stocks.forEach(function (r) {
      if (!sets.broker[r.broker]) add('證券', r.id, '所屬證券帳戶 (' + r.broker + ') 不存在');
      if ((r.linkType === 'account' || r.linkType === 'loan') && !sets[r.linkType][r.linkId]) {
        add('證券', r.id, '同步到' + (r.linkType === 'account' ? '帳目' : '放貸') + '的紀錄 (' + r.linkId + ') 不存在');
      }
      if (r.linkType === 'holding' && !sets.stock[r.linkId]) add('證券', r.id, '連結的持股 (' + r.linkId + ') 不存在');
      if (r.kind === '融資還款' && r.pairId) {
        var partner = data.stocks.filter(function (x) { return x.pairId === r.pairId && x.id !== r.id; });
        if (!partner.length) add('證券', r.id, '融資還款缺少配對的另一筆');
      }
      if (r.kind === '股票' && r.status === '持有中' && !r.code) {
        add('證券', r.id, '「' + r.name + '」沒有股票代號，無法自動抓股價', 'warn');
      }
    });
    return issues;
  }

  function monthKey(d) { return (d || '').substring(0, 7); }

  /** 月報表資料 */
  function monthly(data) {
    var m = {};
    function get(k) {
      if (!m[k]) m[k] = { month: k, realizedPnl: 0, interest: 0, loanFee: 0, expense: 0, buy: 0, sell: 0, cashIn: 0, cashOut: 0, fee: 0, tax: 0 };
      return m[k];
    }
    data.stocks.forEach(function (r) {
      if (r.kind === '融資還款') return;
      if (r.status === '已出場' && r.sellDate) {
        var x = get(monthKey(r.sellDate));
        x.realizedPnl += num(r.pnl);
        x.sell += num(r.sellAmount);
      }
      if (r.kind === '股票' && r.buyDate) get(monthKey(r.buyDate)).buy += -num(r.buyAmount);
      if (r.kind === '資金' && r.buyDate) {
        var a = num(r.buyAmount);
        if (a > 0 && r.method!=='撥款沖銷') get(monthKey(r.buyDate)).cashIn += a; else get(monthKey(r.buyDate)).cashOut += -a;
      }
      if (r.kind === '股票' && r.buyDate && (num(r.fee) || num(r.tax))) {
        var y = get(monthKey(r.sellDate || r.buyDate));
        y.fee += num(r.fee); y.tax += num(r.tax);
      }
    });
    data.interests.forEach(function (r) { if (r.date) get(monthKey(r.date)).interest += num(r.amount); });
    data.accounts.forEach(function (r) {
      if (!r.date) return;
      if (r.category === 'loanfee') get(monthKey(r.date)).loanFee += num(r.amount);
      if (r.category !== 'ops') get(monthKey(r.date)).expense += num(r.amount);
    });
    var months = Object.keys(m).filter(function (k) { return k; }).sort();
    var cum = 0;
    return months.map(function (k) {
      var x = m[k];
      x.net = x.realizedPnl - x.interest - x.loanFee;
      cum += x.net;
      x.cumulativeNet = cum;
      return x;
    });
  }

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function parseYmd(s) { var p = String(s).split('-'); return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2])); }
  function payDateIn(year, month, day) {
    var last = new Date(year, month + 1, 0).getDate();
    return new Date(year, month, Math.min(day, last));
  }
  function daysBetween(a, b) { return Math.round((b - a) / 86400000); }

  function addDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
  /** 繳款日遇週六、週日順延到下週一（國定假日無法自動判斷） */
  function nextBizDay(d) {
    while (d.getDay() === 0 || d.getDay() === 6) d = addDays(d, 1);
    return d;
  }

  /**
   * 放貸利息試算
   * settings: loanPrincipal（放款額度/本金）, loanRate（年利率 %）, loanPayDay（每月幾號繳息）, loanMethod
   *  - drawn  ：依「動用餘額」按日計息（領多少計多少）。
   *             每天的動用餘額 = 放款額度 − 當天結束時放貸帳戶的餘額（利息從放貸帳戶扣，所以也算動用）。
   *             計息期間 = 上一個「表定」繳息日 ～ 這一期「實際」繳息日（遇週末順延，順延的天數也計息）。
   *             這個算法是用 2026/9～11 三期的實際利息反推出來的，三期都對得上（誤差 1 元內）。
   *  - daily  ：固定本金按日計息 = 本金 × 年利率 × 天數 ÷ 365
   *  - monthly：固定本金按月計息 = 本金 × 年利率 ÷ 12
   */
  function interestPlan(data, settings, todayStr) {
    var principal = num(settings.loanPrincipal);
    var rate = num(settings.loanRate);
    var day = num(settings.loanPayDay);
    var method = settings.loanMethod || 'drawn';
    var today = parseYmd(todayStr);
    var sorted = data.interests.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    var loans = (data.loans || []).slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    var out = { method: method, configured: principal > 0 && day >= 1, lastRecord: sorted[sorted.length - 1] || null, history: [] };
    if (!out.configured) return out;

    function drawnOn(d) {
      var key = ymd(d), bal = 0, any = false;
      loans.forEach(function (r) { if (r.date <= key) { bal += num(r.amount); any = true; } });
      return any ? Math.max(0, principal - bal) : 0;
    }
    // 計息期間 [表定上期繳息日, 本期實際繳息日) 的「本金 × 天數」加總
    function principalDays(from, to) {
      var s = 0;
      for (var d = from; d < to; d = addDays(d, 1)) s += method === 'drawn' ? drawnOn(d) : principal;
      return s;
    }
    function estimateFor(nominal) {
      var actual = nextBizDay(nominal);
      var start = payDateIn(nominal.getFullYear(), nominal.getMonth() - 1, day);
      var pd = principalDays(start, actual);
      var est = method === 'monthly' ? principal * rate / 100 / 12 : pd * rate / 100 / 365;
      return { start: start, actual: actual, days: daysBetween(start, actual), principalDays: pd, estimate: Math.round(est) };
    }

    // 每一筆過去的利息：反推實際年利率，並和目前設定的利率比較
    sorted.forEach(function (r) {
      var a = parseYmd(r.date);
      var nominal = payDateIn(a.getFullYear(), a.getMonth(), day);
      if (nominal > a) nominal = payDateIn(a.getFullYear(), a.getMonth() - 1, day);
      var start = payDateIn(nominal.getFullYear(), nominal.getMonth() - 1, day);
      var pd = principalDays(start, addDays(a, 0));
      out.history.push({
        date: r.date, amount: num(r.amount), periodStart: ymd(start), days: daysBetween(start, a),
        impliedRate: pd > 0 ? num(r.amount) * 365 / pd * 100 : null,
        estimate: rate > 0 ? Math.round(pd * rate / 100 / 365) : null
      });
    });
    var rated = out.history.filter(function (h) { return h.impliedRate; });
    var last = rated[rated.length - 1];
    out.impliedRate = last ? last.impliedRate : null;
    out.drawnNow = method === 'drawn' ? drawnOn(today) : principal;
    if (!(rate > 0)) { out.configured = false; return out; }

    // 下一期：找第一個「實際繳息日」還沒過去的表定繳息日
    var nominal = payDateIn(today.getFullYear(), today.getMonth() - 1, day);
    while (nextBizDay(nominal) < today) nominal = payDateIn(nominal.getFullYear(), nominal.getMonth() + 1, day);
    var e = estimateFor(nominal);
    var prevActual = nextBizDay(payDateIn(nominal.getFullYear(), nominal.getMonth() - 1, day));
    out.nextPayDate = ymd(e.actual);
    out.periodStart = ymd(e.start);
    out.periodDays = e.days;
    out.daysUntil = daysBetween(today, e.actual);
    out.estimate = e.estimate;
    // 這一期是否已經記錄：上一期實際繳息日之後、到這一期實際繳息日（含）之間有利息紀錄
    out.paidThisPeriod = sorted.some(function (r) { return r.date > ymd(prevActual) && r.date <= ymd(e.actual); });
    return out;
  }

  return {
    CATEGORY_LABELS: CATEGORY_LABELS,
    num: num, sharesOf: sharesOf, brokerSummary: brokerSummary, batchProgress: batchProgress,
    valuation: valuation, dashboard: dashboard, profitShare: profitShare, allocate: allocate,
    pnlOf: pnlOf, healthCheck: healthCheck, monthly: monthly, interestPlan: interestPlan,
    ymd: ymd, byBroker: byBroker
  };
})();
