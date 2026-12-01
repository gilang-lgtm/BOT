import http from "http";
import fs from "fs";
import path from "path";
import https from "https";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const STATE_FILE =
  process.env.STATE_FILE_PATH || path.join(__dirname, "terminal-state.json");

fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });

const TERMINAL_EMAIL = process.env.TERMINAL_EMAIL || "jessicantik@gmail.com";
const TERMINAL_PASSWORD = process.env.TERMINAL_PASSWORD || "jessicantik";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const AUTO_CYCLE_MS = Number(process.env.AUTO_CYCLE_MS) || 60 * 1000; // Setiap 1 menit
const MONITOR_TICK_MS = Number(process.env.MONITOR_TICK_MS) || 3000; // Cek profit tipis tiap 3 detik
const MIN_AI_SCORE = Number(process.env.MIN_AI_SCORE) || 40;
const AI_FALLBACK_LOCAL = process.env.AI_FALLBACK_LOCAL !== "false";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

// Default State Awal Terminal
const DEFAULT_STATE = {
  isAutoExec: true,
  isPaused: false,
  initialBalance: 10000,
  balance: 10000,
  currentSpreadPips: 1.8,
  riskConfig: {
    lotMode: "fixed_lot",
    fixedLot: 0.01,
    riskPercent: 1.0,
    maxLot: 0.50,
    entriesPerSignal: 5,       // Sekali buka posisi langsung 5 entry
    quickCloseEnabled: true,     // Profit dikit langsung close
    quickClosePips: 1.2,         // Tutup otomatis saat profit >= 1.2 pips (0.12 poin XAU)
    quickCloseUsd: 0.01,         // Atau saat floating USD >= $0.01 (tipis)
    slPipsDefault: 12.0,
    rrTarget: 1.5,
    slBufferAtr: 0.15,
    ddGuardEnabled: true,
    maxDailyLossR: 3.0,
    maxDailyLossPct: 5.0,
    maxConsecLoss: 3,
    maxOpenTrades: 10,           // Cukup untuk 5 entry per sinyal
    profitLockEnabled: true,
    lockTriggerR: 0.6,
    lockSecureR: 0.3,
  },
  sessionConfig: {
    enabled: false,              // Default mati agar 1m auto-exec jalan terus
    asia: true,
    london: true,
    newYork: true,
    customStartWib: "00:00",
    customEndWib: "23:59",
    spreadGuardEnabled: true,
    maxSpreadPips: 3.5,
  },
  newsConfig: {
    enabled: false,
    beforeMin: 30,
    afterMin: 30,
    events: [
      { time: "19:30", currency: "USD", title: "Core PCE Price Index m/m", impact: "HIGH" },
      { time: "21:00", currency: "USD", title: "ISM Manufacturing PMI", impact: "HIGH" },
    ],
  },
  aiEvaluation: {
    timeframe: "M1",
    score: 68,
    decision: "CAUTION",
    setupType: "GEMINI 1M 5-ENTRY QUICK-CLOSE",
    side: "BUY",
    price: 0,
    trend: "Valid",
    sweep: "Confirmed",
    reasons: [
      "+ Server VPS aktif: siklus 1 menit, 5 entry sekali buka, quick-close profit tipis.",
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
    console.error("[STATE] Gagal menyimpan state:", err.message);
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
    console.error("[STATE] Gagal membaca state:", err.message);
  }
  const fresh = JSON.parse(JSON.stringify(DEFAULT_STATE));
  saveState(fresh);
  return fresh;
}

let db = loadState();

// ---------- HELPER HTTP & PARSER ----------
function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 10 * 1024 * 1024) {
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function postHttpsJson(hostname, urlPath, payloadObj, headers = {}) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(payloadObj);
    const req = https.request(
      {
        hostname,
        path: urlPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(bodyStr),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 300)}`));
          }
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      }
    );

    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error("Timeout menghubungi Gemini API"));
    });

    req.on("error", reject);
    req.write(bodyStr);
    req.end();
  });
}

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

function isSessionPermittedNow() {
  const cfg = db.sessionConfig;
  if (!cfg || !cfg.enabled) return true;

  const session = getActiveSessionCodeWib();
  if (session === "ASIA" && cfg.asia) return true;
  if (session === "LONDON" && cfg.london) return true;
  if (session === "NEW_YORK" && cfg.newYork) return true;
  if (session === "LONDON_NY" && (cfg.london || cfg.newYork)) return true;

  const wibStr = new Date()
    .toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false })
    .slice(0, 5);
  if (cfg.customStartWib && cfg.customEndWib) {
    return wibStr >= cfg.customStartWib && wibStr <= cfg.customEndWib;
  }
  return false;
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
    return Number(Number(cfg.fixedLot || 0.01).toFixed(2));
  }
  const entriesCount = Math.max(1, Number(cfg.entriesPerSignal || 5));
  const riskMoney = (db.balance * (Number(cfg.riskPercent || 1.0) / 100)) / entriesCount;
  let rawLot = slPips > 0 ? riskMoney / (slPips * 10) : Number(cfg.fixedLot || 0.01);
  rawLot = Math.min(rawLot, Number(cfg.maxLot || 0.5));
  return Number(Math.max(0.01, rawLot).toFixed(2));
}

function calcEma(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return Number(ema.toFixed(2));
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

async function getLiveBars(tf = "1") {
  const tfMap = {
    "1": { interval: "1m", range: "1d" },
    "5": { interval: "5m", range: "2d" },
    "15": { interval: "15m", range: "5d" },
    "30": { interval: "30m", range: "5d" },
    "60": { interval: "60m", range: "1mo" },
    "240": { interval: "1h", range: "3mo" },
  };
  const cfg = tfMap[tf] || tfMap["1"];
  const now = Date.now();

  if (candleCache[tf] && now - candleCache[tf].fetchedAt < 5000) {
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

// ---------- ANALISIS GEMINI & AUTO-EKSEKUSI 5 ENTRY TIAP 1 MENIT ----------
function buildSignalSnapshot(bars, price) {
  const closes = bars.map((b) => b.close);
  const last5 = bars.slice(-5);
  const emaFast = calcEma(closes.slice(-20), 5);
  const emaSlow = calcEma(closes.slice(-50), 12);
  const prevClose = bars.length >= 2 ? bars[bars.length - 2].close : price;
  const lastCandle = bars.length >= 1 ? bars[bars.length - 1] : null;

  return {
    symbol: "XAU/USD",
    timeframe: "M1",
    mode: "SCALP_1M_5_ENTRIES_QUICK_CLOSE",
    price: Number(price.toFixed(2)),
    prevClose: Number(prevClose.toFixed(2)),
    emaFast,
    emaSlow,
    spreadPips: db.currentSpreadPips,
    session: getActiveSessionCodeWib(),
    lastCandle,
    recent5Bars: last5,
  };
}

function localTechnicalFallback(snapshot) {
  const { price, emaFast, emaSlow, prevClose } = snapshot;
  const bullPts =
    (price >= emaFast ? 30 : 0) +
    (emaFast >= emaSlow ? 25 : 0) +
    (price >= prevClose ? 20 : 0);
  const bearPts =
    (price < emaFast ? 30 : 0) +
    (emaFast < emaSlow ? 25 : 0) +
    (price < prevClose ? 20 : 0);

  if (bullPts >= bearPts) {
    return {
      side: "BUY",
      score: Math.max(45, Math.min(92, bullPts + 15)),
      trend: emaFast >= emaSlow ? "Micro Bull" : "Scalp Bounce",
      sweep: "1M Momentum",
      reasons: ["+ Evaluasi 1M: peluang scalping BUY cepat dengan quick-close tipis"],
    };
  }
  return {
    side: "SELL",
    score: Math.max(45, Math.min(92, bearPts + 15)),
    trend: emaFast < emaSlow ? "Micro Bear" : "Scalp Pullback",
    sweep: "1M Momentum",
    reasons: ["+ Evaluasi 1M: peluang scalping SELL cepat dengan quick-close tipis"],
  };
}

async function askGeminiForExecution(snapshot) {
  if (!GEMINI_API_KEY) {
    if (!AI_FALLBACK_LOCAL) {
      throw new Error("GEMINI_API_KEY belum diatur.");
    }
    return localTechnicalFallback(snapshot);
  }

  const prompt = [
    "Anda adalah mesin eksekusi scalping cepat XAU/USD timeframe M1.",
    "Analisis data pasar berikut untuk scalping jangka sangat pendek (profit tipis langsung close).",
    "Kembalikan HANYA JSON valid tanpa markdown dengan format:",
    '{"side":"BUY|SELL|SKIP","score":0-100,"trend":"string","sweep":"string","reasons":["alasan singkat"]}',
    `Data pasar: ${JSON.stringify(snapshot)}`,
  ].join("\n");

  const apiPath = `/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const response = await postHttpsJson("generativelanguage.googleapis.com", apiPath, {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
    },
  });

  const rawText = response?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  const cleaned = rawText.replace(/```json|```/gi, "").trim();
  const parsed = JSON.parse(cleaned);

  const side = String(parsed.side || "SKIP").toUpperCase();
  const validSide = side === "BUY" || side === "SELL" ? side : "SKIP";
  const score = Math.max(0, Math.min(100, Number(parsed.score ?? 50)));

  return {
    side: validSide,
    score,
    trend: String(parsed.trend || "Gemini M1"),
    sweep: String(parsed.sweep || "1M Evaluated"),
    reasons:
      Array.isArray(parsed.reasons) && parsed.reasons.length
        ? parsed.reasons.map((r) => (String(r).startsWith("+") ? String(r) : `+ ${r}`))
        : [`+ Gemini menilai sinyal ${validSide} dengan skor ${score}`],
  };
}

function executeFiveEntries(side, score, currentPrice) {
  const cfg = db.riskConfig;
  const entriesCount = Math.max(1, Math.min(20, Number(cfg.entriesPerSignal || 5)));
  const maxOpen = Math.max(entriesCount, Number(cfg.maxOpenTrades || 10));
  const availableSlots = maxOpen - db.openPositions.length;
  const toOpen = Math.min(entriesCount, availableSlots);

  if (toOpen <= 0) {
    return { opened: 0, ids: [], lot: 0, sl: 0, tp: 0 };
  }

  const slPips = Number(cfg.slPipsDefault || 12.0);
  const lot = calculateLotSize(slPips);
  const dist = slPips / 10;
  const sl =
    side === "BUY"
      ? Number((currentPrice - dist).toFixed(2))
      : Number((currentPrice + dist).toFixed(2));
  const tp =
    side === "BUY"
      ? Number((currentPrice + dist * Number(cfg.rrTarget || 1.5)).toFixed(2))
      : Number((currentPrice - dist * Number(cfg.rrTarget || 1.5)).toFixed(2));

  const batchTag = Date.now().toString().slice(-5);
  const ids = [];

  for (let i = 1; i <= toOpen; i++) {
    const id = `AI1M-${batchTag}-E${i}`;
    ids.push(id);
    db.openPositions.unshift({
      id,
      source: "GEMINI_AI_1M",
      timeframe: "M1",
      leg: `${i}/${entriesCount}`,
      side,
      pair: "XAU/USD",
      lot,
      entry: currentPrice,
      currentPrice,
      slOriginal: sl,
      slCurrent: sl,
      tp,
      isLocked: false,
      floatingR: 0,
      floatingPips: 0,
      floatingUsd: 0,
      score,
      lockStatus: `QuickClose +${cfg.quickClosePips ?? 1.2}p / $${Number(cfg.quickCloseUsd ?? 0.01).toFixed(2)}`,
    });
  }

  return { opened: toOpen, ids, lot, sl, tp };
}

async function runOneMinuteGeminiCycle() {
  try {
    const bars = await getLiveBars("1");
    const currentPrice =
      lastLivePrice > 0
        ? lastLivePrice
        : bars.length
        ? bars[bars.length - 1].close
        : 3650.0;

    if (currentPrice > 0) {
      monitorPositionsWithLivePrice(currentPrice);
    }

    if (!db.isAutoExec || db.isPaused) {
      console.log(
        `[AI-1M] Dilewati (isAutoExec=${db.isAutoExec}, isPaused=${db.isPaused})`
      );
      return;
    }

    if (
      db.sessionConfig.spreadGuardEnabled &&
      db.currentSpreadPips > db.sessionConfig.maxSpreadPips
    ) {
      console.log(
        `[AI-1M] Spread ${db.currentSpreadPips} > max ${db.sessionConfig.maxSpreadPips}, dilewati.`
      );
      return;
    }

    if (!isSessionPermittedNow()) {
      console.log(`[AI-1M] Di luar sesi aktif (${getActiveSessionCodeWib()}), dilewati.`);
      return;
    }

    const entriesCount = Math.max(1, Number(db.riskConfig.entriesPerSignal || 5));
    const maxOpen = Math.max(entriesCount, Number(db.riskConfig.maxOpenTrades || 10));
    if (db.openPositions.length + entriesCount > maxOpen) {
      console.log(
        `[AI-1M] Slot posisi (${db.openPositions.length}/${maxOpen}) belum cukup untuk ${entriesCount} entry, dilewati.`
      );
      return;
    }

    const snapshot = buildSignalSnapshot(bars, currentPrice);
    let aiRes;
    try {
      aiRes = await askGeminiForExecution(snapshot);
    } catch (geminiErr) {
      console.error("[GEMINI 1M ERROR]", geminiErr.message);
      if (!AI_FALLBACK_LOCAL) return;
      aiRes = localTechnicalFallback(snapshot);
    }

    const shouldExecute =
      (aiRes.side === "BUY" || aiRes.side === "SELL") && aiRes.score >= MIN_AI_SCORE;

    db.aiEvaluation = {
      timeframe: "M1",
      score: aiRes.score,
      decision: shouldExecute ? "EXECUTE" : "SKIP",
      setupType: GEMINI_API_KEY ? `GEMINI 1M (${GEMINI_MODEL})` : "GEMINI 1M FALLBACK",
      side: aiRes.side,
      price: currentPrice,
      trend: aiRes.trend,
      sweep: aiRes.sweep,
      reasons: aiRes.reasons,
      updatedAt: new Date().toISOString(),
    };

    if (shouldExecute) {
      const execRes = executeFiveEntries(aiRes.side, aiRes.score, currentPrice);
      console.log(
        `[AI-1M] BUKA ${execRes.opened} ENTRY ${aiRes.side} @ ${currentPrice} lot=${execRes.lot} sl=${execRes.sl} tp=${execRes.tp} score=${aiRes.score} ids=${execRes.ids.join(",")}`
      );
    } else {
      db.journal.unshift({
        date: getTodayIsoWib(),
        time: getNowTimeWib(),
        timeframe: "M1",
        side: "SKIP",
        lot: 0,
        entry: currentPrice,
        slPips: 0,
        tpPips: 0,
        pips: 0,
        score: aiRes.score,
        r: 0,
        profitUsd: 0,
      });
      console.log(
        `[AI-1M] SKIP oleh AI (side=${aiRes.side}, score=${aiRes.score}, min=${MIN_AI_SCORE})`
      );
    }

    saveState(db);
  } catch (err) {
    console.error("[AI-1M CYCLE ERROR]", err.message);
  }
}

// ---------- MONITOR FLOATING PNL & QUICK-CLOSE PROFIT TIPIS ----------
function monitorPositionsWithLivePrice(currentPrice) {
  if (!currentPrice || !db.openPositions.length) return;
  let stateChanged = false;
  const remaining = [];
  const cfg = db.riskConfig;

  const quickCloseEnabled = cfg.quickCloseEnabled !== false;
  const minQuickPips = Number(cfg.quickClosePips ?? 1.2);
  const minQuickUsd = Number(cfg.quickCloseUsd ?? 0.01);

  for (const pos of db.openPositions) {
    const isBuy = pos.side === "BUY";
    const slDist = Math.abs(pos.entry - pos.slOriginal);
    const currentMove = isBuy ? currentPrice - pos.entry : pos.entry - currentPrice;
    const currentR = slDist > 0 ? currentMove / slDist : 0;
    const movePips = currentMove * 10; // XAU/USD: 0.10 = 1 pip

    // Kalkulasi floating USD konsisten per lot (0.01 lot * 1 pip = $0.01 untuk XAU standar)
    const floatingUsd = Number((movePips * Number(pos.lot || 0.01) * 0.1).toFixed(2));

    pos.currentPrice = currentPrice;
    pos.floatingR = Number(currentR.toFixed(2));
    pos.floatingPips = Number(movePips.toFixed(1));
    pos.floatingUsd = floatingUsd;

    if (pos.source === "MT5") {
      remaining.push(pos);
      continue;
    }

    // Profit dikit langsung close otomatis
    const hitQuickProfit =
      quickCloseEnabled &&
      floatingUsd > 0 &&
      (movePips >= minQuickPips || floatingUsd >= minQuickUsd);

    const hitTp = isBuy ? currentPrice >= pos.tp : currentPrice <= pos.tp;
    const hitSl = isBuy ? currentPrice <= pos.slCurrent : currentPrice >= pos.slCurrent;

    if (hitQuickProfit || hitTp || hitSl) {
      const exitPrice = hitTp ? pos.tp : hitSl ? pos.slCurrent : currentPrice;
      const realizedMove = isBuy ? exitPrice - pos.entry : pos.entry - exitPrice;
      const realizedR = slDist > 0 ? Number((realizedMove / slDist).toFixed(2)) : 0;
      const realizedPips = Number((realizedMove * 10).toFixed(1));
      const slPips = Number((slDist * 10).toFixed(1));
      const tpPips = Number((Math.abs(pos.tp - pos.entry) * 10).toFixed(1));
      const profitUsd = Number(
        (realizedPips * Number(pos.lot || 0.01) * 0.1).toFixed(2)
      );

      const closeReason = hitQuickProfit
        ? "QUICK_CLOSE_PROFIT"
        : hitTp
        ? "TP_HIT"
        : pos.isLocked
        ? "PROFIT_LOCK_HIT"
        : "SL_HIT";

      db.balance = Number((db.balance + profitUsd).toFixed(2));
      db.journal.unshift({
        date: getTodayIsoWib(),
        time: getNowTimeWib(),
        timeframe: pos.timeframe || "M1",
        side: pos.side,
        lot: pos.lot,
        entry: pos.entry,
        exitPrice,
        slPips,
        tpPips,
        pips: realizedPips,
        score: pos.score || db.aiEvaluation.score || 68,
        r: realizedR,
        profitUsd,
        closeReason,
      });

      console.log(
        `[CLOSE] ${pos.id} ${pos.side} @ ${exitPrice} (${closeReason}) pips=${realizedPips} pnl=${profitUsd >= 0 ? "+" : ""}${profitUsd} USD | Bal=${db.balance}`
      );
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

// ---------- HTTP SERVER & ROUTER NATIVE NODE.JS ----------
const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = urlObj.pathname;

  try {
    // 1. Health Check & Root
    if (req.method === "GET" && pathname === "/health") {
      return sendJson(res, 200, { ok: true, status: "HEALTHY" });
    }

    if (req.method === "GET" && pathname === "/") {
      const indexPath = path.join(__dirname, "index.html");
      if (fs.existsSync(indexPath)) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return fs.createReadStream(indexPath).pipe(res);
      }
      return sendJson(res, 200, {
        ok: true,
        service: "AI Trading Terminal & Gemini 1M 5-Entry Quick-Close",
        status: "RUNNING",
        mt5Connected: Date.now() - lastMt5TickAt < 20000,
        serverTimeWib: getNowTimeWib(),
      });
    }

    // 2. Endpoint MT5 Heartbeat
    if (req.method === "POST" && pathname === "/api/mt5/heartbeat") {
      const { livePrice, spreadPips, balance, syncBalance } = await readJsonBody(req);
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
      return sendJson(res, 200, { ok: true });
    }

    // 3. Endpoint MT5 Signal & Order
    if (req.method === "POST" && pathname === "/api/mt5/signal") {
      const p = await readJsonBody(req);
      const tfLabel = String(p.timeframe || "M1").toUpperCase();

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
        return sendJson(res, 200, { ok: true });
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
            lot: Number(p.lot || 0.01),
            entry: Number(p.price || lastLivePrice),
            currentPrice: Number(p.price || lastLivePrice),
            slOriginal: Number(p.sl || 0),
            slCurrent: Number(p.sl || 0),
            tp: Number(p.tp || 0),
            isLocked: false,
            floatingR: 0,
            floatingUsd: 0,
            score: Number(p.score || 75),
            lockStatus: `MT5 Live • QuickClose`,
          });
        }
      }

      saveState(db);
      return sendJson(res, 200, { ok: true });
    }

    // 4. Endpoint MT5 ProfitLock
    if (req.method === "POST" && pathname === "/api/mt5/trade-locked") {
      const { ticket, slCurrent, lockSecureR } = await readJsonBody(req);
      const id = String(ticket || "");
      const pos = db.openPositions.find((p) => String(p.id) === id);
      if (pos) {
        if (typeof slCurrent === "number" && slCurrent > 0) pos.slCurrent = slCurrent;
        pos.isLocked = true;
        pos.lockStatus = `MT5 ProfitLock +${lockSecureR ?? db.riskConfig.lockSecureR}R Secured`;
        saveState(db);
      }
      return sendJson(res, 200, { ok: true });
    }

    // 5. Endpoint MT5 Trade Closed
    if (req.method === "POST" && pathname === "/api/mt5/trade-closed") {
      const p = await readJsonBody(req);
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
        timeframe: String(p.timeframe || "M1").toUpperCase(),
        side: p.side || "BUY",
        lot: Number(p.lot || 0.01),
        entry: Number(p.entry || 0),
        exitPrice: Number(p.exitPrice || 0),
        slPips: Number(p.slPips || 12),
        tpPips: Number(p.tpPips || 18),
        pips: Number(p.pips || 0),
        score: Number(p.score || 75),
        r: Number(p.r || 0),
        profitUsd: Number(p.profitUsd || 0),
        closeReason: p.closeReason || "MT5_CLOSED",
      });

      saveState(db);
      return sendJson(res, 200, { ok: true });
    }

    // 6. Endpoint Import Backtest MT5
    if (req.method === "POST" && pathname === "/api/import-backtest") {
      const { trades, replaceExisting } = await readJsonBody(req);
      if (!Array.isArray(trades) || !trades.length) {
        return sendJson(res, 400, {
          ok: false,
          message: "Format data backtest kosong atau tidak valid.",
        });
      }

      const normalized = trades.map((t) => ({
        date: t.date || getTodayIsoWib(),
        time: t.time || "12:00",
        timeframe: String(t.timeframe || "M1").toUpperCase(),
        side: t.side || "BUY",
        lot: Number(t.lot || 0.01),
        entry: Number(t.entry || 0),
        exitPrice: Number(t.exitPrice || 0),
        slPips: Number(t.slPips || 12),
        tpPips: Number(t.tpPips || 18),
        pips: Number(t.pips || 0),
        score: Number(t.score || 75),
        r: Number(t.r || 0),
        profitUsd: Number(t.profitUsd || 0),
        closeReason: "MT5_BACKTEST",
      }));

      db.journal = replaceExisting ? normalized : [...normalized, ...db.journal];
      saveState(db);
      return sendJson(res, 200, { ok: true, importedCount: normalized.length, state: db });
    }

    // 7. Endpoint Login Website
    if (req.method === "POST" && pathname === "/api/login") {
      const { email, password } = await readJsonBody(req);
      if (
        String(email || "").trim().toLowerCase() === TERMINAL_EMAIL.toLowerCase() &&
        String(password || "") === TERMINAL_PASSWORD
      ) {
        return sendJson(res, 200, { ok: true, token: "vps-session-valid" });
      }
      return sendJson(res, 401, { ok: false, message: "Email atau password tidak valid." });
    }

    // 8. Endpoint State Website
    if (req.method === "GET" && pathname === "/api/state") {
      const tf = String(urlObj.searchParams.get("tf") || "1");
      const bars = await getLiveBars(tf);
      const livePrice =
        lastLivePrice > 0 ? lastLivePrice : bars.length ? bars[bars.length - 1].close : 0;

      if (livePrice > 0) {
        monitorPositionsWithLivePrice(livePrice);
        if (!db.aiEvaluation.price) db.aiEvaluation.price = livePrice;
      }

      return sendJson(res, 200, {
        ok: true,
        serverTimeWib: getNowTimeWib(),
        mt5Connected: Date.now() - lastMt5TickAt < 20000,
        livePrice,
        bars,
        marketCondition: getMarketCondition(bars),
        state: db,
      });
    }

    // 9. Endpoint Simpan Pengaturan
    if (req.method === "POST" && pathname === "/api/settings") {
      const { riskConfig, sessionConfig, newsConfig, initialBalance, currentSpreadPips } =
        await readJsonBody(req);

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
      return sendJson(res, 200, { ok: true, state: db });
    }

    // 10. Endpoint Mode Auto / Pause
    if (req.method === "POST" && pathname === "/api/mode") {
      const { isAutoExec, isPaused } = await readJsonBody(req);
      if (typeof isAutoExec === "boolean") db.isAutoExec = isAutoExec;
      if (typeof isPaused === "boolean") db.isPaused = isPaused;
      saveState(db);
      return sendJson(res, 200, { ok: true, state: db });
    }

    // 11. Endpoint Trigger Siklus 1 Menit Manual
    if (req.method === "POST" && pathname === "/api/ai/run-now") {
      await runOneMinuteGeminiCycle();
      return sendJson(res, 200, { ok: true, state: db });
    }

    // 12. Endpoint Order Manual Website (Buka 5 entry sekaligus)
    if (req.method === "POST" && pathname === "/api/trade/manual") {
      const { action, timeframe } = await readJsonBody(req);
      const tfLabel = timeframe || "M1";
      const bars = await getLiveBars("1");
      const currentPrice =
        lastLivePrice > 0
          ? lastLivePrice
          : bars.length
          ? bars[bars.length - 1].close
          : 3650.0;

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
        return sendJson(res, 200, { ok: true, state: db });
      }

      if (action !== "BUY" && action !== "SELL") {
        return sendJson(res, 400, { ok: false, message: "Aksi tidak valid." });
      }

      executeFiveEntries(action, db.aiEvaluation.score || 68, currentPrice);
      saveState(db);
      return sendJson(res, 200, { ok: true, state: db });
    }

    // 13. Endpoint Tutup Posisi Manual
    if (req.method === "POST" && pathname === "/api/trade/close") {
      const { id } = await readJsonBody(req);
      const bars = await getLiveBars("1");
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
        const profitUsd = Number(
          (realizedPips * Number(pos.lot || 0.01) * 0.1).toFixed(2)
        );

        db.balance = Number((db.balance + profitUsd).toFixed(2));
        db.journal.unshift({
          date: getTodayIsoWib(),
          time: getNowTimeWib(),
          timeframe: pos.timeframe || "M1",
          side: pos.side,
          lot: pos.lot,
          entry: pos.entry,
          exitPrice,
          slPips,
          tpPips,
          pips: realizedPips,
          score: pos.score || 68,
          r: realizedR,
          profitUsd,
          closeReason: "MANUAL_CLOSE",
        });
      }

      saveState(db);
      return sendJson(res, 200, { ok: true, state: db });
    }

    // 14. Endpoint AI Signal Umum
    if (req.method === "POST" && pathname === "/api/ai-signal") {
      const payload = await readJsonBody(req);
      const tfLabel = String(payload.timeframe || "M1").toUpperCase();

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
      return sendJson(res, 200, { ok: true, state: db });
    }

    // 15. Sajikan File Statis Frontend Jika Ada
    if (req.method === "GET") {
      const safeRelPath = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, "");
      const filePath = path.join(__dirname, safeRelPath);
      if (
        filePath.startsWith(__dirname) &&
        fs.existsSync(filePath) &&
        fs.statSync(filePath).isFile()
      ) {
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        });
        return fs.createReadStream(filePath).pipe(res);
      }
    }

    return sendJson(res, 404, { ok: false, message: "Endpoint tidak ditemukan." });
  } catch (err) {
    console.error("[SERVER ERROR]", err);
    return sendJson(res, 500, { ok: false, message: "Internal Server Error" });
  }
});

process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT EXCEPTION]", err.message);
});

process.on("unhandledRejection", (reason) => {
  console.error("[UNHANDLED REJECTION]", reason);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    `[AI TERMINAL] 1M 5-Entry Quick-Close aktif di http://0.0.0.0:${PORT} | State: ${STATE_FILE} | Gemini: ${
      GEMINI_API_KEY ? "ADA" : "FALLBACK"
    }`
  );
  setInterval(runOneMinuteGeminiCycle, AUTO_CYCLE_MS);
  setInterval(async () => {
    const bars = await getLiveBars("1");
    const px = lastLivePrice > 0 ? lastLivePrice : bars.length ? bars[bars.length - 1].close : 0;
    if (px > 0) monitorPositionsWithLivePrice(px);
  }, MONITOR_TICK_MS);
  setTimeout(runOneMinuteGeminiCycle, 3000);
});
