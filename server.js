import http from "http";
import fs from "fs";
import path from "path";
import { URL, fileURLToPath } from "url";
import { makeExecutor } from "./executor.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const TERMINAL_EMAIL = String(process.env.TERMINAL_EMAIL || "jessicantik@gmail.com").trim().toLowerCase();
const TERMINAL_PASSWORD = String(process.env.TERMINAL_PASSWORD || "jessicantik");
const MIN_AI_SCORE = Number(process.env.MIN_AI_SCORE || 62);
const STATE_FILE_PATH = process.env.STATE_FILE_PATH || path.join(__dirname, "data", "terminal-state.json");
const LOG_FILE_PATH = process.env.LOG_FILE_PATH || path.join(path.dirname(STATE_FILE_PATH), "terminal-events.log");
const MAX_LOG_BYTES = Number(process.env.MAX_LOG_BYTES || 5 * 1024 * 1024);

const LIVE_PRICE_API_KEY = String(process.env.LIVE_PRICE_API_KEY || "").trim();
const LIVE_PRICE_PROVIDER = String(process.env.LIVE_PRICE_PROVIDER || "twelvedata").trim().toLowerCase();
const LIVE_POLL_INTERVAL_MS = Math.max(2500, Number(process.env.LIVE_POLL_INTERVAL_MS || 4000));
const EXECUTION_MODE = String(process.env.EXECUTION_MODE || process.env.EXECUTION || "paper").trim().toLowerCase();
const BROKER_SYMBOL = String(process.env.BROKER_SYMBOL || "XAU/USD").trim();

function normalizeEnv(rawEnv) {
  const val = String(rawEnv || "").trim().toLowerCase();
  return val === "real" ? "real" : "demo";
}

function getTodayIsoWib() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Jakarta" });
}

function getNowTimeWib() {
  return new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false }).slice(0, 5);
}

function getTimestampWibFull() {
  return new Date().toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function writeVpsLog(level, category, message, meta = null) {
  const ts = getTimestampWibFull();
  const metaStr = meta && typeof meta === "object" ? ` ${JSON.stringify(meta)}` : "";
  const line = `[${ts} WIB] [${level.toUpperCase()}] [${category}] ${message}${metaStr}`;

  if (level.toUpperCase() === "ERROR") {
    console.error(line);
  } else {
    console.log(line);
  }

  try {
    const logDir = path.dirname(LOG_FILE_PATH);
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    if (fs.existsSync(LOG_FILE_PATH)) {
      const stat = fs.statSync(LOG_FILE_PATH);
      if (stat.size >= MAX_LOG_BYTES) {
        const archivePath = `${LOG_FILE_PATH}.prev`;
        if (fs.existsSync(archivePath)) fs.unlinkSync(archivePath);
        fs.renameSync(LOG_FILE_PATH, archivePath);
      }
    }
    fs.appendFileSync(LOG_FILE_PATH, `${line}\n`, "utf8");
  } catch (err) {
    console.error(`[${ts} WIB] [ERROR] [LOG_FILE] Gagal menulis log ke disk: ${err.message}`);
  }
}

function createInitialBars(basePrice = 3630.0, count = 80) {
  const nowSec = Math.floor(Date.now() / 1000);
  const currentMinuteSec = Math.floor(nowSec / 60) * 60;
  const bars = [];
  let price = basePrice;

  for (let i = count - 1; i >= 0; i--) {
    const time = currentMinuteSec - i * 60;
    const drift = (Math.sin(i * 0.35) * 1.1) + ((Math.cos(i * 0.17) - 0.35) * 0.6);
    const open = Number(price.toFixed(2));
    const close = Number((open + drift).toFixed(2));
    const high = Number((Math.max(open, close) + 0.35 + (i % 3) * 0.15).toFixed(2));
    const low = Number((Math.min(open, close) - 0.35 - ((i + 1) % 3) * 0.15).toFixed(2));
    bars.push({ time, open, high, low, close });
    price = close;
  }
  return bars;
}

function ensureBarsCurrentTime(bars, fallbackPrice) {
  const nowSec = Math.floor(Date.now() / 1000);
  const lastBar = Array.isArray(bars) && bars.length > 0 ? bars[bars.length - 1] : null;
  if (!lastBar || Math.abs(nowSec - Number(lastBar.time || 0)) > 900) {
    return createInitialBars(Number(fallbackPrice || 3630.4), 80);
  }
  return bars;
}

const DEFAULT_RISK_CONFIG = {
  lotMode: "fixed_lot",
  fixedLot: 0.01,
  riskPercent: 1.0,
  maxLot: 0.5,
  entriesPerSignal: 2,
  quickCloseEnabled: true,
  quickClosePips: 5.0,
  quickCloseUsd: 0.5,
  slPipsDefault: 10.0,
  maxLossUsdPerPos: 1.0,
  rrTarget: 1.5,
  slBufferAtr: 0.15,
  ddGuardEnabled: true,
  maxDailyLossR: 3.0,
  maxDailyLossPct: 5.0,
  maxConsecLoss: 3,
  maxOpenTrades: 10,
  profitLockEnabled: true,
  lockTriggerR: 0.6,
  lockSecureR: 0.3,
};

function createDefaultAccountState(env = "demo", baseBalance = 100) {
  return {
    broker: "exness",
    env,
    isAutoExec: true,
    isPaused: false,
    syncBalanceFromBroker: true,
    initialBalance: baseBalance,
    balance: baseBalance,
    equity: baseBalance,
    currentSpreadPips: 1.8,
    brokerAccount: {
      broker: "exness",
      env,
      balance: baseBalance,
      equity: baseBalance,
      syncBalanceFromBroker: true,
      lastSyncAt: null,
    },
    riskConfig: { ...DEFAULT_RISK_CONFIG },
    openPositions: [],
    journal: [],
    lastAutoSignalAt: 0,
  };
}

const DEFAULT_STATE = {
  broker: "exness",
  activeEnv: "demo",
  livePrice: 3630.4,
  sessionConfig: {
    enabled: false,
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
    events: [],
  },
  aiEvaluation: {
    timeframe: "M1",
    score: 65,
    decision: "VALID",
    setupType: "M1 CANDLE + STRUCTURE",
    side: "BUY",
    price: 3630.4,
    trend: "M1 Bullish",
    sweep: "Candle Verified",
    reasons: [
      "+ Analisa detail badan candle, wick penolakan, & swing high/low M1",
      `+ Minimum skor AI scalping: ${MIN_AI_SCORE}/100`,
      "+ Exness Demo/Real Sync & Twelve Data Feed aktif",
    ],
  },
  bars: createInitialBars(3630.4, 80),
  accounts: {
    demo: createDefaultAccountState("demo", 100),
    real: createDefaultAccountState("real", 100),
  },
};

let state = JSON.parse(JSON.stringify(DEFAULT_STATE));
let lastMt5HeartbeatAt = { demo: 0, real: 0 };
let lastExternalLiveAt = 0;
let lastWsTickAt = 0;
let liveFeedSource = "SIMULATION";

let tdWs = null;
let tdPingTimer = null;
let tdReconnectTimer = null;
let isShuttingDown = false;

function getAccount(env) {
  const targetEnv = normalizeEnv(env || state.activeEnv || "demo");
  if (!state.accounts || typeof state.accounts !== "object") {
    state.accounts = {
      demo: createDefaultAccountState("demo", 100),
      real: createDefaultAccountState("real", 100),
    };
  }
  if (!state.accounts[targetEnv]) {
    state.accounts[targetEnv] = createDefaultAccountState(targetEnv, 100);
  }
  const acc = state.accounts[targetEnv];
  acc.env = targetEnv;
  acc.broker = "exness";
  acc.riskConfig = { ...DEFAULT_RISK_CONFIG, ...(acc.riskConfig || {}) };
  if (!acc.brokerAccount || typeof acc.brokerAccount !== "object") {
    acc.brokerAccount = {
      broker: "exness",
      env: targetEnv,
      balance: Number(acc.balance ?? 100),
      equity: Number(acc.equity ?? acc.balance ?? 100),
      syncBalanceFromBroker: acc.syncBalanceFromBroker !== false,
      lastSyncAt: null,
    };
  }
  if (!Array.isArray(acc.openPositions)) acc.openPositions = [];
  if (!Array.isArray(acc.journal)) acc.journal = [];
  return acc;
}

function applyBrokerBalanceSync(acc, incomingBalance, incomingEquity = null) {
  const numBal = Number(incomingBalance);
  if (!Number.isFinite(numBal) || numBal < 0) return;

  const numEq =
    incomingEquity !== null && incomingEquity !== undefined && Number.isFinite(Number(incomingEquity))
      ? Number(incomingEquity)
      : numBal;

  acc.brokerAccount = {
    ...(acc.brokerAccount || {}),
    broker: "exness",
    env: acc.env,
    balance: Number(numBal.toFixed(2)),
    equity: Number(numEq.toFixed(2)),
    syncBalanceFromBroker: acc.syncBalanceFromBroker !== false,
    lastSyncAt: new Date().toISOString(),
  };

  acc.equity = Number(numEq.toFixed(2));

  if (acc.syncBalanceFromBroker !== false) {
    acc.balance = Number(numBal.toFixed(2));
    acc.initialBalance = Number(numBal.toFixed(2));
  }
}

function saveStateToDisk() {
  try {
    const dir = path.dirname(STATE_FILE_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${STATE_FILE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmpPath, STATE_FILE_PATH);
  } catch (err) {
    writeVpsLog("ERROR", "STATE_DISK", "Gagal menyimpan state ke disk", { error: err.message });
  }
}

function loadStateFromDisk() {
  try {
    if (fs.existsSync(STATE_FILE_PATH)) {
      const raw = fs.readFileSync(STATE_FILE_PATH, "utf8");
      const parsed = JSON.parse(raw);

      const legacyDemo = createDefaultAccountState("demo", Number(parsed.initialBalance ?? parsed.balance ?? 100));
      if (parsed.riskConfig) legacyDemo.riskConfig = { ...DEFAULT_RISK_CONFIG, ...parsed.riskConfig };
      if (Number.isFinite(Number(parsed.balance))) legacyDemo.balance = Number(parsed.balance);
      if (Number.isFinite(Number(parsed.initialBalance))) legacyDemo.initialBalance = Number(parsed.initialBalance);
      if (Number.isFinite(Number(parsed.currentSpreadPips))) legacyDemo.currentSpreadPips = Number(parsed.currentSpreadPips);
      if (Array.isArray(parsed.openPositions)) legacyDemo.openPositions = parsed.openPositions;
      if (Array.isArray(parsed.journal)) legacyDemo.journal = parsed.journal;
      if (parsed.lastAutoSignalAt) legacyDemo.lastAutoSignalAt = Number(parsed.lastAutoSignalAt);

      state = {
        ...JSON.parse(JSON.stringify(DEFAULT_STATE)),
        ...parsed,
        activeEnv: normalizeEnv(parsed.activeEnv || parsed.brokerEnv || "demo"),
        sessionConfig: {
          ...DEFAULT_STATE.sessionConfig,
          ...(parsed.sessionConfig || {}),
        },
        newsConfig: {
          ...DEFAULT_STATE.newsConfig,
          ...(parsed.newsConfig || {}),
        },
        aiEvaluation: {
          ...DEFAULT_STATE.aiEvaluation,
          ...(parsed.aiEvaluation || {}),
        },
        accounts: {
          demo: parsed.accounts?.demo ? { ...legacyDemo, ...parsed.accounts.demo } : legacyDemo,
          real: parsed.accounts?.real
            ? { ...createDefaultAccountState("real", 100), ...parsed.accounts.real }
            : createDefaultAccountState("real", 100),
        },
      };

      getAccount("demo");
      getAccount("real");
      state.bars = ensureBarsCurrentTime(state.bars, state.livePrice);

      writeVpsLog("INFO", "STATE_DISK", "State berhasil dimuat dari disk", {
        path: STATE_FILE_PATH,
        activeEnv: state.activeEnv,
        demoBalance: state.accounts.demo.balance,
        realBalance: state.accounts.real.balance,
      });
    } else {
      saveStateToDisk();
      writeVpsLog("INFO", "STATE_DISK", "File state baru dibuat dengan konfigurasi default", { path: STATE_FILE_PATH });
    }
  } catch (err) {
    writeVpsLog("ERROR", "STATE_DISK", "Gagal memuat state dari disk, memakai default", { error: err.message });
  }
}

function calcEma(values, period) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const k = 2 / (period + 1);
  let ema = Number(values[0]);
  for (let i = 1; i < values.length; i++) {
    ema = Number(values[i]) * k + ema * (1 - k);
  }
  return ema;
}

function evaluateM1ScalpSetup(bars, currentPrice) {
  const safeBars = Array.isArray(bars) ? bars : [];
  const price = Number(currentPrice);
  const closes = safeBars.map((b) => Number(b.close));
  if (closes.length > 0) {
    closes[closes.length - 1] = price;
  }

  const recentClosedBars = safeBars.slice(-12, -1);
  const lastClosed = safeBars[safeBars.length - 2] || safeBars[safeBars.length - 1] || {
    open: price,
    high: price,
    low: price,
    close: price,
  };
  const prevClosed = safeBars[safeBars.length - 3] || lastClosed;
  const liveBar = safeBars[safeBars.length - 1] || lastClosed;

  const ema9 = calcEma(closes.slice(-25), 9);
  const ema21 = calcEma(closes.slice(-45), 21);

  const swingHigh = recentClosedBars.length
    ? Math.max(...recentClosedBars.map((b) => Number(b.high)))
    : Number(lastClosed.high);
  const swingLow = recentClosedBars.length
    ? Math.min(...recentClosedBars.map((b) => Number(b.low)))
    : Number(lastClosed.low);

  const cOpen = Number(lastClosed.open);
  const cClose = Number(lastClosed.close);
  const cHigh = Number(lastClosed.high);
  const cLow = Number(lastClosed.low);
  const bodySize = Math.abs(cClose - cOpen);
  const totalRange = Math.max(0.01, cHigh - cLow);
  const bodyRatio = bodySize / totalRange;
  const upperWick = Math.max(0, cHigh - Math.max(cOpen, cClose));
  const lowerWick = Math.max(0, Math.min(cOpen, cClose) - cLow);
  const isBullCandle = cClose > cOpen;
  const isBearCandle = cClose < cOpen;

  const liveMove = price - Number(liveBar.open);
  const prevMove = Number(prevClosed.close) - Number(prevClosed.open);

  let bullScore = 15;
  let bearScore = 15;
  const reasons = [];

  if (isBullCandle && bodyRatio >= 0.55 && bodySize >= 0.15) {
    bullScore += 22;
    reasons.push(`+ Candle M1 close bullish solid (body ${(bodyRatio * 100).toFixed(0)}%)`);
  } else if (isBearCandle && bodyRatio >= 0.55 && bodySize >= 0.15) {
    bearScore += 22;
    reasons.push(`+ Candle M1 close bearish solid (body ${(bodyRatio * 100).toFixed(0)}%)`);
  } else {
    reasons.push("- Candle M1 terakhir doji / body kecil (kurang dorongan)");
  }

  if (lowerWick > bodySize * 1.3 && lowerWick >= 0.25 && price >= cClose - 0.12) {
    bullScore += 18;
    reasons.push(`+ Rejection bawah kuat (${lowerWick.toFixed(2)} pts) menahan penurunan`);
  }
  if (upperWick > bodySize * 1.3 && upperWick >= 0.25 && price <= cClose + 0.12) {
    bearScore += 18;
    reasons.push(`+ Rejection atas kuat (${upperWick.toFixed(2)} pts) menahan kenaikan`);
  }

  if (ema9 > ema21 + 0.06 && price >= ema9 - 0.15) {
    bullScore += 20;
    reasons.push(`+ Tren naik M1 rapi (EMA9 ${ema9.toFixed(2)} > EMA21 ${ema21.toFixed(2)})`);
  } else if (ema9 < ema21 - 0.06 && price <= ema9 + 0.15) {
    bearScore += 20;
    reasons.push(`+ Tren turun M1 rapi (EMA9 ${ema9.toFixed(2)} < EMA21 ${ema21.toFixed(2)})`);
  } else {
    reasons.push("- Harga jauh dari EMA9 atau EMA9/EMA21 saling silang");
  }

  const nearSwingLow = price <= swingLow + 0.15;
  const nearSwingHigh = price >= swingHigh - 0.15;

  if (nearSwingLow && liveMove <= 0) {
    bearScore -= 25;
    reasons.push(`- Harga dekat swing low ${swingLow.toFixed(2)} (rawan pantulan/SL SELL)`);
  } else if (!nearSwingLow && isBearCandle && liveMove < 0.1) {
    bearScore += 12;
  }

  if (nearSwingHigh && liveMove >= 0) {
    bullScore -= 25;
    reasons.push(`- Harga dekat swing high ${swingHigh.toFixed(2)} (rawan koreksi/SL BUY)`);
  } else if (!nearSwingHigh && isBullCandle && liveMove > -0.1) {
    bullScore += 12;
  }

  if (isBearCandle && prevMove < -0.1 && liveMove < -0.05) {
    bullScore = Math.max(10, bullScore - 20);
    reasons.push("- Tekanan turun beruntun aktif, BUY ditahan agar tidak melawan arus");
  } else if (isBullCandle && prevMove > 0.1 && liveMove > 0.05) {
    bearScore = Math.max(10, bearScore - 20);
    reasons.push("- Tekanan naik beruntun aktif, SELL ditahan agar tidak melawan arus");
  }

  const side = bearScore > bullScore ? "SELL" : "BUY";
  const rawScore = Math.max(bullScore, bearScore);
  const score = Math.min(94, Math.max(25, rawScore));
  const decision = score >= MIN_AI_SCORE ? "VALID" : "SKIP";

  return {
    timeframe: "M1",
    score,
    decision,
    setupType: "M1 CANDLE + STRUCTURE",
    side,
    price: Number(price.toFixed(2)),
    trend: side === "SELL" ? "M1 Bearish" : "M1 Bullish",
    sweep: nearSwingLow ? "Near Swing Low" : nearSwingHigh ? "Near Swing High" : "Candle Verified",
    reasons: reasons.slice(0, 4),
  };
}

function calcFloatingMetrics(acc, pos, currentPrice) {
  const entry = Number(pos.entry);
  const lot = Number(pos.lot || 0.01);
  const diffPoints = pos.side === "BUY" ? currentPrice - entry : entry - currentPrice;
  const pips = diffPoints * 10;
  const floatingUsd = diffPoints * 100 * lot;
  const slPips = Math.max(0.5, Number(pos.slPips || acc.riskConfig.slPipsDefault || 10));
  const slUsd = Math.max(0.01, slPips * 0.1 * 100 * lot);
  const floatingR = floatingUsd / slUsd;
  return { pips, floatingUsd, floatingR, slUsd };
}

function getDailyStats(acc) {
  const today = getTodayIsoWib();
  const todayClosed = acc.journal.filter((j) => j.date === today && j.side !== "SKIP" && Number(j.r || 0) !== 0);
  const dailyR = todayClosed.reduce((accSum, t) => accSum + Number(t.r || 0), 0);
  const dailyUsd = todayClosed.reduce((accSum, t) => accSum + Number(t.profitUsd || 0), 0);
  const base = Number(acc.initialBalance || acc.balance || 100);
  const dailyPct = base > 0 ? (dailyUsd / base) * 100 : 0;

  let consecLosses = 0;
  for (let i = 0; i < todayClosed.length; i++) {
    if (Number(todayClosed[i].r || 0) < 0) consecLosses++;
    else break;
  }
  return { dailyR, dailyPct, consecLosses };
}

function getSessionStatusWib() {
  const cfg = state.sessionConfig;
  if (!cfg.enabled) return { ok: true, label: "24H Open" };

  const wibTime = getNowTimeWib();
  const [hh, mm] = wibTime.split(":").map(Number);
  const nowMin = hh * 60 + mm;

  const inAsia = cfg.asia && nowMin >= 6 * 60 && nowMin < 14 * 60;
  const inLondon = cfg.london && nowMin >= 14 * 60 && nowMin < 22 * 60;
  const inNy = cfg.newYork && (nowMin >= 19 * 60 || nowMin < 3 * 60);

  const [sh, sm] = String(cfg.customStartWib || "00:00").split(":").map(Number);
  const [eh, em] = String(cfg.customEndWib || "23:59").split(":").map(Number);
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  const inCustom = startMin <= endMin ? nowMin >= startMin && nowMin <= endMin : nowMin >= startMin || nowMin <= endMin;

  if (inLondon && inNy) return { ok: true, label: "London/NY" };
  if (inLondon) return { ok: true, label: "London" };
  if (inNy) return { ok: true, label: "New York" };
  if (inAsia) return { ok: true, label: "Asia" };
  if (inCustom) return { ok: true, label: "Custom WIB" };
  return { ok: false, label: `Closed (${wibTime} WIB)` };
}

function checkGuards(acc) {
  const rCfg = acc.riskConfig;
  const sCfg = state.sessionConfig;
  const { dailyR, dailyPct, consecLosses } = getDailyStats(acc);

  if (rCfg.ddGuardEnabled) {
    if (dailyR <= -Math.abs(Number(rCfg.maxDailyLossR || 3.0))) {
      return { blocked: true, reason: `Daily Loss Limit (${dailyR.toFixed(2)}R)` };
    }
    if (dailyPct <= -Math.abs(Number(rCfg.maxDailyLossPct || 5.0))) {
      return { blocked: true, reason: `Daily DD (${dailyPct.toFixed(2)}%)` };
    }
    if (consecLosses >= Number(rCfg.maxConsecLoss || 3)) {
      return { blocked: true, reason: `Max SL Beruntun (${consecLosses}x SL)` };
    }
    if (acc.openPositions.length >= Number(rCfg.maxOpenTrades || 10)) {
      return { blocked: true, reason: `Max Posisi Aktif (${acc.openPositions.length}/${rCfg.maxOpenTrades})` };
    }
  }

  if (sCfg.spreadGuardEnabled && Number(acc.currentSpreadPips) > Number(sCfg.maxSpreadPips || 3.5)) {
    return { blocked: true, reason: `Spread Tinggi (${acc.currentSpreadPips}p > ${sCfg.maxSpreadPips}p)` };
  }

  const sess = getSessionStatusWib();
  if (!sess.ok) {
    return { blocked: true, reason: `Sesi Tutup (${sess.label})` };
  }

  return { blocked: false, reason: "" };
}

function computeLot(acc, slPips) {
  const cfg = acc.riskConfig;
  if (cfg.lotMode === "fixed_lot") {
    return Number(Math.max(0.01, Number(cfg.fixedLot || 0.01)).toFixed(2));
  }
  const riskMoney = Number(acc.balance || 100) * (Number(cfg.riskPercent || 1.0) / 100);
  const slUsdPerLot = Math.max(0.1, Number(slPips || 10) * 0.1 * 100);
  let lot = riskMoney / slUsdPerLot;
  lot = Math.min(lot, Number(cfg.maxLot || 0.5));
  return Number(Math.max(0.01, lot).toFixed(2));
}

function closeSinglePositionToJournal(acc, pos, closePrice, pips, realizedUsd, reasonLabel) {
  const lot = Number(pos.lot || 0.01);
  const slPips = Math.max(0.5, Number(pos.slPips || acc.riskConfig.slPipsDefault || 10));
  const slUsd = Math.max(0.01, slPips * 0.1 * 100 * lot);
  const roundedUsd = Number(realizedUsd.toFixed(2));
  const realizedR = Number((roundedUsd / slUsd).toFixed(2));

  acc.balance = Number((Number(acc.balance) + roundedUsd).toFixed(2));
  acc.equity = Number((Number(acc.equity ?? acc.balance) + roundedUsd).toFixed(2));
  if (acc.syncBalanceFromBroker !== false && acc.brokerAccount) {
    acc.brokerAccount.balance = acc.balance;
    acc.brokerAccount.equity = acc.equity;
  }

  acc.journal.unshift({
    id: pos.id,
    env: acc.env,
    pair: pos.pair || "XAU/USD",
    leg: pos.leg || "",
    timeframe: pos.timeframe || "M1",
    side: pos.side,
    lot,
    entry: Number(pos.entry),
    closePrice: Number(closePrice.toFixed(2)),
    slPips,
    tpPips: Number(pos.tpPips || 15),
    pips: Number(pips.toFixed(1)),
    score: Number(pos.score || state.aiEvaluation.score || 75),
    r: realizedR,
    profitUsd: roundedUsd,
    closeReason: reasonLabel,
    date: getTodayIsoWib(),
    time: getNowTimeWib(),
  });

  writeVpsLog(
    roundedUsd >= 0 ? "INFO" : "WARN",
    "CLOSE_POS",
    `[${acc.env.toUpperCase()}] Posisi ${pos.side} ${pos.leg || pos.id} ditutup (${reasonLabel})`,
    {
      id: pos.id,
      entry: pos.entry,
      closePrice: Number(closePrice.toFixed(2)),
      pips: Number(pips.toFixed(1)),
      profitUsd: roundedUsd,
      r: realizedR,
      balance: acc.balance,
    }
  );
}

function monitorAccountPositions(acc, currentPrice) {
  const cfg = acc.riskConfig || {};
  const quickCloseEnabled = cfg.quickCloseEnabled !== false;
  const targetUsdPerSinglePos = Number(cfg.quickCloseUsd ?? 0.5);
  const minQuickPips = Number(cfg.quickClosePips ?? 5.0);
  const slPipsDefault = Math.max(0.5, Number(cfg.slPipsDefault ?? 10.0));
  const maxLossUsdPerPos = Number(cfg.maxLossUsdPerPos ?? 0);
  const lockEnabled = Boolean(cfg.profitLockEnabled);
  const lockTriggerR = Number(cfg.lockTriggerR ?? 0.6);
  const lockSecureR = Number(cfg.lockSecureR ?? 0.3);

  let changed = false;
  const stillOpen = [];

  for (const pos of acc.openPositions) {
    const { pips, floatingUsd, floatingR } = calcFloatingMetrics(acc, pos, currentPrice);
    const entry = Number(pos.entry);
    const slPips = Math.max(0.5, Number(pos.slPips || slPipsDefault));
    const slPoints = slPips / 10;
    const hardSlPrice = pos.side === "BUY" ? entry - slPoints : entry + slPoints;
    const tpPrice = Number(
      pos.tp || (pos.side === "BUY" ? entry + (Number(pos.tpPips || 15) / 10) : entry - (Number(pos.tpPips || 15) / 10))
    );

    if (maxLossUsdPerPos > 0 && floatingUsd <= -Math.abs(maxLossUsdPerPos)) {
      const cappedLoss = -Math.min(Math.abs(floatingUsd), Math.abs(maxLossUsdPerPos));
      const cappedPips = -(Math.abs(cappedLoss) / (100 * Number(pos.lot || 0.01))) * 10;
      closeSinglePositionToJournal(acc, pos, currentPrice, Number(cappedPips.toFixed(1)), cappedLoss, "MAX_LOSS_PER_POS");
      changed = true;
      continue;
    }

    const hitSl = pos.side === "BUY" ? currentPrice <= hardSlPrice : currentPrice >= hardSlPrice;
    if (hitSl) {
      const lossUsd = -Math.abs(slPips * 0.1 * 100 * Number(pos.lot || 0.01));
      closeSinglePositionToJournal(acc, pos, hardSlPrice, -slPips, lossUsd, "STOP_LOSS");
      changed = true;
      continue;
    }

    const hitSinglePosTp =
      quickCloseEnabled &&
      targetUsdPerSinglePos > 0 &&
      floatingUsd >= targetUsdPerSinglePos &&
      pips >= minQuickPips;

    if (hitSinglePosTp) {
      closeSinglePositionToJournal(acc, pos, currentPrice, Number(pips.toFixed(1)), Number(floatingUsd.toFixed(2)), "TP_PER_POS");
      changed = true;
      continue;
    }

    const hitFullTp = pos.side === "BUY" ? currentPrice >= tpPrice : currentPrice <= tpPrice;
    if (hitFullTp) {
      closeSinglePositionToJournal(acc, pos, tpPrice, Number(pips.toFixed(1)), Number(floatingUsd.toFixed(2)), "TP_TARGET");
      changed = true;
      continue;
    }

    if (lockEnabled && lockTriggerR > lockSecureR && floatingR >= lockTriggerR) {
      const lockOffsetPoints = (lockSecureR * slPips) / 10;
      const newSl = pos.side === "BUY" ? entry + lockOffsetPoints : entry - lockOffsetPoints;
      if (pos.side === "BUY" && newSl > Number(pos.slCurrent)) {
        pos.slCurrent = Number(newSl.toFixed(2));
        pos.lockStatus = `LOCKED +${lockSecureR}R`;
        changed = true;
      } else if (pos.side === "SELL" && newSl < Number(pos.slCurrent)) {
        pos.slCurrent = Number(newSl.toFixed(2));
        pos.lockStatus = `LOCKED +${lockSecureR}R`;
        changed = true;
      }
    } else if (!pos.lockStatus) {
      pos.lockStatus = "ACTIVE";
    }

    pos.floatingUsd = Number(floatingUsd.toFixed(2));
    pos.floatingR = Number(floatingR.toFixed(2));
    stillOpen.push(pos);
  }

  if (changed || stillOpen.length !== acc.openPositions.length) {
    acc.openPositions = stillOpen;
    return true;
  }
  return false;
}

function monitorAllAccountsPositions(currentPrice) {
  const dChanged = monitorAccountPositions(getAccount("demo"), currentPrice);
  const rChanged = monitorAccountPositions(getAccount("real"), currentPrice);
  if (dChanged || rChanged) {
    saveStateToDisk();
  }
}

async function dispatchToExecutor(acc, pos) {
  if (EXECUTION_MODE !== "metaapi") return null;
  const prevAccountId = process.env.METAAPI_ACCOUNT_ID;
  const prevLotSize = process.env.LOT_SIZE;
  const prevSymbol = process.env.BROKER_SYMBOL;

  const envSpecificAccountId =
    acc.env === "real"
      ? process.env.METAAPI_ACCOUNT_ID_REAL || process.env.METAAPI_ACCOUNT_ID
      : process.env.METAAPI_ACCOUNT_ID_DEMO || process.env.METAAPI_ACCOUNT_ID;

  if (envSpecificAccountId) process.env.METAAPI_ACCOUNT_ID = envSpecificAccountId;
  process.env.LOT_SIZE = String(pos.lot);
  process.env.BROKER_SYMBOL = BROKER_SYMBOL;

  try {
    const exec = makeExecutor("metaapi");
    const res = await exec.open({
      id: pos.id,
      pair: pos.pair || "XAU/USD",
      side: pos.side,
      entry: pos.entry,
      sl: pos.slCurrent,
      tp1: pos.tp,
    });
    return res;
  } finally {
    if (prevAccountId !== undefined) process.env.METAAPI_ACCOUNT_ID = prevAccountId;
    else delete process.env.METAAPI_ACCOUNT_ID;
    if (prevLotSize !== undefined) process.env.LOT_SIZE = prevLotSize;
    else delete process.env.LOT_SIZE;
    if (prevSymbol !== undefined) process.env.BROKER_SYMBOL = prevSymbol;
    else delete process.env.BROKER_SYMBOL;
  }
}

async function openSignalPositions(env, side, tfLabel = "M1", scoreOverride = null, customEntries = null, sourceMode = "AUTO") {
  const acc = getAccount(env);

  if (side === "SKIP") {
    acc.journal.unshift({
      id: `skip_${Date.now()}`,
      env: acc.env,
      pair: "XAU/USD",
      timeframe: tfLabel,
      side: "SKIP",
      lot: 0,
      entry: Number(state.livePrice || 3630.4),
      slPips: 0,
      tpPips: 0,
      pips: 0,
      score: Number(scoreOverride ?? state.aiEvaluation.score ?? 50),
      r: 0,
      profitUsd: 0,
      date: getTodayIsoWib(),
      time: getNowTimeWib(),
    });
    saveStateToDisk();
    return { ok: true, opened: 0 };
  }

  const guard = checkGuards(acc);
  if (guard.blocked) {
    writeVpsLog("WARN", "GUARD_BLOCK", `[${acc.env.toUpperCase()}] Entry ${side} ditahan: ${guard.reason}`, { mode: sourceMode });
    return { ok: false, blocked: true, reason: guard.reason };
  }

  const cfg = acc.riskConfig;
  const maxOpen = Number(cfg.maxOpenTrades || 10);
  const availableSlots = Math.max(0, maxOpen - acc.openPositions.length);
  if (availableSlots <= 0) {
    return { ok: false, blocked: true, reason: `Max Posisi Aktif (${maxOpen})` };
  }

  const entriesCount = Math.min(
    availableSlots,
    Math.max(1, Number(customEntries ?? cfg.entriesPerSignal ?? 2))
  );
  const slPips = Math.max(0.5, Number(cfg.slPipsDefault ?? 10.0));
  const tpPips = Number((slPips * Number(cfg.rrTarget || 1.5)).toFixed(1));
  const lot = computeLot(acc, slPips);
  const entryPrice = Number(state.livePrice || 3630.4);
  const score = Number(scoreOverride ?? state.aiEvaluation.score ?? 75);

  const slDelta = slPips / 10;
  const tpDelta = tpPips / 10;
  const slPrice = side === "BUY" ? entryPrice - slDelta : entryPrice + slDelta;
  const tpPrice = side === "BUY" ? entryPrice + tpDelta : entryPrice - tpDelta;

  const created = [];
  for (let i = 1; i <= entriesCount; i++) {
    const pos = {
      id: `pos_${acc.env}_${Date.now()}_${i}_${Math.floor(Math.random() * 1000)}`,
      env: acc.env,
      pair: "XAU/USD",
      leg: entriesCount > 1 ? `Leg ${i}/${entriesCount}` : "Single",
      timeframe: tfLabel,
      side,
      lot,
      entry: Number(entryPrice.toFixed(2)),
      slCurrent: Number(slPrice.toFixed(2)),
      tp: Number(tpPrice.toFixed(2)),
      slPips,
      tpPips,
      score,
      floatingUsd: 0,
      floatingR: 0,
      lockStatus: "ACTIVE",
      openedAt: new Date().toISOString(),
    };

    if (EXECUTION_MODE === "metaapi" && sourceMode !== "AUTO_M1_SIM") {
      try {
        const execInfo = await dispatchToExecutor(acc, pos);
        if (execInfo?.note) pos.brokerNote = execInfo.note;
      } catch (err) {
        writeVpsLog("ERROR", "EXECUTOR", `Gagal kirim order ke MetaApi (${acc.env}): ${err.message}`);
      }
    }

    acc.openPositions.push(pos);
    created.push(pos);
  }

  state.aiEvaluation = {
    ...state.aiEvaluation,
    timeframe: tfLabel,
    side,
    price: entryPrice,
    score,
    decision: score >= MIN_AI_SCORE ? "VALID" : "CAUTION",
  };

  saveStateToDisk();
  writeVpsLog("INFO", "OPEN_POS", `[${acc.env.toUpperCase()}] Membuka ${created.length} posisi ${side} (${sourceMode})`, {
    entry: Number(entryPrice.toFixed(2)),
    lot,
    slPips,
    tpPips,
    score,
    feed: liveFeedSource,
  });
  return { ok: true, opened: created.length, positions: created };
}

function applyIncomingPrice(newPrice, sourceName = "TWELVEDATA_WS") {
  const numericPrice = Number(newPrice);
  if (!Number.isFinite(numericPrice) || numericPrice <= 100) return;

  state.bars = ensureBarsCurrentTime(state.bars, numericPrice);
  const prevPrice = Number(state.livePrice || numericPrice);
  state.livePrice = Number(numericPrice.toFixed(2));
  liveFeedSource = sourceName;
  if (sourceName !== "SIMULATION" && sourceName !== "MICRO_TICK") {
    lastExternalLiveAt = Date.now();
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const currentMinuteSec = Math.floor(nowSec / 60) * 60;
  const lastBar = state.bars[state.bars.length - 1];

  if (!lastBar || lastBar.time < currentMinuteSec) {
    state.bars.push({
      time: currentMinuteSec,
      open: prevPrice,
      high: Number(Math.max(prevPrice, state.livePrice).toFixed(2)),
      low: Number(Math.min(prevPrice, state.livePrice).toFixed(2)),
      close: state.livePrice,
    });
    if (state.bars.length > 200) state.bars.shift();
  } else {
    lastBar.close = state.livePrice;
    lastBar.high = Number(Math.max(lastBar.high, state.livePrice).toFixed(2));
    lastBar.low = Number(Math.min(lastBar.low, state.livePrice).toFixed(2));
  }

  const evalM1 = evaluateM1ScalpSetup(state.bars, state.livePrice);
  state.aiEvaluation = evalM1;

  for (const envName of ["demo", "real"]) {
    const acc = getAccount(envName);
    const mt5Recent = Date.now() - (lastMt5HeartbeatAt[envName] || 0) < 10000;
    if (
      !mt5Recent &&
      acc.isAutoExec &&
      !acc.isPaused &&
      acc.openPositions.length === 0 &&
      Date.now() - Number(acc.lastAutoSignalAt || 0) >= 45000
    ) {
      const guard = checkGuards(acc);
      if (!guard.blocked && evalM1.decision === "VALID" && evalM1.score >= MIN_AI_SCORE) {
        acc.lastAutoSignalAt = Date.now();
        openSignalPositions(envName, evalM1.side, "M1", evalM1.score, null, "AUTO_M1");
      }
    }
  }

  monitorAllAccountsPositions(state.livePrice);
}

/* ================= TWELVE DATA REALTIME WEBSOCKET + REST BACKUP ================= */
function connectTwelveDataWebSocket() {
  if (!LIVE_PRICE_API_KEY || isShuttingDown) return;
  if (typeof globalThis.WebSocket !== "function") {
    writeVpsLog("WARN", "TD_WS", "Native WebSocket tidak tersedia di runtime ini, mengandalkan REST feed");
    return;
  }

  if (tdWs) {
    try { tdWs.close(); } catch {}
    tdWs = null;
  }
  if (tdPingTimer) {
    clearInterval(tdPingTimer);
    tdPingTimer = null;
  }

  const wsUrl = `wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(LIVE_PRICE_API_KEY)}`;
  writeVpsLog("INFO", "TD_WS", "Menghubungkan ke Twelve Data Real-Time WebSocket...");

  const ws = new globalThis.WebSocket(wsUrl);
  tdWs = ws;

  ws.addEventListener("open", () => {
    writeVpsLog("INFO", "TD_WS", "Terhubung ke Twelve Data WebSocket, subscribe XAU/USD");
    try {
      ws.send(JSON.stringify({
        action: "subscribe",
        params: { symbols: "XAU/USD" },
      }));
    } catch {}

    tdPingTimer = setInterval(() => {
      if (ws.readyState === 1) {
        try {
          ws.send(JSON.stringify({ action: "heartbeat" }));
        } catch {}
      }
    }, 8000);
  });

  ws.addEventListener("message", (event) => {
    const activeAcc = getAccount(state.activeEnv);
    if (activeAcc.isPaused) return;
    if (Date.now() - (lastMt5HeartbeatAt[activeAcc.env] || 0) < 10000) return;

    try {
      const rawText = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
      const msg = JSON.parse(rawText);
      if (msg.event === "price" && msg.price !== undefined && !Number.isNaN(Number(msg.price))) {
        lastWsTickAt = Date.now();
        applyIncomingPrice(Number(msg.price), "TWELVEDATA_WS");
      }
    } catch (err) {
      writeVpsLog("ERROR", "TD_WS", "Gagal parse pesan WebSocket Twelve Data", { error: err.message });
    }
  });

  ws.addEventListener("close", (event) => {
    if (tdPingTimer) {
      clearInterval(tdPingTimer);
      tdPingTimer = null;
    }
    if (!isShuttingDown) {
      writeVpsLog("WARN", "TD_WS", `WebSocket tertutup (${event?.code || 0}), reconnect dalam 3 detik`);
      tdReconnectTimer = setTimeout(connectTwelveDataWebSocket, 3000);
    }
  });

  ws.addEventListener("error", () => {
    writeVpsLog("WARN", "TD_WS", "Koneksi WebSocket Twelve Data menemui kendala");
  });
}

async function fetchTwelveDataRestBackup() {
  if (!LIVE_PRICE_API_KEY) return;
  const activeAcc = getAccount(state.activeEnv);
  if (activeAcc.isPaused) return;
  if (Date.now() - (lastMt5HeartbeatAt[activeAcc.env] || 0) < 10000) return;
  if (Date.now() - lastWsTickAt < 3500) return;

  try {
    const endpoint =
      LIVE_PRICE_PROVIDER === "finnhub"
        ? `https://finnhub.io/api/v1/quote?symbol=OANDA:XAU_USD&token=${encodeURIComponent(LIVE_PRICE_API_KEY)}`
        : `https://api.twelvedata.com/price?symbol=XAU/USD&apikey=${encodeURIComponent(LIVE_PRICE_API_KEY)}`;

    const res = await fetch(endpoint);
    if (!res.ok) return;
    const data = await res.json();
    const rawPrice = LIVE_PRICE_PROVIDER === "finnhub" ? data?.c : data?.price;

    if (rawPrice !== undefined && !Number.isNaN(Number(rawPrice))) {
      applyIncomingPrice(Number(rawPrice), "TWELVEDATA_REST");
    }
  } catch (err) {
    writeVpsLog("ERROR", "TD_REST", "Gagal mengambil harga REST Twelve Data", { error: err.message });
  }
}

function advanceMarketTick() {
  const activeAcc = getAccount(state.activeEnv);
  if (activeAcc.isPaused) return;

  const mt5Recent = Date.now() - (lastMt5HeartbeatAt[activeAcc.env] || 0) < 10000;
  const freshExternalTick = Date.now() - lastExternalLiveAt < 4000;

  if (!mt5Recent && !freshExternalTick) {
    const prevPrice = Number(state.livePrice || 3630.4);
    const microStep = Math.sin(Date.now() / 1600) * 0.05 + (Math.random() - 0.5) * 0.08;
    const nextPrice = Number(Math.max(1500, prevPrice + microStep).toFixed(2));
    applyIncomingPrice(nextPrice, LIVE_PRICE_API_KEY ? "MICRO_TICK" : "SIMULATION");
  } else {
    monitorAllAccountsPositions(Number(state.livePrice));
  }
}

function resolveRequestEnv(req, parsedUrl, body = null) {
  const candidate =
    body?.env ||
    body?.accountEnv ||
    parsedUrl.searchParams.get("env") ||
    req.headers["x-account-env"] ||
    state.activeEnv ||
    "demo";
  return normalizeEnv(candidate);
}

function buildStateResponsePayload(env, tf = "1") {
  const targetEnv = normalizeEnv(env);
  const acc = getAccount(targetEnv);
  const sess = getSessionStatusWib();
  const mt5Connected = Date.now() - (lastMt5HeartbeatAt[targetEnv] || 0) < 12000;
  const isLiveFeedActive = mt5Connected || (Boolean(LIVE_PRICE_API_KEY) && Date.now() - lastExternalLiveAt < 15000);

  const flatState = {
    broker: "exness",
    brokerEnv: targetEnv,
    activeEnv: state.activeEnv,
    executionMode: EXECUTION_MODE,
    isAutoExec: acc.isAutoExec,
    isPaused: acc.isPaused,
    syncBalanceFromBroker: acc.syncBalanceFromBroker !== false,
    initialBalance: acc.initialBalance,
    balance: acc.balance,
    equity: acc.equity ?? acc.balance,
    currentSpreadPips: acc.currentSpreadPips,
    brokerAccount: acc.brokerAccount,
    riskConfig: acc.riskConfig,
    sessionConfig: state.sessionConfig,
    newsConfig: state.newsConfig,
    aiEvaluation: state.aiEvaluation,
    openPositions: acc.openPositions,
    journal: acc.journal,
    livePrice: state.livePrice,
  };

  return {
    ok: true,
    tf,
    broker: "exness",
    env: targetEnv,
    mt5Connected,
    liveFeedActive: isLiveFeedActive,
    liveFeedSource,
    livePrice: state.livePrice,
    marketCondition: {
      bias: state.aiEvaluation?.side === "SELL" ? "M1 Bearish / Sell" : "M1 Bullish / Buy",
      session: sess.label,
      newsStatus: state.newsConfig?.enabled ? "GUARD ON" : "NONE",
    },
    bars: state.bars,
    state: flatState,
  };
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Broker-Name, X-Account-Env",
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString("utf8");
      if (body.length > 5 * 1024 * 1024) {
        reject(new Error("Payload terlalu besar"));
      }
    });
    req.on("end", () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("JSON tidak valid"));
      }
    });
    req.on("error", reject);
  });
}

function serveStaticFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = parsedUrl.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Broker-Name, X-Account-Env",
    });
    res.end();
    return;
  }

  if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    return serveStaticFile(res, path.join(__dirname, "index.html"), "text/html; charset=utf-8");
  }
  if (req.method === "GET" && pathname === "/style.css") {
    return serveStaticFile(res, path.join(__dirname, "style.css"), "text/css; charset=utf-8");
  }
  if (req.method === "GET" && pathname === "/app.js") {
    return serveStaticFile(res, path.join(__dirname, "app.js"), "application/javascript; charset=utf-8");
  }

  try {
    if (req.method === "POST" && pathname === "/api/login") {
      const body = await readJsonBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      if (email === TERMINAL_EMAIL && password === TERMINAL_PASSWORD) {
        writeVpsLog("INFO", "AUTH", `Login berhasil: ${email}`);
        return sendJson(res, 200, { ok: true, user: email });
      }
      writeVpsLog("WARN", "AUTH", `Percobaan login gagal: ${email || "(kosong)"}`);
      return sendJson(res, 401, { ok: false, message: "Email atau password salah" });
    }

    if (req.method === "POST" && pathname === "/api/broker/account") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      state.activeEnv = targetEnv;
      const acc = getAccount(targetEnv);

      if (typeof body.syncBalanceFromBroker === "boolean") {
        acc.syncBalanceFromBroker = body.syncBalanceFromBroker;
        acc.brokerAccount.syncBalanceFromBroker = body.syncBalanceFromBroker;
      }
      if (body.balance !== undefined && !Number.isNaN(Number(body.balance))) {
        applyBrokerBalanceSync(acc, Number(body.balance), body.equity);
      }

      saveStateToDisk();
      writeVpsLog("INFO", "BROKER_ENV", `Akun Exness aktif diubah ke ${targetEnv.toUpperCase()}`, {
        balance: acc.balance,
        syncBalanceFromBroker: acc.syncBalanceFromBroker,
      });
      return sendJson(res, 200, buildStateResponsePayload(targetEnv, parsedUrl.searchParams.get("tf") || "1"));
    }

    if (req.method === "GET" && pathname === "/api/state") {
      const tf = parsedUrl.searchParams.get("tf") || "1";
      const targetEnv = resolveRequestEnv(req, parsedUrl);
      return sendJson(res, 200, buildStateResponsePayload(targetEnv, tf));
    }

    if (req.method === "GET" && pathname === "/api/logs") {
      const linesLimit = Math.min(200, Math.max(10, Number(parsedUrl.searchParams.get("lines") || 80)));
      if (!fs.existsSync(LOG_FILE_PATH)) {
        return sendJson(res, 200, { ok: true, lines: [], logFile: LOG_FILE_PATH });
      }
      const raw = fs.readFileSync(LOG_FILE_PATH, "utf8");
      const allLines = raw.split(/\r?\n/).filter(Boolean);
      return sendJson(res, 200, {
        ok: true,
        logFile: LOG_FILE_PATH,
        lines: allLines.slice(-linesLimit),
      });
    }

    if (req.method === "POST" && pathname === "/api/settings") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      state.activeEnv = targetEnv;
      const acc = getAccount(targetEnv);

      if (body.riskConfig) {
        acc.riskConfig = { ...acc.riskConfig, ...body.riskConfig };
      }
      if (body.sessionConfig) {
        state.sessionConfig = { ...state.sessionConfig, ...body.sessionConfig };
      }
      if (body.newsConfig) {
        state.newsConfig = { ...state.newsConfig, ...body.newsConfig };
      }
      if (typeof body.syncBalanceFromBroker === "boolean") {
        acc.syncBalanceFromBroker = body.syncBalanceFromBroker;
        acc.brokerAccount.syncBalanceFromBroker = body.syncBalanceFromBroker;
      }
      if (body.initialBalance !== undefined && !Number.isNaN(Number(body.initialBalance))) {
        const nextInit = Math.max(1, Number(body.initialBalance));
        acc.initialBalance = nextInit;
        const totalClosedUsd = (acc.journal || [])
          .filter((j) => j.side !== "SKIP")
          .reduce((sum, j) => sum + Number(j.profitUsd || 0), 0);
        if (body.rebaseBalanceToInitial || acc.syncBalanceFromBroker === false || Math.abs(acc.balance - nextInit) > nextInit * 20) {
          acc.balance = Number((nextInit + totalClosedUsd).toFixed(2));
        }
      }
      if (body.currentSpreadPips !== undefined && !Number.isNaN(Number(body.currentSpreadPips))) {
        acc.currentSpreadPips = Number(body.currentSpreadPips);
      }

      saveStateToDisk();
      writeVpsLog("INFO", "SETTINGS", `[${targetEnv.toUpperCase()}] Konfigurasi disimpan`, {
        syncBalanceFromBroker: acc.syncBalanceFromBroker,
        initialBalance: acc.initialBalance,
        balance: acc.balance,
        tpUsd: acc.riskConfig.quickCloseUsd,
        slPips: acc.riskConfig.slPipsDefault,
      });
      return sendJson(res, 200, buildStateResponsePayload(targetEnv, "1"));
    }

    if (req.method === "POST" && pathname === "/api/mode") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);

      if (typeof body.isAutoExec === "boolean") acc.isAutoExec = body.isAutoExec;
      if (typeof body.isPaused === "boolean") acc.isPaused = body.isPaused;
      saveStateToDisk();
      writeVpsLog("INFO", "MODE", `[${targetEnv.toUpperCase()}] Mode eksekusi diubah`, {
        isAutoExec: acc.isAutoExec,
        isPaused: acc.isPaused,
      });
      return sendJson(res, 200, buildStateResponsePayload(targetEnv, "1"));
    }

    if (req.method === "POST" && pathname === "/api/trade/manual") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const action = String(body.action || "BUY").toUpperCase();
      const tfLabel = String(body.timeframe || "M1").toUpperCase();
      const result = await openSignalPositions(targetEnv, action, tfLabel, null, null, "MANUAL");
      if (!result.ok) {
        return sendJson(res, 400, { ok: false, message: result.reason || "Order ditolak", ...buildStateResponsePayload(targetEnv, "1") });
      }
      return sendJson(res, 200, { ok: true, opened: result.opened, ...buildStateResponsePayload(targetEnv, "1") });
    }

    if (req.method === "POST" && pathname === "/api/trade/close") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);
      const targetId = body.id;
      const currentPrice = Number(state.livePrice || 3630.4);

      if (targetId === "ALL") {
        for (const pos of acc.openPositions) {
          const { pips, floatingUsd } = calcFloatingMetrics(acc, pos, currentPrice);
          closeSinglePositionToJournal(acc, pos, currentPrice, pips, floatingUsd, "MANUAL_CLOSE_ALL");
        }
        acc.openPositions = [];
      } else {
        const idx = acc.openPositions.findIndex((p) => p.id === targetId);
        if (idx === -1) {
          return sendJson(res, 404, { ok: false, message: "Posisi tidak ditemukan", ...buildStateResponsePayload(targetEnv, "1") });
        }
        const [pos] = acc.openPositions.splice(idx, 1);
        const { pips, floatingUsd } = calcFloatingMetrics(acc, pos, currentPrice);
        closeSinglePositionToJournal(acc, pos, currentPrice, pips, floatingUsd, "MANUAL_CLOSE");
      }

      saveStateToDisk();
      return sendJson(res, 200, buildStateResponsePayload(targetEnv, "1"));
    }

    if (req.method === "POST" && pathname === "/api/journal/reset") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);
      const initBal = Number(acc.initialBalance || 100);
      acc.journal = [];
      acc.openPositions = [];
      acc.balance = initBal;
      acc.equity = initBal;
      saveStateToDisk();
      writeVpsLog("WARN", "JOURNAL_RESET", `[${targetEnv.toUpperCase()}] Jurnal dan posisi aktif direset`, { balance: initBal });
      return sendJson(res, 200, { ok: true, message: "Jurnal dan posisi berhasil direset", ...buildStateResponsePayload(targetEnv, "1") });
    }

    if (req.method === "POST" && pathname === "/api/import-backtest") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);
      const trades = Array.isArray(body.trades) ? body.trades : [];
      const replaceExisting = Boolean(body.replaceExisting);

      const normalized = trades.map((t, idx) => ({
        id: t.id || `bt_${targetEnv}_${Date.now()}_${idx}`,
        env: targetEnv,
        pair: t.pair || "XAU/USD",
        timeframe: String(t.timeframe || "M1").toUpperCase(),
        side: String(t.side || "BUY").toUpperCase(),
        lot: Number(t.lot || 0.01),
        entry: Number(t.entry || state.livePrice || 3630.4),
        slPips: Number(t.slPips || 10),
        tpPips: Number(t.tpPips || 15),
        pips: Number(t.pips || 0),
        score: Number(t.score || 75),
        r: Number(t.r || 0),
        profitUsd: Number(t.profitUsd ?? 0),
        date: t.date || getTodayIsoWib(),
        time: t.time || getNowTimeWib(),
      }));

      acc.journal = replaceExisting ? normalized : [...normalized, ...acc.journal];
      saveStateToDisk();
      writeVpsLog("INFO", "IMPORT_BT", `[${targetEnv.toUpperCase()}] Mengimpor ${normalized.length} data backtest`, { replaceExisting });
      return sendJson(res, 200, { ok: true, importedCount: normalized.length, ...buildStateResponsePayload(targetEnv, "1") });
    }

    if (req.method === "POST" && (pathname === "/api/mt5/heartbeat" || pathname === "/api/mt5/tick")) {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);
      lastMt5HeartbeatAt[targetEnv] = Date.now();

      if (body.spreadPips !== undefined && !Number.isNaN(Number(body.spreadPips))) {
        acc.currentSpreadPips = Number(body.spreadPips);
      }
      if (body.balance !== undefined && !Number.isNaN(Number(body.balance))) {
        applyBrokerBalanceSync(acc, Number(body.balance), body.equity);
      }
      if (body.price !== undefined && !Number.isNaN(Number(body.price))) {
        applyIncomingPrice(Number(body.price), `EXNESS_MT5_${targetEnv.toUpperCase()}`);
      } else {
        monitorAllAccountsPositions(Number(state.livePrice));
      }
      saveStateToDisk();

      return sendJson(res, 200, {
        ok: true,
        broker: "exness",
        env: targetEnv,
        balance: acc.balance,
        equity: acc.equity,
        livePrice: state.livePrice,
        aiEvaluation: state.aiEvaluation,
      });
    }

    return sendJson(res, 404, { ok: false, message: "Endpoint tidak ditemukan" });
  } catch (err) {
    writeVpsLog("ERROR", "HTTP_SERVER", err.message || "Internal Server Error", { path: pathname });
    return sendJson(res, 500, { ok: false, message: err.message || "Internal Server Error" });
  }
});

loadStateFromDisk();
writeVpsLog("INFO", "BOOT", `Server berjalan di port ${PORT}`, {
  broker: "exness",
  executionMode: EXECUTION_MODE,
  feedKeyConfigured: Boolean(LIVE_PRICE_API_KEY),
  minAiScore: MIN_AI_SCORE,
  logFile: LOG_FILE_PATH,
});

if (LIVE_PRICE_API_KEY) {
  connectTwelveDataWebSocket();
  fetchTwelveDataRestBackup();
  setInterval(fetchTwelveDataRestBackup, LIVE_POLL_INTERVAL_MS);
}
setInterval(advanceMarketTick, 800);

process.on("SIGTERM", () => {
  isShuttingDown = true;
  if (tdPingTimer) clearInterval(tdPingTimer);
  if (tdReconnectTimer) clearTimeout(tdReconnectTimer);
  if (tdWs) {
    try { tdWs.close(); } catch {}
  }
});

server.listen(PORT, "0.0.0.0", () => {
  writeVpsLog("INFO", "HTTP_LISTEN", `Mendengarkan koneksi di 0.0.0.0:${PORT}`);
});
