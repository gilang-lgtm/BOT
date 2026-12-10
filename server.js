import http from "http";
import fs from "fs";
import path from "path";
import { URL, fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const TERMINAL_EMAIL = String(process.env.TERMINAL_EMAIL || "jessicantik@gmail.com").trim().toLowerCase();
const TERMINAL_PASSWORD = String(process.env.TERMINAL_PASSWORD || "jessicantik");
const MIN_AI_SCORE = Number(process.env.MIN_AI_SCORE || 62);
const MT5_BRIDGE_TOKEN = String(process.env.MT5_BRIDGE_TOKEN || "").trim();
const SERVER_AUTO_OPEN = String(process.env.SERVER_AUTO_OPEN || "true").trim().toLowerCase() === "true";
const DISK_SAVE_THROTTLE_MS = Math.max(1000, Number(process.env.DISK_SAVE_THROTTLE_MS || 5000));
const WS_BROADCAST_MIN_INTERVAL_MS = Math.max(50, Number(process.env.WS_BROADCAST_MIN_INTERVAL_MS || 120));
const CLOSE_CONFIRM_TIMEOUT_MS = Math.max(3000, Number(process.env.CLOSE_CONFIRM_TIMEOUT_MS || 15000));
const MT5_DISCONNECT_GRACE_MS = Math.max(5000, Number(process.env.MT5_DISCONNECT_GRACE_MS || 12000));
const PROFIT_LOCK_RETRY_MS = Math.max(2500, Number(process.env.PROFIT_LOCK_RETRY_MS || 4000));
const LOCKED_TF = "M5";
let barsAreReal = false;
const FOCUSED_SYMBOL = "XAU/USD";

const GEMINI_API_KEY = String(process.env.GEMINI_API_KEY || "").trim();
const GEMINI_MODEL = String(process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
const GEMINI_FALLBACK_MODEL = String(process.env.GEMINI_FALLBACK_MODEL || "").trim();
const GEMINI_EVAL_COOLDOWN_MS = Math.max(5000, Number(process.env.GEMINI_EVAL_COOLDOWN_MS || 25000));
const GEMINI_TIMEOUT_MS = Math.max(2000, Number(process.env.GEMINI_TIMEOUT_MS || 8000));
const GEMINI_BACKOFF_MS = Math.max(15000, Number(process.env.GEMINI_BACKOFF_MS || 60000));

function resolveStateFilePath() {
  if (process.env.STATE_FILE_PATH && String(process.env.STATE_FILE_PATH).trim()) {
    return String(process.env.STATE_FILE_PATH).trim();
  }

  const candidates = [
    "/data/terminal-state.json",
    "/data/data/terminal-state.json",
    "/mnt/data/terminal-state.json",
    path.join(__dirname, "data", "terminal-state.json"),
  ];

  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        return p;
      }
    } catch {}
  }

  for (const mountDir of ["/data", "/mnt/data"]) {
    try {
      if (fs.existsSync(mountDir) && fs.statSync(mountDir).isDirectory()) {
        const entries = fs.readdirSync(mountDir, { withFileTypes: true });
        const jsonFiles = entries
          .filter((e) => e.isFile() && e.name.endsWith(".json") && !e.name.endsWith(".tmp"))
          .map((e) => {
            const full = path.join(mountDir, e.name);
            return { full, mtime: fs.statSync(full).mtimeMs };
          })
          .sort((a, b) => b.mtime - a.mtime);

        if (jsonFiles.length > 0) {
          return jsonFiles[0].full;
        }
        return path.join(mountDir, "terminal-state.json");
      }
    } catch {}
  }

  return path.join(__dirname, "data", "terminal-state.json");
}

const STATE_FILE_PATH = resolveStateFilePath();
const LOG_FILE_PATH = process.env.LOG_FILE_PATH || path.join(path.dirname(STATE_FILE_PATH), "terminal-events.log");
const MAX_LOG_BYTES = Number(process.env.MAX_LOG_BYTES || 5 * 1024 * 1024);

const LIVE_PRICE_API_KEY = String(process.env.FINNHUB_API_KEY || "").trim();
const LIVE_POLL_INTERVAL_MS = Math.max(1500, Number(process.env.LIVE_POLL_INTERVAL_MS || 2500));
const EXECUTION_MODE = String(process.env.EXECUTION_MODE || process.env.EXECUTION || "paper").trim().toLowerCase();

const XAU_SPEC = {
  symbol: FOCUSED_SYMBOL,
  brokerSymbol: process.env.BROKER_SYMBOL_XAU || process.env.BROKER_SYMBOL || "XAUUSDm",
  finnhubSymbol: process.env.FINNHUB_SYMBOL_XAU || "OANDA:XAU_USD",
  defaultPrice: 3630.4,
  pipsPerPoint: 10,
  usdPerPointPerLot: 100,
  defaultSpreadPips: 1.8,
  defaultSlPips: 10.0,
  defaultQuickClosePips: 5.0,
  maxSpreadPips: 3.5,
  emaGapThreshold: 0.06,
  emaPullbackTol: 0.15,
  swingNearTol: 0.15,
  minBodySize: 0.15,
  minWickSize: 0.25,
  simDrift: 1.1,
  simStep: 0.08,
};

function parseLooseNumber(val, fallback = null) {
  if (val === undefined || val === null || val === "") return fallback;
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const cleaned = String(val).trim().replace(",", ".");
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : fallback;
}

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

function createInitialBars(basePriceOverride = null, count = 80) {
  const spec = XAU_SPEC;
  const basePrice = Number(basePriceOverride || spec.defaultPrice);
  const nowSec = Math.floor(Date.now() / 1000);
  const currentM5Sec = Math.floor(nowSec / 300) * 300;
  const bars = [];
  let price = basePrice;

  for (let i = count - 1; i >= 0; i--) {
    const time = currentM5Sec - i * 300;
    const drift = Math.sin(i * 0.35) * spec.simDrift + (Math.cos(i * 0.17) - 0.35) * (spec.simDrift * 0.55);
    const wickPad = spec.simDrift * 0.32;
    const open = Number(price.toFixed(2));
    const close = Number((open + drift).toFixed(2));
    const high = Number((Math.max(open, close) + wickPad + (i % 3) * (wickPad * 0.4)).toFixed(2));
    const low = Number((Math.min(open, close) - wickPad - ((i + 1) % 3) * (wickPad * 0.4)).toFixed(2));
    bars.push({ time, open, high, low, close });
    price = close;
  }
  return bars;
}

function ensureBarsCurrentTime(bars, fallbackPrice) {
  const nowSec = Math.floor(Date.now() / 1000);
  const lastBar = Array.isArray(bars) && bars.length > 0 ? bars[bars.length - 1] : null;
  if (!lastBar || (!barsAreReal && Math.abs(nowSec - Number(lastBar.time || 0)) > 1800)) {
    return createInitialBars(fallbackPrice, 80);
  }
  return bars;
}

const DEFAULT_RISK_CONFIG = {
  lotMode: "fixed_lot",
  fixedLot: 0.01,
  riskPercent: 1.0,
  maxLot: 0.5,
  entriesPerSignal: 1,
  quickCloseEnabled: true,
  quickClosePips: 5.0,
  quickCloseUsd: 0.1,
  minTpPips: 0,
  tpPipsDefault: 0,
  slPipsDefault: 10.0,
  maxLossUsdPerPos: 1.5,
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
  lossReentryEnabled: false,
  lossReentryMode: "delayed_market", // "delayed_market" | "pending_stop"
  lossReentryDelaySec: 15,
  lossReentryOffsetPips: 3.0,
};

function sanitizeRiskConfig(raw = {}) {
  const merged = { ...DEFAULT_RISK_CONFIG, ...(raw && typeof raw === "object" ? raw : {}) };
  const numericKeys = [
    "fixedLot",
    "riskPercent",
    "maxLot",
    "entriesPerSignal",
    "quickClosePips",
    "quickCloseUsd",
    "minTpPips",
    "tpPipsDefault",
    "slPipsDefault",
    "maxLossUsdPerPos",
    "rrTarget",
    "slBufferAtr",
    "maxDailyLossR",
    "maxDailyLossPct",
    "maxConsecLoss",
    "maxOpenTrades",
    "lockTriggerR",
    "lockSecureR",
    "lossReentryDelaySec",
    "lossReentryOffsetPips",
  ];
  for (const k of numericKeys) {
    const parsed = parseLooseNumber(merged[k], DEFAULT_RISK_CONFIG[k]);
    merged[k] = parsed;
  }
  merged.lossReentryMode = merged.lossReentryMode === "pending_stop" ? "pending_stop" : "delayed_market";
  return merged;
}

function resolveTargetTpPips(cfg, slPips) {
  const minTpPips = Number(cfg.minTpPips ?? 0);
  const tpPipsDefault = Number(cfg.tpPipsDefault ?? 0);
  const quickClosePips = Number(cfg.quickClosePips ?? 0);

  if (Number.isFinite(minTpPips) && minTpPips > 0) {
    return Number(minTpPips.toFixed(1));
  }
  if (Number.isFinite(tpPipsDefault) && tpPipsDefault > 0) {
    return Number(tpPipsDefault.toFixed(1));
  }
  if (Number.isFinite(quickClosePips) && quickClosePips > 0) {
    return Number(quickClosePips.toFixed(1));
  }
  return Number((slPips * Number(cfg.rrTarget || 1.5)).toFixed(1));
}

function createDefaultAccountState(env = "demo", baseBalance = 10) {
  return {
    broker: "exness",
    env,
    symbol: FOCUSED_SYMBOL,
    timeframe: LOCKED_TF,
    isAutoExec: true,
    isPaused: false,
    syncBalanceFromBroker: true,
    initialBalance: baseBalance,
    balance: baseBalance,
    equity: baseBalance,
    bid: null,
    ask: null,
    usdPerPointPerLot: XAU_SPEC.usdPerPointPerLot,
    balanceAnchor: {
      date: null,
      balance: baseBalance,
      updatedAt: null,
    },
    currentSpreadPips: XAU_SPEC.defaultSpreadPips,
    spreadBySymbol: {
      [FOCUSED_SYMBOL]: XAU_SPEC.defaultSpreadPips,
    },
    brokerAccount: {
      broker: "exness",
      env,
      symbol: FOCUSED_SYMBOL,
      balance: baseBalance,
      equity: baseBalance,
      syncBalanceFromBroker: true,
      lastSyncAt: null,
    },
    riskConfig: { ...DEFAULT_RISK_CONFIG },
    openPositions: [],
    journal: [],
    archivedJournal: [],
    lastAutoSignalAt: 0,
    lastLossAt: 0,
    lastLossSide: null,
    lastLossPrice: null,
    pendingAfterLoss: null,
  };
}

function createDefaultEvaluation(priceOverride = null) {
  const p = Number(priceOverride || XAU_SPEC.defaultPrice);
  return {
    symbol: FOCUSED_SYMBOL,
    timeframe: LOCKED_TF,
    score: 65,
    decision: "VALID",
    setupType: "M5 GEMINI + STRUCTURE",
    side: "BUY",
    price: p,
    trend: "M5 Bullish",
    sweep: "Candle Verified",
    engine: GEMINI_API_KEY ? `GEMINI (${GEMINI_MODEL})` : "LOCAL_HEURISTIC",
    reasons: [
      `+ Analisa detail candle & struktur M5 (${FOCUSED_SYMBOL})`,
      `+ Minimum skor AI scalping: ${MIN_AI_SCORE}/100`,
      `+ Engine evaluasi: ${GEMINI_API_KEY ? GEMINI_MODEL : "Lokal (set GEMINI_API_KEY untuk Gemini)"}`,
    ],
  };
}

const DEFAULT_STATE = {
  broker: "exness",
  timeframe: LOCKED_TF,
  activeEnv: "demo",
  activeSymbol: FOCUSED_SYMBOL,
  price: XAU_SPEC.defaultPrice,
  bid: null,
  ask: null,
  prices: {
    [FOCUSED_SYMBOL]: XAU_SPEC.defaultPrice,
  },
  bars: createInitialBars(XAU_SPEC.defaultPrice, 80),
  barsBySymbol: {
    [FOCUSED_SYMBOL]: createInitialBars(XAU_SPEC.defaultPrice, 80),
  },
  aiEvaluation: createDefaultEvaluation(XAU_SPEC.defaultPrice),
  evalBySymbol: {
    [FOCUSED_SYMBOL]: createDefaultEvaluation(XAU_SPEC.defaultPrice),
  },
  sessionConfig: {
    enabled: false,
    asia: true,
    london: true,
    newYork: true,
    customStartWib: "00:00",
    customEndWib: "23:59",
    spreadGuardEnabled: true,
    maxSpreadPips: XAU_SPEC.maxSpreadPips,
  },
  newsConfig: {
    enabled: false,
    beforeMin: 30,
    afterMin: 30,
    events: [],
  },
  accounts: {
    demo: createDefaultAccountState("demo", 10),
    real: createDefaultAccountState("real", 10),
  },
};

let state = JSON.parse(JSON.stringify(DEFAULT_STATE));
let lastMt5HeartbeatAt = { demo: 0, real: 0 };
let lastMt5SymbolTickAt = 0;
let lastExternalLiveAt = 0;
let lastWsTickAt = 0;
let liveFeedSource = "MT5_DISCONNECTED";
let pendingMt5Commands = { demo: [], real: [] };

let lastGeminiCallAt = 0;
let geminiInFlight = false;
let geminiBackoffUntil = 0;

let lastDiskSaveAt = 0;
let diskSaveTimer = null;
let priceWs = null;
let wsReconnectTimer = null;
let isShuttingDown = false;

let wss = null;
let lastWsBroadcastAt = 0;
let wsBroadcastTimer = null;

function isMt5Connected(envName = null, maxAgeMs = MT5_DISCONNECT_GRACE_MS) {
  const symRecent = Date.now() - Number(lastMt5SymbolTickAt || 0) < maxAgeMs;
  if (envName) {
    const targetEnv = normalizeEnv(envName);
    const hbRecent = Date.now() - Number(lastMt5HeartbeatAt[targetEnv] || 0) < maxAgeMs;
    return symRecent || hbRecent;
  }
  const anyHbRecent =
    Date.now() - Number(lastMt5HeartbeatAt.demo || 0) < maxAgeMs ||
    Date.now() - Number(lastMt5HeartbeatAt.real || 0) < maxAgeMs;
  return symRecent || anyHbRecent;
}

function isBridgeTokenValid(req, body = {}) {
  if (!MT5_BRIDGE_TOKEN) return true;
  const incomingToken = String(req.headers["x-bridge-token"] || body.token || "").trim();
  return incomingToken === MT5_BRIDGE_TOKEN;
}

function queueMt5Command(env, cmdObj) {
  const targetEnv = normalizeEnv(env);
  if (!Array.isArray(pendingMt5Commands[targetEnv])) {
    pendingMt5Commands[targetEnv] = [];
  }

  if (String(cmdObj?.action || "").toUpperCase() === "MODIFY_SL") {
    pendingMt5Commands[targetEnv] = pendingMt5Commands[targetEnv].filter((c) => {
      if (String(c?.action || "").toUpperCase() !== "MODIFY_SL") return true;
      const sameOrder = cmdObj.orderId && c.orderId === cmdObj.orderId;
      const sameTicket = cmdObj.ticket && Number(c.ticket) === Number(cmdObj.ticket);
      return !(sameOrder || sameTicket);
    });
  }

  pendingMt5Commands[targetEnv].push({
    id: `cmd_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    createdAt: new Date().toISOString(),
    symbol: FOCUSED_SYMBOL,
    brokerSymbol: XAU_SPEC.brokerSymbol,
    timeframe: LOCKED_TF,
    ...cmdObj,
  });
  if (pendingMt5Commands[targetEnv].length > 50) {
    pendingMt5Commands[targetEnv] = pendingMt5Commands[targetEnv].slice(-50);
  }
}

function getAccount(env) {
  const targetEnv = normalizeEnv(env || state.activeEnv || "demo");
  if (!state.accounts || typeof state.accounts !== "object") {
    state.accounts = {
      demo: createDefaultAccountState("demo", 10),
      real: createDefaultAccountState("real", 10),
    };
  }
  if (!state.accounts[targetEnv]) {
    state.accounts[targetEnv] = createDefaultAccountState(targetEnv, 10);
  }
  const acc = state.accounts[targetEnv];
  acc.env = targetEnv;
  acc.broker = "exness";
  acc.symbol = FOCUSED_SYMBOL;
  acc.timeframe = LOCKED_TF;
  acc.syncBalanceFromBroker = acc.syncBalanceFromBroker !== false;
  acc.usdPerPointPerLot = Number(acc.usdPerPointPerLot || XAU_SPEC.usdPerPointPerLot);
  acc.riskConfig = sanitizeRiskConfig(acc.riskConfig);
  if (!acc.balanceAnchor || typeof acc.balanceAnchor !== "object") {
    acc.balanceAnchor = {
      date: null,
      balance: Number(acc.balance ?? 10),
      updatedAt: null,
    };
  }
  const spreadVal = Number(
    acc.currentSpreadPips ?? acc.spreadBySymbol?.[FOCUSED_SYMBOL] ?? XAU_SPEC.defaultSpreadPips
  );
  acc.currentSpreadPips = spreadVal;
  acc.spreadBySymbol = { [FOCUSED_SYMBOL]: spreadVal };

  if (!acc.brokerAccount || typeof acc.brokerAccount !== "object") {
    acc.brokerAccount = {
      broker: "exness",
      env: targetEnv,
      symbol: FOCUSED_SYMBOL,
      balance: Number(acc.balance ?? 10),
      equity: Number(acc.equity ?? acc.balance ?? 10),
      syncBalanceFromBroker: acc.syncBalanceFromBroker !== false,
      lastSyncAt: null,
    };
  }
  if (!Array.isArray(acc.openPositions)) acc.openPositions = [];
  if (!Array.isArray(acc.journal)) acc.journal = [];
  if (!Array.isArray(acc.archivedJournal)) acc.archivedJournal = [];
  return acc;
}

function getCombinedJournal(acc, includeArchive = true) {
  const active = Array.isArray(acc.journal) ? acc.journal : [];
  const archived = includeArchive && Array.isArray(acc.archivedJournal) ? acc.archivedJournal : [];
  const byId = new Map();
  for (const item of [...active, ...archived]) {
    if (!item || typeof item !== "object") continue;
    const key = String(item.id || `${item.date || ""}_${item.time || ""}_${item.side || ""}_${item.entry || ""}`);
    if (!byId.has(key)) {
      byId.set(key, {
        ...item,
        id: key,
        pair: FOCUSED_SYMBOL,
        timeframe: LOCKED_TF,
      });
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    const dtA = `${a.date || ""} ${a.time || ""}`;
    const dtB = `${b.date || ""} ${b.time || ""}`;
    return dtB.localeCompare(dtA);
  });
}

function getAvailableJournalDates(acc) {
  const all = getCombinedJournal(acc, true);
  const dates = new Set();
  for (const item of all) {
    const d = String(item?.date || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      dates.add(d);
    }
  }
  return Array.from(dates).sort((a, b) => b.localeCompare(a));
}

function computeBalanceForDate(acc, targetDate) {
  const currentBal = Number(acc.balance ?? 0);
  if (acc.syncBalanceFromBroker !== false) {
    return Number(currentBal.toFixed(2));
  }
  if (!targetDate || targetDate === "ALL") {
    return Number(currentBal.toFixed(2));
  }
  const allTrades = getCombinedJournal(acc, true).filter(
    (t) => String(t.date || "") === targetDate && t.side !== "SKIP"
  );
  const dayNetUsd = allTrades.reduce((sum, t) => sum + Number(t.profitUsd || 0), 0);
  const anchorBal =
    acc.balanceAnchor && acc.balanceAnchor.date === targetDate && Number.isFinite(Number(acc.balanceAnchor.balance))
      ? Number(acc.balanceAnchor.balance)
      : currentBal;
  return Number((anchorBal + dayNetUsd).toFixed(2));
}

function getCurrentPrice() {
  const raw = state.price ?? state.prices?.[FOCUSED_SYMBOL] ?? XAU_SPEC.defaultPrice;
  const p = Number(raw);
  return Number.isFinite(p) && p > 10 ? p : XAU_SPEC.defaultPrice;
}

function getEffectiveClosePrice(acc, side, fallbackPrice) {
  const mid = Number(fallbackPrice);
  const spreadPoints = Number(acc?.currentSpreadPips ?? XAU_SPEC.defaultSpreadPips) / XAU_SPEC.pipsPerPoint;
  const rawBid = Number(acc?.bid ?? state.bid ?? 0);
  const rawAsk = Number(acc?.ask ?? state.ask ?? 0);
  const sideUpper = String(side || "").toUpperCase();

  if (sideUpper === "BUY") {
    if (Number.isFinite(rawBid) && rawBid > 10) return rawBid;
    if (Number.isFinite(rawAsk) && rawAsk > 10) return Number((rawAsk - spreadPoints).toFixed(2));
    return Number((mid - spreadPoints * 0.5).toFixed(2));
  }

  if (sideUpper === "SELL") {
    if (Number.isFinite(rawAsk) && rawAsk > 10) return rawAsk;
    if (Number.isFinite(rawBid) && rawBid > 10) return Number((rawBid + spreadPoints).toFixed(2));
    return Number((mid + spreadPoints * 0.5).toFixed(2));
  }

  return mid;
}

function getSymbolBars() {
  const existing = state.barsBySymbol?.[FOCUSED_SYMBOL] || state.bars;
  const current = ensureBarsCurrentTime(existing, getCurrentPrice());
  state.bars = current;
  state.barsBySymbol = { [FOCUSED_SYMBOL]: current };
  return current;
}

function getSymbolEval() {
  const existing = state.evalBySymbol?.[FOCUSED_SYMBOL] || state.aiEvaluation;
  const evalObj = {
    ...createDefaultEvaluation(getCurrentPrice()),
    ...(existing && typeof existing === "object" ? existing : {}),
    symbol: FOCUSED_SYMBOL,
    timeframe: LOCKED_TF,
  };
  state.aiEvaluation = evalObj;
  state.evalBySymbol = { [FOCUSED_SYMBOL]: evalObj };
  return evalObj;
}

function applyBrokerBalanceSync(acc, incomingBalance, incomingEquity = null) {
  const numBal = parseLooseNumber(incomingBalance, NaN);
  if (!Number.isFinite(numBal) || numBal < 0) return;

  const parsedEq = parseLooseNumber(incomingEquity, numBal);
  const numEq = Number.isFinite(parsedEq) ? parsedEq : numBal;

  const roundedBal = Number(numBal.toFixed(2));
  const roundedEq = Number(numEq.toFixed(2));

  acc.brokerAccount = {
    ...(acc.brokerAccount || {}),
    broker: "exness",
    env: acc.env,
    symbol: FOCUSED_SYMBOL,
    balance: roundedBal,
    equity: roundedEq,
    syncBalanceFromBroker: acc.syncBalanceFromBroker !== false,
    lastSyncAt: new Date().toISOString(),
  };

  acc.equity = roundedEq;

  if (acc.syncBalanceFromBroker !== false) {
    acc.balance = roundedBal;
    const curInit = Number(acc.initialBalance ?? 0);
    if (!Number.isFinite(curInit) || curInit <= 0) {
      acc.initialBalance = roundedBal;
    }
    if (!acc.balanceAnchor || !acc.balanceAnchor.date) {
      acc.balanceAnchor = {
        date: getTodayIsoWib(),
        balance: roundedBal,
        updatedAt: new Date().toISOString(),
      };
    }
  }
}

function writeStateFileNow() {
  lastDiskSaveAt = Date.now();
  if (diskSaveTimer) {
    clearTimeout(diskSaveTimer);
    diskSaveTimer = null;
  }
  try {
    const dir = path.dirname(STATE_FILE_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${STATE_FILE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state), "utf8");
    fs.renameSync(tmpPath, STATE_FILE_PATH);
  } catch (err) {
    writeVpsLog("ERROR", "STATE_DISK", "Gagal menyimpan state ke disk", { error: err.message });
  }
}

function saveStateToDisk(forceImmediate = false) {
  if (forceImmediate) {
    writeStateFileNow();
    return;
  }
  const elapsed = Date.now() - lastDiskSaveAt;
  if (elapsed >= DISK_SAVE_THROTTLE_MS) {
    writeStateFileNow();
    return;
  }
  if (!diskSaveTimer) {
    diskSaveTimer = setTimeout(() => {
      writeStateFileNow();
    }, Math.max(250, DISK_SAVE_THROTTLE_MS - elapsed));
  }
}

function normalizeLegacyTradeItem(item, fallbackEnv = "demo", idx = 0) {
  if (!item || typeof item !== "object") return null;
  const rawDate = String(item.date || item.closedDate || item.createdAt || "").trim();
  const isoMatch = rawDate.match(/(\d{4}-\d{2}-\d{2})/);
  const dateStr = isoMatch ? isoMatch[1] : getTodayIsoWib();
  const timeMatch = rawDate.match(/(\d{2}:\d{2})/);
  const timeStr = String(item.time || (timeMatch ? timeMatch[1] : getNowTimeWib())).slice(0, 5);

  return {
    id: String(item.id || item.ticket || `hist_${fallbackEnv}_${Date.now()}_${idx}`),
    env: normalizeEnv(item.env || fallbackEnv),
    pair: FOCUSED_SYMBOL,
    leg: item.leg || "Single",
    timeframe: LOCKED_TF,
    side: String(item.side || item.action || item.type || "BUY").toUpperCase(),
    lot: Number(item.lot ?? item.volume ?? 0.01),
    entry: Number(item.entry ?? item.openPrice ?? item.price ?? XAU_SPEC.defaultPrice),
    closePrice: Number(item.closePrice ?? item.exitPrice ?? item.entry ?? XAU_SPEC.defaultPrice),
    slPips: Number(item.slPips ?? 10),
    tpPips: Number(item.tpPips ?? 15),
    pips: Number(item.pips ?? 0),
    score: Number(item.score ?? item.aiScore ?? 75),
    r: Number(item.r ?? item.rr ?? 0),
    profitUsd: Number(item.profitUsd ?? item.profit ?? item.pnl ?? 0),
    closeReason: item.closeReason || item.status || "HISTORY",
    date: dateStr,
    time: timeStr,
    archived: Boolean(item.archived),
  };
}

function extractLegacyJournalAndPositions(parsed) {
  const root = parsed && typeof parsed.state === "object" && parsed.state !== null ? parsed.state : parsed;
  const legacyTradeSources = [
    root?.journal,
    root?.archivedJournal,
    root?.trades,
    root?.history,
    root?.closedTrades,
    parsed?.journal,
    parsed?.archivedJournal,
    parsed?.trades,
    parsed?.history,
    parsed?.data?.journal,
  ].filter(Array.isArray);

  const legacyJournal = [];
  for (const arr of legacyTradeSources) {
    arr.forEach((item, idx) => {
      const norm = normalizeLegacyTradeItem(item, "demo", idx);
      if (norm) legacyJournal.push(norm);
    });
  }

  const legacyOpenPosSources = [
    root?.openPositions,
    root?.positions,
    parsed?.openPositions,
    parsed?.positions,
  ].filter(Array.isArray);

  const legacyOpenPositions = legacyOpenPosSources.length > 0 ? legacyOpenPosSources[0] : [];

  return { legacyJournal, legacyOpenPositions, root };
}

function loadStateFromDisk() {
  try {
    if (fs.existsSync(STATE_FILE_PATH)) {
      const raw = fs.readFileSync(STATE_FILE_PATH, "utf8");
      const parsed = JSON.parse(raw);
      const { legacyJournal, legacyOpenPositions, root } = extractLegacyJournalAndPositions(parsed);

      const baseObj = root && typeof root === "object" ? root : parsed;
      const detectedEnv = normalizeEnv(
        baseObj.activeEnv || baseObj.brokerEnv || parsed.activeEnv || parsed.brokerEnv || "demo"
      );
      const savedPrice = Number(
        baseObj.price ?? baseObj.prices?.[FOCUSED_SYMBOL] ?? parsed.price ?? XAU_SPEC.defaultPrice
      );
      const cleanPrice = Number.isFinite(savedPrice) && savedPrice > 10 ? savedPrice : XAU_SPEC.defaultPrice;
      const savedBars =
        baseObj.barsBySymbol?.[FOCUSED_SYMBOL] || baseObj.bars || DEFAULT_STATE.bars;

      state = {
        ...JSON.parse(JSON.stringify(DEFAULT_STATE)),
        ...baseObj,
        timeframe: LOCKED_TF,
        activeEnv: detectedEnv,
        activeSymbol: FOCUSED_SYMBOL,
        price: cleanPrice,
        prices: { [FOCUSED_SYMBOL]: cleanPrice },
        bars: savedBars,
        barsBySymbol: { [FOCUSED_SYMBOL]: savedBars },
        aiEvaluation: createDefaultEvaluation(cleanPrice),
        evalBySymbol: { [FOCUSED_SYMBOL]: createDefaultEvaluation(cleanPrice) },
        sessionConfig: {
          ...DEFAULT_STATE.sessionConfig,
          ...(baseObj.sessionConfig || parsed.sessionConfig || {}),
        },
        newsConfig: {
          ...DEFAULT_STATE.newsConfig,
          ...(baseObj.newsConfig || parsed.newsConfig || {}),
        },
      };

      getAccount("demo");
      getAccount("real");

      if (legacyJournal.length > 0) {
        const targetAcc = getAccount(detectedEnv);
        if (!Array.isArray(targetAcc.journal) || targetAcc.journal.length === 0) {
          targetAcc.journal = legacyJournal.filter((x) => !x.archived);
        }
        if (!Array.isArray(targetAcc.archivedJournal) || targetAcc.archivedJournal.length === 0) {
          targetAcc.archivedJournal = legacyJournal.filter((x) => x.archived);
        }
      }

      if (legacyOpenPositions.length > 0) {
        const targetAcc = getAccount(detectedEnv);
        if (!Array.isArray(targetAcc.openPositions) || targetAcc.openPositions.length === 0) {
          targetAcc.openPositions = legacyOpenPositions;
        }
      }

      for (const envKey of ["demo", "real"]) {
        const a = getAccount(envKey);
        if (a.syncBalanceFromBroker !== false && a.brokerAccount && Number.isFinite(Number(a.brokerAccount.balance))) {
          a.balance = Number(Number(a.brokerAccount.balance).toFixed(2));
          a.equity = Number(Number(a.brokerAccount.equity ?? a.brokerAccount.balance).toFixed(2));
          const curInit = Number(a.initialBalance ?? 0);
          if (!Number.isFinite(curInit) || curInit <= 0) {
            a.initialBalance = a.balance;
          }
        }
        refreshOpenPositionsMetrics(a);
      }

      getSymbolBars();
      getSymbolEval();

      writeVpsLog("INFO", "STATE_DISK", "State XAU/USD (M5) dimuat dari disk", {
        path: STATE_FILE_PATH,
        symbol: FOCUSED_SYMBOL,
        timeframe: LOCKED_TF,
        activeEnv: state.activeEnv,
        price: state.price,
        demoJournalCount: state.accounts.demo.journal.length,
        demoArchivedCount: state.accounts.demo.archivedJournal.length,
        demoInitialBalance: state.accounts.demo.initialBalance,
        demoBalance: state.accounts.demo.balance,
      });
    } else {
      saveStateToDisk(true);
      writeVpsLog("INFO", "STATE_DISK", "File state baru dibuat untuk XAU/USD (M5)", { path: STATE_FILE_PATH });
    }
  } catch (err) {
    writeVpsLog("ERROR", "STATE_DISK", "Gagal memuat state dari disk, memakai default", {
      path: STATE_FILE_PATH,
      error: err.message,
    });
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

function evaluateM5ScalpSetup(bars, currentPrice) {
  const spec = XAU_SPEC;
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

  if (isBullCandle && bodyRatio >= 0.55 && bodySize >= spec.minBodySize) {
    bullScore += 22;
    reasons.push(`+ [XAU/USD] Candle M5 close bullish solid (body ${(bodyRatio * 100).toFixed(0)}%)`);
  } else if (isBearCandle && bodyRatio >= 0.55 && bodySize >= spec.minBodySize) {
    bearScore += 22;
    reasons.push(`+ [XAU/USD] Candle M5 close bearish solid (body ${(bodyRatio * 100).toFixed(0)}%)`);
  } else {
    reasons.push("- [XAU/USD] Candle M5 terakhir doji / body kecil (kurang dorongan)");
  }

  if (lowerWick > bodySize * 1.3 && lowerWick >= spec.minWickSize && price >= cClose - spec.emaPullbackTol) {
    bullScore += 18;
    reasons.push(`+ Rejection bawah kuat (${lowerWick.toFixed(2)} pts) menahan penurunan`);
  }
  if (upperWick > bodySize * 1.3 && upperWick >= spec.minWickSize && price <= cClose + spec.emaPullbackTol) {
    bearScore += 18;
    reasons.push(`+ Rejection atas kuat (${upperWick.toFixed(2)} pts) menahan kenaikan`);
  }

  if (ema9 > ema21 + spec.emaGapThreshold && price >= ema9 - spec.emaPullbackTol) {
    bullScore += 20;
    reasons.push(`+ Tren naik M5 rapi (EMA9 ${ema9.toFixed(2)} > EMA21 ${ema21.toFixed(2)})`);
  } else if (ema9 < ema21 - spec.emaGapThreshold && price <= ema9 + spec.emaPullbackTol) {
    bearScore += 20;
    reasons.push(`+ Tren turun M5 rapi (EMA9 ${ema9.toFixed(2)} < EMA21 ${ema21.toFixed(2)})`);
  } else {
    reasons.push("- Harga jauh dari EMA9 atau EMA9/EMA21 saling silang");
  }

  const nearSwingLow = price <= swingLow + spec.swingNearTol;
  const nearSwingHigh = price >= swingHigh - spec.swingNearTol;

  if (nearSwingLow && liveMove <= 0) {
    bearScore -= 25;
    reasons.push(`- Harga dekat swing low ${swingLow.toFixed(2)} (rawan pantulan/SL SELL)`);
  } else if (!nearSwingLow && isBearCandle && liveMove < spec.minBodySize * 0.5) {
    bearScore += 12;
  }

  if (nearSwingHigh && liveMove >= 0) {
    bullScore -= 25;
    reasons.push(`- Harga dekat swing high ${swingHigh.toFixed(2)} (rawan koreksi/SL BUY)`);
  } else if (!nearSwingHigh && isBullCandle && liveMove > -spec.minBodySize * 0.5) {
    bullScore += 12;
  }

  if (isBearCandle && prevMove < -spec.minBodySize * 0.6 && liveMove < -spec.minBodySize * 0.3) {
    bullScore = Math.max(10, bullScore - 20);
    reasons.push("- Tekanan turun beruntun aktif, BUY ditahan");
  } else if (isBullCandle && prevMove > spec.minBodySize * 0.6 && liveMove > spec.minBodySize * 0.3) {
    bearScore = Math.max(10, bearScore - 20);
    reasons.push("- Tekanan naik beruntun aktif, SELL ditahan");
  }

  const side = bearScore > bullScore ? "SELL" : "BUY";
  const rawScore = Math.max(bullScore, bearScore);
  const score = Math.min(94, Math.max(25, rawScore));
  const decision = score >= MIN_AI_SCORE ? "VALID" : "SKIP";

  return {
    symbol: FOCUSED_SYMBOL,
    timeframe: LOCKED_TF,
    score,
    decision,
    setupType: "M5 CANDLE + STRUCTURE",
    side,
    price: Number(price.toFixed(2)),
    trend: side === "SELL" ? "M5 Bearish" : "M5 Bullish",
    sweep: nearSwingLow ? "Near Swing Low" : nearSwingHigh ? "Near Swing High" : "Candle Verified",
    engine: "LOCAL_HEURISTIC",
    ema9: Number(ema9.toFixed(2)),
    ema21: Number(ema21.toFixed(2)),
    swingHigh: Number(swingHigh.toFixed(2)),
    swingLow: Number(swingLow.toFixed(2)),
    reasons: reasons.slice(0, 4),
  };
}

function parseGeminiResponseJson(data) {
  const rawJsonText =
    data?.candidates?.[0]?.content?.parts?.[0]?.text ||
    data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ||
    "";
  if (!rawJsonText.trim()) return null;
  return JSON.parse(rawJsonText);
}

async function requestGeminiModel(modelName, promptPayload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      modelName
    )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text:
                "Kamu adalah analis scalping XAU/USD timeframe M5 untuk trading cepat/tipis. " +
                "Evaluasi struktur candle M5, EMA9/EMA21, jarak ke swing high/low, dan spread. " +
                "Jika kondisi tidak jelas atau rawan whipsaw, pilih action 'SKIP' dengan score rendah. " +
                "Jawab HANYA JSON valid sesuai skema.",
            },
          ],
        },
        contents: [
          {
            role: "user",
            parts: [{ text: JSON.stringify(promptPayload) }],
          },
        ],
        generationConfig: {
          temperature: 0.15,
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              action: { type: "STRING", enum: ["BUY", "SELL", "SKIP"] },
              score: { type: "INTEGER" },
              trend: { type: "STRING" },
              setupType: { type: "STRING" },
              reasons: { type: "ARRAY", items: { type: "STRING" } },
            },
            required: ["action", "score", "trend", "setupType", "reasons"],
          },
        },
      }),
    });

    const errText = !res.ok ? await res.text().catch(() => "") : "";
    return { ok: res.ok, status: res.status, errText, data: res.ok ? await res.json() : null };
  } finally {
    clearTimeout(timer);
  }
}

async function evaluateWithGemini(bars, currentPrice, localEval, spreadPips) {
  if (!GEMINI_API_KEY || typeof globalThis.fetch !== "function") {
    return localEval;
  }
  if (Date.now() < geminiBackoffUntil) {
    return localEval;
  }

  const recentBars = (Array.isArray(bars) ? bars : []).slice(-12).map((b) => ({
    t: b.time,
    o: Number(b.open),
    h: Number(b.high),
    l: Number(b.low),
    c: Number(b.close),
  }));

  const promptPayload = {
    symbol: FOCUSED_SYMBOL,
    timeframe: LOCKED_TF,
    currentPrice: Number(Number(currentPrice).toFixed(2)),
    spreadPips: Number(Number(spreadPips || XAU_SPEC.defaultSpreadPips).toFixed(2)),
    minScoreToTrade: MIN_AI_SCORE,
    indicators: {
      ema9: localEval.ema9,
      ema21: localEval.ema21,
      swingHigh: localEval.swingHigh,
      swingLow: localEval.swingLow,
      localSide: localEval.side,
      localScore: localEval.score,
    },
    recentM5Bars: recentBars,
  };

  try {
    let resp = await requestGeminiModel(GEMINI_MODEL, promptPayload);

    if (!resp.ok && (resp.status === 503 || resp.status === 429)) {
      await new Promise((r) => setTimeout(r, 700));
      resp = await requestGeminiModel(GEMINI_MODEL, promptPayload);
    }

    if (!resp.ok && GEMINI_FALLBACK_MODEL && GEMINI_FALLBACK_MODEL !== GEMINI_MODEL) {
      resp = await requestGeminiModel(GEMINI_FALLBACK_MODEL, promptPayload);
    }

    if (!resp.ok) {
      if (resp.status === 503 || resp.status === 429) {
        geminiBackoffUntil = Date.now() + GEMINI_BACKOFF_MS;
      }
      writeVpsLog("WARN", "GEMINI_AI", `HTTP ${resp.status} dari Gemini API, pakai evaluasi lokal`, {
        model: GEMINI_MODEL,
        backoffSec: resp.status === 503 || resp.status === 429 ? Math.round(GEMINI_BACKOFF_MS / 1000) : 0,
        detail: String(resp.errText || "").slice(0, 180),
      });
      return localEval;
    }

    geminiBackoffUntil = 0;
    const parsed = parseGeminiResponseJson(resp.data);
    if (!parsed) {
      return localEval;
    }

    const aiAction = String(parsed.action || "SKIP").toUpperCase();
    const cleanScore = Math.min(96, Math.max(0, Number(parsed.score ?? localEval.score ?? 50)));
    const side = aiAction === "SELL" ? "SELL" : "BUY";
    const decision = aiAction !== "SKIP" && cleanScore >= MIN_AI_SCORE ? "VALID" : "SKIP";
    const reasonsList = Array.isArray(parsed.reasons) && parsed.reasons.length > 0
      ? parsed.reasons.slice(0, 4).map((r) => String(r))
      : localEval.reasons;

    return {
      ...localEval,
      symbol: FOCUSED_SYMBOL,
      timeframe: LOCKED_TF,
      score: cleanScore,
      decision,
      setupType: String(parsed.setupType || `GEMINI ${GEMINI_MODEL}`),
      side,
      price: Number(Number(currentPrice).toFixed(2)),
      trend: String(parsed.trend || localEval.trend),
      engine: `GEMINI (${GEMINI_MODEL})`,
      reasons: reasonsList,
    };
  } catch (err) {
    writeVpsLog("WARN", "GEMINI_AI", `Gagal memanggil Gemini API (${err.message}), pakai evaluasi lokal`);
    return localEval;
  }
}

function triggerWebAutoSignalIfNeeded(envName, evalObj) {
  if (!SERVER_AUTO_OPEN) return;
  if (!isMt5Connected(envName)) return;

  const targetAcc = getAccount(envName);
  if (!targetAcc.isAutoExec || targetAcc.isPaused) return;
  if (targetAcc.openPositions.length > 0) return;
  if (targetAcc.pendingAfterLoss && targetAcc.pendingAfterLoss.active) return;
  if (Date.now() - Number(targetAcc.lastAutoSignalAt || 0) < 45000) return;
  if (!evalObj || evalObj.decision !== "VALID" || Number(evalObj.score || 0) < MIN_AI_SCORE) return;

  const guard = checkGuards(targetAcc);
  if (guard.blocked) return;

  targetAcc.lastAutoSignalAt = Date.now();
  const entriesCount = Math.max(1, Number(targetAcc.riskConfig?.entriesPerSignal || 1));
  openSignalPositions(envName, evalObj.side, evalObj.score, entriesCount, evalObj.engine || "WEB_SIGNAL");
}

function triggerGeminiEvaluationIfNeeded(envName, bars, cleanPrice, localEval) {
  if (!GEMINI_API_KEY) return;
  if (!isMt5Connected(envName)) return;
  if (Date.now() < geminiBackoffUntil) return;
  if (geminiInFlight) return;
  if (Date.now() - lastGeminiCallAt < GEMINI_EVAL_COOLDOWN_MS) return;
  if (localEval.score < MIN_AI_SCORE - 8) return;

  const acc = getAccount(envName);
  if (!acc.isAutoExec || acc.isPaused || acc.openPositions.length > 0) return;

  geminiInFlight = true;
  lastGeminiCallAt = Date.now();

  evaluateWithGemini(bars, cleanPrice, localEval, acc.currentSpreadPips)
    .then((aiEval) => {
      state.aiEvaluation = aiEval;
      state.evalBySymbol = { [FOCUSED_SYMBOL]: aiEval };
      broadcastStateToClients(state.activeEnv, false);
      triggerWebAutoSignalIfNeeded(envName, aiEval);
    })
    .finally(() => {
      geminiInFlight = false;
    });
}

function calcFloatingMetrics(acc, pos, currentPrice) {
  const spec = XAU_SPEC;
  const rawEntry = Number(pos.entry);
  const entry = Number.isFinite(rawEntry) && rawEntry > 10 ? rawEntry : getCurrentPrice();
  const lot = Math.max(0.01, Number(pos.lot || acc?.riskConfig?.fixedLot || 0.01));
  const sideUpper = String(pos.side || "BUY").toUpperCase();
  const evalPrice = getEffectiveClosePrice(acc, sideUpper, currentPrice);
  const diffPoints = sideUpper === "BUY" ? evalPrice - entry : entry - evalPrice;
  const pips = diffPoints * spec.pipsPerPoint;
  const ratePerPointPerLot = Number(pos.usdPerPointPerLot || acc?.usdPerPointPerLot || spec.usdPerPointPerLot);
  const floatingUsd = diffPoints * ratePerPointPerLot * lot;
  const slPips = Math.max(0.5, Number(pos.slPips || acc?.riskConfig?.slPipsDefault || spec.defaultSlPips));
  const slPoints = slPips / spec.pipsPerPoint;
  const slUsd = Math.max(0.01, slPoints * ratePerPointPerLot * lot);
  const floatingR = floatingUsd / slUsd;
  return {
    pips: Number.isFinite(pips) ? pips : 0,
    floatingUsd: Number.isFinite(floatingUsd) ? floatingUsd : 0,
    floatingR: Number.isFinite(floatingR) ? floatingR : 0,
    slUsd,
    evalPrice,
  };
}

function refreshOpenPositionsMetrics(acc, fallbackPrice = null) {
  if (!acc || !Array.isArray(acc.openPositions)) return;
  const currentPrice = Number.isFinite(Number(fallbackPrice)) && Number(fallbackPrice) > 10
    ? Number(fallbackPrice)
    : getCurrentPrice();

  for (const pos of acc.openPositions) {
    if (!pos || typeof pos !== "object") continue;
    const { floatingUsd, floatingR } = calcFloatingMetrics(acc, pos, currentPrice);
    pos.pair = FOCUSED_SYMBOL;
    pos.timeframe = LOCKED_TF;
    if (pos.status === "CLOSING" && Number.isFinite(Number(pos.closingUsdEstimate))) {
      pos.floatingUsd = Number(Number(pos.closingUsdEstimate).toFixed(2));
    } else if (
      pos.status !== "CLOSING" &&
      pos.mt5ReportedUsd !== undefined &&
      pos.mt5ReportedUsd !== null &&
      Number.isFinite(Number(pos.mt5ReportedUsd)) &&
      pos.status !== "PENDING_MT5"
    ) {
      pos.floatingUsd = Number(Number(pos.mt5ReportedUsd).toFixed(2));
    } else {
      pos.floatingUsd = Number(floatingUsd.toFixed(2));
    }
    pos.floatingR = Number(floatingR.toFixed(2));
    if (!pos.lockStatus) {
      pos.lockStatus = pos.status === "PENDING_MT5" ? "QUEUED" : "ACTIVE";
    }
  }
}

function getDailyStats(acc) {
  const today = getTodayIsoWib();
  const todayClosed = getCombinedJournal(acc, true).filter(
    (j) => j.date === today && j.side !== "SKIP" && Number(j.r || 0) !== 0
  );
  const dailyR = todayClosed.reduce((accSum, t) => accSum + Number(t.r || 0), 0);
  const dailyUsd = todayClosed.reduce((accSum, t) => accSum + Number(t.profitUsd || 0), 0);
  const base = Number(acc.initialBalance || acc.balance || 10);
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

  const spreadPips = Number(acc.currentSpreadPips ?? XAU_SPEC.defaultSpreadPips);
  if (sCfg.spreadGuardEnabled && spreadPips > Number(sCfg.maxSpreadPips || XAU_SPEC.maxSpreadPips)) {
    return { blocked: true, reason: `Spread XAU/USD Tinggi (${spreadPips}p > ${sCfg.maxSpreadPips}p)` };
  }

  const sess = getSessionStatusWib();
  if (!sess.ok) {
    return { blocked: true, reason: `Sesi Tutup (${sess.label})` };
  }

  return { blocked: false, reason: "" };
}

function computeLot(acc, slPips) {
  const spec = XAU_SPEC;
  const cfg = acc.riskConfig;
  if (cfg.lotMode === "fixed_lot") {
    return Number(Math.max(0.01, Number(cfg.fixedLot || 0.01)).toFixed(2));
  }
  const riskMoney = Number(acc.balance || 10) * (Number(cfg.riskPercent || 1.0) / 100);
  const slPoints = Math.max(0.01, Number(slPips || spec.defaultSlPips) / spec.pipsPerPoint);
  const ratePerPoint = Number(acc.usdPerPointPerLot || spec.usdPerPointPerLot);
  const slUsdPerLot = Math.max(0.01, slPoints * ratePerPoint);
  let lot = riskMoney / slUsdPerLot;
  lot = Math.min(lot, Number(cfg.maxLot || 0.5));
  return Number(Math.max(0.01, lot).toFixed(2));
}

function scheduleAfterLossReentry(acc, closedPos, closePrice, realizedUsd, realizedR) {
  const rCfg = sanitizeRiskConfig(acc.riskConfig);
  if (!rCfg.lossReentryEnabled) return;
  if (!closedPos || closedPos.side === "SKIP") return;
  if (!(realizedUsd < 0 || realizedR < 0)) return;

  const delaySec = Math.max(1, Number(rCfg.lossReentryDelaySec ?? 15));
  const offsetPips = Math.max(0, Number(rCfg.lossReentryOffsetPips ?? 3.0));
  const mode = rCfg.lossReentryMode === "pending_stop" ? "pending_stop" : "delayed_market";
  const side = String(closedPos.side || "BUY").toUpperCase();
  const slPips = Math.max(0.5, Number(rCfg.slPipsDefault || XAU_SPEC.defaultSlPips));
  const lot = computeLot(acc, slPips);
  const refPx = Number(closePrice || getCurrentPrice());

  acc.lastLossAt = Date.now();
  acc.lastLossSide = side;
  acc.lastLossPrice = refPx;
  acc.pendingAfterLoss = {
    id: `loss_re_${acc.env}_${Date.now()}`,
    active: true,
    mode,
    side,
    lot,
    referencePrice: refPx,
    offsetPips,
    executeAfterAt: Date.now() + delaySec * 1000,
    createdAt: new Date().toISOString(),
  };

  writeVpsLog(
    "INFO",
    "LOSS_REENTRY",
    `[${acc.env.toUpperCase()}] [${FOCUSED_SYMBOL}] [M5] Trade rugi terdeteksi, pending re-entry (${mode}) dijadwalkan dalam ${delaySec} detik`,
    {
      side,
      lot,
      delaySec,
      offsetPips,
      referencePrice: refPx,
    }
  );
}

function recordMt5OpenedPosition(acc, body = {}) {
  const side = String(body.side || body.action || "").toUpperCase();
  if (side !== "BUY" && side !== "SELL") return null;

  const incomingOrderId = String(body.orderId || "").trim();
  const ticketNum = Number(body.ticket || body.positionTicket || 0);
  const ticketStr = ticketNum > 0 ? String(ticketNum) : "";
  const ratePerPoint =
    Number(body.usdPerPointPerLot) > 0
      ? Number(body.usdPerPointPerLot)
      : Number(acc.usdPerPointPerLot || XAU_SPEC.usdPerPointPerLot);
  if (ratePerPoint > 0) acc.usdPerPointPerLot = ratePerPoint;

  if (incomingOrderId) {
    const byOrderIdx = acc.openPositions.findIndex((p) => p && String(p.id) === incomingOrderId);
    if (byOrderIdx !== -1) {
      const existing = acc.openPositions[byOrderIdx];
      if (ticketNum > 0) {
        existing.ticket = ticketNum;
        existing.mt5Ticket = ticketNum;
      }
      if (body.openPrice !== undefined && Number(body.openPrice) > 10) {
        existing.entry = Number(Number(body.openPrice).toFixed(2));
      }
      if (body.sl !== undefined && Number(body.sl) > 0) {
        existing.slCurrent = Number(Number(body.sl).toFixed(2));
      }
      if (body.tp !== undefined && Number(body.tp) > 0) {
        existing.tp = Number(Number(body.tp).toFixed(2));
      }
      existing.usdPerPointPerLot = ratePerPoint;
      existing.status = "OPEN";
      if (!existing.lockStatus || existing.lockStatus === "QUEUED") {
        existing.lockStatus = "ACTIVE";
      }
      existing.source = String(body.source || existing.source || "MT5_WEB_SIGNAL");
      refreshOpenPositionsMetrics(acc);
      return existing;
    }
  }

  const posId =
    incomingOrderId ||
    (ticketStr ? `mt5_${acc.env}_${ticketStr}` : `pos_${acc.env}_XAUUSD_${Date.now()}`);

  const exists = acc.openPositions.some(
    (p) =>
      p &&
      ((ticketStr && String(p.ticket || p.mt5Ticket || "") === ticketStr) ||
        String(p.id) === posId)
  );
  if (exists) {
    return acc.openPositions.find(
      (p) =>
        (ticketStr && String(p.ticket || p.mt5Ticket || "") === ticketStr) ||
        String(p.id) === posId
    );
  }

  const currentPrice = getCurrentPrice();
  const entry = Number(body.openPrice ?? body.entry ?? body.price ?? currentPrice);
  const lot = Number(body.lot ?? body.volume ?? acc.riskConfig?.fixedLot ?? 0.01);
  const slCurrent = Number(body.sl ?? body.slCurrent ?? 0);
  const tp = Number(body.tp ?? 0);
  const slPips =
    Number(body.slPips) > 0
      ? Number(body.slPips)
      : slCurrent > 0
        ? Number((Math.abs(entry - slCurrent) * XAU_SPEC.pipsPerPoint).toFixed(1))
        : Number(acc.riskConfig?.slPipsDefault || XAU_SPEC.defaultSlPips);
  const tpPips =
    Number(body.tpPips) > 0
      ? Number(body.tpPips)
      : tp > 0
        ? Number((Math.abs(tp - entry) * XAU_SPEC.pipsPerPoint).toFixed(1))
        : resolveTargetTpPips(acc.riskConfig || {}, slPips);

  const pos = {
    id: posId,
    ticket: ticketNum > 0 ? ticketNum : null,
    mt5Ticket: ticketNum > 0 ? ticketNum : null,
    env: acc.env,
    pair: FOCUSED_SYMBOL,
    leg: String(body.leg || "Web Signal"),
    timeframe: LOCKED_TF,
    side,
    lot: Number(Math.max(0.01, lot).toFixed(2)),
    entry: Number((Number.isFinite(entry) && entry > 0 ? entry : currentPrice).toFixed(2)),
    slCurrent: Number((Number.isFinite(slCurrent) && slCurrent > 0 ? slCurrent : 0).toFixed(2)),
    tp: Number((Number.isFinite(tp) && tp > 0 ? tp : 0).toFixed(2)),
    slPips,
    tpPips,
    usdPerPointPerLot: ratePerPoint,
    score: Number(body.score || getSymbolEval().score || 75),
    floatingUsd: 0,
    floatingR: 0,
    status: "OPEN",
    lockStatus: "ACTIVE",
    lastLockedSl: null,
    source: String(body.source || "MT5_WEB_SIGNAL"),
    openedAt: new Date().toISOString(),
  };

  const initMetrics = calcFloatingMetrics(acc, pos, currentPrice);
  pos.floatingUsd = Number(initMetrics.floatingUsd.toFixed(2));
  pos.floatingR = Number(initMetrics.floatingR.toFixed(2));

  acc.openPositions.push(pos);

  if (body.balance !== undefined && !Number.isNaN(Number(body.balance))) {
    applyBrokerBalanceSync(acc, Number(body.balance), body.equity);
  }

  writeVpsLog(
    "INFO",
    "MT5_OPEN",
    `[${acc.env.toUpperCase()}] [${FOCUSED_SYMBOL}] [M5] Posisi ${pos.side} terkonfirmasi terbuka di MT5`,
    {
      id: pos.id,
      ticket: pos.ticket,
      lot: pos.lot,
      entry: pos.entry,
      sl: pos.slCurrent,
      tp: pos.tp,
    }
  );

  return pos;
}

function closeSinglePositionToJournal(acc, pos, closePrice, pips, realizedUsd, reasonLabel) {
  const spec = XAU_SPEC;
  const lot = Number(pos.lot || 0.01);
  const slPips = Math.max(0.5, Number(pos.slPips || acc.riskConfig.slPipsDefault || spec.defaultSlPips));
  const slPoints = slPips / spec.pipsPerPoint;
  const ratePerPoint = Number(pos.usdPerPointPerLot || acc.usdPerPointPerLot || spec.usdPerPointPerLot);
  const slUsd = Math.max(0.01, slPoints * ratePerPoint * lot);
  const roundedUsd = Number(realizedUsd.toFixed(2));
  const realizedR = Number((roundedUsd / slUsd).toFixed(2));

  if (acc.syncBalanceFromBroker === false) {
    acc.balance = Number((Number(acc.balance) + roundedUsd).toFixed(2));
    acc.equity = Number((Number(acc.equity ?? acc.balance) + roundedUsd).toFixed(2));
  }

  acc.journal.unshift({
    id: pos.id,
    ticket: pos.ticket || pos.mt5Ticket || null,
    env: acc.env,
    pair: FOCUSED_SYMBOL,
    leg: pos.leg || "",
    timeframe: LOCKED_TF,
    side: pos.side,
    lot,
    entry: Number(pos.entry),
    closePrice: Number(closePrice.toFixed(2)),
    slPips,
    tpPips: Number(pos.tpPips || resolveTargetTpPips(acc.riskConfig || {}, slPips)),
    pips: Number(pips.toFixed(1)),
    score: Number(pos.score || getSymbolEval().score || 75),
    r: realizedR,
    profitUsd: roundedUsd,
    closeReason: reasonLabel,
    date: getTodayIsoWib(),
    time: getNowTimeWib(),
    archived: false,
  });

  if (acc.journal.length > 500) {
    const overflow = acc.journal.slice(500).map((item) => ({ ...item, archived: true }));
    acc.archivedJournal = [...overflow, ...(acc.archivedJournal || [])].slice(0, 1500);
    acc.journal = acc.journal.slice(0, 500);
  }

  scheduleAfterLossReentry(acc, pos, closePrice, roundedUsd, realizedR);

  writeVpsLog(
    roundedUsd >= 0 ? "INFO" : "WARN",
    "CLOSE_POS",
    `[${acc.env.toUpperCase()}] [${FOCUSED_SYMBOL}] [M5] Posisi ${pos.side} ${pos.leg || pos.id} ditutup (${reasonLabel})`,
    {
      id: pos.id,
      ticket: pos.ticket || pos.mt5Ticket || null,
      entry: pos.entry,
      closePrice: Number(closePrice.toFixed(2)),
      pips: Number(pips.toFixed(1)),
      profitUsd: roundedUsd,
      r: realizedR,
      balance: acc.balance,
    }
  );
}

function markPositionClosing(acc, pos, reasonLabel, targetClosePrice = null) {
  if (!pos) return false;
  const fallbackPx = Number.isFinite(Number(targetClosePrice)) ? Number(targetClosePrice) : getCurrentPrice();
  const { pips, floatingUsd, floatingR, evalPrice } = calcFloatingMetrics(acc, pos, fallbackPx);
  const alreadyClosing = pos.status === "CLOSING" || pos.lockStatus === "CLOSING";

  pos.status = "CLOSING";
  pos.lockStatus = "CLOSING";
  pos.closeReason = reasonLabel || pos.closeReason || "CLOSE_REQUESTED";
  pos.closingRequestedAt = pos.closingRequestedAt || Date.now();
  pos.closingPriceEstimate = Number(evalPrice.toFixed(2));
  pos.closingPipsEstimate = Number(pips.toFixed(1));
  pos.closingUsdEstimate = Number(floatingUsd.toFixed(2));
  pos.floatingUsd = Number(floatingUsd.toFixed(2));
  pos.floatingR = Number(floatingR.toFixed(2));
  pos.pair = FOCUSED_SYMBOL;
  pos.timeframe = LOCKED_TF;

  if (!alreadyClosing) {
    queueMt5Command(acc.env, {
      action: "CLOSE",
      orderId: pos.id,
      ticket: pos.ticket || pos.mt5Ticket || null,
      side: pos.side,
      symbol: FOCUSED_SYMBOL,
      brokerSymbol: XAU_SPEC.brokerSymbol,
      lot: Number(pos.lot || 0.01),
      reason: pos.closeReason,
      targetUsd: Number(floatingUsd.toFixed(2)),
    });
    writeVpsLog(
      "INFO",
      "CLOSING_POS",
      `[${acc.env.toUpperCase()}] [${FOCUSED_SYMBOL}] [M5] Posisi ${pos.side} ${pos.id} berstatus CLOSING (perintah CLOSE dikirim ke MT5)`,
      { reason: pos.closeReason, price: pos.closingPriceEstimate, estUsd: pos.closingUsdEstimate }
    );
  }

  return !alreadyClosing;
}

function finalizeClosedPositionFromMt5(acc, matcher = {}, confirmPayload = {}) {
  const idx = acc.openPositions.findIndex((p) => {
    if (!p) return false;
    if (matcher.ticket && Number(matcher.ticket) > 0 && String(p.ticket || p.mt5Ticket || "") === String(matcher.ticket)) {
      return true;
    }
    if (matcher.orderId && String(p.id) === String(matcher.orderId)) return true;
    return false;
  });

  const currentPrice = getCurrentPrice();
  const actualClosePrice =
    confirmPayload.closePrice !== undefined && !Number.isNaN(Number(confirmPayload.closePrice))
      ? Number(confirmPayload.closePrice)
      : Number(
          confirmPayload.price !== undefined && !Number.isNaN(Number(confirmPayload.price))
            ? confirmPayload.price
            : currentPrice
        );

  const reasonLabel = String(confirmPayload.closeReason || "MT5_CONFIRMED_CLOSE");

  if (idx === -1) {
    const ticketNum = Number(matcher.ticket || confirmPayload.closedTicket || confirmPayload.ticket || 0);
    const syntheticId =
      String(matcher.orderId || confirmPayload.closedOrderId || "").trim() ||
      (ticketNum > 0 ? `mt5_${acc.env}_${ticketNum}` : `mt5_close_${acc.env}_${Date.now()}`);

    const alreadyInJournal = (acc.journal || []).some(
      (j) =>
        j &&
        ((ticketNum > 0 && String(j.ticket || "") === String(ticketNum)) || String(j.id) === syntheticId)
    );
    if (alreadyInJournal) return null;

    const fallbackSl = Number(confirmPayload.slPips || acc.riskConfig?.slPipsDefault || XAU_SPEC.defaultSlPips);
    const syntheticPos = {
      id: syntheticId,
      ticket: ticketNum > 0 ? ticketNum : null,
      env: acc.env,
      pair: FOCUSED_SYMBOL,
      leg: "MT5 Local",
      timeframe: LOCKED_TF,
      side: String(confirmPayload.side || "BUY").toUpperCase(),
      lot: Number(confirmPayload.lot || acc.riskConfig?.fixedLot || 0.01),
      entry: Number(confirmPayload.openPrice ?? actualClosePrice),
      slPips: fallbackSl,
      tpPips: Number(confirmPayload.tpPips || resolveTargetTpPips(acc.riskConfig || {}, fallbackSl)),
      score: Number(confirmPayload.score || getSymbolEval().score || 75),
    };

    const realizedUsd = Number(confirmPayload.profitUsd ?? confirmPayload.profit ?? 0);
    const pips = Number(confirmPayload.pips ?? 0);
    closeSinglePositionToJournal(acc, syntheticPos, actualClosePrice, pips, realizedUsd, reasonLabel);
    return syntheticPos;
  }

  const [pos] = acc.openPositions.splice(idx, 1);
  const calc = calcFloatingMetrics(acc, pos, actualClosePrice);
  const actualPips =
    confirmPayload.pips !== undefined && !Number.isNaN(Number(confirmPayload.pips))
      ? Number(confirmPayload.pips)
      : calc.pips;

  const actualProfitUsd =
    confirmPayload.profitUsd !== undefined && !Number.isNaN(Number(confirmPayload.profitUsd))
      ? Number(confirmPayload.profitUsd)
      : confirmPayload.profit !== undefined && !Number.isNaN(Number(confirmPayload.profit))
        ? Number(confirmPayload.profit)
        : pos.status === "CLOSING" && Number.isFinite(Number(pos.closingUsdEstimate))
          ? Number(pos.closingUsdEstimate)
          : calc.floatingUsd;

  closeSinglePositionToJournal(
    acc,
    pos,
    actualClosePrice,
    actualPips,
    actualProfitUsd,
    confirmPayload.closeReason || pos.closeReason || reasonLabel
  );
  return pos;
}

function processMt5CloseConfirmations(acc, body = {}) {
  let closedAny = false;
  const list = [];

  if (Array.isArray(body.closedPositions)) list.push(...body.closedPositions);
  if (Array.isArray(body.closedOrders)) list.push(...body.closedOrders);
  if (Array.isArray(body.closedTickets)) {
    body.closedTickets.forEach((t) => list.push({ ticket: t }));
  }
  if (body.closedOrderId || body.closedTicket || body.posTicket || body.ticket) {
    list.push({
      orderId: body.closedOrderId || body.orderId,
      ticket: body.closedTicket || body.posTicket || body.ticket,
      closePrice: body.closePrice,
      profitUsd: body.profitUsd ?? body.profit,
      pips: body.pips,
      closeReason: body.closeReason,
      side: body.side,
      lot: body.lot,
    });
  }

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const finalized = finalizeClosedPositionFromMt5(
      acc,
      { orderId: item.orderId || item.id, ticket: item.ticket || item.mt5Ticket },
      item
    );
    if (finalized) closedAny = true;
  }

  return closedAny;
}

function syncMt5LivePositions(acc, body = {}) {
  if (!Array.isArray(body.positions)) return false;
  let updated = false;
  const reportedTickets = new Set();

  for (const rawPos of body.positions) {
    if (!rawPos || typeof rawPos !== "object") continue;
    const tNum = Number(rawPos.ticket || 0);
    if (tNum > 0) reportedTickets.add(String(tNum));

    const existing = acc.openPositions.find(
      (p) => p && tNum > 0 && String(p.ticket || p.mt5Ticket || "") === String(tNum)
    );
    if (existing) {
      if (existing.status === "PENDING_MT5") {
        existing.status = "OPEN";
        if (existing.lockStatus === "QUEUED") existing.lockStatus = "ACTIVE";
      }
      if (rawPos.profit !== undefined && !Number.isNaN(Number(rawPos.profit))) {
        const mt5Usd = Number(Number(rawPos.profit).toFixed(2));
        existing.mt5ReportedUsd = mt5Usd;
        if (existing.status !== "CLOSING") {
          existing.floatingUsd = mt5Usd;
        }
        updated = true;
      }
      if (rawPos.sl !== undefined && !Number.isNaN(Number(rawPos.sl))) {
        const syncedSl = Number(Number(rawPos.sl).toFixed(2));
        if (syncedSl > 0) {
          const prevSl = Number(existing.slCurrent || 0);
          const isStaleLowerSlAfterLock =
            existing.lastLockedSl &&
            Number(existing.lastLockedSl) > 0 &&
            existing.lockStatus &&
            String(existing.lockStatus).includes("LOCK") &&
            ((existing.side === "BUY" && syncedSl < Number(existing.lastLockedSl) - 0.01) ||
              (existing.side === "SELL" && syncedSl > Number(existing.lastLockedSl) + 0.01));

          if (!isStaleLowerSlAfterLock) {
            existing.slCurrent = syncedSl;
            if (
              (existing.side === "BUY" && syncedSl >= Number(existing.entry)) ||
              (existing.side === "SELL" && syncedSl > 0 && syncedSl <= Number(existing.entry))
            ) {
              existing.lastLockedSl = syncedSl;
              if (!String(existing.lockStatus || "").includes("LOCK")) {
                existing.lockStatus = `LOCKED (${syncedSl.toFixed(2)})`;
              }
            }
          } else if (prevSl <= 0) {
            existing.slCurrent = syncedSl;
          }
        }
      }
      if (rawPos.tp !== undefined && !Number.isNaN(Number(rawPos.tp))) {
        existing.tp = Number(Number(rawPos.tp).toFixed(2));
      }
    }
  }

  if (body.strictSyncPositions === true && acc.openPositions.length > 0) {
    const remaining = [];
    for (const p of acc.openPositions) {
      const pTicket = String(p.ticket || p.mt5Ticket || "");
      if (pTicket && !reportedTickets.has(pTicket) && p.status !== "PENDING_MT5") {
        finalizeClosedPositionFromMt5(acc, { ticket: Number(pTicket), orderId: p.id }, {
          closeReason: p.status === "CLOSING" ? p.closeReason || "WEB_CLOSE" : "MT5_CLOSED_SYNC",
          profitUsd: p.status === "CLOSING" && Number.isFinite(Number(p.closingUsdEstimate)) ? p.closingUsdEstimate : p.floatingUsd,
        });
        updated = true;
      } else {
        remaining.push(p);
      }
    }
    acc.openPositions = remaining;
  }

  return updated;
}

function processPendingAfterLoss(acc, currentPrice, cfg) {
  const pLoss = acc.pendingAfterLoss;
  if (!pLoss || !pLoss.active) return false;

  if (!cfg.lossReentryEnabled) {
    acc.pendingAfterLoss = null;
    return true;
  }

  if (Date.now() < Number(pLoss.executeAfterAt || 0)) {
    return false;
  }

  if (!isMt5Connected(acc.env) || !acc.isAutoExec || acc.isPaused) {
    return false;
  }

  const guard = checkGuards(acc);
  if (guard.blocked) {
    acc.pendingAfterLoss = null;
    writeVpsLog(
      "WARN",
      "LOSS_REENTRY",
      `[${acc.env.toUpperCase()}] [${FOCUSED_SYMBOL}] Pending re-entry dibatalkan oleh guard: ${guard.reason}`
    );
    return true;
  }

  const spec = XAU_SPEC;
  const side = String(pLoss.side || "BUY").toUpperCase();
  const slPips = Math.max(0.5, Number(cfg.slPipsDefault || spec.defaultSlPips));
  const tpPips = resolveTargetTpPips(cfg, slPips);
  const lot = computeLot(acc, slPips);
  const offsetPts = Math.max(0, Number(pLoss.offsetPips ?? 3.0)) / spec.pipsPerPoint;

  acc.pendingAfterLoss = null;

  if (pLoss.mode === "pending_stop") {
    const triggerPrice = Number(
      (side === "BUY" ? currentPrice + offsetPts : currentPrice - offsetPts).toFixed(2)
    );
    const slDist = slPips / spec.pipsPerPoint;
    const tpDist = tpPips / spec.pipsPerPoint;
    const slPrice = Number((side === "BUY" ? triggerPrice - slDist : triggerPrice + slDist).toFixed(2));
    const tpPrice = Number((side === "BUY" ? triggerPrice + tpDist : triggerPrice - tpDist).toFixed(2));
    const orderId = `pend_loss_${acc.env}_${Date.now()}`;

    queueMt5Command(acc.env, {
      action: "PENDING_OPEN",
      pendingType: side === "BUY" ? "BUY_STOP" : "SELL_STOP",
      side,
      symbol: FOCUSED_SYMBOL,
      brokerSymbol: spec.brokerSymbol,
      lot,
      triggerPrice,
      slPips,
      tpPips,
      slPrice,
      tpPrice,
      source: "AFTER_LOSS_PENDING",
      orderId,
    });

    writeVpsLog(
      "INFO",
      "LOSS_REENTRY",
      `[${acc.env.toUpperCase()}] [${FOCUSED_SYMBOL}] [M5] Perintah PENDING_OPEN (${side === "BUY" ? "BUY_STOP" : "SELL_STOP"}) dikirim ke MT5`,
      { orderId, lot, triggerPrice, slPrice, tpPrice }
    );
    return true;
  }

  openSignalPositions(acc.env, side, null, 1, "AFTER_LOSS_DELAY");
  return true;
}

function monitorAccountPositions(acc) {
  if (!acc || !Array.isArray(acc.openPositions)) return false;

  const spec = XAU_SPEC;
  const currentPrice = getCurrentPrice();
  const cfg = sanitizeRiskConfig(acc.riskConfig);
  const mt5Online = isMt5Connected(acc.env);
  const maxLossUsdPerPos = Number(cfg.maxLossUsdPerPos ?? 0);
  const quickCloseEnabled = Boolean(cfg.quickCloseEnabled);
  const quickCloseUsd = Number(cfg.quickCloseUsd ?? 0);
  const lockEnabled = Boolean(cfg.profitLockEnabled);
  const lockTriggerR = Math.max(0.05, Number(cfg.lockTriggerR ?? 0.6));
  const lockSecureR = Math.max(0.05, Number(cfg.lockSecureR ?? 0.3));

  let changed = mt5Online ? processPendingAfterLoss(acc, currentPrice, cfg) : false;
  const stillOpen = [];

  for (const pos of acc.openPositions) {
    if (!pos || typeof pos !== "object") continue;
    const { pips, floatingUsd, floatingR, evalPrice } = calcFloatingMetrics(acc, pos, currentPrice);
    const entry = Number(pos.entry);
    const slPips = Math.max(0.5, Number(pos.slPips || cfg.slPipsDefault || spec.defaultSlPips));

    const effectiveUsd =
      pos.status === "CLOSING" && Number.isFinite(Number(pos.closingUsdEstimate))
        ? Number(pos.closingUsdEstimate)
        : pos.status !== "CLOSING" &&
            pos.mt5ReportedUsd !== undefined &&
            pos.mt5ReportedUsd !== null &&
            Number.isFinite(Number(pos.mt5ReportedUsd)) &&
            pos.status !== "PENDING_MT5"
          ? Number(pos.mt5ReportedUsd)
          : Number(floatingUsd.toFixed(2));

    if (pos.status === "CLOSING") {
      const elapsedClosing = Date.now() - Number(pos.closingRequestedAt || Date.now());
      if (elapsedClosing >= CLOSE_CONFIRM_TIMEOUT_MS) {
        const lockedPips = Number.isFinite(Number(pos.closingPipsEstimate)) ? Number(pos.closingPipsEstimate) : Number(pips.toFixed(1));
        const lockedUsd = Number.isFinite(Number(pos.closingUsdEstimate)) ? Number(pos.closingUsdEstimate) : effectiveUsd;
        const lockedPx = Number.isFinite(Number(pos.closingPriceEstimate)) ? Number(pos.closingPriceEstimate) : currentPrice;
        closeSinglePositionToJournal(
          acc,
          pos,
          lockedPx,
          lockedPips,
          lockedUsd,
          `${pos.closeReason || "CLOSE"}_TIMEOUT`
        );
        changed = true;
        continue;
      }
      pos.pair = FOCUSED_SYMBOL;
      pos.timeframe = LOCKED_TF;
      pos.lockStatus = "CLOSING";
      pos.floatingUsd = effectiveUsd;
      pos.floatingR = Number(floatingR.toFixed(2));
      stillOpen.push(pos);
      continue;
    }

    if (mt5Online && quickCloseEnabled && quickCloseUsd > 0 && effectiveUsd >= quickCloseUsd) {
      changed = markPositionClosing(acc, pos, "WEB_QUICK_CLOSE_USD", currentPrice) || changed;
      stillOpen.push(pos);
      continue;
    }

    if (mt5Online && maxLossUsdPerPos > 0 && effectiveUsd <= -Math.abs(maxLossUsdPerPos)) {
      changed = markPositionClosing(acc, pos, "MAX_LOSS_PER_POS", currentPrice) || changed;
      stillOpen.push(pos);
      continue;
    }

    const sideUpper = String(pos.side || "BUY").toUpperCase();
    if (lockEnabled && Number.isFinite(entry) && entry > 10 && floatingR >= lockTriggerR) {
      const lockOffsetPoints = (lockSecureR * slPips) / spec.pipsPerPoint;
      const rawNewSl = sideUpper === "BUY" ? entry + lockOffsetPoints : entry - lockOffsetPoints;
      const newSl = Number(rawNewSl.toFixed(2));
      const curSl = Number(pos.slCurrent || 0);
      const prevLocked = Number(pos.lastLockedSl || 0);

      const safePriceOk =
        sideUpper === "BUY" ? newSl < evalPrice - 0.05 : newSl > evalPrice + 0.05;

      const improvesSl =
        sideUpper === "BUY"
          ? newSl > curSl + 0.01 && newSl > prevLocked + 0.01
          : (curSl <= 0 || newSl < curSl - 0.01) && (prevLocked <= 0 || newSl < prevLocked - 0.01);

      const needsRetry =
        prevLocked > 0 &&
        Math.abs(prevLocked - newSl) <= 0.02 &&
        !String(pos.lockStatus || "").includes("CONFIRMED") &&
        Date.now() - Number(pos.lastLockQueuedAt || 0) >= PROFIT_LOCK_RETRY_MS;

      if ((improvesSl && safePriceOk) || (needsRetry && safePriceOk)) {
        const lockLabel = `LOCKED +${lockSecureR}R`;
        pos.slCurrent = newSl;
        pos.lastLockedSl = newSl;
        pos.lastLockQueuedAt = Date.now();
        pos.lockStatus = mt5Online ? lockLabel : `${lockLabel} (WAIT_MT5)`;
        changed = true;

        queueMt5Command(acc.env, {
          action: "MODIFY_SL",
          orderId: pos.id,
          ticket: pos.ticket || pos.mt5Ticket || null,
          side: sideUpper,
          symbol: FOCUSED_SYMBOL,
          brokerSymbol: spec.brokerSymbol,
          newSl,
          tp: Number(pos.tp || 0),
          lockStatus: lockLabel,
        });

        writeVpsLog(
          "INFO",
          "PROFIT_LOCK",
          `[${acc.env.toUpperCase()}] [${FOCUSED_SYMBOL}] [M5] ProfitLock terpicu (+${floatingR.toFixed(2)}R >= +${lockTriggerR}R), perintah MODIFY_SL dikirim ke MT5`,
          {
            id: pos.id,
            ticket: pos.ticket || pos.mt5Ticket || null,
            side: sideUpper,
            entry,
            evalPrice,
            newSl,
            lockStatus: pos.lockStatus,
            mt5Online,
          }
        );
      }
    } else if (!pos.lockStatus) {
      pos.lockStatus = pos.status === "PENDING_MT5" ? "QUEUED" : "ACTIVE";
    }

    pos.status = pos.status || "OPEN";
    pos.pair = FOCUSED_SYMBOL;
    pos.timeframe = LOCKED_TF;
    pos.floatingUsd = effectiveUsd;
    pos.floatingR = Number(floatingR.toFixed(2));
    stillOpen.push(pos);
  }

  if (changed || stillOpen.length !== acc.openPositions.length) {
    acc.openPositions = stillOpen;
    return true;
  }
  return false;
}

function monitorAllAccountsPositions() {
  const dChanged = monitorAccountPositions(getAccount("demo"));
  const rChanged = monitorAccountPositions(getAccount("real"));
  if (dChanged || rChanged) {
    saveStateToDisk(true);
  }
}

async function openSignalPositions(env, side, scoreOverride = null, customEntries = null, sourceMode = "WEB_SIGNAL") {
  const acc = getAccount(env);
  const spec = XAU_SPEC;
  const evalObj = getSymbolEval();
  const entryPrice = getCurrentPrice();

  if (sourceMode !== "MANUAL" && !isMt5Connected(acc.env)) {
    writeVpsLog(
      "WARN",
      "MT5_OFFLINE_BLOCK",
      `[${acc.env.toUpperCase()}] [${FOCUSED_SYMBOL}] [M5] Auto-open ${side} dihentikan karena koneksi Exness Bridge MT5 terputus`,
      { mode: sourceMode }
    );
    return { ok: false, blocked: true, reason: "Koneksi Exness Bridge MT5 terputus" };
  }

  if (side === "SKIP") {
    acc.journal.unshift({
      id: `skip_${Date.now()}`,
      env: acc.env,
      pair: FOCUSED_SYMBOL,
      timeframe: LOCKED_TF,
      side: "SKIP",
      lot: 0,
      entry: entryPrice,
      slPips: 0,
      tpPips: 0,
      pips: 0,
      score: Number(scoreOverride ?? evalObj.score ?? 50),
      r: 0,
      profitUsd: 0,
      date: getTodayIsoWib(),
      time: getNowTimeWib(),
      archived: false,
    });
    saveStateToDisk(true);
    return { ok: true, opened: 0 };
  }

  const guard = checkGuards(acc);
  if (guard.blocked) {
    writeVpsLog("WARN", "GUARD_BLOCK", `[${acc.env.toUpperCase()}] [${FOCUSED_SYMBOL}] [M5] Entry ${side} ditahan: ${guard.reason}`, { mode: sourceMode });
    return { ok: false, blocked: true, reason: guard.reason };
  }

  const cfg = sanitizeRiskConfig(acc.riskConfig);
  const maxOpen = Number(cfg.maxOpenTrades || 10);
  const availableSlots = Math.max(0, maxOpen - acc.openPositions.length);
  if (availableSlots <= 0) {
    return { ok: false, blocked: true, reason: `Max Posisi Aktif (${maxOpen})` };
  }

  const entriesCount = Math.min(
    availableSlots,
    Math.max(1, Number(customEntries ?? cfg.entriesPerSignal ?? 1))
  );
  const slPips = Math.max(0.5, Number(cfg.slPipsDefault ?? spec.defaultSlPips));
  const tpPips = resolveTargetTpPips(cfg, slPips);
  const lot = computeLot(acc, slPips);
  const score = Number(scoreOverride ?? evalObj.score ?? 75);

  const slDist = slPips / spec.pipsPerPoint;
  const tpDist = tpPips / spec.pipsPerPoint;
  const estSlPrice = Number((side === "BUY" ? entryPrice - slDist : entryPrice + slDist).toFixed(2));
  const estTpPrice = Number((side === "BUY" ? entryPrice + tpDist : entryPrice - tpDist).toFixed(2));

  const created = [];
  for (let i = 1; i <= entriesCount; i++) {
    const orderId = `cmd_${acc.env}_XAUUSD_${Date.now()}_${i}_${Math.floor(Math.random() * 1000)}`;
    queueMt5Command(acc.env, {
      action: "OPEN",
      side,
      symbol: FOCUSED_SYMBOL,
      brokerSymbol: spec.brokerSymbol,
      lot,
      slPips,
      tpPips,
      slPrice: estSlPrice,
      tpPrice: estTpPrice,
      score,
      source: sourceMode,
      orderId,
    });

    const newPos = {
      id: orderId,
      ticket: null,
      mt5Ticket: null,
      env: acc.env,
      pair: FOCUSED_SYMBOL,
      leg: `Web #${i}`,
      timeframe: LOCKED_TF,
      side,
      lot,
      entry: Number(entryPrice.toFixed(2)),
      slCurrent: estSlPrice,
      tp: estTpPrice,
      slPips,
      tpPips,
      usdPerPointPerLot: Number(acc.usdPerPointPerLot || spec.usdPerPointPerLot),
      score,
      floatingUsd: 0,
      floatingR: 0,
      status: "PENDING_MT5",
      lockStatus: "QUEUED",
      lastLockedSl: null,
      source: sourceMode,
      openedAt: new Date().toISOString(),
    };

    const metrics = calcFloatingMetrics(acc, newPos, entryPrice);
    newPos.floatingUsd = Number(metrics.floatingUsd.toFixed(2));
    newPos.floatingR = Number(metrics.floatingR.toFixed(2));

    acc.openPositions.push(newPos);

    created.push({ id: orderId, side, lot, slPips, tpPips, slPrice: estSlPrice, tpPrice: estTpPrice });
  }

  saveStateToDisk(true);
  broadcastStateToClients(acc.env, true);
  writeVpsLog(
    "INFO",
    "OPEN_CMD",
    `[${acc.env.toUpperCase()}] [${FOCUSED_SYMBOL}] [M5] Sinyal ${side} dikirim ke antrean MT5 (${sourceMode})`,
    { lot, slPips, tpPips, slPrice: estSlPrice, tpPrice: estTpPrice, score }
  );
  return { ok: true, opened: created.length, positions: created };
}

function applyIncomingPrice(newPrice, sourceName = "MT5_XAU_LIVE", quoteMeta = {}) {
  const numericPrice = Number(newPrice);
  if (!Number.isFinite(numericPrice) || numericPrice <= 10) return;

  const bars = getSymbolBars();
  const prevPrice = getCurrentPrice();
  const cleanPrice = Number(numericPrice.toFixed(2));
  state.price = cleanPrice;
  state.prices = { [FOCUSED_SYMBOL]: cleanPrice };
  if (quoteMeta.bid !== undefined && Number(quoteMeta.bid) > 10) {
    state.bid = Number(Number(quoteMeta.bid).toFixed(2));
  }
  if (quoteMeta.ask !== undefined && Number(quoteMeta.ask) > 10) {
    state.ask = Number(Number(quoteMeta.ask).toFixed(2));
  }
  if (quoteMeta.env) {
    const qAcc = getAccount(quoteMeta.env);
    if (state.bid !== null) qAcc.bid = state.bid;
    if (state.ask !== null) qAcc.ask = state.ask;
    if (Number(quoteMeta.usdPerPointPerLot) > 0) {
      qAcc.usdPerPointPerLot = Number(quoteMeta.usdPerPointPerLot);
    }
  }
  liveFeedSource = sourceName;

  if (sourceName !== "SIMULATION" && sourceName !== "MICRO_TICK") {
    lastExternalLiveAt = Date.now();
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const currentM5Sec = Math.floor(nowSec / 300) * 300;
  const lastBar = bars[bars.length - 1];

  if (!lastBar || lastBar.time < currentM5Sec) {
    bars.push({
      time: currentM5Sec,
      open: prevPrice,
      high: Number(Math.max(prevPrice, cleanPrice).toFixed(2)),
      low: Number(Math.min(prevPrice, cleanPrice).toFixed(2)),
      close: cleanPrice,
    });
    if (bars.length > 200) bars.shift();
  } else {
    lastBar.close = cleanPrice;
    lastBar.high = Number(Math.max(lastBar.high, cleanPrice).toFixed(2));
    lastBar.low = Number(Math.min(lastBar.low, cleanPrice).toFixed(2));
  }

  const localEval = evaluateM5ScalpSetup(bars, cleanPrice);
  const currentStoredEval = getSymbolEval();
  const evalM5 =
    GEMINI_API_KEY && currentStoredEval?.engine?.startsWith("GEMINI")
      ? { ...currentStoredEval, price: cleanPrice }
      : localEval;

  state.aiEvaluation = evalM5;
  state.evalBySymbol = { [FOCUSED_SYMBOL]: evalM5 };

  if (GEMINI_API_KEY && SERVER_AUTO_OPEN) {
    for (const envName of ["demo", "real"]) {
      triggerGeminiEvaluationIfNeeded(envName, bars, cleanPrice, localEval);
    }
  } else if (SERVER_AUTO_OPEN) {
    for (const envName of ["demo", "real"]) {
      triggerWebAutoSignalIfNeeded(envName, evalM5);
    }
  }

  monitorAllAccountsPositions();
  refreshOpenPositionsMetrics(getAccount("demo"), cleanPrice);
  refreshOpenPositionsMetrics(getAccount("real"), cleanPrice);
  saveStateToDisk(false);
  broadcastStateToClients(state.activeEnv, false);
}

function connectRealtimePriceWebSocket() {
  if (!LIVE_PRICE_API_KEY || isShuttingDown) return;
  if (typeof globalThis.WebSocket !== "function") {
    writeVpsLog("WARN", "PRICE_WS", "Native WebSocket tidak tersedia di runtime ini, mengandalkan MT5 feed");
    return;
  }

  if (priceWs) {
    try { priceWs.close(); } catch {}
    priceWs = null;
  }

  const wsUrl = `wss://ws.finnhub.io?token=${encodeURIComponent(LIVE_PRICE_API_KEY)}`;
  const fhXau = XAU_SPEC.finnhubSymbol;

  writeVpsLog("INFO", "PRICE_WS", `Menghubungkan ke Finnhub Real-Time WebSocket (${fhXau})...`);

  const ws = new globalThis.WebSocket(wsUrl);
  priceWs = ws;

  ws.addEventListener("open", () => {
    writeVpsLog("INFO", "PRICE_WS", `WebSocket terhubung, subscribe ${fhXau}...`);
    try {
      ws.send(JSON.stringify({ type: "subscribe", symbol: fhXau }));
    } catch {}
  });

  ws.addEventListener("message", (event) => {
    const activeAcc = getAccount(state.activeEnv);
    if (activeAcc.isPaused || !isMt5Connected(activeAcc.env)) return;

    try {
      const rawText = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
      const msg = JSON.parse(rawText);

      if (msg.type === "trade" && Array.isArray(msg.data) && msg.data.length > 0) {
        let latest = null;
        for (const tick of msg.data) {
          if (tick && tick.p !== undefined && !Number.isNaN(Number(tick.p))) {
            const tickTime = Number(tick.t || 0);
            if (!latest || tickTime >= latest.t) {
              latest = { price: Number(tick.p), t: tickTime };
            }
          }
        }
        if (latest && Date.now() - lastMt5SymbolTickAt >= 10000) {
          lastWsTickAt = Date.now();
          applyIncomingPrice(latest.price, "FINNHUB_WS");
        }
      }
    } catch (err) {
      writeVpsLog("ERROR", "PRICE_WS", "Gagal parse pesan WebSocket harga", { error: err.message });
    }
  });

  ws.addEventListener("close", (event) => {
    if (!isShuttingDown) {
      writeVpsLog("WARN", "PRICE_WS", `WebSocket tertutup (${event?.code || 0}), reconnect dalam 2 detik`);
      wsReconnectTimer = setTimeout(connectRealtimePriceWebSocket, 2000);
    }
  });

  ws.addEventListener("error", () => {
    writeVpsLog("WARN", "PRICE_WS", "Koneksi WebSocket menemui kendala");
  });
}

async function fetchRealtimeRestBackup() {
  if (!LIVE_PRICE_API_KEY) return;
  const activeAcc = getAccount(state.activeEnv);
  if (activeAcc.isPaused || !isMt5Connected(activeAcc.env)) return;
  if (Date.now() - lastMt5SymbolTickAt < 10000) return;
  if (Date.now() - lastWsTickAt < 1500) return;

  try {
    const endpoint = `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(XAU_SPEC.finnhubSymbol)}&token=${encodeURIComponent(LIVE_PRICE_API_KEY)}`;
    const res = await fetch(endpoint);
    if (!res.ok) return;
    const data = await res.json();
    const rawPrice = data?.c;

    if (rawPrice !== undefined && Number(rawPrice) > 0 && !Number.isNaN(Number(rawPrice))) {
      applyIncomingPrice(Number(rawPrice), "FINNHUB_REST");
    }
  } catch (err) {
    writeVpsLog("ERROR", "PRICE_REST", "Gagal mengambil harga REST XAU/USD", { error: err.message });
  }
}

function advanceMarketTick() {
  const activeAcc = getAccount(state.activeEnv);
  if (activeAcc.isPaused) return;

  if (!isMt5Connected(activeAcc.env)) {
    liveFeedSource = "MT5_DISCONNECTED";
    refreshOpenPositionsMetrics(getAccount("demo"));
    refreshOpenPositionsMetrics(getAccount("real"));
    return;
  }

  const spec = XAU_SPEC;
  const mt5SymRecent = Date.now() - lastMt5SymbolTickAt < 10000;
  const mt5Recent = Date.now() - (lastMt5HeartbeatAt[activeAcc.env] || 0) < 10000;
  const freshExternalTick = Date.now() - lastExternalLiveAt < 4000;

  if (!mt5SymRecent && !mt5Recent && !freshExternalTick && LIVE_PRICE_API_KEY) {
    const prevPrice = getCurrentPrice();
    const microStep = Math.sin(Date.now() / 1600) * (spec.simStep * 0.6) + (Math.random() - 0.5) * spec.simStep;
    const nextPrice = Number(Math.max(10, prevPrice + microStep).toFixed(2));
    applyIncomingPrice(nextPrice, "MICRO_TICK");
  }
  monitorAllAccountsPositions();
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

function buildStateResponsePayload(env, tf = "5", options = {}) {
  const targetEnv = normalizeEnv(env);
  const spec = XAU_SPEC;
  const acc = getAccount(targetEnv);
  refreshOpenPositionsMetrics(acc);
  const sess = getSessionStatusWib();
  const currentPrice = getCurrentPrice();
  const bars = getSymbolBars();
  const aiEvaluation = getSymbolEval();
  const currentSpreadPips = Number(acc.currentSpreadPips ?? spec.defaultSpreadPips);

  const filterDate = String(options.date || "ALL").trim();
  const includeArchive = options.includeArchive !== false;

  const availableDates = getAvailableJournalDates(acc);
  const combinedJournal = getCombinedJournal(acc, includeArchive);
  const filteredJournal =
    filterDate && filterDate !== "ALL"
      ? combinedJournal.filter((row) => String(row.date || "") === filterDate)
      : combinedJournal;

  const displayedBalance = computeBalanceForDate(acc, filterDate);
  const actualBalance = Number(acc.balance ?? displayedBalance);
  const modalAwal = Number(acc.initialBalance ?? actualBalance);
  const netProfitUsd = Number((actualBalance - modalAwal).toFixed(2));
  const roiPercent = modalAwal > 0 ? Number(((netProfitUsd / modalAwal) * 100).toFixed(2)) : 0;

  const mt5Connected = isMt5Connected(targetEnv, MT5_DISCONNECT_GRACE_MS);
  const isLiveFeedActive =
    mt5Connected || (Boolean(LIVE_PRICE_API_KEY) && Date.now() - lastExternalLiveAt < 15000);

  const pLoss = acc.pendingAfterLoss && acc.pendingAfterLoss.active ? acc.pendingAfterLoss : null;

  const flatState = {
    broker: "exness",
    timeframe: LOCKED_TF,
    brokerEnv: targetEnv,
    activeEnv: state.activeEnv,
    symbol: FOCUSED_SYMBOL,
    activeSymbol: FOCUSED_SYMBOL,
    availableSymbols: [FOCUSED_SYMBOL],
    symbolSpec: spec,
    price: currentPrice,
    bid: acc.bid ?? state.bid ?? null,
    ask: acc.ask ?? state.ask ?? null,
    prices: { [FOCUSED_SYMBOL]: currentPrice },
    executionMode: EXECUTION_MODE,
    aiEngine: GEMINI_API_KEY ? `GEMINI (${GEMINI_MODEL})` : "LOCAL_HEURISTIC",
    isAutoExec: acc.isAutoExec,
    isPaused: acc.isPaused,
    syncBalanceFromBroker: acc.syncBalanceFromBroker !== false,
    initialBalance: modalAwal,
    balance: displayedBalance,
    actualBalance,
    equity: Number(acc.equity ?? displayedBalance),
    netProfitUsd,
    roiPercent,
    selectedDate: "ALL",
    availableDates,
    archivedCount: Array.isArray(acc.archivedJournal) ? acc.archivedJournal.length : 0,
    totalHistoryCount: getCombinedJournal(acc, true).length,
    currentSpreadPips,
    brokerAccount: acc.brokerAccount,
    riskConfig: acc.riskConfig,
    sessionConfig: state.sessionConfig,
    newsConfig: state.newsConfig,
    pendingAfterLoss: pLoss,
    aiEvaluation,
    openPositions: acc.openPositions,
    journal: filteredJournal.slice(0, 200),
    livePrice: currentPrice,
  };

  return {
    ok: true,
    type: "state",
    tf: "5",
    timeframe: LOCKED_TF,
    broker: "exness",
    env: targetEnv,
    symbol: FOCUSED_SYMBOL,
    availableSymbols: [FOCUSED_SYMBOL],
    symbolSpec: spec,
    mt5Connected,
    liveFeedActive: isLiveFeedActive,
    liveFeedSource: mt5Connected ? liveFeedSource : "MT5_DISCONNECTED",
    livePrice: currentPrice,
    bid: acc.bid ?? state.bid ?? null,
    ask: acc.ask ?? state.ask ?? null,
    initialBalance: modalAwal,
    balance: displayedBalance,
    actualBalance,
    equity: Number(acc.equity ?? displayedBalance),
    netProfitUsd,
    roiPercent,
    pendingAfterLoss: pLoss,
    marketCondition: {
      bias: aiEvaluation?.side === "SELL" ? "M5 Bearish / Sell" : "M5 Bullish / Buy",
      session: sess.label,
      newsStatus: state.newsConfig?.enabled ? "GUARD ON" : "NONE",
    },
    bars,
    state: flatState,
    ts: Date.now(),
  };
}

function sendWsPayloadToClient(ws, env, options = {}) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    const clientEnv = normalizeEnv(env || ws.clientEnv || state.activeEnv || "demo");
    const payload = buildStateResponsePayload(clientEnv, "5", {
      date: "ALL",
      includeArchive: true,
    });
    ws.send(JSON.stringify(payload));
  } catch (err) {
    writeVpsLog("ERROR", "WS_SEND", "Gagal mengirim payload ke klien WebSocket", { error: err.message });
  }
}

function flushWsBroadcast(envOverride = null) {
  lastWsBroadcastAt = Date.now();
  if (wsBroadcastTimer) {
    clearTimeout(wsBroadcastTimer);
    wsBroadcastTimer = null;
  }
  if (!wss || !wss.clients || wss.clients.size === 0) return;

  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      const targetEnv = envOverride || client.clientEnv || state.activeEnv || "demo";
      sendWsPayloadToClient(client, targetEnv, { date: "ALL" });
    }
  });
}

function broadcastStateToClients(envOverride = null, immediate = false) {
  if (!wss || !wss.clients || wss.clients.size === 0) return;
  if (immediate) {
    flushWsBroadcast(envOverride);
    return;
  }
  const elapsed = Date.now() - lastWsBroadcastAt;
  if (elapsed >= WS_BROADCAST_MIN_INTERVAL_MS) {
    flushWsBroadcast(envOverride);
    return;
  }
  if (!wsBroadcastTimer) {
    wsBroadcastTimer = setTimeout(() => {
      flushWsBroadcast(envOverride);
    }, Math.max(20, WS_BROADCAST_MIN_INTERVAL_MS - elapsed));
  }
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Broker-Name, X-Account-Env, X-Symbol, X-Bridge-Token",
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
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Broker-Name, X-Account-Env, X-Symbol, X-Bridge-Token",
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
        return sendJson(res, 200, { ok: true, user: email, symbol: FOCUSED_SYMBOL, timeframe: LOCKED_TF });
      }
      writeVpsLog("WARN", "AUTH", `Percobaan login gagal: ${email || "(kosong)"}`);
      return sendJson(res, 401, { ok: false, message: "Email atau password salah" });
    }

    if (req.method === "POST" && pathname === "/api/symbol") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      state.activeSymbol = FOCUSED_SYMBOL;
      state.timeframe = LOCKED_TF;
      saveStateToDisk(true);
      broadcastStateToClients(targetEnv, true);
      return sendJson(res, 200, buildStateResponsePayload(targetEnv, "5"));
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
      if (body.balance !== undefined && parseLooseNumber(body.balance, NaN) >= 0) {
        applyBrokerBalanceSync(acc, body.balance, body.equity);
      }

      saveStateToDisk(true);
      broadcastStateToClients(targetEnv, true);
      writeVpsLog("INFO", "BROKER_ENV", `Akun Exness aktif diubah ke ${targetEnv.toUpperCase()} (${FOCUSED_SYMBOL})`, {
        balance: acc.balance,
        equity: acc.equity,
        syncBalanceFromBroker: acc.syncBalanceFromBroker,
      });
      return sendJson(res, 200, buildStateResponsePayload(targetEnv, "5"));
    }

    if (req.method === "GET" && pathname === "/api/state") {
      const targetEnv = resolveRequestEnv(req, parsedUrl);
      const dateParam = parsedUrl.searchParams.get("date") || "ALL";
      const includeArchiveParam = parsedUrl.searchParams.get("includeArchive") !== "0";
      return sendJson(
        res,
        200,
        buildStateResponsePayload(targetEnv, "5", {
          date: dateParam,
          includeArchive: includeArchiveParam,
        })
      );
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

      const topLevelRiskHints = {};
      for (const hintKey of [
        "minTpPips",
        "tpPipsDefault",
        "quickClosePips",
        "quickCloseUsd",
        "slPipsDefault",
        "rrTarget",
        "lossReentryEnabled",
        "lossReentryMode",
        "lossReentryDelaySec",
        "lossReentryOffsetPips",
      ]) {
        if (body[hintKey] !== undefined) topLevelRiskHints[hintKey] = body[hintKey];
      }

      if (body.riskConfig || Object.keys(topLevelRiskHints).length > 0) {
        acc.riskConfig = sanitizeRiskConfig({
          ...(acc.riskConfig || {}),
          ...(body.riskConfig || {}),
          ...topLevelRiskHints,
        });
        if (!acc.riskConfig.lossReentryEnabled) {
          acc.pendingAfterLoss = null;
        }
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
      if (body.initialBalance !== undefined && parseLooseNumber(body.initialBalance, NaN) >= 0) {
        const nextInit = Math.max(0, parseLooseNumber(body.initialBalance, acc.initialBalance));
        acc.initialBalance = nextInit;
        if (acc.syncBalanceFromBroker === false || body.rebaseBalanceToInitial) {
          const totalClosedUsd = (acc.journal || [])
            .filter((j) => j.side !== "SKIP")
            .reduce((sum, j) => sum + Number(j.profitUsd || 0), 0);
          acc.balance = Number((nextInit + totalClosedUsd).toFixed(2));
          acc.equity = acc.balance;
          acc.balanceAnchor = {
            date: getTodayIsoWib(),
            balance: acc.balance,
            updatedAt: new Date().toISOString(),
          };
        }
      }
      if (body.currentSpreadPips !== undefined && parseLooseNumber(body.currentSpreadPips, NaN) >= 0) {
        const sp = parseLooseNumber(body.currentSpreadPips, XAU_SPEC.defaultSpreadPips);
        acc.currentSpreadPips = sp;
        acc.spreadBySymbol = { [FOCUSED_SYMBOL]: sp };
      }

      saveStateToDisk(true);
      broadcastStateToClients(targetEnv, true);
      writeVpsLog("INFO", "SETTINGS", `[${targetEnv.toUpperCase()}] [${FOCUSED_SYMBOL}] Konfigurasi disimpan`, {
        initialBalance: acc.initialBalance,
        balance: acc.balance,
        tpUsd: acc.riskConfig.quickCloseUsd,
        tpPips: resolveTargetTpPips(acc.riskConfig, acc.riskConfig.slPipsDefault),
        slPips: acc.riskConfig.slPipsDefault,
        lossReentryEnabled: acc.riskConfig.lossReentryEnabled,
        lossReentryMode: acc.riskConfig.lossReentryMode,
        lossReentryDelaySec: acc.riskConfig.lossReentryDelaySec,
        lossReentryOffsetPips: acc.riskConfig.lossReentryOffsetPips,
      });
      return sendJson(res, 200, buildStateResponsePayload(targetEnv, "5"));
    }

    if (req.method === "POST" && pathname === "/api/mode") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);

      if (typeof body.isAutoExec === "boolean") acc.isAutoExec = body.isAutoExec;
      if (typeof body.isPaused === "boolean") acc.isPaused = body.isPaused;
      saveStateToDisk(true);
      broadcastStateToClients(targetEnv, true);
      writeVpsLog("INFO", "MODE", `[${targetEnv.toUpperCase()}] Mode eksekusi diubah`, {
        isAutoExec: acc.isAutoExec,
        isPaused: acc.isPaused,
      });
      return sendJson(res, 200, buildStateResponsePayload(targetEnv, "5"));
    }

    if (req.method === "POST" && pathname === "/api/trade/manual") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const action = String(body.action || "BUY").toUpperCase();
      const result = await openSignalPositions(targetEnv, action, null, 1, "MANUAL");
      if (!result.ok) {
        return sendJson(res, 400, { ok: false, message: result.reason || "Order ditolak", ...buildStateResponsePayload(targetEnv, "5") });
      }
      return sendJson(res, 200, { ok: true, queued: result.opened, ...buildStateResponsePayload(targetEnv, "5") });
    }

    if (req.method === "POST" && pathname === "/api/trade/close") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);
      const targetId = body.id;
      const currentPrice = getCurrentPrice();

      if (targetId === "ALL") {
        if (!acc.openPositions.length) {
          return sendJson(res, 200, { ok: true, closingCount: 0, ...buildStateResponsePayload(targetEnv, "5") });
        }
        for (const pos of acc.openPositions) {
          markPositionClosing(acc, pos, "MANUAL_CLOSE_ALL", currentPrice);
        }
      } else {
        const pos = acc.openPositions.find((p) => p.id === targetId || String(p.ticket || "") === String(targetId));
        if (!pos) {
          return sendJson(res, 404, { ok: false, message: "Posisi tidak ditemukan", ...buildStateResponsePayload(targetEnv, "5") });
        }
        markPositionClosing(acc, pos, "MANUAL_CLOSE", currentPrice);
      }

      saveStateToDisk(true);
      broadcastStateToClients(targetEnv, true);
      return sendJson(res, 200, { ok: true, status: "CLOSING", ...buildStateResponsePayload(targetEnv, "5") });
    }

    if (req.method === "POST" && pathname === "/api/journal/delete") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);
      const targetId = String(body.id || "").trim();

      if (!targetId) {
        return sendJson(res, 400, { ok: false, message: "ID transaksi wajib diisi" });
      }

      const beforeActive = acc.journal.length;
      const beforeArchive = acc.archivedJournal.length;
      acc.journal = acc.journal.filter((row) => String(row.id) !== targetId);
      acc.archivedJournal = acc.archivedJournal.filter((row) => String(row.id) !== targetId);

      if (acc.journal.length === beforeActive && acc.archivedJournal.length === beforeArchive) {
        return sendJson(res, 404, { ok: false, message: "Transaksi tidak ditemukan" });
      }

      saveStateToDisk(true);
      broadcastStateToClients(targetEnv, true);
      writeVpsLog("INFO", "JOURNAL_DELETE", `[${targetEnv.toUpperCase()}] Menghapus transaksi ${targetId}`);
      return sendJson(res, 200, {
        ok: true,
        deletedId: targetId,
        ...buildStateResponsePayload(targetEnv, "5", {
          date: body.date || "ALL",
          includeArchive: true,
        }),
      });
    }

    if (req.method === "POST" && pathname === "/api/journal/reset") {
      const body = await readJsonBody(req);
      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);
      const keepHistory = body.keepHistory !== false;
      const parsedTargetBalance = parseLooseNumber(body.setBalance, NaN);
      const targetBalance =
        Number.isFinite(parsedTargetBalance) && parsedTargetBalance >= 0
          ? Math.max(0, parsedTargetBalance)
          : Number(acc.initialBalance || 10);

      if (keepHistory && Array.isArray(acc.journal) && acc.journal.length > 0) {
        const existingArchiveIds = new Set((acc.archivedJournal || []).map((x) => String(x.id)));
        const toArchive = acc.journal
          .filter((x) => x && x.id && !existingArchiveIds.has(String(x.id)))
          .map((x) => ({ ...x, pair: FOCUSED_SYMBOL, timeframe: LOCKED_TF, archived: true }));
        acc.archivedJournal = [...toArchive, ...(acc.archivedJournal || [])].slice(0, 1500);
      } else if (!keepHistory) {
        acc.archivedJournal = [];
      }

      const cleanBalance = Number(targetBalance.toFixed(2));
      acc.initialBalance = cleanBalance;
      acc.balance = cleanBalance;
      acc.equity = cleanBalance;
      acc.openPositions = [];
      acc.journal = [];
      acc.pendingAfterLoss = null;
      acc.balanceAnchor = {
        date: getTodayIsoWib(),
        balance: cleanBalance,
        updatedAt: new Date().toISOString(),
      };

      if (acc.brokerAccount) {
        acc.brokerAccount.balance = cleanBalance;
        acc.brokerAccount.equity = cleanBalance;
      }

      saveStateToDisk(true);
      broadcastStateToClients(targetEnv, true);
      writeVpsLog("WARN", "JOURNAL_RESET", `[${targetEnv.toUpperCase()}] Saldo di-set ke ${cleanBalance} (arsip=${acc.archivedJournal.length})`);
      return sendJson(res, 200, {
        ok: true,
        message: "Saldo disetel sesuai target dan riwayat tetap tersimpan di arsip",
        ...buildStateResponsePayload(targetEnv, "5", {
          date: "ALL",
          includeArchive: true,
        }),
      });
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
        pair: FOCUSED_SYMBOL,
        timeframe: LOCKED_TF,
        side: String(t.side || "BUY").toUpperCase(),
        lot: Number(t.lot || 0.01),
        entry: Number(t.entry || getCurrentPrice()),
        slPips: Number(t.slPips || 10),
        tpPips: Number(t.tpPips || 15),
        pips: Number(t.pips || 0),
        score: Number(t.score || 75),
        r: Number(t.r || 0),
        profitUsd: Number(t.profitUsd ?? 0),
        date: t.date || getTodayIsoWib(),
        time: t.time || getNowTimeWib(),
        archived: false,
      }));

      acc.journal = replaceExisting ? normalized : [...normalized, ...acc.journal];
      saveStateToDisk(true);
      broadcastStateToClients(targetEnv, true);
      writeVpsLog("INFO", "IMPORT_BT", `[${targetEnv.toUpperCase()}] Mengimpor ${normalized.length} data backtest XAU/USD`, { replaceExisting });
      return sendJson(res, 200, { ok: true, importedCount: normalized.length, ...buildStateResponsePayload(targetEnv, "5") });
    }

    if (req.method === "POST" && pathname === "/api/mt5/open") {
      const body = await readJsonBody(req);
      if (!isBridgeTokenValid(req, body)) {
        return sendJson(res, 401, { ok: false, message: "Bridge token tidak valid" });
      }

      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);
      lastMt5HeartbeatAt[targetEnv] = Date.now();
      lastMt5SymbolTickAt = Date.now();

      if (body.openPrice !== undefined && !Number.isNaN(Number(body.openPrice)) && Number(body.openPrice) > 10) {
        state.price = Number(Number(body.openPrice).toFixed(2));
        state.prices = { [FOCUSED_SYMBOL]: state.price };
      }

      const openedPos = recordMt5OpenedPosition(acc, body);
      saveStateToDisk(true);
      broadcastStateToClients(targetEnv, true);

      return sendJson(res, 200, {
        ok: true,
        position: openedPos,
        ...buildStateResponsePayload(targetEnv, "5"),
      });
    }

    if (req.method === "POST" && (pathname === "/api/mt5/heartbeat" || pathname === "/api/mt5/tick")) {
      const body = await readJsonBody(req);

      if (!isBridgeTokenValid(req, body)) {
        return sendJson(res, 401, { ok: false, message: "Bridge token tidak valid" });
      }

      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);
      lastMt5HeartbeatAt[targetEnv] = Date.now();
      lastMt5SymbolTickAt = Date.now();

      const confirmedClosed = processMt5CloseConfirmations(acc, body);
      const syncedPos = syncMt5LivePositions(acc, body);

      if (body.spreadPips !== undefined && !Number.isNaN(Number(body.spreadPips))) {
        const sp = Number(body.spreadPips);
        acc.currentSpreadPips = sp;
        acc.spreadBySymbol = { [FOCUSED_SYMBOL]: sp };
      }
      if (body.balance !== undefined && !Number.isNaN(Number(body.balance))) {
        applyBrokerBalanceSync(acc, Number(body.balance), body.equity);
      }
      if (body.price !== undefined && !Number.isNaN(Number(body.price))) {
        const feedLabel = String(body.source || "MT5_XAU_LIVE").trim();
        applyIncomingPrice(Number(body.price), feedLabel, {
          env: targetEnv,
          bid: body.bid,
          ask: body.ask,
          usdPerPointPerLot: body.usdPerPointPerLot,
        });
      } else {
        monitorAllAccountsPositions();
        refreshOpenPositionsMetrics(acc);
        if (confirmedClosed || syncedPos) {
          saveStateToDisk(true);
        }
        broadcastStateToClients(targetEnv, confirmedClosed || syncedPos);
      }

      const queuedCommands = Array.isArray(pendingMt5Commands[targetEnv]) ? [...pendingMt5Commands[targetEnv]] : [];
      pendingMt5Commands[targetEnv] = [];

      return sendJson(res, 200, {
        ok: true,
        symbol: FOCUSED_SYMBOL,
        timeframe: LOCKED_TF,
        broker: "exness",
        env: targetEnv,
        feedSource: liveFeedSource,
        balance: acc.balance,
        equity: acc.equity,
        livePrice: getCurrentPrice(),
        aiEvaluation: getSymbolEval(),
        commands: queuedCommands,
        needHistory: !barsAreReal,
      });
    }

    if (req.method === "POST" && pathname === "/api/mt5/modify-confirm") {
      const body = await readJsonBody(req);
      if (!isBridgeTokenValid(req, body)) {
        return sendJson(res, 401, { ok: false, message: "Bridge token tidak valid" });
      }

      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);
      lastMt5HeartbeatAt[targetEnv] = Date.now();
      lastMt5SymbolTickAt = Date.now();

      const ticketNum = Number(body.ticket || 0);
      const orderId = String(body.orderId || "").trim();
      const pos = acc.openPositions.find(
        (p) =>
          p &&
          ((ticketNum > 0 && String(p.ticket || p.mt5Ticket || "") === String(ticketNum)) ||
            (orderId && String(p.id) === orderId))
      );

      if (pos && body.newSl !== undefined && Number(body.newSl) > 0) {
        const confirmedSl = Number(Number(body.newSl).toFixed(2));
        pos.slCurrent = confirmedSl;
        pos.lastLockedSl = confirmedSl;
        const baseLock = String(body.lockStatus || pos.lockStatus || "PROFIT_LOCKED").replace(/\s*\(WAIT_MT5\)/g, "");
        pos.lockStatus = `${baseLock} CONFIRMED`;
        writeVpsLog(
          "INFO",
          "PROFIT_LOCK_CONFIRM",
          `[${targetEnv.toUpperCase()}] [${FOCUSED_SYMBOL}] [M5] SL terkonfirmasi geser di MT5`,
          { id: pos.id, ticket: pos.ticket || pos.mt5Ticket, newSl: confirmedSl, lockStatus: pos.lockStatus }
        );
        saveStateToDisk(true);
        broadcastStateToClients(targetEnv, true);
      }

      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && pathname === "/api/mt5/close-confirm") {
      const body = await readJsonBody(req);

      if (!isBridgeTokenValid(req, body)) {
        return sendJson(res, 401, { ok: false, message: "Bridge token tidak valid" });
      }

      const targetEnv = resolveRequestEnv(req, parsedUrl, body);
      const acc = getAccount(targetEnv);
      lastMt5HeartbeatAt[targetEnv] = Date.now();
      lastMt5SymbolTickAt = Date.now();

      const confirmedClosed = processMt5CloseConfirmations(acc, body);
      if (body.balance !== undefined && !Number.isNaN(Number(body.balance))) {
        applyBrokerBalanceSync(acc, Number(body.balance), body.equity);
      }

      saveStateToDisk(true);
      broadcastStateToClients(targetEnv, true);
      return sendJson(res, 200, {
        ok: true,
        confirmedClosed,
        ...buildStateResponsePayload(targetEnv, "5"),
      });
    }

    if (req.method === "POST" && pathname === "/api/mt5/history") {
      const body = await readJsonBody(req);

      if (!isBridgeTokenValid(req, body)) {
        return sendJson(res, 401, { ok: false, message: "Bridge token tidak valid" });
      }

      const src = Array.isArray(body.bars) ? body.bars : [];
      const clean = src
        .map((b) => ({
          time: Math.floor(Number(b.time)),
          open: Number(Number(b.open).toFixed(2)),
          high: Number(Number(b.high).toFixed(2)),
          low: Number(Number(b.low).toFixed(2)),
          close: Number(Number(b.close).toFixed(2)),
        }))
        .filter((b) => [b.time, b.open, b.high, b.low, b.close].every(Number.isFinite) && b.time > 0 && b.low > 10 && b.high >= b.low)
        .sort((a, b) => a.time - b.time)
        .slice(-200);

      if (clean.length < 30) {
        return sendJson(res, 400, { ok: false, message: "Candle terlalu sedikit atau tidak valid", received: src.length });
      }

      state.bars = clean;
      state.barsBySymbol = { [FOCUSED_SYMBOL]: clean };
      barsAreReal = true;
      const lastClose = clean[clean.length - 1].close;
      const evalM5 = evaluateM5ScalpSetup(clean, lastClose);
      state.aiEvaluation = evalM5;
      state.evalBySymbol = { [FOCUSED_SYMBOL]: evalM5 };
      saveStateToDisk();
      broadcastStateToClients(state.activeEnv, true);
      writeVpsLog("INFO", "MT5_HISTORY", `Candle asli dari MT5 diterima: ${clean.length} bar M5`, { last: lastClose });
      return sendJson(res, 200, { ok: true, count: clean.length });
    }

    return sendJson(res, 404, { ok: false, message: "Endpoint tidak ditemukan" });
  } catch (err) {
    writeVpsLog("ERROR", "HTTP_SERVER", err.message || "Internal Server Error", { path: pathname });
    return sendJson(res, 500, { ok: false, message: err.message || "Internal Server Error" });
  }
});

wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws, req) => {
  const reqUrl = new URL(req.url || "/ws", `http://${req.headers.host || "localhost"}`);
  ws.clientEnv = normalizeEnv(reqUrl.searchParams.get("env") || state.activeEnv || "demo");
  ws.clientDate = reqUrl.searchParams.get("date") || "ALL";

  sendWsPayloadToClient(ws, ws.clientEnv, { date: ws.clientDate });

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg?.type === "ping") {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        }
      } else if (msg?.type === "subscribe") {
        if (msg.env) ws.clientEnv = normalizeEnv(msg.env);
        if (msg.date !== undefined) ws.clientDate = String(msg.date || "ALL");
        sendWsPayloadToClient(ws, ws.clientEnv, { date: ws.clientDate });
      }
    } catch {}
  });
});

loadStateFromDisk();
writeVpsLog("INFO", "BOOT", `Server berjalan di port ${PORT}`, {
  broker: "exness",
  symbol: FOCUSED_SYMBOL,
  timeframe: LOCKED_TF,
  wsPath: "/ws",
  stateFile: STATE_FILE_PATH,
  executionMode: EXECUTION_MODE,
  serverAutoOpen: SERVER_AUTO_OPEN,
  aiEngine: GEMINI_API_KEY ? `GEMINI (${GEMINI_MODEL})` : "LOCAL_HEURISTIC",
  feedKeyConfigured: Boolean(LIVE_PRICE_API_KEY),
  minAiScore: MIN_AI_SCORE,
  logFile: LOG_FILE_PATH,
});

if (LIVE_PRICE_API_KEY) {
  connectRealtimePriceWebSocket();
  fetchRealtimeRestBackup();
  setInterval(fetchRealtimeRestBackup, LIVE_POLL_INTERVAL_MS);
}
setInterval(advanceMarketTick, 800);

process.on("SIGTERM", () => {
  isShuttingDown = true;
  saveStateToDisk(true);
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  if (wsBroadcastTimer) clearTimeout(wsBroadcastTimer);
  if (priceWs) {
    try { priceWs.close(); } catch {}
  }
  if (wss) {
    try { wss.close(); } catch {}
  }
});

server.listen(PORT, "0.0.0.0", () => {
  writeVpsLog("INFO", "HTTP_LISTEN", `Mendengarkan koneksi di 0.0.0.0:${PORT} (HTTP + WS /ws • ${FOCUSED_SYMBOL} ${LOCKED_TF})`);
});
