const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const https = require("https");

const app = express();
const PORT = process.env.PORT || 3000;
const STATE_FILE = path.join(__dirname, "terminal-state.json");

// Kredensial Akses Terminal
const TERMINAL_EMAIL = "jessicantik@gmail.com";
const TERMINAL_PASSWORD = "jessicantik";

// Izinkan akses dari hosting frontend terpisah (Cross-Origin)
app.use(
  cors({
    origin: "*",
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);
app.use(express.json());
app.use(express.static(__dirname));

// ---------- STATE DEFAULT ----------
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
    setupType: "REVERSAL SETUP",
    side: "BUY",
    price: 0,
    trend: "Valid",
    sweep: "Confirmed",
    reasons: [
      "+ Liquidity Sweep dan Bullish MSS terkonfirmasi di atas EMA 20.",
      "+ Guard harian, filter sesi, dan spread aktif memantau.",
    ],
    updatedAt: new Date().toISOString(),
  },
  openPositions: [],
  journal: [],
};

// ---------- PERSISTENCE: LOAD & SAVE KE DISK VPS ----------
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
      };
    }
  } catch (err) {
    console.error("[STATE] Gagal membaca terminal-state.json:", err.message);
  }
  saveState(DEFAULT_STATE);
  return JSON.parse(JSON.stringify(DEFAULT_STATE));
}

function saveState(stateObj) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(stateObj, null, 2), "utf8");
  } catch (err) {
    console.error("[STATE] Gagal menyimpan terminal-state.json:", err.message);
  }
}

let db = loadState();

// ---------- HELPER WAKTU WIB & KONDISI PASAR ----------
function getTodayIsoWib() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Jakarta" });
}

function getNowTimeWib() {
  return new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false }).slice(0, 5);
}

function getActiveSessionCodeWib() {
  const wibStr = new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false });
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
  if (bars && bars.length >= 20) {
    const recent = bars.slice(-20);
    const first = recent[0].close;
    const last = recent[recent.length - 1].close;
    const diff = last - first;
    if (diff > 4.5) bias = "Bullish kuat";
    else if (diff < -4.5) bias = "Bearish kuat";
    else bias = "Bias campur";
  }
  const newsStatus = db.newsConfig.enabled && db.newsConfig.events.length > 0 ? "GUARD_ON" : "NONE";
  return { bias, session, newsStatus };
}

function calculateLotSize(slPips) {
  const cfg = db.riskConfig;
  if (cfg.lotMode === "fixed_lot") return Number(Number(cfg.fixedLot).toFixed(2));
  const riskMoney = db.balance * (cfg.riskPercent / 100);
  let rawLot = slPips > 0 ? riskMoney / (slPips * 10) : cfg.fixedLot;
  rawLot = Math.min(rawLot, cfg.maxLot);
  return Number(Math.max(0.01, rawLot).toFixed(2));
}

// ---------- LIVE MARKET DATA XAU/USD ----------
const candleCache = {};
let lastLivePrice = 0;

function fetchYahooCandles(symbol, interval, range) {
  return new Promise((resolve, reject) => {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`;
    https
      .get(url, { headers: { "User-Agent": "Mozilla/5.0" } }, (res) => {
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
      })
      .on("error", reject);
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
    lastLivePrice = sliced[sliced.length - 1].close;
    return sliced;
  } catch (err) {
    return candleCache[tf]?.bars || [];
  }
}

// ---------- MONITOR POSISI AKTIF (PROFITLOCK + TP/SL LIVE) ----------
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

    if (db.riskConfig.profitLockEnabled && currentR >= db.riskConfig.lockTriggerR && !pos.isLocked) {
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

// ---------- REST API ENDPOINTS ----------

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
  const livePrice = bars.length ? bars[bars.length - 1].close : lastLivePrice;

  if (livePrice > 0) {
    monitorPositionsWithLivePrice(livePrice);
    if (!db.aiEvaluation.price) db.aiEvaluation.price = livePrice;
  }

  res.json({
    ok: true,
    serverTimeWib: getNowTimeWib(),
    livePrice,
    bars,
    marketCondition: getMarketCondition(bars),
    state: db,
  });
});

app.post("/api/settings", (req, res) => {
  const { riskConfig, sessionConfig, newsConfig, initialBalance, currentSpreadPips } = req.body || {};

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
  const currentPrice = bars.length ? bars[bars.length - 1].close : lastLivePrice || 3650.0;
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
  const sl = action === "BUY" ? Number((currentPrice - dist).toFixed(2)) : Number((currentPrice + dist).toFixed(2));
  const tp =
    action === "BUY"
      ? Number((currentPrice + dist * db.riskConfig.rrTarget).toFixed(2))
      : Number((currentPrice - dist * db.riskConfig.rrTarget).toFixed(2));

  db.openPositions.unshift({
    id: `MAN-${Date.now().toString().slice(-4)}`,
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
    lockStatus: `Manual • Lock (+${db.riskConfig.lockTriggerR}R → +${db.riskConfig.lockSecureR}R)`,
  });

  saveState(db);
  res.json({ ok: true, state: db });
});

app.post("/api/trade/close", async (req, res) => {
  const { id } = req.body || {};
  const bars = await getLiveBars("5");
  const currentPrice = bars.length ? bars[bars.length - 1].close : lastLivePrice;

  const toClose = id === "ALL" ? [...db.openPositions] : db.openPositions.filter((p) => p.id === id);
  db.openPositions = id === "ALL" ? [] : db.openPositions.filter((p) => p.id !== id);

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

// Webhook untuk hybrid.js (Kirim Evaluasi AI & Sinyal Otomatis per Timeframe)
app.post("/api/ai-signal", (req, res) => {
  const payload = req.body || {};
  const tfLabel = String(payload.timeframe || "M5").toUpperCase();

  db.aiEvaluation = {
    ...db.aiEvaluation,
    ...payload,
    timeframe: tfLabel,
    updatedAt: new Date().toISOString(),
  };

  // Jika sinyal di-skip / tidak valid oleh AI, catat ke jurnal sebagai "tidak dihitung"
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

  if (db.isAutoExec && !db.isPaused && payload.decision === "EXECUTE" && (payload.side === "BUY" || payload.side === "SELL")) {
    const entry = Number(payload.price || lastLivePrice);
    const slPips = Number(payload.slPips || 22.0);
    const dist = slPips / 10;
    const sl = payload.side === "BUY" ? Number((entry - dist).toFixed(2)) : Number((entry + dist).toFixed(2));
    const tp =
      payload.side === "BUY"
        ? Number((entry + dist * db.riskConfig.rrTarget).toFixed(2))
        : Number((entry - dist * db.riskConfig.rrTarget).toFixed(2));
    const lot = calculateLotSize(slPips);

    if (db.openPositions.length < db.riskConfig.maxOpenTrades) {
      db.openPositions.unshift({
        id: `AUTO-${Date.now().toString().slice(-4)}`,
        timeframe: tfLabel,
        side: payload.side,
        pair: "XAU/USD",
        lot,
        entry,
        currentPrice: entry,
        slOriginal: sl,
        slCurrent: sl,
        tp,
        isLocked: false,
        floatingR: 0,
        floatingUsd: 0,
        score: payload.score || 75,
        lockStatus: `Auto • Lock (+${db.riskConfig.lockTriggerR}R → +${db.riskConfig.lockSecureR}R)`,
      });
    }
  }

  saveState(db);
  res.json({ ok: true, state: db });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[AI TERMINAL] Backend API berjalan di http://0.0.0.0:${PORT}`);
});
