import express from "express";
import cors from "cors";
import fs from "fs";
import path from "path";
import https from "https";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const STATE_FILE = path.join(__dirname, "terminal-state.json");

const TERMINAL_EMAIL = "jessicantik@gmail.com";
const TERMINAL_PASSWORD = "jessicantik";

// Middleware CORS & JSON Parser
app.use(
  cors({
    origin: "*",
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

// Sajikan file statis jika frontend berada di folder yang sama
app.use(express.static(__dirname));

// Default State Awal Terminal
const DEFAULT_STATE = {
  isAutoExec: true,
  isPaused: false,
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
    events: [
      { time: "19:30", currency: "USD", title: "Core PCE Price Index m/m", impact: "HIGH" },
      { time: "21:00", currency: "USD", title: "ISM Manufacturing PMI", impact: "HIGH" },
    ],
  },
  aiEvaluation: {
    timeframe: "M5",
    score: 68,
    decision: "CAUTION",
    setupType: "HYBRID SMC",
    side: "BUY",
    price: 0,
    trend: "Valid",
    sweep: "Confirmed",
    reasons: [
      "+ Server VPS aktif dan siap menerima sinyal dari MetaTrader 5...",
    ],
    updatedAt: new Date().toISOString(),
  },
  openPositions: [],
  journal: [],
};

function saveState(stateObj) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(stateObj, null, 2), "utf8");
  } catch (err) {
    console.error("[STATE] Gagal menyimpan terminal-state.json:", err.message);
  }
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, "utf8");
      const parsed = JSON.parse(raw);
      return {
        ...DEFAULT_STATE,
        ...parsed,
        riskConfig: { ...DEFAULT_STATE.riskConfig, ...(parsed.riskConfig || {}) },
        sessionConfig: { ...DEFAULT_STATE.sessionConfig, ...(parsed.sessionConfig || {}) },
        newsConfig: { ...DEFAULT_STATE.newsConfig, ...(parsed.newsConfig || {}) },
        aiEvaluation: { ...DEFAULT_STATE.aiEvaluation, ...(parsed.aiEvaluation || {}) },
        openPositions: Array.isArray(parsed.openPositions) ? parsed.openPositions : [],
        journal: Array.isArray(parsed.journal) ? parsed.journal : [],
      };
    }
  } catch (err) {
    console.error("[STATE] Gagal membaca terminal-state.json:", err.message);
  }
  const fresh = JSON.parse(JSON.stringify(DEFAULT_STATE));
  saveState(fresh);
  return fresh;
}

let db = loadState();

// ---------- HELPER WAKTU WIB & KALKULASI ----------
function getTodayIsoWib() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Jakarta" });
}

function getNowTimeWib() {
  return new Date()
    .toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false })
    .slice(0, 5);
}

function getActiveSessionCodeWib() {
  const wibStr = new Date().toLocaleTimeString("en-GB", {
    timeZone: "Asia/Jakarta",
    hour12: false,
  });
  const [hh, mm] = wibStr.split(":").map(Number);
  const nowMin = hh * 60 + mm;

  const inLondon = nowMin >= 14 * 60 && nowMin < 22 * 60;
  const inNy = nowMin >= 19 * 60 || nowMin < 3 * 60;
  const inAsia = nowMin >= 6 * 60 && nowMin < 14 * 60;

  if (inLondon && inNy) return "LONDON_NY";
  if (inNy) return "NEW_YORK";
  if (inLondon) return "LONDON";
  if (inAsia) return "ASIA";
  return "OFF_SESSION";
}

function getMarketCondition(bars) {
  const session = getActiveSessionCodeWib();
  let bias = "Bias campur";
  if (Array.isArray(bars) && bars.length >= 20) {
    const recent = bars.slice(-20);
    const diff = recent[recent.length - 1].close - recent[0].close;
    if (diff > 4.5) bias = "Bullish kuat";
    else if (diff < -4.5) bias = "Bearish kuat";
  }
  const newsStatus =
    db.newsConfig.enabled && db.newsConfig.events.length > 0 ? "GUARD_ON" : "NONE";
  return { bias, session, newsStatus };
}

function calculateLotSize(slPips) {
  const cfg = db.riskConfig;
  if (cfg.lotMode === "fixed_lot") {
    return Number(Number(cfg.fixedLot || 0.1).toFixed(2));
  }
  const riskMoney = db.balance * (Number(cfg.riskPercent || 1.0) / 100);
  let rawLot = slPips > 0 ? riskMoney / (slPips * 10) : Number(cfg.fixedLot || 0.1);
  rawLot = Math.min(rawLot, Number(cfg.maxLot || 0.5));
  return Number(Math.max(0.01, rawLot).toFixed(2));
}

// ---------- LIVE MARKET CANDLE FEED ----------
const candleCache = {};
let lastLivePrice = 0;
let lastMt5TickAt = 0;

function fetchYahooCandles(symbol, interval, range) {
  return new Promise((resolve, reject) => {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      symbol
    )}?interval=${interval}&range=${range}`;

    const req = https.get(url, { headers: { "User-Agent": "Mozilla/5.0" } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          const json = JSON.parse(data);
          const result = json.chart?.result?.[0];
          if (!result || !result.timestamp) return reject(new Error("Data kosong"));
          const timestamps = result.timestamp;
          const quote = result.indicators.quote[0];
          const bars = [];
          for (let i = 0; i < timestamps.length; i++) {
            if (
              quote.open[i] != null &&
              quote.high[i] != null &&
              quote.low[i] != null &&
              quote.close[i] != null
            ) {
              bars.push({
                time: timestamps[i],
                open: Number(quote.open[i].toFixed(2)),
                high: Number(quote.high[i].toFixed(2)),
                low: Number(quote.low[i].toFixed(2)),
                close: Number(quote.close[i].toFixed(2)),
              });
            }
          }
          if (!bars.length) return reject(new Error("Bar kosong"));
          resolve(bars);
        } catch (e) {
          reject(e);
        }
      });
    });

    req.setTimeout(6000, () => {
      req.destroy();
      reject(new Error("Timeout mengambil data candle"));
    });

    req.on("error", reject);
  });
}

async function getLiveBars(tf = "5") {
  const tfMap = {
    "1": { interval: "1m", range: "1d" },
    "5": { interval: "5m", range: "2d" },
    "15": { interval: "15m", range: "5d" },
    "30": { interval: "30m", range: "5d" },
    "60": { interval: "60m", range: "1mo" },
    "240": { interval: "1h", range: "3mo" },
  };
  const cfg = tfMap[tf] || tfMap["5"];
  const now = Date.now();

  if (candleCache[tf] && now - candleCache[tf].fetchedAt < 8000) {
    return candleCache[tf].bars;
  }

  try {
    let bars;
    try {
      bars = await fetchYahooCandles("XAUUSD=X", cfg.interval, cfg.range);
    } catch {
      bars = await fetchYahooCandles("GC=F", cfg.interval, cfg.range);
    }
    const sliced = bars.slice(-100);
    candleCache[tf] = { fetchedAt: now, bars: sliced };
    if (now - lastMt5TickAt > 15000 && sliced.length) {
      lastLivePrice = sliced[sliced.length - 1].close;
    }
    return sliced;
  } catch {
    return candleCache[tf]?.bars || [];
  }
}

// ---------- MONITOR FLOATING PNL POSISI AKTIF ----------
function monitorPositionsWithLivePrice(currentPrice) {
  if (!currentPrice || !db.openPositions.length) return;
  let stateChanged = false;
  const remaining = [];

  for (const pos of db.openPositions) {
    const isBuy = pos.side === "BUY";
    const slDist = Math.abs(pos.entry - pos.slOriginal);
    const currentMove = isBuy ? currentPrice - pos.entry : pos.entry - currentPrice;
    const currentR = slDist > 0 ? currentMove / slDist : 0;

    pos.currentPrice = currentPrice;
    pos.floatingR = Number(currentR.toFixed(2));
    const slPips = slDist * 10;
    pos.floatingUsd = Number((currentR * slPips * pos.lot * 10).toFixed(2));

    // Posisi asli dari MT5 dikelola langsung oleh EA di MT5
    if (pos.source === "MT5") {
      remaining.push(pos);
      continue;
    }

    if (
      db.riskConfig.profitLockEnabled &&
      currentR >= db.riskConfig.lockTriggerR &&
      !pos.isLocked
    ) {
      const lockDist = slDist * db.riskConfig.lockSecureR;
      pos.slCurrent = isBuy
        ? Number((pos.entry + lockDist).toFixed(2))
        : Number((pos.entry - lockDist).toFixed(2));
      pos.isLocked = true;
      pos.lockStatus = `ProfitLock +${db.riskConfig.lockSecureR}R Secured`;
      stateChanged = true;
    }

    const hitTp = isBuy ? currentPrice >= pos.tp : currentPrice <= pos.tp;
    const hitSl = isBuy ? currentPrice <= pos.slCurrent : currentPrice >= pos.slCurrent;

    if (hitTp || hitSl) {
      const exitPrice = hitTp ? pos.tp : pos.slCurrent;
      const realizedMove = isBuy ? exitPrice - pos.entry : pos.entry - exitPrice;
      const realizedR = slDist > 0 ? Number((realizedMove / slDist).toFixed(2)) : 0;
      const realizedPips = Number((realizedMove * 10).toFixed(1));
      const tpPips = Number((Math.abs(pos.tp - pos.entry) * 10).toFixed(1));
      const profitUsd = Number((realizedR * Number(slPips.toFixed(1)) * pos.lot * 10).toFixed(2));

      db.balance = Number((db.balance + profitUsd).toFixed(2));
      db.journal.unshift({
        date: getTodayIsoWib(),
        time: getNowTimeWib(),
        timeframe: pos.timeframe || "M5",
        side: pos.side,
        lot: pos.lot,
        entry: pos.entry,
        exitPrice,
        slPips: Number(slPips.toFixed(1)),
        tpPips,
        pips: realizedPips,
        score: pos.score || db.aiEvaluation.score || 70,
        r: realizedR,
        profitUsd,
        closeReason: hitTp ? "TP_HIT" : pos.isLocked ? "PROFIT_LOCK_HIT" : "SL_HIT",
      });
      stateChanged = true;
    } else {
      remaining.push(pos);
    }
  }

  if (stateChanged) {
    db.openPositions = remaining;
    saveState(db);
  }
}

// ---------- HEALTH CHECK CONTAINER ----------
app.get("/", (req, res) => {
  const indexPath = path.join(__dirname, "index.html");
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  return res.json({
    ok: true,
    service: "AI Trading Terminal & MT5 Bridge",
    status: "RUNNING",
    mt5Connected: Date.now() - lastMt5TickAt < 20000,
    serverTimeWib: getNowTimeWib(),
  });
});

app.get("/health", (req, res) => {
  res.json({ ok: true, status: "HEALTHY" });
});

// ---------- ENDPOINT METATRADER 5 (REAL-TIME BRIDGE) ----------

app.post("/api/mt5/heartbeat", (req, res) => {
  const { livePrice, spreadPips, balance, syncBalance } = req.body || {};
  if (typeof livePrice === "number" && livePrice > 0) {
    lastLivePrice = livePrice;
    lastMt5TickAt = Date.now();
    monitorPositionsWithLivePrice(livePrice);
  }
  if (typeof spreadPips === "number" && spreadPips >= 0) {
    db.currentSpreadPips = Number(spreadPips.toFixed(1));
  }
  if (syncBalance && typeof balance === "number" && balance > 0) {
    db.balance = Number(balance.toFixed(2));
  }
  res.json({ ok: true });
});

app.post("/api/mt5/signal", (req, res) => {
  const p = req.body || {};
  const tfLabel = String(p.timeframe || "M5").toUpperCase();

  db.aiEvaluation = {
    ...db.aiEvaluation,
    timeframe: tfLabel,
    score: Number(p.score || 70),
    decision: p.decision || "EXECUTE",
    setupType: "HYBRID SMC (MT5)",
    side: p.side || "BUY",
    price: Number(p.price || lastLivePrice),
    trend: p.trend || "Valid",
    sweep: p.sweep || "Confirmed",
    reasons: Array.isArray(p.reasons) ? p.reasons : ["+ Sinyal langsung dari MetaTrader 5"],
    updatedAt: new Date().toISOString(),
  };

  if (p.decision === "SKIP" || p.side === "SKIP") {
    db.journal.unshift({
      date: getTodayIsoWib(),
      time: getNowTimeWib(),
      timeframe: tfLabel,
      side: "SKIP",
      lot: 0,
      entry: Number(p.price || lastLivePrice),
      slPips: 0,
      tpPips: 0,
      pips: 0,
      score: Number(p.score || 55),
      r: 0,
      profitUsd: 0,
    });
    saveState(db);
    return res.json({ ok: true });
  }

  if (p.decision === "EXECUTE" && (p.side === "BUY" || p.side === "SELL")) {
    const id = String(p.ticket || `MT5-${Date.now().toString().slice(-5)}`);
    const exists = db.openPositions.some((pos) => String(pos.id) === id);
    if (!exists) {
      db.openPositions.unshift({
        id,
        source: "MT5",
        timeframe: tfLabel,
        side: p.side,
        pair: "XAU/USD",
        lot: Number(p.lot || 0.1),
        entry: Number(p.price || lastLivePrice),
        currentPrice: Number(p.price || lastLivePrice),
        slOriginal: Number(p.sl || 0),
        slCurrent: Number(p.sl || 0),
        tp: Number(p.tp || 0),
        isLocked: false,
        floatingR: 0,
        floatingUsd: 0,
        score: Number(p.score || 75),
        lockStatus: `MT5 Live • Lock (+${db.riskConfig.lockTriggerR}R -> +${db.riskConfig.lockSecureR}R)`,
      });
    }
  }

  saveState(db);
  res.json({ ok: true });
});

app.post("/api/mt5/trade-locked", (req, res) => {
  const { ticket, slCurrent, lockSecureR } = req.body || {};
  const id = String(ticket || "");
  const pos = db.openPositions.find((p) => String(p.id) === id);
  if (pos) {
    if (typeof slCurrent === "number" && slCurrent > 0) pos.slCurrent = slCurrent;
    pos.isLocked = true;
    pos.lockStatus = `MT5 ProfitLock +${lockSecureR ?? db.riskConfig.lockSecureR}R Secured`;
    saveState(db);
  }
  res.json({ ok: true });
});

app.post("/api/mt5/trade-closed", (req, res) => {
  const p = req.body || {};
  const id = String(p.ticket || "");

  db.openPositions = db.openPositions.filter((pos) => String(pos.id) !== id);

  if (typeof p.balance === "number" && p.balance > 0) {
    db.balance = Number(p.balance.toFixed(2));
  } else if (typeof p.profitUsd === "number") {
    db.balance = Number((db.balance + p.profitUsd).toFixed(2));
  }

  db.journal.unshift({
    date: getTodayIsoWib(),
    time: getNowTimeWib(),
    timeframe: String(p.timeframe || "M5").toUpperCase(),
    side: p.side || "BUY",
    lot: Number(p.lot || 0.1),
    entry: Number(p.entry || 0),
    exitPrice: Number(p.exitPrice || 0),
    slPips: Number(p.slPips || 20),
    tpPips: Number(p.tpPips || 30),
    pips: Number(p.pips || 0),
    score: Number(p.score || 75),
    r: Number(p.r || 0),
    profitUsd: Number(p.profitUsd || 0),
    closeReason: p.closeReason || "MT5_CLOSED",
  });

  saveState(db);
  res.json({ ok: true });
});

app.post("/api/import-backtest", (req, res) => {
  const { trades, replaceExisting } = req.body || {};
  if (!Array.isArray(trades) || !trades.length) {
    return res
      .status(400)
      .json({ ok: false, message: "Format data backtest kosong atau tidak valid." });
  }

  const normalized = trades.map((t) => ({
    date: t.date || getTodayIsoWib(),
    time: t.time || "12:00",
    timeframe: String(t.timeframe || "M5").toUpperCase(),
    side: t.side || "BUY",
    lot: Number(t.lot || 0.1),
    entry: Number(t.entry || 0),
    exitPrice: Number(t.exitPrice || 0),
    slPips: Number(t.slPips || 20),
    tpPips: Number(t.tpPips || 30),
    pips: Number(t.pips || 0),
    score: Number(t.score || 75),
    r: Number(t.r || 0),
    profitUsd: Number(t.profitUsd || 0),
    closeReason: "MT5_BACKTEST",
  }));

  if (replaceExisting) {
    db.journal = normalized;
  } else {
    db.journal = [...normalized, ...db.journal];
  }

  saveState(db);
  res.json({ ok: true, importedCount: normalized.length, state: db });
});

// ---------- ENDPOINT WEBSITE FRONTEND ----------

app.post("/api/login", (req, res) => {
  const { email, password } = req.body || {};
  if (
    String(email || "").trim().toLowerCase() === TERMINAL_EMAIL.toLowerCase() &&
    String(password || "") === TERMINAL_PASSWORD
  ) {
    return res.json({ ok: true, token: "vps-session-valid" });
  }
  return res.status(401).json({ ok: false, message: "Email atau password tidak valid." });
});

app.get("/api/state", async (req, res) => {
  const tf = String(req.query.tf || "5");
  const bars = await getLiveBars(tf);
  const livePrice =
    lastLivePrice > 0 ? lastLivePrice : bars.length ? bars[bars.length - 1].close : 0;

  if (livePrice > 0) {
    monitorPositionsWithLivePrice(livePrice);
    if (!db.aiEvaluation.price) db.aiEvaluation.price = livePrice;
  }

  res.json({
    ok: true,
    serverTimeWib: getNowTimeWib(),
    mt5Connected: Date.now() - lastMt5TickAt < 20000,
    livePrice,
    bars,
    marketCondition: getMarketCondition(bars),
    state: db,
  });
});

app.post("/api/settings", (req, res) => {
  const { riskConfig, sessionConfig, newsConfig, initialBalance, currentSpreadPips } =
    req.body || {};

  if (typeof initialBalance === "number" && initialBalance > 0) {
    const diff = initialBalance - db.initialBalance;
    db.initialBalance = initialBalance;
    db.balance = Number((db.balance + diff).toFixed(2));
  }
  if (typeof currentSpreadPips === "number" && currentSpreadPips > 0) {
    db.currentSpreadPips = currentSpreadPips;
  }
  if (riskConfig) db.riskConfig = { ...db.riskConfig, ...riskConfig };
  if (sessionConfig) db.sessionConfig = { ...db.sessionConfig, ...sessionConfig };
  if (newsConfig) db.newsConfig = { ...db.newsConfig, ...newsConfig };

  saveState(db);
  res.json({ ok: true, state: db });
});

app.post("/api/mode", (req, res) => {
  const { isAutoExec, isPaused } = req.body || {};
  if (typeof isAutoExec === "boolean") db.isAutoExec = isAutoExec;
  if (typeof isPaused === "boolean") db.isPaused = isPaused;
  saveState(db);
  res.json({ ok: true, state: db });
});

app.post("/api/trade/manual", async (req, res) => {
  const { action, timeframe } = req.body || {};
  const tfLabel = timeframe || "M5";
  const bars = await getLiveBars("5");
  const currentPrice =
    lastLivePrice > 0
      ? lastLivePrice
      : bars.length
      ? bars[bars.length - 1].close
      : 3650.0;
  const slPips = 22.0;
  const lot = calculateLotSize(slPips);

  if (action === "SKIP") {
    db.journal.unshift({
      date: getTodayIsoWib(),
      time: getNowTimeWib(),
      timeframe: tfLabel,
      side: "SKIP",
      lot: 0,
      entry: currentPrice,
      slPips: 0,
      tpPips: 0,
      pips: 0,
      score: db.aiEvaluation.score || 68,
      r: 0,
      profitUsd: 0,
    });
    saveState(db);
    return res.json({ ok: true, state: db });
  }

  if (action !== "BUY" && action !== "SELL") {
    return res.status(400).json({ ok: false, message: "Aksi tidak valid." });
  }

  const dist = slPips / 10;
  const sl =
    action === "BUY"
      ? Number((currentPrice - dist).toFixed(2))
      : Number((currentPrice + dist).toFixed(2));
  const tp =
    action === "BUY"
      ? Number((currentPrice + dist * db.riskConfig.rrTarget).toFixed(2))
      : Number((currentPrice - dist * db.riskConfig.rrTarget).toFixed(2));

  db.openPositions.unshift({
    id: `MAN-${Date.now().toString().slice(-4)}`,
    source: "WEB",
    timeframe: tfLabel,
    side: action,
    pair: "XAU/USD",
    lot,
    entry: currentPrice,
    currentPrice,
    slOriginal: sl,
    slCurrent: sl,
    tp,
    isLocked: false,
    floatingR: 0,
    floatingUsd: 0,
    score: db.aiEvaluation.score || 68,
    lockStatus: `Manual • Lock (+${db.riskConfig.lockTriggerR}R -> +${db.riskConfig.lockSecureR}R)`,
  });

  saveState(db);
  res.json({ ok: true, state: db });
});

app.post("/api/trade/close", async (req, res) => {
  const { id } = req.body || {};
  const bars = await getLiveBars("5");
  const currentPrice =
    lastLivePrice > 0 ? lastLivePrice : bars.length ? bars[bars.length - 1].close : 0;

  const toClose =
    id === "ALL" ? [...db.openPositions] : db.openPositions.filter((p) => p.id === id);
  db.openPositions =
    id === "ALL" ? [] : db.openPositions.filter((p) => p.id !== id);

  for (const pos of toClose) {
    const exitPrice = currentPrice || pos.entry;
    const isBuy = pos.side === "BUY";
    const slDist = Math.abs(pos.entry - pos.slOriginal);
    const realizedMove = isBuy ? exitPrice - pos.entry : pos.entry - exitPrice;
    const realizedR = slDist > 0 ? Number((realizedMove / slDist).toFixed(2)) : 0;
    const realizedPips = Number((realizedMove * 10).toFixed(1));
    const slPips = Number((slDist * 10).toFixed(1));
    const tpPips = Number((Math.abs(pos.tp - pos.entry) * 10).toFixed(1));
    const profitUsd = Number((realizedR * slPips * pos.lot * 10).toFixed(2));

    db.balance = Number((db.balance + profitUsd).toFixed(2));
    db.journal.unshift({
      date: getTodayIsoWib(),
      time: getNowTimeWib(),
      timeframe: pos.timeframe || "M5",
      side: pos.side,
      lot: pos.lot,
      entry: pos.entry,
      exitPrice,
      slPips,
      tpPips,
      pips: realizedPips,
      score: pos.score || 70,
      r: realizedR,
      profitUsd,
      closeReason: "MANUAL_CLOSE",
    });
  }

  saveState(db);
  res.json({ ok: true, state: db });
});

app.post("/api/ai-signal", (req, res) => {
  const payload = req.body || {};
  const tfLabel = String(payload.timeframe || "M5").toUpperCase();

  db.aiEvaluation = {
    ...db.aiEvaluation,
    ...payload,
    timeframe: tfLabel,
    updatedAt: new Date().toISOString(),
  };

  if (payload.decision === "SKIP" || payload.side === "SKIP") {
    db.journal.unshift({
      date: getTodayIsoWib(),
      time: getNowTimeWib(),
      timeframe: tfLabel,
      side: "SKIP",
      lot: 0,
      entry: Number(payload.price || lastLivePrice),
      slPips: 0,
      tpPips: 0,
      pips: 0,
      score: payload.score || 50,
      r: 0,
      profitUsd: 0,
    });
  }

  saveState(db);
  res.json({ ok: true, state: db });
});

// Penanganan error global agar server tetap stabil
process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT EXCEPTION]", err.message);
});

process.on("unhandledRejection", (reason) => {
  console.error("[UNHANDLED REJECTION]", reason);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[AI TERMINAL] Backend API & MT5 Bridge berjalan di http://0.0.0.0:${PORT}`);
});
