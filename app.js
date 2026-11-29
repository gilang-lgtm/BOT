const VPS_API_URL = window.location.protocol.startsWith("http")
  ? window.location.origin
  : "...............";

const LOCAL_CACHE_KEY = "ai_terminal_vps_state_v1";

const nowInit = new Date();
let calYear = nowInit.getFullYear();
let calMonth = nowInit.getMonth();

let state = {
  isAutoExec: true,
  isPaused: false,
  chartTf: "5",
  initialBalance: 10000,
  balance: 10000,
  currentSpreadPips: 1.8,
  riskConfig: {
    lotMode: "risk_percent",
    fixedLot: 0.10,
    riskPercent: 1.0,
    maxLot: 0.50,
    rrTarget: 1.5,
    slBufferAtr: 0.15,
    ddGuardEnabled: true,
    maxDailyLossR: 3.0,
    maxDailyLossPct: 3.0,
    maxConsecLoss: 3,
    maxOpenTrades: 2,
    profitLockEnabled: true,
    lockTriggerR: 0.6,
    lockSecureR: 0.3,
  },
  sessionConfig: {
    enabled: true,
    asia: false,
    london: true,
    newYork: true,
    customStartWib: "14:00",
    customEndWib: "23:30",
    spreadGuardEnabled: true,
    maxSpreadPips: 3.5,
  },
  newsConfig: {
    enabled: true,
    beforeMin: 30,
    afterMin: 30,
    events: [],
  },
  aiEvaluation: {
    score: 68,
    decision: "CAUTION",
    setupType: "REVERSAL SETUP",
    side: "BUY",
    price: 0,
    trend: "Valid",
    sweep: "Confirmed",
    reasons: [],
  },
  bars: [],
  openPositions: [],
  journal: [],
};

let chart, candleSeries, emaSeries, priceLines = [];
let pollIntervalId = null;
let formsHydratedOnce = false;

// ---------- 1. LOGIN & SESSION ----------
function checkAuth() {
  if (sessionStorage.getItem("ea_terminal_auth") === "true") {
    document.getElementById("loginOverlay").classList.add("hidden");
    document.getElementById("appShell").classList.remove("hidden");
    initApp();
  }
}

async function handleLogin(e) {
  e.preventDefault();
  const email = document.getElementById("emailInput").value.trim();
  const password = document.getElementById("passwordInput").value;
  const btn = document.getElementById("loginSubmitBtn");

  btn.disabled = true;
  btn.textContent = "Memverifikasi...";

  try {
    const res = await fetch(`${VPS_API_URL}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json();

    if (res.ok && data.ok) {
      sessionStorage.setItem("ea_terminal_auth", "true");
      document.getElementById("loginError").classList.add("hidden");
      document.getElementById("loginOverlay").classList.add("hidden");
      document.getElementById("appShell").classList.remove("hidden");
      initApp();
    } else {
      document.getElementById("loginError").classList.remove("hidden");
    }
  } catch {
    // Fallback jika server VPS belum menyala saat pengujian lokal
    if (email.toLowerCase() === "jessicantik@gmail.com" && password === "jessicantik") {
      sessionStorage.setItem("ea_terminal_auth", "true");
      document.getElementById("loginOverlay").classList.add("hidden");
      document.getElementById("appShell").classList.remove("hidden");
      initApp();
    } else {
      document.getElementById("loginError").classList.remove("hidden");
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Masuk ke Terminal";
  }
}

function logout() {
  if (pollIntervalId) clearInterval(pollIntervalId);
  sessionStorage.removeItem("ea_terminal_auth");
  location.reload();
}

// ---------- 2. HYDRATE FORM INPUT DARI VPS (AGAR TIDAK RESET SAAT REFRESH) ----------
function hydrateFormsFromState() {
  const r = state.riskConfig;
  const s = state.sessionConfig;
  const n = state.newsConfig;

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el && val !== undefined && val !== null) el.value = val;
  };
  const setChk = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(val);
  };

  setVal("initialBalanceInput", state.initialBalance);
  setVal("lotModeSelect", r.lotMode);
  setVal("fixedLotInput", r.fixedLot);
  setVal("riskPercentInput", r.riskPercent);
  setVal("maxLotInput", r.maxLot);
  setVal("rrTargetInput", r.rrTarget);
  setVal("slBufferInput", r.slBufferAtr);
  setChk("ddGuardEnabled", r.ddGuardEnabled);
  setVal("maxDailyLossR", r.maxDailyLossR);
  setVal("maxDailyLossPct", r.maxDailyLossPct);
  setVal("maxConsecLoss", r.maxConsecLoss);
  setVal("maxOpenTrades", r.maxOpenTrades);
  setChk("profitLockEnabled", r.profitLockEnabled);
  setVal("lockTriggerR", r.lockTriggerR);
  setVal("lockSecureR", r.lockSecureR);

  setChk("sessionFilterEnabled", s.enabled);
  setChk("sessAsia", s.asia);
  setChk("sessLondon", s.london);
  setChk("sessNewYork", s.newYork);
  setVal("customStartWib", s.customStartWib);
  setVal("customEndWib", s.customEndWib);
  setChk("spreadGuardEnabled", s.spreadGuardEnabled);
  setVal("maxSpreadPips", s.maxSpreadPips);
  setVal("currentSpreadInput", state.currentSpreadPips);

  setChk("newsFilterEnabled", n.enabled);
  setVal("newsBeforeMin", n.beforeMin);
  setVal("newsAfterMin", n.afterMin);

  toggleLotModeFields();
}

function saveLocalCache() {
  try {
    localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(state));
  } catch {
    // Abaikan jika storage penuh
  }
}

function loadLocalCache() {
  try {
    const raw = localStorage.getItem(LOCAL_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      state = { ...state, ...parsed };
    }
  } catch {
    // Abaikan jika corrupt
  }
}

// ---------- 3. LIVE POLLING KE SERVER VPS ----------
async function fetchLiveStateFromVps(forceHydrate = false) {
  const syncEl = document.getElementById("modVpsSync");
  try {
    const res = await fetch(`${VPS_API_URL}/api/state?tf=${encodeURIComponent(state.chartTf)}`);
    if (!res.ok) throw new Error("HTTP error");
    const data = await res.json();

    if (data.ok && data.state) {
      const srv = data.state;
      state.isAutoExec = srv.isAutoExec;
      state.isPaused = srv.isPaused;
      state.initialBalance = srv.initialBalance ?? state.initialBalance;
      state.balance = srv.balance ?? state.balance;
      state.currentSpreadPips = srv.currentSpreadPips ?? state.currentSpreadPips;
      state.riskConfig = { ...state.riskConfig, ...(srv.riskConfig || {}) };
      state.sessionConfig = { ...state.sessionConfig, ...(srv.sessionConfig || {}) };
      state.newsConfig = { ...state.newsConfig, ...(srv.newsConfig || {}) };
      state.aiEvaluation = { ...state.aiEvaluation, ...(srv.aiEvaluation || {}) };
      state.openPositions = Array.isArray(srv.openPositions) ? srv.openPositions : [];
      state.journal = Array.isArray(srv.journal) ? srv.journal : [];

      if (Array.isArray(data.bars) && data.bars.length) {
        state.bars = data.bars;
      }

      if (data.livePrice) {
        document.getElementById("livePriceBadge").textContent = `LIVE: ${Number(data.livePrice).toFixed(2)}`;
      }

      if (!formsHydratedOnce || forceHydrate) {
        hydrateFormsFromState();
        formsHydratedOnce = true;
      }

      saveLocalCache();
      renderAll();

      if (syncEl) {
        syncEl.textContent = "LIVE CONNECTED";
        syncEl.className = "text-green";
      }
    }
  } catch {
    if (syncEl) {
      syncEl.textContent = "OFFLINE (CACHE)";
      syncEl.className = "text-red";
    }
  }
}

// ---------- 4. NAVIGASI SIDEBAR ----------
function switchPage(pageName) {
  document.querySelectorAll(".page-view").forEach((el) => el.classList.add("hidden"));
  document.querySelectorAll(".nav-item").forEach((btn) => btn.classList.remove("active"));
  document.getElementById(`page-${pageName}`).classList.remove("hidden");
  document.querySelector(`.nav-item[data-page="${pageName}"]`).classList.add("active");

  if (pageName === "journal") {
    renderSingleMonthCalendar();
    renderJournalPage();
  }
}

// ---------- 5. PERHITUNGAN PROFIT ($), ROI MODAL (%) & WIN RATE ----------
function calcTradeProfitUsd(trade) {
  if (typeof trade.profitUsd === "number") return trade.profitUsd;
  const pipValuePerLot = 10;
  const netPips = Number(trade.r || 0) * Number(trade.slPips || 20);
  return netPips * Number(trade.lot || 0.1) * pipValuePerLot;
}

function getPortfolioPerformance(tradesList) {
  const closed = tradesList.filter((j) => Number(j.r) !== 0 && j.side !== "SKIP");
  const wins = closed.filter((j) => Number(j.r) > 0).length;
  const winRate = closed.length ? Math.round((wins / closed.length) * 100) : 0;
  const netR = closed.reduce((sum, j) => sum + Number(j.r || 0), 0);
  const netUsd = closed.reduce((sum, j) => sum + calcTradeProfitUsd(j), 0);
  const baseModal = state.initialBalance || state.balance || 10000;
  const roiPct = baseModal > 0 ? (netUsd / baseModal) * 100 : 0;

  return {
    totalTrades: closed.length,
    wins,
    winRate,
    netR,
    netUsd,
    roiPct,
  };
}

// ---------- 6. EVALUASI DAILY DRAWDOWN, SESI & SPREAD GUARD ----------
function getTodayIsoWib() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Jakarta" });
}

function getDailyMetrics() {
  const today = getTodayIsoWib();
  const todayTrades = state.journal.filter((j) => j.date === today && j.r !== 0 && j.side !== "SKIP");
  const dailyR = todayTrades.reduce((sum, t) => sum + Number(t.r), 0);
  const dailyUsd = todayTrades.reduce((sum, t) => sum + calcTradeProfitUsd(t), 0);
  const baseModal = state.initialBalance || state.balance || 10000;
  const dailyPct = baseModal > 0 ? (dailyUsd / baseModal) * 100 : 0;

  let consecLosses = 0;
  for (let i = todayTrades.length - 1; i >= 0; i--) {
    if (todayTrades[i].r < 0) consecLosses++;
    else break;
  }
  return { dailyR, dailyPct, consecLosses };
}

function checkSessionActiveWib() {
  const cfg = state.sessionConfig;
  if (!cfg.enabled) return { ok: true, label: "24H Open" };

  const wibStr = new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false });
  const [hh, mm] = wibStr.split(":").map(Number);
  const nowMin = hh * 60 + mm;

  const inAsia = cfg.asia && nowMin >= 6 * 60 && nowMin < 14 * 60;
  const inLondon = cfg.london && nowMin >= 14 * 60 && nowMin < 22 * 60;
  const inNy = cfg.newYork && (nowMin >= 19 * 60 || nowMin < 3 * 60);

  const [sh, sm] = cfg.customStartWib.split(":").map(Number);
  const [eh, em] = cfg.customEndWib.split(":").map(Number);
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  const inCustom = startMin <= endMin
    ? nowMin >= startMin && nowMin <= endMin
    : nowMin >= startMin || nowMin <= endMin;

  if (inLondon && inNy) return { ok: true, label: "London/NY" };
  if (inLondon) return { ok: true, label: "London" };
  if (inNy) return { ok: true, label: "New York" };
  if (inAsia) return { ok: true, label: "Asia" };
  if (inCustom) return { ok: true, label: "Custom WIB" };

  return { ok: false, label: `Closed (${wibStr.slice(0, 5)} WIB)` };
}

function evaluateAllGuards() {
  const rCfg = state.riskConfig;
  const sCfg = state.sessionConfig;
  const { dailyR, dailyPct, consecLosses } = getDailyMetrics();

  if (rCfg.ddGuardEnabled) {
    if (dailyR <= -Math.abs(rCfg.maxDailyLossR)) {
      return { blocked: true, reason: `Daily Loss Limit tercapai (${dailyR.toFixed(1)}R <= -${rCfg.maxDailyLossR}R)` };
    }
    if (dailyPct <= -Math.abs(rCfg.maxDailyLossPct)) {
      return { blocked: true, reason: `Daily Drawdown tercapai (${dailyPct.toFixed(1)}% <= -${rCfg.maxDailyLossPct}%)` };
    }
    if (consecLosses >= rCfg.maxConsecLoss) {
      return { blocked: true, reason: `Max SL Beruntun tercapai (${consecLosses}x SL berturut-turut)` };
    }
    if (state.openPositions.length >= rCfg.maxOpenTrades) {
      return { blocked: true, reason: `Max Posisi Aktif penuh (${state.openPositions.length}/${rCfg.maxOpenTrades})` };
    }
  }

  if (sCfg.spreadGuardEnabled && state.currentSpreadPips > sCfg.maxSpreadPips) {
    return { blocked: true, reason: `Spread Guard: Spread ${state.currentSpreadPips}p > batas ${sCfg.maxSpreadPips}p` };
  }

  const sess = checkSessionActiveWib();
  if (!sess.ok) {
    return { blocked: true, reason: `Session Filter: ${sess.label}` };
  }

  return { blocked: false, reason: "" };
}

async function resetCircuitBreaker() {
  state.riskConfig.maxDailyLossR += 2.0;
  state.riskConfig.maxConsecLoss += 2;
  await syncConfigToVps();
  hydrateFormsFromState();
  renderAll();
}

// ---------- 7. SIMPAN PENGATURAN KE VPS ----------
function calculateLotSize(slPips) {
  const cfg = state.riskConfig;
  if (cfg.lotMode === "fixed_lot") return Number(cfg.fixedLot).toFixed(2);
  const riskMoney = state.balance * (cfg.riskPercent / 100);
  let rawLot = slPips > 0 ? riskMoney / (slPips * 10) : cfg.fixedLot;
  rawLot = Math.min(rawLot, cfg.maxLot);
  return Math.max(0.01, rawLot).toFixed(2);
}

function toggleLotModeFields() {
  const mode = document.getElementById("lotModeSelect").value;
  document.getElementById("fixedLotGroup").classList.toggle("hidden", mode !== "fixed_lot");
  document.getElementById("riskPercentGroup").classList.toggle("hidden", mode !== "risk_percent");
}

async function saveRiskSettings() {
  const newInitialBalance = Number(document.getElementById("initialBalanceInput").value);
  state.riskConfig = {
    lotMode: document.getElementById("lotModeSelect").value,
    fixedLot: Number(document.getElementById("fixedLotInput").value),
    riskPercent: Number(document.getElementById("riskPercentInput").value),
    maxLot: Number(document.getElementById("maxLotInput").value),
    rrTarget: Number(document.getElementById("rrTargetInput").value),
    slBufferAtr: Number(document.getElementById("slBufferInput").value),
    ddGuardEnabled: document.getElementById("ddGuardEnabled").checked,
    maxDailyLossR: Number(document.getElementById("maxDailyLossR").value),
    maxDailyLossPct: Number(document.getElementById("maxDailyLossPct").value),
    maxConsecLoss: Number(document.getElementById("maxConsecLoss").value),
    maxOpenTrades: Number(document.getElementById("maxOpenTrades").value),
    profitLockEnabled: document.getElementById("profitLockEnabled").checked,
    lockTriggerR: Number(document.getElementById("lockTriggerR").value),
    lockSecureR: Number(document.getElementById("lockSecureR").value),
  };
  await syncConfigToVps({ initialBalance: newInitialBalance });
  alert("Pengaturan Modal, Risk, Daily DD Guard & ProfitLock berhasil disimpan permanen ke VPS.");
}

async function saveSessionAndSpreadSettings() {
  state.sessionConfig = {
    enabled: document.getElementById("sessionFilterEnabled").checked,
    asia: document.getElementById("sessAsia").checked,
    london: document.getElementById("sessLondon").checked,
    newYork: document.getElementById("sessNewYork").checked,
    customStartWib: document.getElementById("customStartWib").value,
    customEndWib: document.getElementById("customEndWib").value,
    spreadGuardEnabled: document.getElementById("spreadGuardEnabled").checked,
    maxSpreadPips: Number(document.getElementById("maxSpreadPips").value),
  };
  state.currentSpreadPips = Number(document.getElementById("currentSpreadInput").value);
  await syncConfigToVps({ currentSpreadPips: state.currentSpreadPips });
  alert("Pengaturan Filter Sesi & Spread Guard berhasil disimpan permanen ke VPS.");
}

async function saveNewsSettings() {
  state.newsConfig.enabled = document.getElementById("newsFilterEnabled").checked;
  state.newsConfig.beforeMin = Number(document.getElementById("newsBeforeMin").value);
  state.newsConfig.afterMin = Number(document.getElementById("newsAfterMin").value);
  await syncConfigToVps();
  alert("Pengaturan Filter News Kalender berhasil disimpan permanen ke VPS.");
}

function addDummyNews() {
  const title = prompt("Nama Berita Ekonomi (contoh: US Non-Farm Payrolls):");
  const time = prompt("Jam Rilis WIB (contoh: 19:30):", "20:30");
  if (!title || !time) return;
  state.newsConfig.events.push({ time, currency: "USD", title, impact: "HIGH" });
  renderNewsTable();
}

function removeNews(idx) {
  state.newsConfig.events.splice(idx, 1);
  renderNewsTable();
}

function renderNewsTable() {
  const tbody = document.getElementById("newsTableBody");
  if (!tbody) return;
  tbody.innerHTML = state.newsConfig.events
    .map(
      (ev, idx) => `
    <tr>
      <td class="text-white">${ev.time} WIB</td>
      <td class="text-gold">${ev.currency}</td>
      <td>${ev.title}</td>
      <td><button class="btn-link text-red" onclick="removeNews(${idx})">Hapus</button></td>
    </tr>`
    )
    .join("");
}

async function syncConfigToVps(extraPayload = {}) {
  saveLocalCache();
  try {
    const res = await fetch(`${VPS_API_URL}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        riskConfig: state.riskConfig,
        sessionConfig: state.sessionConfig,
        newsConfig: state.newsConfig,
        ...extraPayload,
      }),
    });
    const data = await res.json();
    if (data.ok && data.state) {
      state = { ...state, ...data.state };
      saveLocalCache();
      hydrateFormsFromState();
      renderAll();
    }
  } catch {
    renderAll();
  }
}

// ---------- 8. CHART LIVE TIMEFRAME ----------
function changeChartTf(tf, btnEl) {
  state.chartTf = tf;
  document.querySelectorAll(".tf-btn").forEach((b) => b.classList.remove("active"));
  btnEl.classList.add("active");
  fetchLiveStateFromVps();
}

function initChart() {
  const container = document.getElementById("chartContainer");
  chart = LightweightCharts.createChart(container, {
    layout: { background: { color: "#121620" }, textColor: "#94a3b8" },
    grid: { vertLines: { color: "#1a202e" }, horzLines: { color: "#1a202e" } },
    timeScale: { timeVisible: true, secondsVisible: false },
  });
  candleSeries = chart.addCandlestickSeries({
    upColor: "#10b981", downColor: "#f43f5e",
    borderUpColor: "#10b981", borderDownColor: "#f43f5e",
    wickUpColor: "#10b981", wickDownColor: "#f43f5e",
  });
  emaSeries = chart.addLineSeries({ color: "#38bdf8", lineWidth: 2 });
  window.addEventListener("resize", () => chart.applyOptions({ width: container.clientWidth }));
}

function renderChart() {
  if (!state.bars.length) return;
  candleSeries.setData(state.bars);
  const k = 2 / 21;
  let ema = state.bars[0].close;
  emaSeries.setData(
    state.bars.map((b, i) => {
      ema = i === 0 ? b.close : b.close * k + ema * (1 - k);
      return { time: b.time, value: Number(ema.toFixed(2)) };
    })
  );

  priceLines.forEach((l) => candleSeries.removePriceLine(l));
  priceLines = [];
  if (state.openPositions.length) {
    const p = state.openPositions[0];
    priceLines.push(
      candleSeries.createPriceLine({ price: p.tp, color: "#10b981", lineWidth: 2, title: `TP (${p.tp})` }),
      candleSeries.createPriceLine({ price: p.entry, color: "#eab308", lineWidth: 1, lineStyle: 2, title: `ENTRY (${p.entry})` }),
      candleSeries.createPriceLine({ price: p.slCurrent, color: "#f43f5e", lineWidth: 2, title: `SL / LOCK (${p.slCurrent})` })
    );
  }
}

// ---------- 9. KALENDER 1 BULAN & FILTER JURNAL ----------
function changeCalMonth(delta) {
  calMonth += delta;
  if (calMonth > 11) { calMonth = 0; calYear++; }
  else if (calMonth < 0) { calMonth = 11; calYear--; }
  renderSingleMonthCalendar();
}

function selectCalendarDate(isoDate) {
  document.getElementById("journalPeriodFilter").value = "day";
  document.getElementById("journalDateInput").value = isoDate;
  renderJournalPage();
}

function renderSingleMonthCalendar() {
  const monthNames = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];
  document.getElementById("calMonthTitle").textContent = `${monthNames[calMonth]} ${calYear}`;

  const dailyMap = {};
  const prefix = `${calYear}-${String(calMonth + 1).padStart(2, "0")}`;

  state.journal.forEach((j) => {
    if (j.side === "SKIP") return;
    if (!dailyMap[j.date]) dailyMap[j.date] = { r: 0, usd: 0, count: 0 };
    dailyMap[j.date].r += Number(j.r || 0);
    dailyMap[j.date].usd += calcTradeProfitUsd(j);
    dailyMap[j.date].count += 1;
  });

  const monthTrades = state.journal.filter((j) => j.date.startsWith(prefix));
  const monthPerf = getPortfolioPerformance(monthTrades);
  const mSignUsd = monthPerf.netUsd >= 0 ? "+" : "-";
  const mSignPct = monthPerf.roiPct >= 0 ? "+" : "";

  const subEl = document.getElementById("calMonthSummary");
  subEl.textContent = `Profit Bulan Ini: ${mSignPct}${monthPerf.roiPct.toFixed(2)}% (${mSignUsd}$${Math.abs(monthPerf.netUsd).toFixed(2)} / ${monthPerf.netR >= 0 ? "+" : ""}${monthPerf.netR.toFixed(2)}R)`;
  subEl.className = `cal-month-sub mono ${monthPerf.netUsd >= 0 ? "text-green" : "text-red"}`;

  const firstDay = new Date(calYear, calMonth, 1).getDay();
  const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();

  const cells = [];
  for (let i = 0; i < firstDay; i++) cells.push(`<div class="cal-block blank"></div>`);

  for (let day = 1; day <= daysInMonth; day++) {
    const mm = String(calMonth + 1).padStart(2, "0");
    const dd = String(day).padStart(2, "0");
    const iso = `${calYear}-${mm}-${dd}`;
    const data = dailyMap[iso];

    let colorClass = "lvl-empty";
    let centerText = "-";
    let dayPctText = "";

    if (data && data.r !== 0) {
      const val = data.r;
      const baseModal = state.initialBalance || state.balance || 10000;
      const dayPct = baseModal > 0 ? (data.usd / baseModal) * 100 : 0;
      centerText = `${val >= 0 ? "+" : ""}${val.toFixed(1)}R`;
      dayPctText = `${dayPct >= 0 ? "+" : ""}${dayPct.toFixed(1)}%`;

      if (val >= 1.8) colorClass = "lvl-win-high";
      else if (val >= 0.8) colorClass = "lvl-win-mid";
      else if (val > 0) colorClass = "lvl-win-low";
      else if (val <= -1.2) colorClass = "lvl-loss-high";
      else colorClass = "lvl-loss-low";
    }

    cells.push(`
      <div class="cal-block ${colorClass}" onclick="selectCalendarDate('${iso}')" title="Tanggal ${iso}${data ? ` (${dayPctText} dari modal)` : ''}">
        <span class="cal-date-corner">${day}</span>
        <span class="cal-main-val">${centerText}</span>
        ${dayPctText ? `<span style="font-size:0.6rem;opacity:0.85;">${dayPctText}</span>` : ""}
      </div>
    `);
  }
  document.getElementById("singleMonthCalendarGrid").innerHTML = cells.join("");
}

function renderJournalPage() {
  const mode = document.getElementById("journalPeriodFilter").value;
  const dateInput = document.getElementById("journalDateInput");
  const monthInput = document.getElementById("journalMonthInput");

  dateInput.classList.toggle("hidden", mode !== "day");
  monthInput.classList.toggle("hidden", mode !== "month");

  let filtered = [...state.journal];
  if (mode === "day" && dateInput.value) {
    filtered = filtered.filter((j) => j.date === dateInput.value);
  } else if (mode === "week") {
    const cutoffDate = new Date(Date.now() - 7 * 86400 * 1000).toLocaleDateString("sv-SE", { timeZone: "Asia/Jakarta" });
    filtered = filtered.filter((j) => j.date >= cutoffDate);
  } else if (mode === "month" && monthInput.value) {
    filtered = filtered.filter((j) => j.date.startsWith(monthInput.value));
  }

  const perf = getPortfolioPerformance(filtered);
  const signUsd = perf.netUsd >= 0 ? "+" : "-";
  const signPct = perf.roiPct >= 0 ? "+" : "";

  document.getElementById("filteredStatsBar").textContent =
    `Total: ${perf.totalTrades} Trade | Win Rate: ${perf.winRate}% | Profit Modal: ${signPct}${perf.roiPct.toFixed(2)}% (${signUsd}$${Math.abs(perf.netUsd).toFixed(2)}) | Net: ${perf.netR >= 0 ? "+" : ""}${perf.netR.toFixed(2)}R`;

  document.getElementById("filteredJournalBody").innerHTML = filtered.length
    ? filtered
        .map((j) => {
          if (j.side === "SKIP") {
            return `
              <tr>
                <td>${j.date} ${j.time}</td>
                <td class="text-gold"><strong>SKIP</strong></td>
                <td>-</td>
                <td>${Number(j.entry).toFixed(2)}</td>
                <td>-</td>
                <td>${j.score}/100</td>
                <td style="color:var(--text-muted);">Skipped</td>
              </tr>`;
          }
          const usd = calcTradeProfitUsd(j);
          const baseModal = state.initialBalance || state.balance || 10000;
          const pctModal = baseModal > 0 ? (usd / baseModal) * 100 : 0;
          const isWin = usd >= 0;
          return `
            <tr>
              <td>${j.date} ${j.time}</td>
              <td class="${j.side === "BUY" ? "text-green" : "text-red"}"><strong>${j.side}</strong></td>
              <td>${j.lot}</td>
              <td>${Number(j.entry).toFixed(2)}</td>
              <td>${j.slPips}p / ${j.tpPips}p</td>
              <td>${j.score}/100</td>
              <td class="${isWin ? "text-green" : "text-red"}">
                <strong>${isWin ? "+" : ""}${Number(j.r).toFixed(1)}R</strong>
                <span style="opacity:0.85;font-size:0.7rem;"> (${isWin ? "+" : "-"}$${Math.abs(usd).toFixed(2)} / ${pctModal >= 0 ? "+" : ""}${pctModal.toFixed(2)}%)</span>
              </td>
            </tr>`;
        })
        .join("")
    : `<tr><td colspan="7" style="text-align:center;color:#64748b;padding:14px;">Belum ada riwayat transaksi pada periode ini</td></tr>`;
}

// ---------- 10. EKSEKUSI MANUAL & CLOSE POSITION KE VPS ----------
async function manualTradeAction(action) {
  if (action !== "SKIP") {
    const guard = evaluateAllGuards();
    if (guard.blocked) {
      alert(`Order ${action} ditahan oleh sistem proteksi:\n${guard.reason}`);
      return;
    }
  }

  try {
    const res = await fetch(`${VPS_API_URL}/api/trade/manual`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    const data = await res.json();
    if (data.ok && data.state) {
      state = { ...state, ...data.state };
      saveLocalCache();
      renderAll();
    }
  } catch (err) {
    alert("Gagal mengirim order ke VPS: " + err.message);
  }
}

async function closePosition(id) {
  const msg = id === "ALL" ? "Tutup semua posisi aktif sekarang?" : `Tutup posisi ${id} pada harga market saat ini?`;
  if (!confirm(msg)) return;

  try {
    const res = await fetch(`${VPS_API_URL}/api/trade/close`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const data = await res.json();
    if (data.ok && data.state) {
      state = { ...state, ...data.state };
      saveLocalCache();
      renderAll();
    }
  } catch (err) {
    alert("Gagal menutup posisi di VPS: " + err.message);
  }
}

async function toggleAutoMode() {
  const nextAuto = !state.isAutoExec;
  try {
    const res = await fetch(`${VPS_API_URL}/api/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isAutoExec: nextAuto }),
    });
    const data = await res.json();
    if (data.ok && data.state) {
      state.isAutoExec = data.state.isAutoExec;
      saveLocalCache();
      renderAll();
    }
  } catch {
    state.isAutoExec = nextAuto;
    renderAll();
  }
}

async function togglePauseMode() {
  const nextPause = !state.isPaused;
  try {
    const res = await fetch(`${VPS_API_URL}/api/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isPaused: nextPause }),
    });
    const data = await res.json();
    if (data.ok && data.state) {
      state.isPaused = data.state.isPaused;
      saveLocalCache();
      renderAll();
    }
  } catch {
    state.isPaused = nextPause;
    renderAll();
  }
}

// ---------- 11. RENDER UI UTAMA ----------
function renderAll() {
  const rCfg = state.riskConfig;
  const sCfg = state.sessionConfig;
  const ai = state.aiEvaluation || {};
  const { dailyR, consecLosses } = getDailyMetrics();
  const guard = evaluateAllGuards();
  const sess = checkSessionActiveWib();
  const perf = getPortfolioPerformance(state.journal);

  const signUsd = perf.netUsd >= 0 ? "+" : "-";
  const signPct = perf.roiPct >= 0 ? "+" : "";

  // Tombol Top Bar Mode & Pause
  const btnAuto = document.getElementById("btnAuto");
  if (btnAuto) {
    btnAuto.textContent = `Mode: ${state.isAutoExec ? "AUTO" : "MANUAL"}`;
    btnAuto.className = `btn ${state.isAutoExec ? "btn-primary" : "btn-dark"}`;
  }
  const btnPause = document.getElementById("btnPause");
  if (btnPause) {
    btnPause.textContent = state.isPaused ? "Resume" : "Pause";
  }

  // Banner & Status Pill
  const banner = document.getElementById("guardAlertBanner");
  const statusPill = document.getElementById("botStatusPill");
  const statusText = document.getElementById("botStatusText");

  if (guard.blocked) {
    banner.classList.remove("hidden");
    document.getElementById("guardAlertText").textContent = `GUARD ACTIVE: ${guard.reason}`;
    statusPill.classList.add("blocked");
    statusText.textContent = "GUARD BLOCKED";
  } else {
    banner.classList.add("hidden");
    statusPill.classList.remove("blocked");
    statusText.textContent = state.isPaused ? "PAUSED" : state.isAutoExec ? "AUTO RUNNING" : "MANUAL MODE";
  }

  // Panel Tombol BUY / SELL / SKIP Manual
  const manualPanel = document.getElementById("manualActionPanel");
  if (manualPanel) {
    manualPanel.classList.toggle("hidden", state.isAutoExec);
  }

  // Top Bar Metrics
  document.getElementById("accBalance").textContent = `$${Number(state.balance).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;

  const roiEl = document.getElementById("accRoiModal");
  roiEl.textContent = `${signUsd}$${Math.abs(perf.netUsd).toFixed(2)} (${signPct}${perf.roiPct.toFixed(2)}%)`;
  roiEl.className = perf.netUsd >= 0 ? "text-green" : "text-red";

  document.getElementById("accWinRate").textContent = `${perf.winRate}% (${perf.wins}/${perf.totalTrades})`;

  const ddEl = document.getElementById("accDailyDd");
  ddEl.textContent = `${dailyR >= 0 ? "+" : ""}${dailyR.toFixed(2)}R / -${rCfg.maxDailyLossR}R`;
  ddEl.className = dailyR <= -rCfg.maxDailyLossR ? "text-red" : "text-green";

  const spreadEl = document.getElementById("accSpread");
  spreadEl.textContent = `${state.currentSpreadPips}p (Max ${sCfg.maxSpreadPips}p)`;
  spreadEl.className = state.currentSpreadPips > sCfg.maxSpreadPips ? "text-red" : "text-sky";

  // Ringkasan Mini
  document.getElementById("summaryMini").textContent =
    `Win Rate: ${perf.winRate}% | Profit Modal: ${signPct}${perf.roiPct.toFixed(2)}% (${signUsd}$${Math.abs(perf.netUsd).toFixed(2)}) | Net: ${perf.netR >= 0 ? "+" : ""}${perf.netR.toFixed(2)}R`;

  // Sidebar Status Modul
  document.getElementById("modDd").textContent = guard.blocked ? "BLOCKED" : `OK (${consecLosses}/${rCfg.maxConsecLoss}L)`;
  document.getElementById("modDd").className = guard.blocked ? "text-red" : "text-green";
  document.getElementById("modSession").textContent = sess.ok ? `${sess.label}` : "CLOSED";
  document.getElementById("modSession").className = sess.ok ? "text-sky" : "text-red";
  document.getElementById("modLock").textContent = rCfg.profitLockEnabled ? `+${rCfg.lockTriggerR}R → +${rCfg.lockSecureR}R` : "OFF";
  document.getElementById("modNews").textContent = state.newsConfig.enabled ? `-${state.newsConfig.beforeMin}m/+${state.newsConfig.afterMin}m` : "OFF";

  // AI Card Evaluasi Real-Time
  const lastPrice = state.bars.length ? state.bars[state.bars.length - 1].close : ai.price || 0;
  document.getElementById("aiScoreVal").textContent = ai.score ?? 68;
  document.getElementById("aiDecisionBadge").textContent = ai.decision || "CAUTION";
  document.getElementById("aiSetupBadge").textContent = ai.setupType || "REVERSAL SETUP";
  const side = ai.side || "BUY";
  const sideEl = document.getElementById("aiSidePrice");
  sideEl.textContent = `${side} @ ${lastPrice ? Number(lastPrice).toFixed(2) : "--"}`;
  sideEl.className = `side-pill ${side.toLowerCase()}`;

  document.getElementById("evalTrend").textContent = ai.trend || "Valid";
  document.getElementById("evalSweep").textContent = ai.sweep || "Confirmed";
  document.getElementById("evalSessionSpread").textContent = `${sess.label} (${state.currentSpreadPips}p)`;
  document.getElementById("evalDdStatus").textContent = `OK (${consecLosses}/${rCfg.maxConsecLoss} Loss)`;
  document.getElementById("evalLotSize").textContent = `${calculateLotSize(22.0)} Lot`;

  if (Array.isArray(ai.reasons) && ai.reasons.length) {
    document.getElementById("reasonsList").innerHTML = ai.reasons
      .map((r) => `<li class="${r.startsWith("-") ? "reason-contra" : "reason-pro"}">${r}</li>`)
      .join("");
  }

  // Tabel Posisi Aktif + Floating PnL + Tombol Close
  const btnCloseAll = document.getElementById("btnCloseAll");
  if (btnCloseAll) btnCloseAll.classList.toggle("hidden", state.openPositions.length === 0);

  document.getElementById("openPositionsBody").innerHTML = state.openPositions.length
    ? state.openPositions
        .map((p) => {
          const slPips = (Math.abs(p.entry - p.slCurrent) * 10).toFixed(1);
          const tpPips = (Math.abs(p.tp - p.entry) * 10).toFixed(1);
          const fUsd = Number(p.floatingUsd || 0);
          const fR = Number(p.floatingR || 0);
          const fClass = fUsd >= 0 ? "text-green" : "text-red";
          return `
          <tr>
            <td class="${p.side === "BUY" ? "text-green" : "text-red"}"><strong>${p.side}</strong> ${p.pair}</td>
            <td>${p.lot}</td>
            <td>${Number(p.entry).toFixed(2)}</td>
            <td>${Number(p.slCurrent).toFixed(2)} (${slPips}p)</td>
            <td>${Number(p.tp).toFixed(2)} (${tpPips}p)</td>
            <td class="${fClass}"><strong>${fUsd >= 0 ? "+" : "-"}$${Math.abs(fUsd).toFixed(2)}</strong> (${fR >= 0 ? "+" : ""}${fR.toFixed(2)}R)</td>
            <td class="text-gold">${p.lockStatus}</td>
            <td><button class="btn btn-danger btn-sm" onclick="closePosition('${p.id}')">Close</button></td>
          </tr>`;
        })
        .join("")
    : `<tr><td colspan="8" style="text-align:center;color:#64748b;padding:14px;">Tidak ada posisi aktif saat ini</td></tr>`;

  renderChart();
  renderNewsTable();
  if (!document.getElementById("page-journal").classList.contains("hidden")) {
    renderSingleMonthCalendar();
    renderJournalPage();
  }
}

function exportCsv() {
  const header = "Tanggal,Waktu,Aksi,Lot,Entry,SL_Pips,TP_Pips,Skor_AI,Hasil_R,Profit_USD,ROI_Modal_Pct\n";
  const baseModal = state.initialBalance || state.balance || 10000;
  const rows = state.journal
    .map((j) => {
      const usd = calcTradeProfitUsd(j).toFixed(2);
      const pct = baseModal > 0 ? ((Number(usd) / baseModal) * 100).toFixed(2) : "0.00";
      return `${j.date},${j.time},${j.side},${j.lot},${j.entry},${j.slPips},${j.tpPips},${j.score},${j.r},${usd},${pct}%`;
    })
    .join("\n");
  const blob = new Blob([header + rows], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "jurnal-ai-terminal-live.csv";
  a.click();
}

async function initApp() {
  loadLocalCache();
  hydrateFormsFromState();
  initChart();
  renderAll();

  await fetchLiveStateFromVps(true);
  if (pollIntervalId) clearInterval(pollIntervalId);
  pollIntervalId = setInterval(() => fetchLiveStateFromVps(false), 2500);
}

checkAuth();