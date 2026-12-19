import http from "http";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { URL, fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const MIN_AI_SCORE = Number(process.env.MIN_AI_SCORE || 62);
const MT5_BRIDGE_TOKEN = String(process.env.MT5_BRIDGE_TOKEN || "").trim();
const SERVER_AUTO_OPEN = String(process.env.SERVER_AUTO_OPEN || "true").trim().toLowerCase() === "true";
const DISK_SAVE_THROTTLE_MS = Math.max(1000, Number(process.env.DISK_SAVE_THROTTLE_MS || 5000));
const WS_BROADCAST_MIN_INTERVAL_MS = Math.max(50, Number(process.env.WS_BROADCAST_MIN_INTERVAL_MS || 120));
const CLOSE_CONFIRM_TIMEOUT_MS = Math.max(3000, Number(process.env.CLOSE_CONFIRM_TIMEOUT_MS || 15000));
const MT5_DISCONNECT_GRACE_MS = Math.max(5000, Number(process.env.MT5_DISCONNECT_GRACE_MS || 12000));
const PROFIT_LOCK_RETRY_MS = Math.max(2500, Number(process.env.PROFIT_LOCK_RETRY_MS || 4000));

// Cooldown & Anti-Reentry Guards (Mencegah spam entry setelah SL)
const SINGLE_SL_COOLDOWN_MS = Math.max(60000, Number(process.env.SINGLE_SL_COOLDOWN_MS || 12 * 60 * 1000)); // 12 menit jeda setelah 1x SL
const LOSS_STREAK_COOLDOWN_MS = Math.max(300000, Number(process.env.LOSS_STREAK_COOLDOWN_MS || 25 * 60 * 1000)); // 25 menit jeda setelah 2x SL beruntun
const SAME_ZONE_BLOCK_WINDOW_MS = Math.max(300000, Number(process.env.SAME_ZONE_BLOCK_WINDOW_MS || 35 * 60 * 1000)); // 35 menit blokir zona harga yang sama
const SAME_ZONE_BLOCK_PIPS = Math.max(10, Number(process.env.SAME_ZONE_BLOCK_PIPS || 25.0)); // Radius 25 pips ($2.50)

const LOCKED_TF = "M5";
const FOCUSED_SYMBOL = "XAU/USD";

const XAU_SPEC = {
  symbol: FOCUSED_SYMBOL,
  brokerSymbol: String(process.env.MT5_XAU_SYMBOL || "XAUUSDm").trim(),
  finnhubSymbol: String(process.env.FINNHUB_XAU_SYMBOL || "OANDA:XAU_USD").trim(),
  defaultPrice: Number(process.env.XAU_DEFAULT_PRICE || 3690.0),
  pipsPerPoint: 10,
  usdPerPointPerLot: 100,
  defaultSpreadPips: 1.5,
  maxSpreadPips: 3.5,
  defaultSlPips: 25.0,
  minDynamicSlPips: 22.0,
  maxDynamicSlPips: 45.0,
  minBodySize: 0.40,
  minWickSize: 0.40,
  emaGapThreshold: 0.25,
  emaPullbackTol: 0.75,
  swingNearTol: 0.65,
  minAtrDeadMarket: 0.55,
};

const GEMINI_API_KEY = String(process.env.GEMINI_API_KEY || "").trim();
const GEMINI_MODEL = String(process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
const GEMINI_FALLBACK_MODEL = String(process.env.GEMINI_FALLBACK_MODEL || "").trim();
const GEMINI_EVAL_COOLDOWN_MS = Math.max(5000, Number(process.env.GEMINI_EVAL_COOLDOWN_MS || 25000));
const GEMINI_TIMEOUT_MS = Math.max(2000, Number(process.env.GEMINI_TIMEOUT_MS || 8000));
const GEMINI_BACKOFF_MS = Math.max(15000, Number(process.env.GEMINI_BACKOFF_MS || 60000));

const LIVE_PRICE_API_KEY = String(process.env.FINNHUB_API_KEY || "").trim();
const LIVE_POLL_INTERVAL_MS = Math.max(1500, Number(process.env.LIVE_POLL_INTERVAL_MS || 2500));
const EXECUTION_MODE = String(process.env.EXECUTION_MODE || process.env.EXECUTION || "paper").trim().toLowerCase();

const ACCOUNT_SLOTS = ["account1", "account2"];

const ACCOUNT_PROFILES = {
  account1: {
    id: "account1",
    label: "AKUN 1",
    email: String(process.env.ACCOUNT1_EMAIL || process.env.TERMINAL_EMAIL || "jessicantik@gmail.com").trim().toLowerCase(),
    password: String(process.env.ACCOUNT1_PASSWORD || process.env.TERMINAL_PASSWORD || "jessicantik"),
    bridgeToken: String(process.env.ACCOUNT1_BRIDGE_TOKEN || MT5_BRIDGE_TOKEN).trim(),
  },
  account2: {
    id: "account2",
    label: "AKUN 2",
    email: String(process.env.ACCOUNT2_EMAIL || "trader2@gmail.com").trim().toLowerCase(),
    password: String(process.env.ACCOUNT2_PASSWORD || "trader2123"),
    bridgeToken: String(process.env.ACCOUNT2_BRIDGE_TOKEN || MT5_BRIDGE_TOKEN).trim(),
  },
};

function resolveBaseDataDir() {
  if (process.env.STATE_DIR && String(process.env.STATE_DIR).trim()) {
    return String(process.env.STATE_DIR).trim();
  }
  if (process.env.STATE_FILE_PATH && String(process.env.STATE_FILE_PATH).trim()) {
    return path.dirname(String(process.env.STATE_FILE_PATH).trim());
  }
  for (const mountDir of ["/data", "/mnt/data"]) {
    try {
      if (fs.existsSync(mountDir) && fs.statSync(mountDir).isDirectory()) {
        return mountDir;
      }
    } catch {}
  }
  return path.join(__dirname, "data");
}

const DATA_DIR = resolveBaseDataDir();
const LOG_FILE_PATH = process.env.LOG_FILE_PATH || path.join(DATA_DIR, "terminal-events.log");
const MAX_LOG_BYTES = Number(process.env.MAX_LOG_BYTES || 5 * 1024 * 1024);

function normalizeAccountIdStrict(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "2" || v === "acc2" || v === "account2" || v === "akun2") return "account2";
  if (v === "1" || v === "acc1" || v === "account1" || v === "akun1") return "account1";
  return "";
}

function normalizeAccountId(raw) {
  return normalizeAccountIdStrict(raw) || "account1";
}

function getAccountStateFilePath(accountId) {
  const cleanId = normalizeAccountId(accountId);
  if (cleanId === "account1" && process.env.STATE_FILE_PATH && String(process.env.STATE_FILE_PATH).trim()) {
    return String(process.env.STATE_FILE_PATH).trim();
  }
  return path.join(DATA_DIR, `terminal-state-${cleanId}.json`);
}

function findAccountIdByEmail(email) {
  const clean = String(email || "").trim().toLowerCase();
  if (!clean) return null;
  for (const slot of ACCOUNT_SLOTS) {
    if (ACCOUNT_PROFILES[slot].email === clean) return slot;
  }
  return null;
}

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

function getNowHourWib() {
  return Number(getNowTimeWib().split(":")[0] || 0);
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

/* ================= SHARED MARKET FEED (HARGA & CANDLE XAU/USD M5) ================= */
function createSeedBars(basePriceOverride = null, count = 120) {
  const basePrice = Number(basePriceOverride || XAU_SPEC.defaultPrice);
  const nowSec = Math.floor(Date.now() / 1000);
  const currentM5Sec = Math.floor(nowSec / 300) * 300;
  const bars = [];
  for (let i = count - 1; i >= 0; i--) {
    const time = currentM5Sec - i * 300;
    bars.push({
      time,
      open: Number(basePrice.toFixed(2)),
      high: Number(basePrice.toFixed(2)),
      low: Number(basePrice.toFixed(2)),
      close: Number(basePrice.toFixed(2)),
    });
  }
  return bars;
}

function createDefaultEvaluation(priceOverride = null) {
  const p = Number(priceOverride || XAU_SPEC.defaultPrice);
  return {
    symbol: FOCUSED_SYMBOL,
    timeframe: LOCKED_TF,
    score: 50,
    decision: "SKIP",
    setupType: "M5 SMART SCALP V4.2 ACTIVE",
    side: "BUY",
    entryPrice: p,
    price: p,
    trendAlignment: "Menunggu Data M5/M15/H1",
    liquiditySweep: "Scanning",
    regime: "NORMAL",
    adx: 0,
    atr: 0,
    recommendedSlPips: XAU_SPEC.defaultSlPips,
    engine: GEMINI_API_KEY ? `SMART_HYBRID_V4_2 (${GEMINI_MODEL})` : "SMART_SCALP_V4_2_ACTIVE",
    reasons: [
      { type: "pro", text: `Menunggu pullback EMA9/21, momentum M5/M15, atau breakout M5 (${FOCUSED_SYMBOL})` },
      { type: "pro", text: `Ambang skor AI scalping: ${MIN_AI_SCORE}/100` },
    ],
  };
}

const marketFeed = {
  price: XAU_SPEC.defaultPrice,
  bid: null,
  ask: null,
  bars: createSeedBars(XAU_SPEC.defaultPrice, 120),
  barsAreReal: false,
  aiEvaluation: createDefaultEvaluation(XAU_SPEC.defaultPrice),
  lastExternalLiveAt: 0,
  lastWsTickAt: 0,
  liveFeedSource: "MT5_DISCONNECTED",
};

function getCurrentPrice() {
  const p = Number(marketFeed.price);
  return Number.isFinite(p) && p > 10 ? p : XAU_SPEC.defaultPrice;
}

function getSymbolBars() {
  if (!Array.isArray(marketFeed.bars) || marketFeed.bars.length === 0) {
    marketFeed.bars = createSeedBars(getCurrentPrice(), 120);
  }
  return marketFeed.bars;
}

function getSymbolEval() {
  const evalObj = {
    ...createDefaultEvaluation(getCurrentPrice()),
    ...(marketFeed.aiEvaluation && typeof marketFeed.aiEvaluation === "object" ? marketFeed.aiEvaluation : {}),
    symbol: FOCUSED_SYMBOL,
    timeframe: LOCKED_TF,
  };
  marketFeed.aiEvaluation = evalObj;
  return evalObj;
}

/* ================= KONFIGURASI DEFAULT & STATE PER AKUN ================= */
const DEFAULT_RISK_CONFIG = {
  lotMode: "fixed_lot",
  fixedLot: 0.01,
  riskPercent: 1.0,
  maxLot: 0.5,
  entriesPerSignal: 1,
  quickCloseEnabled: true,
  quickClosePips: 18.0,
  quickCloseUsd: 1.8,
  minTpPips: 0,
  tpPipsDefault: 15.0,
  slPipsDefault: 25.0,
  dynamicAtrSlEnabled: false, // DIMATIKAN: Gunakan persis SL Default (Pips) dari setting web
  maxLossUsdPerPos: 15.0,
  rrTarget: 1.35,
  slBufferAtr: 0.15,
  ddGuardEnabled: true,
  maxDailyLossR: 3.0,
  maxDailyLossPct: 5.0,
  maxConsecLoss: 3,
  maxOpenTrades: 2,
  profitLockEnabled: true,
  lockTriggerR: 0.65,
  lockSecureR: 0.25,
  pendingAfterSlEnabled: false,
  pendingAfterSl: {
    enabled: false,
    orderType: "reverse", // "reverse" | "same" | "buy_limit" | "sell_limit" | "buy_stop" | "sell_stop"
    offsetPips: 8.0,
    lotMultiplier: 1.0,
    fixedLot: 0.01,
    maxOrders: 1,
    expiryMinutes: 30,
  },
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
  ];
  for (const k of numericKeys) {
    merged[k] = parseLooseNumber(merged[k], DEFAULT_RISK_CONFIG[k]);
  }
  // Default selalu false kecuali diaktifkan eksplisit oleh user
  merged.dynamicAtrSlEnabled = Boolean(raw?.dynamicAtrSlEnabled === true);

  const rawPo = raw?.pendingAfterSl && typeof raw.pendingAfterSl === "object" ? raw.pendingAfterSl : {};
  const poEnabled = Boolean(rawPo.enabled ?? merged.pendingAfterSlEnabled ?? false);
  merged.pendingAfterSlEnabled = poEnabled;
  merged.pendingAfterSl = {
    enabled: poEnabled,
    orderType: String(rawPo.orderType || merged.pendingAfterSl?.orderType || "reverse"),
    offsetPips: Math.max(1.0, parseLooseNumber(rawPo.offsetPips, 8.0)),
    lotMultiplier: Math.max(0.01, parseLooseNumber(rawPo.lotMultiplier, 1.0)),
    fixedLot: Math.max(0.01, parseLooseNumber(rawPo.fixedLot, 0.01)),
    maxOrders: Math.max(1, Math.round(parseLooseNumber(rawPo.maxOrders, 1))),
    expiryMinutes: Math.max(0, Math.round(parseLooseNumber(rawPo.expiryMinutes, 30))),
  };

  return merged;
}

function resolveAdaptiveSlPips(cfg, atrVal = 0) {
  // Gunakan persis angka SL Default dari setting web (misal 25 pips) tanpa override ATR
  const baseCfgSl = Math.max(5.0, Number(cfg.slPipsDefault || XAU_SPEC.defaultSlPips));
  if (cfg.dynamicAtrSlEnabled === true) {
    const atr = Number(atrVal || marketFeed.aiEvaluation?.atr || 0);
    if (atr > 0.2) {
      const atrPips = atr * XAU_SPEC.pipsPerPoint * 1.45;
      const bounded = Math.max(XAU_SPEC.minDynamicSlPips, Math.min(XAU_SPEC.maxDynamicSlPips, Math.max(baseCfgSl, atrPips)));
      return Number(bounded.toFixed(1));
    }
  }
  return Number(baseCfgSl.toFixed(1));
}

function resolveTargetTpPips(cfg, slPips) {
  const minTpPips = Number(cfg.minTpPips ?? 0);
  const tpPipsDefault = Number(cfg.tpPipsDefault ?? 0);
  const quickClosePips = Number(cfg.quickClosePips ?? 0);

  if (Number.isFinite(minTpPips) && minTpPips > 0) return Number(minTpPips.toFixed(1));
  if (Number.isFinite(tpPipsDefault) && tpPipsDefault > 0) return Number(tpPipsDefault.toFixed(1));
  if (Number.isFinite(quickClosePips) && quickClosePips > 0) return Number(quickClosePips.toFixed(1));
  return Number((slPips * Number(cfg.rrTarget || 1.35)).toFixed(1));
}

function createDefaultSubAccount(accountId, env = "demo", baseBalance = 100) {
  return {
    accountId,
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
      accountId,
      env,
      symbol: FOCUSED_SYMBOL,
      balance: baseBalance,
      equity: baseBalance,
      syncBalanceFromBroker: true,
      lastSyncAt: null,
    },
    riskConfig: sanitizeRiskConfig({}),
    openPositions: [],
    pendingOrders: [],
    journal: [],
    archivedJournal: [],
    lastAutoSignalAt: 0,
    lastLossAt: 0,
    lastLossSide: null,
    lastLossPrice: null,
    cooldownUntil: 0,
    pendingAfterLoss: null,
    manualGuardResetAt: 0,
  };
}

function createDefaultAccountRootState(accountId) {
  const profile = ACCOUNT_PROFILES[accountId] || ACCOUNT_PROFILES.account1;
  return {
    accountId: profile.id,
    accountLabel: profile.label,
    broker: "exness",
    timeframe: LOCKED_TF,
    activeEnv: "demo",
    activeSymbol: FOCUSED_SYMBOL,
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
      demo: createDefaultSubAccount(profile.id, "demo", 100),
      real: createDefaultSubAccount(profile.id, "real", 100),
    },
  };
}

/* ================= STORE TERISOLASI PER AKUN ================= */
const accountStores = {
  account1: {
    id: "account1",
    state: createDefaultAccountRootState("account1"),
    lastMt5HeartbeatAt: { demo: 0, real: 0 },
    lastMt5SymbolTickAt: { demo: 0, real: 0 },
    pendingMt5Commands: { demo: [], real: [] },
    lastDiskSaveAt: 0,
    diskSaveTimer: null,
    lastWsBroadcastAt: 0,
    wsBroadcastTimer: null,
  },
  account2: {
    id: "account2",
    state: createDefaultAccountRootState("account2"),
    lastMt5HeartbeatAt: { demo: 0, real: 0 },
    lastMt5SymbolTickAt: { demo: 0, real: 0 },
    pendingMt5Commands: { demo: [], real: [] },
    lastDiskSaveAt: 0,
    diskSaveTimer: null,
    lastWsBroadcastAt: 0,
    wsBroadcastTimer: null,
  },
};

const activeAuthTokens = new Map();

/* ================= WEB ADMIN PASSWORD & FLUTTER APP ACCOUNTS ================= */
const APP_USERS_FILE = path.join(DATA_DIR, "app-users.json");
const WEB_ADMIN_PASSWORD = String(process.env.WEB_ADMIN_PASSWORD || "admin123").trim();
const AUTH_TOKEN_SECRET = String(process.env.AUTH_SECRET || "goldpilot_secret_change_me").trim();

function hashAppPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyAppPassword(password, stored) {
  const [salt, key] = String(stored || "").split(":");
  if (!salt || !key) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const storedBuf = Buffer.from(key, "hex");
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

function signAuthToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", AUTH_TOKEN_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyAuthToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = crypto.createHmac("sha256", AUTH_TOKEN_SECRET).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function getBearerToken(req) {
  const auth = String(req.headers["authorization"] || "").trim();
  return auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
}

function isWebAdminAuthorized(req) {
  const decoded = verifyAuthToken(getBearerToken(req));
  return Boolean(decoded && decoded.scope === "web_admin");
}

function loadAppUsers() {
  try {
    if (!fs.existsSync(APP_USERS_FILE)) {
      fs.mkdirSync(path.dirname(APP_USERS_FILE), { recursive: true });
      fs.writeFileSync(APP_USERS_FILE, JSON.stringify([], null, 2), "utf8");
      return [];
    }
    const parsed = JSON.parse(fs.readFileSync(APP_USERS_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveAppUsers(users) {
  fs.mkdirSync(path.dirname(APP_USERS_FILE), { recursive: true });
  fs.writeFileSync(APP_USERS_FILE, JSON.stringify(users, null, 2), "utf8");
}

function issueSessionToken(accountId, email) {
  const token = crypto.randomBytes(24).toString("hex");
  activeAuthTokens.set(token, {
    accountId: normalizeAccountId(accountId),
    email,
    createdAt: Date.now(),
  });
  return token;
}

function getStore(accountId) {
  const cleanId = normalizeAccountId(accountId);
  return accountStores[cleanId] || accountStores.account1;
}

function getSubAccount(accountId, env = null) {
  const store = getStore(accountId);
  const root = store.state;
  const targetEnv = normalizeEnv(env || root.activeEnv || "demo");

  if (!root.accounts || typeof root.accounts !== "object") {
    root.accounts = {
      demo: createDefaultSubAccount(store.id, "demo", 100),
      real: createDefaultSubAccount(store.id, "real", 100),
    };
  }
  if (!root.accounts[targetEnv]) {
    root.accounts[targetEnv] = createDefaultSubAccount(store.id, targetEnv, 100);
  }

  const acc = root.accounts[targetEnv];
  acc.accountId = store.id;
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
      balance: Number(acc.balance ?? 100),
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
      accountId: store.id,
      env: targetEnv,
      symbol: FOCUSED_SYMBOL,
      balance: Number(acc.balance ?? 100),
      equity: Number(acc.equity ?? acc.balance ?? 100),
      syncBalanceFromBroker: acc.syncBalanceFromBroker !== false,
      lastSyncAt: null,
    };
  }

  if (!Array.isArray(acc.openPositions)) acc.openPositions = [];
  if (!Array.isArray(acc.pendingOrders)) acc.pendingOrders = [];
  if (!Array.isArray(acc.journal)) acc.journal = [];
  if (!Array.isArray(acc.archivedJournal)) acc.archivedJournal = [];
  return acc;
}

function markMt5Seen(accountId, env) {
  const store = getStore(accountId);
  const targetEnv = normalizeEnv(env || store.state.activeEnv || "demo");
  const now = Date.now();
  if (!store.lastMt5HeartbeatAt || typeof store.lastMt5HeartbeatAt !== "object") {
    store.lastMt5HeartbeatAt = { demo: 0, real: 0 };
  }
  if (!store.lastMt5SymbolTickAt || typeof store.lastMt5SymbolTickAt !== "object") {
    store.lastMt5SymbolTickAt = { demo: 0, real: 0 };
  }
  store.lastMt5HeartbeatAt[targetEnv] = now;
  store.lastMt5SymbolTickAt[targetEnv] = now;
}

function isMt5Connected(accountId, envName = null, maxAgeMs = MT5_DISCONNECT_GRACE_MS) {
  const store = getStore(accountId);
  const hbMap = store.lastMt5HeartbeatAt && typeof store.lastMt5HeartbeatAt === "object"
    ? store.lastMt5HeartbeatAt
    : { demo: 0, real: 0 };
  const tickMap = store.lastMt5SymbolTickAt && typeof store.lastMt5SymbolTickAt === "object"
    ? store.lastMt5SymbolTickAt
    : { demo: 0, real: 0 };

  if (envName) {
    const targetEnv = normalizeEnv(envName);
    const hbRecent = Date.now() - Number(hbMap[targetEnv] || 0) < maxAgeMs;
    const tickRecent = Date.now() - Number(tickMap[targetEnv] || 0) < maxAgeMs;
    return hbRecent || tickRecent;
  }
  return ["demo", "real"].some(
    (e) => Date.now() - Number(hbMap[e] || 0) < maxAgeMs || Date.now() - Number(tickMap[e] || 0) < maxAgeMs
  );
}

function resolveBridgeAccountAndToken(req, body = {}, parsedUrl = null) {
  const incomingToken = String(
    req.headers["x-bridge-token"] || body?.bridgeToken || body?.token || parsedUrl?.searchParams?.get("token") || ""
  ).trim();

  let tokenMatchedAccount = "";
  if (incomingToken) {
    for (const slot of ACCOUNT_SLOTS) {
      const prof = ACCOUNT_PROFILES[slot];
      if (prof.bridgeToken && prof.bridgeToken === incomingToken) {
        tokenMatchedAccount = slot;
        break;
      }
    }
  }

  const explicitAccount = normalizeAccountIdStrict(
    body?.accountId || body?.account || req.headers["x-account-id"] || parsedUrl?.searchParams?.get("accountId") || parsedUrl?.searchParams?.get("account")
  );

  const resolvedAccountId = explicitAccount || tokenMatchedAccount || "";
  if (!resolvedAccountId) {
    return { ok: false, accountId: "", reason: 'Field "accountId" ("account1" atau "account2") wajib disertakan pada request MT5.' };
  }

  const prof = ACCOUNT_PROFILES[resolvedAccountId];
  const expectedToken = prof.bridgeToken || MT5_BRIDGE_TOKEN;
  if (expectedToken && incomingToken !== expectedToken) {
    return { ok: false, accountId: resolvedAccountId, reason: `Bridge token tidak valid untuk ${prof.label}.` };
  }

  return { ok: true, accountId: resolvedAccountId, reason: "" };
}

function queueMt5Command(accountId, env, cmdObj) {
  const store = getStore(accountId);
  const targetEnv = normalizeEnv(env);
  if (!Array.isArray(store.pendingMt5Commands[targetEnv])) {
    store.pendingMt5Commands[targetEnv] = [];
  }

  if (String(cmdObj?.action || "").toUpperCase() === "MODIFY_SL") {
    store.pendingMt5Commands[targetEnv] = store.pendingMt5Commands[targetEnv].filter((c) => {
      if (String(c?.action || "").toUpperCase() !== "MODIFY_SL") return true;
      const sameOrder = cmdObj.orderId && c.orderId === cmdObj.orderId;
      const sameTicket = cmdObj.ticket && Number(c.ticket) === Number(cmdObj.ticket);
      return !(sameOrder || sameTicket);
    });
  }

  store.pendingMt5Commands[targetEnv].push({
    id: `cmd_${store.id}_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    accountId: store.id,
    env: targetEnv,
    createdAt: new Date().toISOString(),
    symbol: FOCUSED_SYMBOL,
    brokerSymbol: XAU_SPEC.brokerSymbol,
    timeframe: LOCKED_TF,
    ...cmdObj,
  });

  if (store.pendingMt5Commands[targetEnv].length > 50) {
    store.pendingMt5Commands[targetEnv] = store.pendingMt5Commands[targetEnv].slice(-50);
  }
}

/* ================= PERSISTENCE DISK PER AKUN ================= */
function writeAccountStateFileNow(accountId) {
  const store = getStore(accountId);
  store.lastDiskSaveAt = Date.now();
  if (store.diskSaveTimer) {
    clearTimeout(store.diskSaveTimer);
    store.diskSaveTimer = null;
  }
  const filePath = getAccountStateFilePath(store.id);
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const payloadToSave = {
      ...store.state,
      marketSnapshot: {
        price: marketFeed.price,
        bars: marketFeed.bars,
        barsAreReal: marketFeed.barsAreReal,
      },
    };
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payloadToSave), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    writeVpsLog("ERROR", "STATE_DISK", `[${store.id}] Gagal menyimpan state ke disk`, { error: err.message });
  }
}

function saveStateToDisk(accountId, forceImmediate = false) {
  const store = getStore(accountId);
  if (forceImmediate) {
    writeAccountStateFileNow(store.id);
    return;
  }
  const elapsed = Date.now() - store.lastDiskSaveAt;
  if (elapsed >= DISK_SAVE_THROTTLE_MS) {
    writeAccountStateFileNow(store.id);
    return;
  }
  if (!store.diskSaveTimer) {
    store.diskSaveTimer = setTimeout(() => {
      writeAccountStateFileNow(store.id);
    }, Math.max(250, DISK_SAVE_THROTTLE_MS - elapsed));
  }
}

function loadAccountStateFromDisk(accountId) {
  const store = getStore(accountId);
  const filePath = getAccountStateFilePath(store.id);
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      const baseObj = parsed && typeof parsed.state === "object" && parsed.state !== null ? parsed.state : parsed;
      const detectedEnv = normalizeEnv(baseObj.activeEnv || baseObj.brokerEnv || "demo");

      const snapPrice = Number(baseObj.marketSnapshot?.price ?? baseObj.price ?? 0);
      if (Number.isFinite(snapPrice) && snapPrice > 10 && marketFeed.price === XAU_SPEC.defaultPrice) {
        marketFeed.price = Number(snapPrice.toFixed(2));
      }
      const snapBars = baseObj.marketSnapshot?.bars || baseObj.bars;
      if (Array.isArray(snapBars) && snapBars.length >= 20 && !marketFeed.barsAreReal) {
        marketFeed.bars = snapBars;
        marketFeed.barsAreReal = Boolean(baseObj.marketSnapshot?.barsAreReal);
      }

      store.state = {
        ...createDefaultAccountRootState(store.id),
        ...baseObj,
        accountId: store.id,
        accountLabel: ACCOUNT_PROFILES[store.id].label,
        timeframe: LOCKED_TF,
        activeEnv: detectedEnv,
        activeSymbol: FOCUSED_SYMBOL,
        sessionConfig: {
          ...createDefaultAccountRootState(store.id).sessionConfig,
          ...(baseObj.sessionConfig || {}),
        },
        newsConfig: {
          ...createDefaultAccountRootState(store.id).newsConfig,
          ...(baseObj.newsConfig || {}),
        },
      };

      getSubAccount(store.id, "demo");
      getSubAccount(store.id, "real");

      for (const envKey of ["demo", "real"]) {
        const a = getSubAccount(store.id, envKey);
        if (a.syncBalanceFromBroker !== false && a.brokerAccount && Number.isFinite(Number(a.brokerAccount.balance))) {
          a.balance = Number(Number(a.brokerAccount.balance).toFixed(2));
          a.equity = Number(Number(a.brokerAccount.equity ?? a.brokerAccount.balance).toFixed(2));
          if (!Number.isFinite(Number(a.initialBalance)) || Number(a.initialBalance) <= 0) {
            a.initialBalance = a.balance;
          }
        }
        refreshOpenPositionsMetrics(a);
      }

      writeVpsLog("INFO", "STATE_DISK", `[${store.id.toUpperCase()}] State dimuat dari disk`, {
        path: filePath,
        activeEnv: store.state.activeEnv,
        demoBalance: store.state.accounts.demo.balance,
        realBalance: store.state.accounts.real.balance,
      });
    } else {
      saveStateToDisk(store.id, true);
      writeVpsLog("INFO", "STATE_DISK", `[${store.id.toUpperCase()}] File state baru dibuat`, { path: filePath });
    }
  } catch (err) {
    writeVpsLog("ERROR", "STATE_DISK", `[${store.id.toUpperCase()}] Gagal memuat state, memakai default`, {
      path: filePath,
      error: err.message,
    });
  }
}

/* ================= HELPER JURNAL, BALANCE & METRIK ================= */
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
        accountId: acc.accountId,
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
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) dates.add(d);
  }
  return Array.from(dates).sort((a, b) => b.localeCompare(a));
}

function computeBalanceForDate(acc, targetDate) {
  const currentBal = Number(acc.balance ?? 0);
  if (acc.syncBalanceFromBroker !== false) return Number(currentBal.toFixed(2));
  if (!targetDate || targetDate === "ALL") return Number(currentBal.toFixed(2));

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

function getEffectiveClosePrice(acc, side, fallbackPrice) {
  const mid = Number(fallbackPrice);
  const spreadPoints = Number(acc?.currentSpreadPips ?? XAU_SPEC.defaultSpreadPips) / XAU_SPEC.pipsPerPoint;
  const rawBid = Number(acc?.bid ?? marketFeed.bid ?? 0);
  const rawAsk = Number(acc?.ask ?? marketFeed.ask ?? 0);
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
    accountId: acc.accountId,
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

/* ================= INDIKATOR SCALPING V4.2 ACTIVE (3-PINTU ENTRY + EXACT WEB SL) ================= */
function calcEma(values, period) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const k = 2 / (period + 1);
  let ema = Number(values[0]);
  for (let i = 1; i < values.length; i++) {
    ema = Number(values[i]) * k + ema * (1 - k);
  }
  return ema;
}

function aggregateHigherTimeframe(bars, stepMinutes) {
  const stepSec = stepMinutes * 60;
  const map = new Map();

  for (const b of bars) {
    const t = Math.floor(Number(b.time || 0) / stepSec) * stepSec;
    if (!t) continue;
    const existing = map.get(t);
    if (!existing) {
      map.set(t, {
        time: t,
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
      });
    } else {
      existing.high = Math.max(existing.high, Number(b.high));
      existing.low = Math.min(existing.low, Number(b.low));
      existing.close = Number(b.close);
    }
  }

  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

function computeAtrAndAdx(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length < period + 2) {
    return { atr: 1.8, atrRatio: 1.0, adx: 20 };
  }

  const trList = [];
  const plusDmList = [];
  const minusDmList = [];

  for (let i = 1; i < bars.length; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    const highDiff = Number(cur.high) - Number(prev.high);
    const lowDiff = Number(prev.low) - Number(cur.low);

    const tr = Math.max(
      Number(cur.high) - Number(cur.low),
      Math.abs(Number(cur.high) - Number(prev.close)),
      Math.abs(Number(cur.low) - Number(prev.close))
    );
    trList.push(tr);
    plusDmList.push(highDiff > lowDiff && highDiff > 0 ? highDiff : 0);
    minusDmList.push(lowDiff > highDiff && lowDiff > 0 ? lowDiff : 0);
  }

  const recentTr = trList.slice(-period);
  const atr = recentTr.reduce((s, v) => s + v, 0) / Math.max(1, recentTr.length);

  const baselineSlice = trList.slice(-Math.min(50, trList.length));
  const baselineAtr = baselineSlice.reduce((s, v) => s + v, 0) / Math.max(1, baselineSlice.length);
  const atrRatio = baselineAtr > 0 ? atr / baselineAtr : 1.0;

  const sumTr = recentTr.reduce((s, v) => s + v, 0) || 0.0001;
  const sumPlus = plusDmList.slice(-period).reduce((s, v) => s + v, 0);
  const sumMinus = minusDmList.slice(-period).reduce((s, v) => s + v, 0);

  const plusDi = (sumPlus / sumTr) * 100;
  const minusDi = (sumMinus / sumTr) * 100;
  const diSum = plusDi + minusDi;
  const dx = diSum > 0 ? (Math.abs(plusDi - minusDi) / diSum) * 100 : 15;

  return {
    atr: Number(atr.toFixed(2)),
    atrRatio: Number(atrRatio.toFixed(2)),
    adx: Number(Math.min(65, Math.max(5, dx)).toFixed(1)),
  };
}

function getSelfLearningHourAdjustment(acc, hourWib) {
  if (!acc) return { penalty: 0, note: "" };
  const closed = getCombinedJournal(acc, true).filter(
    (j) => j.side !== "SKIP" && Number(j.r || 0) !== 0
  );
  if (closed.length < 12) return { penalty: 0, note: "" };

  const sameHourTrades = closed.filter((t) => {
    const h = Number(String(t.time || "00:00").split(":")[0]);
    return h === hourWib;
  });

  if (sameHourTrades.length < 4) return { penalty: 0, note: "" };
  const wins = sameHourTrades.filter((t) => Number(t.profitUsd ?? t.r ?? 0) > 0).length;
  const wr = (wins / sameHourTrades.length) * 100;

  if (wr < 35) {
    return {
      penalty: 16,
      note: `Self-Learning: WR jam ${String(hourWib).padStart(2, "0")}:00 WIB rendah (${wr.toFixed(0)}%), filter diperketat`,
    };
  }
  if (wr >= 68) {
    return {
      penalty: -5,
      note: `Self-Learning: Jam ${String(hourWib).padStart(2, "0")}:00 WIB optimal (WR ${wr.toFixed(0)}%)`,
    };
  }
  return { penalty: 0, note: "" };
}


/* ================= SHADOW TRACKING & FEEDBACK LOOP (V5) ================= */
const SHADOW_TRACKING_FILE = path.join(DATA_DIR, "shadow_tracking.json");
const MAX_SHADOW_RECORDS = 300;
const SHADOW_MAX_BARS_M5 = 12; // 1 jam pada timeframe M5

let shadowState = {
  lastSignalBarTime: 0,
  lastEvaluatedBarTime: 0,
  records: [],
};

function loadShadowTracking() {
  try {
    if (fs.existsSync(SHADOW_TRACKING_FILE)) {
      const raw = JSON.parse(fs.readFileSync(SHADOW_TRACKING_FILE, "utf8"));
      if (raw && Array.isArray(raw.records)) {
        shadowState = {
          lastSignalBarTime: Number(raw.lastSignalBarTime || 0),
          lastEvaluatedBarTime: Number(raw.lastEvaluatedBarTime || 0),
          records: raw.records.slice(-MAX_SHADOW_RECORDS),
        };
      }
    }
  } catch (e) {
    console.warn("Gagal memuat shadow_tracking.json:", e.message);
  }
}

let shadowSaveTimer = null;
function saveShadowTracking(force = false) {
  const flush = () => {
    try {
      fs.writeFileSync(SHADOW_TRACKING_FILE, JSON.stringify(shadowState, null, 2), "utf8");
    } catch {}
  };
  if (force) {
    if (shadowSaveTimer) clearTimeout(shadowSaveTimer);
    shadowSaveTimer = null;
    flush();
    return;
  }
  if (shadowSaveTimer) return;
  shadowSaveTimer = setTimeout(() => {
    shadowSaveTimer = null;
    flush();
  }, 4000);
}

function getSessionLabelFromWibHour(h) {
  if (h >= 19 && h < 23) return "LDN-NY";
  if (h >= 14 && h < 19) return "LONDON";
  if (h >= 23 || h < 3) return "NY";
  return "ASIA";
}

function getScoreBucket(score) {
  if (score >= 80) return "80+";
  if (score >= 70) return "70-79";
  return "60-69";
}

function recordShadowSignalIfNeeded(evalObj, confirmedBarTime) {
  if (!evalObj || !confirmedBarTime) return;
  if (evalObj.decision !== "VALID" || Number(evalObj.score || 0) < 60) return;
  if (shadowState.lastSignalBarTime === confirmedBarTime) return;

  const side = evalObj.side === "SELL" ? "SELL" : "BUY";
  const entryPrice = Number(evalObj.entryPrice || evalObj.price || 0);
  const slPips = Number(evalObj.swingSlPips || evalObj.recommendedSlPips || 25);
  const tpPips = Math.round(slPips * 1.8);
  if (entryPrice <= 10 || slPips <= 0) return;

  const slPrice = Number((side === "BUY" ? entryPrice - slPips * 0.1 : entryPrice + slPips * 0.1).toFixed(2));
  const tpPrice = Number((side === "BUY" ? entryPrice + tpPips * 0.1 : entryPrice - tpPips * 0.1).toFixed(2));

  shadowState.lastSignalBarTime = confirmedBarTime;
  shadowState.records.push({
    id: `sh_${confirmedBarTime}_${side}`,
    barTime: confirmedBarTime,
    createdAt: new Date().toISOString(),
    side,
    score: Math.round(Number(evalObj.score || 0)),
    scoreBucket: getScoreBucket(Number(evalObj.score || 0)),
    session: getSessionLabelFromWibHour(getNowHourWib()),
    pattern: String(evalObj.candlePattern || "NONE"),
    m15Structure: String(evalObj.m15Structure || "RANGE"),
    entryPrice,
    slPrice,
    tpPrice,
    slPips,
    tpPips,
    barsElapsed: 0,
    status: "PENDING",
    outcomePips: 0,
    resolvedAt: null,
  });
  if (shadowState.records.length > MAX_SHADOW_RECORDS) {
    shadowState.records = shadowState.records.slice(-MAX_SHADOW_RECORDS);
  }
  saveShadowTracking(false);
}

function updateShadowTrackingOnPrice(cleanPrice, currentBarTime) {
  let changed = false;
  const isNewBar = currentBarTime > 0 && currentBarTime > shadowState.lastEvaluatedBarTime;
  if (isNewBar) shadowState.lastEvaluatedBarTime = currentBarTime;

  for (const r of shadowState.records) {
    if (r.status !== "PENDING") continue;
    if (isNewBar && currentBarTime > r.barTime) {
      r.barsElapsed = Number(r.barsElapsed || 0) + 1;
      changed = true;
    }

    const isBuy = r.side === "BUY";
    const hitTp = isBuy ? cleanPrice >= r.tpPrice : cleanPrice <= r.tpPrice;
    const hitSl = isBuy ? cleanPrice <= r.slPrice : cleanPrice >= r.slPrice;

    if (hitTp) {
      r.status = "WIN";
      r.outcomePips = Number(r.tpPips);
      r.resolvedAt = new Date().toISOString();
      changed = true;
    } else if (hitSl) {
      r.status = "LOSS";
      r.outcomePips = -Number(r.slPips);
      r.resolvedAt = new Date().toISOString();
      changed = true;
    } else if (r.barsElapsed >= SHADOW_MAX_BARS_M5) {
      const diffPips = Number((((isBuy ? cleanPrice - r.entryPrice : r.entryPrice - cleanPrice) / 0.1)).toFixed(1));
      r.status = diffPips >= 0 ? "EXPIRED_WIN" : "EXPIRED_LOSS";
      r.outcomePips = diffPips;
      r.resolvedAt = new Date().toISOString();
      changed = true;
    }
  }
  if (changed) saveShadowTracking(false);
}

function buildBucketStats(records, keyFn) {
  const map = {};
  for (const r of records) {
    if (r.status === "PENDING") continue;
    const k = keyFn(r);
    if (!map[k]) map[k] = { key: k, total: 0, wins: 0, losses: 0, netPips: 0 };
    map[k].total += 1;
    if (r.status === "WIN" || r.status === "EXPIRED_WIN") map[k].wins += 1;
    else map[k].losses += 1;
    map[k].netPips = Number((map[k].netPips + Number(r.outcomePips || 0)).toFixed(1));
  }
  return Object.values(map).map((b) => ({
    ...b,
    winRate: b.total > 0 ? Number(((b.wins / b.total) * 100).toFixed(1)) : 0,
  }));
}

function getShadowTrackingStats() {
  const recs = shadowState.records || [];
  const pending = recs.filter((r) => r.status === "PENDING").length;
  const resolved = recs.filter((r) => r.status !== "PENDING");
  const wins = resolved.filter((r) => r.status === "WIN" || r.status === "EXPIRED_WIN").length;
  const losses = resolved.length - wins;
  const netPips = Number(resolved.reduce((acc, r) => acc + Number(r.outcomePips || 0), 0).toFixed(1));

  return {
    total: recs.length,
    pending,
    resolved: resolved.length,
    wins,
    losses,
    winRate: resolved.length > 0 ? Number(((wins / resolved.length) * 100).toFixed(1)) : 0,
    netPips,
    byScoreBucket: buildBucketStats(resolved, (r) => r.scoreBucket || "60-69"),
    bySession: buildBucketStats(resolved, (r) => r.session || "ASIA"),
    byPattern: buildBucketStats(resolved, (r) => r.pattern || "NONE"),
    recent: recs.slice(-15).reverse(),
  };
}

loadShadowTracking();

function evaluateSmartM5ScalpSetup(bars, currentPrice, refAccount = null) {
  const spec = XAU_SPEC;
  const safeBars = Array.isArray(bars) ? bars : [];
  const price = Number(currentPrice);
  const closes = safeBars.map((b) => Number(b.close));
  if (closes.length > 0) closes[closes.length - 1] = price;

  const recentClosedBars = safeBars.slice(-15, -1);
  const lastClosed = safeBars[safeBars.length - 2] || safeBars[safeBars.length - 1] || {
    open: price,
    high: price,
    low: price,
    close: price,
  };
  const prevClosed = safeBars[safeBars.length - 3] || lastClosed;
  const prev2Closed = safeBars[safeBars.length - 4] || prevClosed;
  const liveBar = safeBars[safeBars.length - 1] || lastClosed;

  // 1. Indikator M5 Inti
  const ema9 = calcEma(closes.slice(-25), 9);
  const ema21 = calcEma(closes.slice(-50), 21);
  const { atr, atrRatio, adx } = computeAtrAndAdx(safeBars, 14);

  // 2. Multi-Timeframe (M15 & H1 Context)
  const barsM15 = aggregateHigherTimeframe(safeBars, 15);
  const barsH1 = aggregateHigherTimeframe(safeBars, 60);
  const m15Ema9 = calcEma(barsM15.map((b) => b.close).slice(-15), 9) || ema9;
  const m15Ema21 = calcEma(barsM15.map((b) => b.close).slice(-25), 21) || ema21;
  const h1Ema9 = calcEma(barsH1.map((b) => b.close).slice(-12), 9) || m15Ema9;
  const h1Ema21 = calcEma(barsH1.map((b) => b.close).slice(-20), 21) || m15Ema21;

  const m15Bull = m15Ema9 >= m15Ema21;
  const h1Bull = h1Ema9 >= h1Ema21;
  const m5Bull = ema9 >= ema21;
  const m5Bear = ema9 < ema21;

  const h1Recent = barsH1.slice(-8);
  const h1High = h1Recent.length ? Math.max(...h1Recent.map((b) => b.high)) : price + 5;
  const h1Low = h1Recent.length ? Math.min(...h1Recent.map((b) => b.low)) : price - 5;

  // 3. Analisis Candle & Struktur Mikro M5
  const swingHigh = recentClosedBars.length ? Math.max(...recentClosedBars.map((b) => Number(b.high))) : Number(lastClosed.high);
  const swingLow = recentClosedBars.length ? Math.min(...recentClosedBars.map((b) => Number(b.low))) : Number(lastClosed.low);

  const cOpen = Number(lastClosed.open);
  const cClose = Number(lastClosed.close);
  const cHigh = Number(lastClosed.high);
  const cLow = Number(lastClosed.low);
  const upperWick = Math.max(0, cHigh - Math.max(cOpen, cClose));
  const lowerWick = Math.max(0, Math.min(cOpen, cClose) - cLow);

  const isLastBull = cClose >= cOpen;
  const isLastBear = cClose < cOpen;
  const liveMove = price - Number(liveBar.open);
  const confirmedBarTime = Number(lastClosed.time || 0);

  // Rasio Wick-to-Body & Pola Candle Terkonfirmasi (Anti-Repaint pada close candle)
  const cBody = Math.abs(cClose - cOpen);
  const cRange = Math.max(cHigh - cLow, 0.01);
  const bodyRatio = cBody / cRange;
  const lowerWickRatio = cBody > 0.01 ? lowerWick / cBody : (lowerWick > 0.2 ? 9.9 : 0);
  const upperWickRatio = cBody > 0.01 ? upperWick / cBody : (upperWick > 0.2 ? 9.9 : 0);

  const pOpen = Number(prevClosed.open);
  const pClose = Number(prevClosed.close);
  const pHigh = Number(prevClosed.high);
  const pLow = Number(prevClosed.low);
  const pBodyMin = Math.min(pOpen, pClose);
  const pBodyMax = Math.max(pOpen, pClose);
  const cBodyMin = Math.min(cOpen, cClose);
  const cBodyMax = Math.max(cOpen, cClose);

  const p2High = Number(prev2Closed.high);
  const p2Low = Number(prev2Closed.low);

  const isDoji = bodyRatio <= 0.12 && cRange >= 0.15;
  const isBullPinBar = !isDoji && lowerWickRatio >= 2.0 && (lowerWick / cRange) >= 0.55 && cClose >= cLow + cRange * 0.55;
  const isBearPinBar = !isDoji && upperWickRatio >= 2.0 && (upperWick / cRange) >= 0.55 && cClose <= cHigh - cRange * 0.55;
  const isBullEngulfing = pClose < pOpen && isLastBull && cBody > Math.abs(pClose - pOpen) && cBodyMin <= pBodyMin && cBodyMax >= pBodyMax;
  const isBearEngulfing = pClose > pOpen && isLastBear && cBody > Math.abs(pClose - pOpen) && cBodyMax >= pBodyMax && cBodyMin <= pBodyMin;
  const prevWasInsideBar = pHigh <= p2High && pLow >= p2Low;
  const isInsideBreakBull = prevWasInsideBar && cClose > p2High && isLastBull;
  const isInsideBreakBear = prevWasInsideBar && cClose < p2Low && isLastBear;

  let candlePattern = "NONE";
  if (isBullEngulfing) candlePattern = "ENGULFING_BULL";
  else if (isBearEngulfing) candlePattern = "ENGULFING_BEAR";
  else if (isBullPinBar) candlePattern = "PIN_BAR_BULL";
  else if (isBearPinBar) candlePattern = "PIN_BAR_BEAR";
  else if (isInsideBreakBull) candlePattern = "INSIDE_BAR_BREAK_BULL";
  else if (isInsideBreakBear) candlePattern = "INSIDE_BAR_BREAK_BEAR";
  else if (isDoji) candlePattern = "DOJI";

  // M15 Structure Bias (Break of Structure sederhana)
  const m15Recent = barsM15.slice(-7, -1);
  const m15SwingHigh = m15Recent.length ? Math.max(...m15Recent.map((b) => Number(b.high))) : price + 2;
  const m15SwingLow = m15Recent.length ? Math.min(...m15Recent.map((b) => Number(b.low))) : price - 2;
  let m15Structure = "RANGE";
  if (cClose > m15SwingHigh) m15Structure = "BOS_BULL";
  else if (cClose < m15SwingLow) m15Structure = "BOS_BEAR";

  // Deteksi Gelombang Kuat Berlawanan (3 candle searah berturut-turut)
  const greenCount3 = [prev2Closed, prevClosed, lastClosed].filter((b) => Number(b.close) > Number(b.open)).length;
  const redCount3 = [prev2Closed, prevClosed, lastClosed].filter((b) => Number(b.close) < Number(b.open)).length;
  const strongBullWave = greenCount3 === 3;
  const strongBearWave = redCount3 === 3;

  // Liquidity Sweep
  const priorBars = safeBars.slice(-14, -2);
  const priorMinLow = priorBars.length ? Math.min(...priorBars.map((b) => Number(b.low))) : swingLow;
  const priorMaxHigh = priorBars.length ? Math.max(...priorBars.map((b) => Number(b.high))) : swingHigh;
  const bullLiquiditySweep = cLow < priorMinLow && cClose > priorMinLow && lowerWick >= 0.25 && isLastBull;
  const bearLiquiditySweep = cHigh > priorMaxHigh && cClose < priorMaxHigh && upperWick >= 0.25 && isLastBear;

  // Pintu 1: Wide EMA Pullback + Bounce
  const inBuyPullbackZone = m5Bull && price >= ema21 - 0.85 && price <= ema9 + 0.95 && liveMove >= 0.02;
  const inSellPullbackZone = m5Bear && price <= ema21 + 0.85 && price >= ema9 - 0.95 && liveMove <= -0.02;

  // Pintu 2: Trend Continuation (M5 & M15 searah + candle terakhir & candle live searah)
  const buyTrendContinuation = m5Bull && m15Bull && isLastBull && liveMove >= 0.05;
  const sellTrendContinuation = m5Bear && !m15Bull && isLastBear && liveMove <= -0.05;

  // Pintu 3: Breakout High/Low candle M5 sebelumnya
  const brokeMicroHigh = price > cHigh && liveMove > 0;
  const brokeMicroLow = price < cLow && liveMove < 0;

  // 4. Market Regime (Hanya blokir jika benar-benar mati total)
  let regime = "NORMAL";
  if (atr < 0.35 || atrRatio < 0.40) regime = "DEAD_MARKET";
  else if (adx >= 20 && atrRatio >= 0.85) regime = "TRENDING";
  else if (adx < 15) regime = "CHOPPY";

  let bullScore = 38;
  let bearScore = 38;
  const reasonItems = [];

  if (regime === "DEAD_MARKET") {
    bullScore -= 35;
    bearScore -= 35;
    reasonItems.push({ type: "contra", text: `DEAD MARKET (ATR $${atr.toFixed(2)})` });
  } else if (regime === "TRENDING") {
    bullScore += 8;
    bearScore += 8;
    reasonItems.push({ type: "pro", text: `Regime TRENDING (ADX ${adx} | ATR $${atr.toFixed(2)})` });
  }

  // Tren M5
  if (m5Bull) {
    bullScore += 12;
    reasonItems.push({ type: "pro", text: `Tren M5 Bullish (EMA9 ${ema9.toFixed(2)} >= EMA21 ${ema21.toFixed(2)})` });
  } else {
    bearScore += 12;
    reasonItems.push({ type: "pro", text: `Tren M5 Bearish (EMA9 ${ema9.toFixed(2)} < EMA21 ${ema21.toFixed(2)})` });
  }

  // Konteks M15 & H1
  if (m15Bull && h1Bull) {
    bullScore += 14;
    bearScore -= 8;
    reasonItems.push({ type: "pro", text: `MTF Bullish (M15 & H1 searah naik)` });
  } else if (!m15Bull && !h1Bull) {
    bearScore += 14;
    bullScore -= 8;
    reasonItems.push({ type: "pro", text: `MTF Bearish (M15 & H1 searah turun)` });
  } else if (m15Bull) {
    bullScore += 8;
    reasonItems.push({ type: "pro", text: `M15 Bullish` });
  } else {
    bearScore += 8;
    reasonItems.push({ type: "pro", text: `M15 Bearish` });
  }

  // Pemicu Aktif (3 Pintu)
  let setupLabel = "M5 SCALP CONTINUATION";
  if (inBuyPullbackZone) {
    bullScore += 16;
    setupLabel = "M5 EMA PULLBACK BUY";
    reasonItems.push({ type: "pro", text: `Pullback BUY zona EMA9/21 + pantulan candle` });
  }
  if (inSellPullbackZone) {
    bearScore += 16;
    setupLabel = "M5 EMA PULLBACK SELL";
    reasonItems.push({ type: "pro", text: `Pullback SELL zona EMA9/21 + tekanan candle` });
  }

  if (buyTrendContinuation) {
    bullScore += 15;
    setupLabel = "M5 TREND MOMENTUM BUY";
    reasonItems.push({ type: "pro", text: `Momentum BUY searah M5 & M15` });
  }
  if (sellTrendContinuation) {
    bearScore += 15;
    setupLabel = "M5 TREND MOMENTUM SELL";
    reasonItems.push({ type: "pro", text: `Momentum SELL searah M5 & M15` });
  }

  if (brokeMicroHigh) {
    bullScore += 18;
    setupLabel = "M5 BREAKOUT BUY";
    reasonItems.push({ type: "pro", text: `Breakout BUY tembus High M5 (${cHigh.toFixed(2)})` });
  }
  if (brokeMicroLow) {
    bearScore += 18;
    setupLabel = "M5 BREAKOUT SELL";
    reasonItems.push({ type: "pro", text: `Breakout SELL tembus Low M5 (${cLow.toFixed(2)})` });
  }

  let sweepLabel = "Normal Structure";
  if (bullLiquiditySweep) {
    bullScore += 20;
    setupLabel = "M5 BULL SWEEP";
    sweepLabel = `Bull Sweep @ ${cLow.toFixed(2)}`;
    reasonItems.push({ type: "pro", text: `Bullish Liquidity Sweep @ ${cLow.toFixed(2)}` });
  }
  if (bearLiquiditySweep) {
    bearScore += 20;
    setupLabel = "M5 BEAR SWEEP";
    sweepLabel = `Bear Sweep @ ${cHigh.toFixed(2)}`;
    reasonItems.push({ type: "pro", text: `Bearish Liquidity Sweep @ ${cHigh.toFixed(2)}` });
  }

  // Anti-Chasing (hanya blokir jika benar-benar ekstrem > $1.85 dari EMA9)
  const distFromEma9 = price - ema9;
  const maxChaseStretch = Math.max(1.85, atr * 1.35);
  const overextendedBuy = distFromEma9 > maxChaseStretch && !bullLiquiditySweep;
  const overextendedSell = -distFromEma9 > maxChaseStretch && !bearLiquiditySweep;

  if (overextendedBuy) {
    bullScore -= 25;
    reasonItems.push({ type: "contra", text: `Overextended BUY (+$${distFromEma9.toFixed(2)} dari EMA9)` });
  }
  if (overextendedSell) {
    bearScore -= 25;
    reasonItems.push({ type: "contra", text: `Overextended SELL (-$${Math.abs(distFromEma9).toFixed(2)} dari EMA9)` });
  }

  // Anti-FOMO dekat H1 High/Low (toleransi 35 pips / $0.35)
  if (price >= h1High - 0.35) {
    bullScore -= 15;
    reasonItems.push({ type: "contra", text: `Dekat resistance H1 (${h1High.toFixed(2)})` });
  }
  if (price <= h1Low + 0.35) {
    bearScore -= 15;
    reasonItems.push({ type: "contra", text: `Dekat support H1 (${h1Low.toFixed(2)})` });
  }

  // Bobot Pola Candle Terkonfirmasi (V5 Anti-Repaint)
  if (isBullEngulfing) {
    bullScore += 14;
    reasonItems.push({ type: "pro", text: `Bullish Engulfing terkonfirmasi close M5` });
  } else if (isBearEngulfing) {
    bearScore += 14;
    reasonItems.push({ type: "pro", text: `Bearish Engulfing terkonfirmasi close M5` });
  } else if (isBullPinBar) {
    bullScore += 12;
    reasonItems.push({ type: "pro", text: `Pin Bar Bullish (wick ${lowerWickRatio.toFixed(1)}x body)` });
  } else if (isBearPinBar) {
    bearScore += 12;
    reasonItems.push({ type: "pro", text: `Pin Bar Bearish (wick ${upperWickRatio.toFixed(1)}x body)` });
  } else if (isInsideBreakBull) {
    bullScore += 10;
    reasonItems.push({ type: "pro", text: `Inside Bar Breakout Bullish` });
  } else if (isInsideBreakBear) {
    bearScore += 10;
    reasonItems.push({ type: "pro", text: `Inside Bar Breakout Bearish` });
  } else if (isDoji) {
    bullScore -= 6;
    bearScore -= 6;
    reasonItems.push({ type: "contra", text: `Candle Doji — momentum ragu-ragu` });
  }

  // Konfirmasi Struktur M15 (BOS)
  if (m15Structure === "BOS_BULL") {
    bullScore += 10;
    bearScore -= 10;
    reasonItems.push({ type: "pro", text: `M15 BOS Bullish (tembus ${m15SwingHigh.toFixed(2)})` });
  } else if (m15Structure === "BOS_BEAR") {
    bearScore += 10;
    bullScore -= 10;
    reasonItems.push({ type: "pro", text: `M15 BOS Bearish (tembus ${m15SwingLow.toFixed(2)})` });
  }

  // Self-Learning Jam WIB
  const hourAdj = getSelfLearningHourAdjustment(refAccount, getNowHourWib());
  if (hourAdj.penalty !== 0) {
    bullScore -= hourAdj.penalty;
    bearScore -= hourAdj.penalty;
    if (hourAdj.note) reasonItems.push({ type: hourAdj.penalty > 0 ? "contra" : "pro", text: hourAdj.note });
  }

  // ================= VETO GATE (HANYA BLOKIR JIKA TIDAK ADA TRIGGER ATAU MELAWAN 3 CANDLE KUAT) =================
  const hasValidBuyTrigger = inBuyPullbackZone || buyTrendContinuation || brokeMicroHigh || bullLiquiditySweep;
  const hasValidSellTrigger = inSellPullbackZone || sellTrendContinuation || brokeMicroLow || bearLiquiditySweep;

  let vetoBuyReason = "";
  let vetoSellReason = "";

  if (!hasValidBuyTrigger) {
    vetoBuyReason = `Menunggu pantulan EMA9, momentum M5/M15, atau break High (${cHigh.toFixed(2)})`;
  } else if (strongBearWave && !bullLiquiditySweep && !brokeMicroHigh) {
    vetoBuyReason = `3 candle M5 berturut-turut masih merah kuat`;
  }

  if (!hasValidSellTrigger) {
    vetoSellReason = `Menunggu pantulan EMA9, momentum M5/M15, atau break Low (${cLow.toFixed(2)})`;
  } else if (strongBullWave && !bearLiquiditySweep && !brokeMicroLow) {
    vetoSellReason = `3 candle M5 berturut-turut masih hijau kuat`;
  }

  const side = bearScore > bullScore ? "SELL" : "BUY";
  const activeVeto = side === "BUY" ? vetoBuyReason : vetoSellReason;

  if (activeVeto) {
    reasonItems.unshift({ type: "contra", text: `VETO ${side}: ${activeVeto}` });
  }

  const rawScore = Math.max(bullScore, bearScore);
  const score = activeVeto ? Math.min(56, Math.max(25, Math.round(rawScore))) : Math.min(95, Math.max(25, Math.round(rawScore)));
  const isOverextended = side === "BUY" ? overextendedBuy : overextendedSell;
  const isBlockedRegime = regime === "DEAD_MARKET" || isOverextended || Boolean(activeVeto);
  const decision = !isBlockedRegime && score >= MIN_AI_SCORE ? "VALID" : "SKIP";

  const slPips = resolveAdaptiveSlPips(refAccount?.riskConfig || {}, atr);
  const swingBuf = Math.max(0.25, atr * 0.25);
  const rawSwingDist = side === "BUY"
    ? Math.max(1.5, price - (swingLow - swingBuf))
    : Math.max(1.5, (swingHigh + swingBuf) - price);
  const swingSlPips = Math.min(65, Math.max(15, Math.round((rawSwingDist / 0.1) / 5) * 5));
  const tpPips = resolveTargetTpPips(refAccount?.riskConfig || {}, slPips);
  const slPrice = Number((side === "BUY" ? price - slPips / spec.pipsPerPoint : price + slPips / spec.pipsPerPoint).toFixed(2));
  const tp1Price = Number((side === "BUY" ? price + tpPips / spec.pipsPerPoint : price - tpPips / spec.pipsPerPoint).toFixed(2));

  return {
    symbol: FOCUSED_SYMBOL,
    timeframe: LOCKED_TF,
    score,
    decision,
    setupType: setupLabel,
    side,
    entryPrice: Number(price.toFixed(2)),
    price: Number(price.toFixed(2)),
    slPrice,
    tp1Price,
    recommendedSlPips: slPips,
    swingSlPips,
    candlePattern,
    confirmedBarTime,
    m15Structure,
    trendAlignment: `${side === "SELL" ? "Bearish" : "Bullish"} (M5:${m5Bull ? "↑" : "↓"} M15:${m15Bull ? "↑" : "↓"} H1:${h1Bull ? "↑" : "↓"})`,
    liquiditySweep: sweepLabel,
    regime,
    adx,
    atr,
    engine: "SMART_SCALP_V5_SHARP_FEEDBACK",
    ema9: Number(ema9.toFixed(2)),
    ema21: Number(ema21.toFixed(2)),
    swingHigh: Number(swingHigh.toFixed(2)),
    swingLow: Number(swingLow.toFixed(2)),
    reasons: reasonItems.slice(0, 5),
  };
}

let lastGeminiCallAt = 0;
let geminiInFlight = false;
let geminiBackoffUntil = 0;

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
                "Kamu adalah mesin kuantitatif scalping XAU/USD timeframe M5. " +
                "Evaluasi struktur M5, pullback ke EMA9/EMA21, konteks MTF (M15/H1), regime ADX/ATR, liquidity sweep, dan spread. " +
                "DILARANG mengejar harga (chasing) atau melawan 3 candle kuat searah. " +
                "Jika regime DEAD_MARKET atau rawan whipsaw, pilih action 'SKIP' dengan score di bawah 55. " +
                "Jawab HANYA JSON valid sesuai skema.",
            },
          ],
        },
        contents: [{ role: "user", parts: [{ text: JSON.stringify(promptPayload) }] }],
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
  if (!GEMINI_API_KEY || typeof globalThis.fetch !== "function" || Date.now() < geminiBackoffUntil) {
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
    smartIndicators: {
      regime: localEval.regime,
      adx: localEval.adx,
      atr: localEval.atr,
      recommendedSlPips: localEval.recommendedSlPips,
      mtfAlignment: localEval.trendAlignment,
      liquiditySweep: localEval.liquiditySweep,
      ema9: localEval.ema9,
      ema21: localEval.ema21,
      swingHigh: localEval.swingHigh,
      swingLow: localEval.swingLow,
      localSide: localEval.side,
      localScore: localEval.score,
      localDecision: localEval.decision,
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
      return localEval;
    }

    geminiBackoffUntil = 0;
    const parsed = parseGeminiResponseJson(resp.data);
    if (!parsed) return localEval;

    const aiAction = String(parsed.action || "SKIP").toUpperCase();
    const cleanScore = Math.min(96, Math.max(0, Number(parsed.score ?? localEval.score ?? 50)));
    const side = aiAction === "SELL" ? "SELL" : "BUY";

    const decision =
      aiAction !== "SKIP" &&
      aiAction === localEval.side &&
      localEval.decision === "VALID" &&
      cleanScore >= MIN_AI_SCORE
        ? "VALID"
        : "SKIP";

    const reasonsList = Array.isArray(parsed.reasons) && parsed.reasons.length > 0
      ? parsed.reasons.slice(0, 5).map((r) => {
          const txt = String(r).replace(/^[+-]\s*/, "");
          const isContra = String(r).trim().startsWith("-");
          return { type: isContra ? "contra" : "pro", text: txt };
        })
      : localEval.reasons;

    return {
      ...localEval,
      symbol: FOCUSED_SYMBOL,
      timeframe: LOCKED_TF,
      score: decision === "VALID" ? cleanScore : Math.min(56, cleanScore),
      decision,
      setupType: String(parsed.setupType || `GEMINI ${GEMINI_MODEL}`),
      side,
      entryPrice: Number(Number(currentPrice).toFixed(2)),
      price: Number(Number(currentPrice).toFixed(2)),
      trendAlignment: String(parsed.trend || localEval.trendAlignment),
      engine: `GEMINI_V4_2 (${GEMINI_MODEL})`,
      reasons: reasonsList,
    };
  } catch {
    return localEval;
  }
}

/* ================= EKSEKUSI, GUARD, COOLDOWN & MONITORING PER AKUN ================= */
function getDailyStats(acc) {
  const today = getTodayIsoWib();
  const resetCutoff = Number(acc.manualGuardResetAt || 0);
  const todayClosed = getCombinedJournal(acc, true).filter((j) => {
    if (j.date !== today || j.side === "SKIP" || Number(j.r || 0) === 0) return false;
    if (resetCutoff > 0 && Number(j.closedAtMs || 0) > 0 && Number(j.closedAtMs) < resetCutoff) return false;
    return true;
  });

  const wins = todayClosed.filter((t) => Number(t.profitUsd ?? t.r ?? 0) > 0).length;
  const losses = todayClosed.filter((t) => Number(t.profitUsd ?? t.r ?? 0) < 0).length;
  const total = wins + losses;
  const winRate = total > 0 ? Math.round((wins / total) * 100) : 0;
  const dailyR = todayClosed.reduce((accSum, t) => accSum + Number(t.r || 0), 0);
  const dailyUsd = todayClosed.reduce((accSum, t) => accSum + Number(t.profitUsd || 0), 0);
  const base = Number(acc.initialBalance || acc.balance || 100);
  const dailyPct = base > 0 ? (dailyUsd / base) * 100 : 0;

  let consecLosses = 0;
  for (let i = 0; i < todayClosed.length; i++) {
    if (Number(todayClosed[i].r || 0) < 0) consecLosses++;
    else break;
  }
  return { dailyR, dailyPct, consecLosses, wins, losses, winRate };
}

function getAllTimeStats(acc) {
  const closed = getCombinedJournal(acc, true).filter(
    (j) => j.side !== "SKIP" && Number(j.r || 0) !== 0
  );
  const wins = closed.filter((t) => Number(t.profitUsd ?? t.r ?? 0) > 0).length;
  const losses = closed.filter((t) => Number(t.profitUsd ?? t.r ?? 0) < 0).length;
  const total = wins + losses;
  const winRate = total > 0 ? Math.round((wins / total) * 100) : 0;
  const netR = closed.reduce((s, t) => s + Number(t.r || 0), 0);
  const netUsd = closed.reduce((s, t) => s + Number(t.profitUsd || 0), 0);
  const daily = getDailyStats(acc);
  return {
    wins,
    losses,
    winRate,
    netR: Number(netR.toFixed(2)),
    netUsd: Number(netUsd.toFixed(2)),
    dailyR: Number(daily.dailyR.toFixed(2)),
    dailyPct: Number(daily.dailyPct.toFixed(2)),
    consecLosses: daily.consecLosses,
  };
}

function getSessionStatusWib(accountId) {
  const store = getStore(accountId);
  const cfg = store.state.sessionConfig;
  if (!cfg.enabled) return { ok: true, label: "24H Open" };

  const wibTime = getNowTimeWib();
  const [hh, mm] = wibTime.split(":").map(Number);
  const nowMin = hh * 60 + mm;

  const inAsia = cfg.asia && nowMin >= 7 * 60 && nowMin < 15 * 60;
  const inLondon = cfg.london && nowMin >= 15 * 60 && nowMin < 23 * 60;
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

function checkNewsBlockWib(accountId) {
  const store = getStore(accountId);
  const nCfg = store.state.newsConfig;
  if (!nCfg?.enabled || !Array.isArray(nCfg.events) || nCfg.events.length === 0) {
    return { blocked: false, reason: "" };
  }

  const wibTime = getNowTimeWib();
  const [hh, mm] = wibTime.split(":").map(Number);
  const nowMin = hh * 60 + mm;
  const beforeMin = Math.max(0, Number(nCfg.beforeMin ?? 30));
  const afterMin = Math.max(0, Number(nCfg.afterMin ?? 30));

  for (const ev of nCfg.events) {
    if (!ev?.time) continue;
    const [eh, em] = String(ev.time).split(":").map(Number);
    if (!Number.isFinite(eh) || !Number.isFinite(em)) continue;
    const evMin = eh * 60 + em;
    if (nowMin >= evMin - beforeMin && nowMin <= evMin + afterMin) {
      return { blocked: true, reason: `News Filter Aktif (${ev.title || "High Impact"} @ ${ev.time} WIB)` };
    }
  }
  return { blocked: false, reason: "" };
}

function checkGuards(accountId, acc, proposedSide = null, proposedPrice = null) {
  const store = getStore(accountId);
  const rCfg = acc.riskConfig;
  const sCfg = store.state.sessionConfig;
  const { dailyR, dailyPct, consecLosses } = getDailyStats(acc);

  // 1. Cooldown setelah SL (1x SL = 12 menit, 2x SL beruntun = 25 menit)
  if (Number(acc.cooldownUntil || 0) > Date.now()) {
    const remMin = Math.ceil((Number(acc.cooldownUntil) - Date.now()) / 60000);
    return { blocked: true, reason: `Post-SL Cooldown aktif (${remMin} menit tersisa)` };
  }

  // 2. Anti-Same-Zone Re-entry (Mencegah mengulang arah yang sama di zona harga yang baru kena SL)
  if (
    proposedSide &&
    acc.lastLossSide &&
    String(proposedSide).toUpperCase() === String(acc.lastLossSide).toUpperCase() &&
    Number(acc.lastLossAt || 0) > 0 &&
    Date.now() - Number(acc.lastLossAt) < SAME_ZONE_BLOCK_WINDOW_MS &&
    Number.isFinite(Number(acc.lastLossPrice))
  ) {
    const px = Number(proposedPrice || getCurrentPrice());
    const distPips = Math.abs(px - Number(acc.lastLossPrice)) * XAU_SPEC.pipsPerPoint;
    if (distPips < SAME_ZONE_BLOCK_PIPS) {
      return {
        blocked: true,
        reason: `Anti-Reentry Zona SL (${proposedSide} dekat harga SL $${Number(acc.lastLossPrice).toFixed(2)}, jarak ${distPips.toFixed(1)}p < ${SAME_ZONE_BLOCK_PIPS}p)`,
      };
    }
  }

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
    if (acc.openPositions.length >= Number(rCfg.maxOpenTrades || 2)) {
      return { blocked: true, reason: `Max Posisi Aktif (${acc.openPositions.length}/${rCfg.maxOpenTrades})` };
    }
  }

  const spreadPips = Number(acc.currentSpreadPips ?? XAU_SPEC.defaultSpreadPips);
  if (sCfg.spreadGuardEnabled && spreadPips > Number(sCfg.maxSpreadPips || XAU_SPEC.maxSpreadPips)) {
    return { blocked: true, reason: `Spread XAU/USD Tinggi (${spreadPips}p > ${sCfg.maxSpreadPips}p)` };
  }

  const sess = getSessionStatusWib(accountId);
  if (!sess.ok) {
    return { blocked: true, reason: `Sesi Tutup (${sess.label})` };
  }

  const newsCheck = checkNewsBlockWib(accountId);
  if (newsCheck.blocked) {
    return { blocked: true, reason: newsCheck.reason };
  }

  return { blocked: false, reason: "" };
}

function computeAdaptiveLot(acc, slPips, aiScore = 80) {
  const spec = XAU_SPEC;
  const cfg = acc.riskConfig;

  let baseLot = 0.01;
  if (cfg.lotMode === "fixed_lot") {
    baseLot = Math.max(0.01, Number(cfg.fixedLot || 0.01));
  } else {
    const riskMoney = Number(acc.balance || 100) * (Number(cfg.riskPercent || 1.0) / 100);
    const slPoints = Math.max(0.01, Number(slPips || spec.defaultSlPips) / spec.pipsPerPoint);
    const ratePerPoint = Number(acc.usdPerPointPerLot || spec.usdPerPointPerLot);
    const slUsdPerLot = Math.max(0.01, slPoints * ratePerPoint);
    baseLot = riskMoney / slUsdPerLot;
  }

  const maxLossUsd = Number(cfg.maxLossUsdPerPos || 0);
  if (maxLossUsd > 0) {
    const slPoints = Math.max(0.01, Number(slPips || spec.defaultSlPips) / spec.pipsPerPoint);
    const ratePerPoint = Number(acc.usdPerPointPerLot || spec.usdPerPointPerLot);
    const maxSafeLot = maxLossUsd / Math.max(0.01, slPoints * ratePerPoint);
    baseLot = Math.min(baseLot, maxSafeLot);
  }

  const confidenceScale = Number(aiScore) >= 82 ? 1.0 : Number(aiScore) >= 74 ? 0.85 : 0.7;
  const scaledLot = Math.min(Number(cfg.maxLot || 0.5), Math.max(0.01, baseLot * confidenceScale));
  return Number(scaledLot.toFixed(2));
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
    pos.sl = Number(pos.slCurrent || pos.sl || 0);
    pos.lockedSl = pos.lastLockedSl ? Number(pos.lastLockedSl) : null;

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

function scheduleAfterLossReentry(acc, closedPos, closePrice, realizedUsd, realizedR) {
  const rCfg = sanitizeRiskConfig(acc.riskConfig);
  const po = rCfg.pendingAfterSl || {};
  const enabled = Boolean(po.enabled || rCfg.pendingAfterSlEnabled);

  if (!enabled) return;
  if (!closedPos || closedPos.side === "SKIP") return;
  if (!(realizedUsd < 0 || realizedR < 0)) return;

  const prevSide = String(closedPos.side || "BUY").toUpperCase();
  const orderTypeCfg = String(po.orderType || "reverse").toLowerCase();
  let nextSide = prevSide;
  let mt5OrderType = "";

  if (orderTypeCfg === "reverse") {
    nextSide = prevSide === "BUY" ? "SELL" : "BUY";
    mt5OrderType = nextSide === "BUY" ? "BUY_LIMIT" : "SELL_LIMIT";
  } else if (orderTypeCfg === "buy_limit") {
    nextSide = "BUY";
    mt5OrderType = "BUY_LIMIT";
  } else if (orderTypeCfg === "sell_limit") {
    nextSide = "SELL";
    mt5OrderType = "SELL_LIMIT";
  } else if (orderTypeCfg === "buy_stop") {
    nextSide = "BUY";
    mt5OrderType = "BUY_STOP";
  } else if (orderTypeCfg === "sell_stop") {
    nextSide = "SELL";
    mt5OrderType = "SELL_STOP";
  } else {
    nextSide = prevSide;
    mt5OrderType = nextSide === "BUY" ? "BUY_LIMIT" : "SELL_LIMIT";
  }

  const offsetPips = Math.max(1.0, Number(po.offsetPips ?? 8.0));
  const multiplier = Math.max(0.01, Number(po.lotMultiplier ?? 1.0));
  const baseLot = Number(po.fixedLot || closedPos.lot || rCfg.fixedLot || 0.01);
  const computedLot = Number(Math.min(Number(rCfg.maxLot || 0.5), Math.max(0.01, baseLot * multiplier)).toFixed(2));
  const maxOrders = Math.max(1, Math.round(Number(po.maxOrders ?? 1)));
  const expiryMinutes = Math.max(0, Math.round(Number(po.expiryMinutes ?? 30)));
  const refPx = Number(closePrice || getCurrentPrice());
  const offsetPts = offsetPips / XAU_SPEC.pipsPerPoint;

  let targetPrice = refPx;
  if (mt5OrderType === "BUY_LIMIT" || mt5OrderType === "SELL_STOP") {
    targetPrice = Number((refPx - offsetPts).toFixed(2));
  } else {
    targetPrice = Number((refPx + offsetPts).toFixed(2));
  }

  const slPips = resolveAdaptiveSlPips(rCfg, marketFeed.aiEvaluation?.atr || 0);
  const tpPips = resolveTargetTpPips(rCfg, slPips);
  const slDist = slPips / XAU_SPEC.pipsPerPoint;
  const tpDist = tpPips / XAU_SPEC.pipsPerPoint;
  const slPrice = Number((nextSide === "BUY" ? targetPrice - slDist : targetPrice + slDist).toFixed(2));
  const tpPrice = Number((nextSide === "BUY" ? targetPrice + tpDist : targetPrice - tpDist).toFixed(2));

  acc.pendingAfterLoss = {
    id: `po_${acc.accountId}_${acc.env}_${Date.now()}`,
    active: true,
    orderType: mt5OrderType,
    side: nextSide,
    lot: computedLot,
    maxOrders,
    expiryMin: expiryMinutes,
    expiresAt: expiryMinutes > 0 ? Date.now() + expiryMinutes * 60000 : null,
    referencePrice: refPx,
    offsetPips,
    targetPrice,
    slPrice,
    tpPrice,
    createdAt: new Date().toISOString(),
  };

  if (isMt5Connected(acc.accountId, acc.env)) {
    for (let i = 1; i <= maxOrders; i++) {
      const poOrderId = `po_${acc.accountId}_${acc.env}_${Date.now()}_${i}`;
      queueMt5Command(acc.accountId, acc.env, {
        action: "PENDING",
        orderType: mt5OrderType,
        side: nextSide,
        symbol: FOCUSED_SYMBOL,
        brokerSymbol: XAU_SPEC.brokerSymbol,
        lot: computedLot,
        targetPrice,
        offsetPips,
        slPips,
        tpPips,
        slPrice,
        tpPrice,
        expiryMin: expiryMinutes,
        source: "PENDING_AFTER_SL",
        orderId: poOrderId,
      });
    }
  }

  writeVpsLog(
    "INFO",
    "PENDING_AFTER_SL",
    `[${acc.accountId.toUpperCase()}][${acc.env.toUpperCase()}] Pending order setelah SL (${mt5OrderType} -> ${nextSide}) dikirim ke EA`,
    { lot: computedLot, targetPrice, offsetPips, maxOrders, expiryMinutes }
  );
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
    accountId: acc.accountId,
    ticket: pos.ticket || pos.mt5Ticket || null,
    env: acc.env,
    pair: FOCUSED_SYMBOL,
    leg: pos.leg || "",
    timeframe: LOCKED_TF,
    side: pos.side,
    lot,
    entry: Number(pos.entry),
    sl: Number(pos.slCurrent || pos.sl || 0),
    tp: Number(pos.tp || 0),
    closePrice: Number(closePrice.toFixed(2)),
    slPips,
    tpPips: Number(pos.tpPips || resolveTargetTpPips(acc.riskConfig || {}, slPips)),
    pips: Number(pips.toFixed(1)),
    score: Number(pos.score || getSymbolEval().score || 75),
    r: realizedR,
    profitUsd: roundedUsd,
    closeReason: reasonLabel,
    closedAtMs: Date.now(),
    date: getTodayIsoWib(),
    time: getNowTimeWib(),
    archived: false,
  });

  if (acc.journal.length > 500) {
    const overflow = acc.journal.slice(500).map((item) => ({ ...item, archived: true }));
    acc.archivedJournal = [...overflow, ...(acc.archivedJournal || [])].slice(0, 1500);
    acc.journal = acc.journal.slice(0, 500);
  }

  if (roundedUsd < 0) {
    acc.lastLossAt = Date.now();
    acc.lastLossSide = String(pos.side || "").toUpperCase();
    acc.lastLossPrice = Number(pos.entry || closePrice);

    const { consecLosses } = getDailyStats(acc);
    if (consecLosses >= 2) {
      acc.cooldownUntil = Date.now() + LOSS_STREAK_COOLDOWN_MS;
      writeVpsLog(
        "WARN",
        "COOLDOWN",
        `[${acc.accountId.toUpperCase()}][${acc.env.toUpperCase()}] Anti-Tilt Cooldown 25 menit aktif setelah ${consecLosses}x SL beruntun`
      );
    } else {
      acc.cooldownUntil = Date.now() + SINGLE_SL_COOLDOWN_MS;
      writeVpsLog(
        "WARN",
        "COOLDOWN",
        `[${acc.accountId.toUpperCase()}][${acc.env.toUpperCase()}] Post-SL Cooldown 12 menit aktif (zona ${acc.lastLossSide} @ ${acc.lastLossPrice})`
      );
    }

    scheduleAfterLossReentry(acc, pos, closePrice, roundedUsd, realizedR);
  } else {
    acc.lastLossSide = null;
    acc.lastLossPrice = null;
  }

  writeVpsLog(
    roundedUsd >= 0 ? "INFO" : "WARN",
    "CLOSE_POS",
    `[${acc.accountId.toUpperCase()}][${acc.env.toUpperCase()}] Posisi ${pos.side} ${pos.id} ditutup (${reasonLabel})`,
    {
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
    queueMt5Command(acc.accountId, acc.env, {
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
  }

  return !alreadyClosing;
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

  if (incomingOrderId || ticketNum > 0) {
    acc.pendingOrders = (acc.pendingOrders || []).filter(
      (po) =>
        !(
          (incomingOrderId && String(po.orderId || po.comment || "") === incomingOrderId) ||
          (ticketNum > 0 && Number(po.ticket || 0) === ticketNum)
        )
    );
    if (acc.pendingAfterLoss && acc.pendingAfterLoss.id === incomingOrderId) {
      acc.pendingAfterLoss = null;
    }
  }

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
        existing.sl = existing.slCurrent;
      }
      if (body.tp !== undefined && Number(body.tp) > 0) {
        existing.tp = Number(Number(body.tp).toFixed(2));
      }
      existing.usdPerPointPerLot = ratePerPoint;
      existing.status = "OPEN";
      if (!existing.lockStatus || existing.lockStatus === "QUEUED") {
        existing.lockStatus = "ACTIVE";
      }
      refreshOpenPositionsMetrics(acc);
      return existing;
    }
  }

  const posId =
    incomingOrderId ||
    (ticketStr ? `mt5_${acc.accountId}_${acc.env}_${ticketStr}` : `pos_${acc.accountId}_${acc.env}_${Date.now()}`);

  const exists = acc.openPositions.find(
    (p) =>
      p &&
      ((ticketStr && String(p.ticket || p.mt5Ticket || "") === ticketStr) || String(p.id) === posId)
  );
  if (exists) return exists;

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
        : resolveAdaptiveSlPips(acc.riskConfig || {}, marketFeed.aiEvaluation?.atr || 0);
  const tpPips =
    Number(body.tpPips) > 0
      ? Number(body.tpPips)
      : tp > 0
        ? Number((Math.abs(tp - entry) * XAU_SPEC.pipsPerPoint).toFixed(1))
        : resolveTargetTpPips(acc.riskConfig || {}, slPips);

  const pos = {
    id: posId,
    accountId: acc.accountId,
    ticket: ticketNum > 0 ? ticketNum : null,
    mt5Ticket: ticketNum > 0 ? ticketNum : null,
    env: acc.env,
    pair: FOCUSED_SYMBOL,
    leg: String(body.source === "MT5_PENDING_TRIGGERED" ? "Pending Triggered" : body.leg || "Web Signal"),
    timeframe: LOCKED_TF,
    side,
    lot: Number(Math.max(0.01, lot).toFixed(2)),
    entry: Number((Number.isFinite(entry) && entry > 0 ? entry : currentPrice).toFixed(2)),
    sl: Number((Number.isFinite(slCurrent) && slCurrent > 0 ? slCurrent : 0).toFixed(2)),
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
    lockedSl: null,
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

  return pos;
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
      (ticketNum > 0 ? `mt5_${acc.accountId}_${acc.env}_${ticketNum}` : `mt5_close_${acc.accountId}_${acc.env}_${Date.now()}`);

    const alreadyInJournal = (acc.journal || []).some(
      (j) =>
        j &&
        ((ticketNum > 0 && String(j.ticket || "") === String(ticketNum)) || String(j.id) === syntheticId)
    );
    if (alreadyInJournal) return null;

    const fallbackSl = resolveAdaptiveSlPips(acc.riskConfig || {}, marketFeed.aiEvaluation?.atr || 0);
    const syntheticPos = {
      id: syntheticId,
      accountId: acc.accountId,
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
  let updated = false;

  if (Array.isArray(body.pendingOrders)) {
    acc.pendingOrders = body.pendingOrders.map((o) => ({
      ticket: Number(o.ticket || 0),
      orderId: String(o.comment || ""),
      type: String(o.type || ""),
      lot: Number(o.lot || 0.01),
      targetPrice: Number(o.targetPrice || 0),
      sl: Number(o.sl || 0),
      tp: Number(o.tp || 0),
    }));
    if (acc.pendingOrders.length === 0 && acc.pendingAfterLoss?.active) {
      const ageMs = Date.now() - Date.parse(acc.pendingAfterLoss.createdAt || 0);
      if (ageMs > 8000) acc.pendingAfterLoss = null;
    }
    updated = true;
  }

  if (!Array.isArray(body.positions)) return updated;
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
        if (existing.status !== "CLOSING") existing.floatingUsd = mt5Usd;
        updated = true;
      }
      if (rawPos.sl !== undefined && !Number.isNaN(Number(rawPos.sl))) {
        const syncedSl = Number(Number(rawPos.sl).toFixed(2));
        if (syncedSl > 0) {
          existing.slCurrent = syncedSl;
          existing.sl = syncedSl;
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

function monitorSubAccountPositions(acc) {
  if (!acc || !Array.isArray(acc.openPositions)) return false;

  const spec = XAU_SPEC;
  const currentPrice = getCurrentPrice();
  const cfg = sanitizeRiskConfig(acc.riskConfig);
  const mt5Online = isMt5Connected(acc.accountId, acc.env);
  const maxLossUsdPerPos = Number(cfg.maxLossUsdPerPos ?? 0);
  const quickCloseEnabled = Boolean(cfg.quickCloseEnabled);
  const quickCloseUsd = Number(cfg.quickCloseUsd ?? 0);
  const lockEnabled = Boolean(cfg.profitLockEnabled);
  const lockTriggerR = Math.max(0.05, Number(cfg.lockTriggerR ?? 0.65));
  const lockSecureR = Math.max(0.05, Number(cfg.lockSecureR ?? 0.25));

  let changed = false;
  if (acc.pendingAfterLoss?.active && acc.pendingAfterLoss.expiresAt && Date.now() > acc.pendingAfterLoss.expiresAt) {
    acc.pendingAfterLoss = null;
    changed = true;
  }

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
        pos.sl = newSl;
        pos.lastLockedSl = newSl;
        pos.lockedSl = newSl;
        pos.lastLockQueuedAt = Date.now();
        pos.lockStatus = mt5Online ? lockLabel : `${lockLabel} (WAIT_MT5)`;
        changed = true;

        queueMt5Command(acc.accountId, acc.env, {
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
  for (const accountId of ACCOUNT_SLOTS) {
    const dChanged = monitorSubAccountPositions(getSubAccount(accountId, "demo"));
    const rChanged = monitorSubAccountPositions(getSubAccount(accountId, "real"));
    if (dChanged || rChanged) {
      saveStateToDisk(accountId, true);
    }
  }
}

async function openSignalPositions(accountId, env, side, scoreOverride = null, customEntries = null, sourceMode = "WEB_SIGNAL") {
  const cleanAccountId = normalizeAccountId(accountId);
  const acc = getSubAccount(cleanAccountId, env);
  const spec = XAU_SPEC;
  const evalObj = getSymbolEval();
  const entryPrice = getCurrentPrice();

  if (sourceMode !== "MANUAL" && !isMt5Connected(cleanAccountId, acc.env)) {
    return { ok: false, blocked: true, reason: `Koneksi Exness Bridge MT5 (${cleanAccountId.toUpperCase()}) terputus` };
  }

  if (side === "SKIP") {
    acc.journal.unshift({
      id: `skip_${cleanAccountId}_${Date.now()}`,
      accountId: cleanAccountId,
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
    saveStateToDisk(cleanAccountId, true);
    return { ok: true, opened: 0 };
  }

  const guard = checkGuards(cleanAccountId, acc, side, entryPrice);
  if (guard.blocked && sourceMode !== "MANUAL") {
    writeVpsLog("WARN", "GUARD_BLOCK", `[${cleanAccountId.toUpperCase()}][${acc.env.toUpperCase()}] Entry ${side} ditahan: ${guard.reason}`);
    return { ok: false, blocked: true, reason: guard.reason };
  }

  const cfg = sanitizeRiskConfig(acc.riskConfig);
  const maxOpen = Number(cfg.maxOpenTrades || 2);
  const availableSlots = Math.max(0, maxOpen - acc.openPositions.length);
  if (availableSlots <= 0) {
    return { ok: false, blocked: true, reason: `Max Posisi Aktif (${maxOpen})` };
  }

  const entriesCount = Math.min(
    availableSlots,
    Math.max(1, Number(customEntries ?? cfg.entriesPerSignal ?? 1))
  );
  const slPips = resolveAdaptiveSlPips(cfg, evalObj.atr || 0);
  const tpPips = resolveTargetTpPips(cfg, slPips);
  const score = Number(scoreOverride ?? evalObj.score ?? 75);
  const lot = computeAdaptiveLot(acc, slPips, score);

  const slDist = slPips / spec.pipsPerPoint;
  const tpDist = tpPips / spec.pipsPerPoint;
  const estSlPrice = Number((side === "BUY" ? entryPrice - slDist : entryPrice + slDist).toFixed(2));
  const estTpPrice = Number((side === "BUY" ? entryPrice + tpDist : entryPrice - tpDist).toFixed(2));

  const created = [];
  for (let i = 1; i <= entriesCount; i++) {
    const orderId = `cmd_${cleanAccountId}_${acc.env}_XAUUSD_${Date.now()}_${i}_${Math.floor(Math.random() * 1000)}`;
    queueMt5Command(cleanAccountId, acc.env, {
      action: "OPEN",
      side,
      symbol: FOCUSED_SYMBOL,
      brokerSymbol: spec.brokerSymbol,
      lot,
      slPips,
      tpPips,
      slPrice: 0, // Paksa EA menghitung tepat dari harga fill aktual (Ask/Bid) + slPips
      tpPrice: 0, // Paksa EA menghitung tepat dari harga fill aktual (Ask/Bid) + tpPips
      score,
      source: sourceMode,
      orderId,
    });

    const newPos = {
      id: orderId,
      accountId: cleanAccountId,
      ticket: null,
      mt5Ticket: null,
      env: acc.env,
      pair: FOCUSED_SYMBOL,
      leg: `Web #${i}`,
      timeframe: LOCKED_TF,
      side,
      lot,
      entry: Number(entryPrice.toFixed(2)),
      sl: estSlPrice,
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
      lockedSl: null,
      source: sourceMode,
      openedAt: new Date().toISOString(),
    };

    const metrics = calcFloatingMetrics(acc, newPos, entryPrice);
    newPos.floatingUsd = Number(metrics.floatingUsd.toFixed(2));
    newPos.floatingR = Number(metrics.floatingR.toFixed(2));

    acc.openPositions.push(newPos);
    created.push({ id: orderId, side, lot, slPips, tpPips, slPrice: estSlPrice, tpPrice: estTpPrice });
  }

  saveStateToDisk(cleanAccountId, true);
  broadcastStateToClients(cleanAccountId, acc.env, true);
  writeVpsLog(
    "INFO",
    "OPEN_CMD",
    `[${cleanAccountId.toUpperCase()}][${acc.env.toUpperCase()}] Sinyal ${side} dikirim ke antrean MT5 (${sourceMode})`,
    { lot, slPips, tpPips, slPrice: estSlPrice, tpPrice: estTpPrice, score }
  );
  return { ok: true, opened: created.length, positions: created };
}

function triggerWebAutoSignalIfNeeded(accountId, envName, evalObj) {
  if (!SERVER_AUTO_OPEN) return;
  if (!isMt5Connected(accountId, envName)) return;

  const targetAcc = getSubAccount(accountId, envName);
  if (!targetAcc.isAutoExec || targetAcc.isPaused) return;
  if (targetAcc.openPositions.length > 0) return;
  if (targetAcc.pendingAfterLoss && targetAcc.pendingAfterLoss.active) return;
  if (Array.isArray(targetAcc.pendingOrders) && targetAcc.pendingOrders.length > 0) return;
  if (Date.now() - Number(targetAcc.lastAutoSignalAt || 0) < 60000) return;
  if (!evalObj || evalObj.decision !== "VALID" || Number(evalObj.score || 0) < MIN_AI_SCORE) return;

  const guard = checkGuards(accountId, targetAcc, evalObj.side, getCurrentPrice());
  if (guard.blocked) return;

  targetAcc.lastAutoSignalAt = Date.now();
  const entriesCount = Math.max(1, Number(targetAcc.riskConfig?.entriesPerSignal || 1));
  openSignalPositions(accountId, envName, evalObj.side, evalObj.score, entriesCount, evalObj.engine || "WEB_SIGNAL");
}

function triggerGeminiEvaluationIfNeeded(bars, cleanPrice, localEval) {
  if (!GEMINI_API_KEY || Date.now() < geminiBackoffUntil || geminiInFlight) return;
  if (Date.now() - lastGeminiCallAt < GEMINI_EVAL_COOLDOWN_MS) return;
  if (localEval.decision !== "VALID" || localEval.regime === "DEAD_MARKET") return;

  let anyConnected = false;
  for (const accountId of ACCOUNT_SLOTS) {
    if (isMt5Connected(accountId)) anyConnected = true;
  }
  if (!anyConnected) return;

  geminiInFlight = true;
  lastGeminiCallAt = Date.now();

  const refSpread = getSubAccount("account1", "demo").currentSpreadPips;
  evaluateWithGemini(bars, cleanPrice, localEval, refSpread)
    .then((aiEval) => {
      marketFeed.aiEvaluation = aiEval;
      for (const accountId of ACCOUNT_SLOTS) {
        broadcastStateToClients(accountId, null, false);
        for (const envName of ["demo", "real"]) {
          triggerWebAutoSignalIfNeeded(accountId, envName, aiEval);
        }
      }
    })
    .finally(() => {
      geminiInFlight = false;
    });
}

function applyIncomingPrice(newPrice, sourceName = "MT5_XAU_LIVE", quoteMeta = {}) {
  const numericPrice = Number(newPrice);
  if (!Number.isFinite(numericPrice) || numericPrice <= 10) return;

  const bars = getSymbolBars();
  const prevPrice = getCurrentPrice();
  const cleanPrice = Number(numericPrice.toFixed(2));
  marketFeed.price = cleanPrice;

  if (quoteMeta.bid !== undefined && Number(quoteMeta.bid) > 10) {
    marketFeed.bid = Number(Number(quoteMeta.bid).toFixed(2));
  }
  if (quoteMeta.ask !== undefined && Number(quoteMeta.ask) > 10) {
    marketFeed.ask = Number(Number(quoteMeta.ask).toFixed(2));
  }
  if (quoteMeta.accountId && quoteMeta.env) {
    const qAcc = getSubAccount(quoteMeta.accountId, quoteMeta.env);
    if (marketFeed.bid !== null) qAcc.bid = marketFeed.bid;
    if (marketFeed.ask !== null) qAcc.ask = marketFeed.ask;
    if (Number(quoteMeta.usdPerPointPerLot) > 0) {
      qAcc.usdPerPointPerLot = Number(quoteMeta.usdPerPointPerLot);
    }
  }

  marketFeed.liveFeedSource = sourceName;
  marketFeed.lastExternalLiveAt = Date.now();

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
    if (bars.length > 240) bars.shift();
  } else {
    lastBar.close = cleanPrice;
    lastBar.high = Number(Math.max(lastBar.high, cleanPrice).toFixed(2));
    lastBar.low = Number(Math.min(lastBar.low, cleanPrice).toFixed(2));
  }

  const refAcc = quoteMeta.accountId
    ? getSubAccount(quoteMeta.accountId, quoteMeta.env || "demo")
    : getSubAccount("account1", "demo");

  const localEval = evaluateSmartM5ScalpSetup(bars, cleanPrice, refAcc);
  const currentStoredEval = getSymbolEval();

  // Jika struktur Price Action M5 berubah menjadi SKIP/VETO, langsung timpa evaluasi lama
  const evalM5 =
    GEMINI_API_KEY &&
    currentStoredEval?.engine?.startsWith("GEMINI") &&
    localEval.decision === "VALID" &&
    currentStoredEval.side === localEval.side
      ? { ...currentStoredEval, entryPrice: cleanPrice, price: cleanPrice, recommendedSlPips: localEval.recommendedSlPips }
      : localEval;

  marketFeed.aiEvaluation = evalM5;
  updateShadowTrackingOnPrice(cleanPrice, currentM5Sec);
  recordShadowSignalIfNeeded(evalM5, localEval.confirmedBarTime);

  if (GEMINI_API_KEY && SERVER_AUTO_OPEN) {
    triggerGeminiEvaluationIfNeeded(bars, cleanPrice, localEval);
  } else if (SERVER_AUTO_OPEN) {
    for (const accountId of ACCOUNT_SLOTS) {
      for (const envName of ["demo", "real"]) {
        triggerWebAutoSignalIfNeeded(accountId, envName, evalM5);
      }
    }
  }

  monitorAllAccountsPositions();

  for (const accountId of ACCOUNT_SLOTS) {
    refreshOpenPositionsMetrics(getSubAccount(accountId, "demo"), cleanPrice);
    refreshOpenPositionsMetrics(getSubAccount(accountId, "real"), cleanPrice);
    saveStateToDisk(accountId, false);
    broadcastStateToClients(accountId, null, false);
  }
}

/* ================= LIVE PRICE FEED (FINNHUB BACKUP + TICK LOOP) ================= */
let priceWs = null;
let wsReconnectTimer = null;
let isShuttingDown = false;

function hasAnyMt5Connected(maxAgeMs = 10000) {
  return ACCOUNT_SLOTS.some((id) => isMt5Connected(id, null, maxAgeMs));
}

function connectRealtimePriceWebSocket() {
  if (!LIVE_PRICE_API_KEY || isShuttingDown) return;
  if (typeof globalThis.WebSocket !== "function") return;

  if (priceWs) {
    try { priceWs.close(); } catch {}
    priceWs = null;
  }

  const wsUrl = `wss://ws.finnhub.io?token=${encodeURIComponent(LIVE_PRICE_API_KEY)}`;
  const fhXau = XAU_SPEC.finnhubSymbol;
  const ws = new globalThis.WebSocket(wsUrl);
  priceWs = ws;

  ws.addEventListener("open", () => {
    try { ws.send(JSON.stringify({ type: "subscribe", symbol: fhXau })); } catch {}
  });

  ws.addEventListener("message", (event) => {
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
        if (latest && !hasAnyMt5Connected(10000)) {
          marketFeed.lastWsTickAt = Date.now();
          applyIncomingPrice(latest.price, "FINNHUB_WS");
        }
      }
    } catch {}
  });

  ws.addEventListener("close", () => {
    if (!isShuttingDown) {
      wsReconnectTimer = setTimeout(connectRealtimePriceWebSocket, 2000);
    }
  });
}

async function fetchRealtimeRestBackup() {
  if (!LIVE_PRICE_API_KEY) return;
  if (hasAnyMt5Connected(10000)) return;
  if (Date.now() - marketFeed.lastWsTickAt < 1500) return;

  try {
    const endpoint = `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(XAU_SPEC.finnhubSymbol)}&token=${encodeURIComponent(LIVE_PRICE_API_KEY)}`;
    const res = await fetch(endpoint);
    if (!res.ok) return;
    const data = await res.json();
    const rawPrice = data?.c;
    if (rawPrice !== undefined && Number(rawPrice) > 0 && !Number.isNaN(Number(rawPrice))) {
      applyIncomingPrice(Number(rawPrice), "FINNHUB_REST");
    }
  } catch {}
}

function advanceMarketTick() {
  for (const accountId of ACCOUNT_SLOTS) {
    refreshOpenPositionsMetrics(getSubAccount(accountId, "demo"));
    refreshOpenPositionsMetrics(getSubAccount(accountId, "real"));
  }
  monitorAllAccountsPositions();
}

/* ================= RESOLVER IDENTITAS AKUN & PAYLOAD RESPONSE ================= */
function resolveRequestAccountId(req, parsedUrl, body = null) {
  const authHeader = String(req.headers["authorization"] || "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    const sess = activeAuthTokens.get(token);
    if (sess?.accountId) return sess.accountId;
  }

  const queryToken = parsedUrl?.searchParams?.get("token");
  if (queryToken && activeAuthTokens.has(queryToken)) {
    return activeAuthTokens.get(queryToken).accountId;
  }

  const explicit =
    body?.accountId ||
    body?.account ||
    parsedUrl?.searchParams?.get("accountId") ||
    parsedUrl?.searchParams?.get("account") ||
    req.headers["x-account-id"];

  const strictExplicit = normalizeAccountIdStrict(explicit);
  if (strictExplicit) return strictExplicit;

  const byEmail = findAccountIdByEmail(body?.email || req.headers["x-user-email"]);
  if (byEmail) return byEmail;

  return "account1";
}

function resolveRequestEnv(accountId, req, parsedUrl, body = null) {
  const store = getStore(accountId);
  const candidate =
    body?.env ||
    body?.accountEnv ||
    parsedUrl?.searchParams?.get("env") ||
    req.headers["x-account-env"] ||
    store.state.activeEnv ||
    "demo";
  return normalizeEnv(candidate);
}

function buildStateResponsePayload(accountId, env, options = {}) {
  const cleanAccountId = normalizeAccountId(accountId);
  const store = getStore(cleanAccountId);
  const profile = ACCOUNT_PROFILES[cleanAccountId] || ACCOUNT_PROFILES.account1;
  const targetEnv = normalizeEnv(env || store.state.activeEnv || "demo");
  const spec = XAU_SPEC;
  const acc = getSubAccount(cleanAccountId, targetEnv);
  refreshOpenPositionsMetrics(acc);

  const sess = getSessionStatusWib(cleanAccountId);
  const guard = checkGuards(cleanAccountId, acc, getSymbolEval().side, getCurrentPrice());
  const newsCheck = checkNewsBlockWib(cleanAccountId);
  const stats = getAllTimeStats(acc);
  const currentPrice = getCurrentPrice();
  const bars = getSymbolBars();
  const rawEval = getSymbolEval();
  const currentSpreadPips = Number(acc.currentSpreadPips ?? spec.defaultSpreadPips);
  const activeSlPips = resolveAdaptiveSlPips(acc.riskConfig, rawEval.atr || 0);
  const effectiveLot = computeAdaptiveLot(acc, activeSlPips, rawEval.score);

  const enrichedEval = {
    ...rawEval,
    recommendedSlPips: activeSlPips,
    sessionSpreadInfo: `${sess.label} (${currentSpreadPips.toFixed(1)}p)`,
    ddGuardStatus: guard.blocked ? `BLOCKED: ${guard.reason}` : `OK (${stats.consecLosses}/${acc.riskConfig.maxConsecLoss} SL | SL ${activeSlPips}p)`,
    lotSizeLabel: `${effectiveLot.toFixed(2)} Lot x${acc.riskConfig.entriesPerSignal || 1}`,
    newsStatus: newsCheck.blocked ? "BLOCKED" : store.state.newsConfig?.enabled ? "GUARD ON" : "NONE",
    shadowStats: getShadowTrackingStats(),
  };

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

  const mt5Connected = isMt5Connected(cleanAccountId, targetEnv, MT5_DISCONNECT_GRACE_MS);
  const isLiveFeedActive =
    mt5Connected || (Boolean(LIVE_PRICE_API_KEY) && Date.now() - marketFeed.lastExternalLiveAt < 15000);

  const pLoss = acc.pendingAfterLoss && acc.pendingAfterLoss.active ? acc.pendingAfterLoss : null;

  const flatState = {
    accountId: cleanAccountId,
    accountLabel: profile.label,
    accountEmail: profile.email,
    broker: "exness",
    timeframe: LOCKED_TF,
    brokerEnv: targetEnv,
    activeEnv: store.state.activeEnv,
    symbol: FOCUSED_SYMBOL,
    activeSymbol: FOCUSED_SYMBOL,
    availableSymbols: [FOCUSED_SYMBOL],
    symbolSpec: spec,
    price: currentPrice,
    bid: acc.bid ?? marketFeed.bid ?? null,
    ask: acc.ask ?? marketFeed.ask ?? null,
    prices: { [FOCUSED_SYMBOL]: currentPrice },
    executionMode: EXECUTION_MODE,
    aiEngine: GEMINI_API_KEY ? `GEMINI_V4_2 (${GEMINI_MODEL})` : "SMART_SCALP_V4_2_ACTIVE",
    mode: acc.isAutoExec ? "AUTO" : "MANUAL",
    paused: Boolean(acc.isPaused),
    isAutoExec: acc.isAutoExec,
    isPaused: acc.isPaused,
    syncBalanceFromBroker: acc.syncBalanceFromBroker !== false,
    initialBalance: modalAwal,
    balance: displayedBalance,
    actualBalance,
    equity: Number(acc.equity ?? displayedBalance),
    netProfitUsd,
    roiPercent,
    stats,
    circuitBreaker: {
      tripped: guard.blocked,
      reason: guard.reason,
    },
    selectedDate: "ALL",
    availableDates,
    archivedCount: Array.isArray(acc.archivedJournal) ? acc.archivedJournal.length : 0,
    totalHistoryCount: getCombinedJournal(acc, true).length,
    currentSpreadPips,
    brokerAccount: acc.brokerAccount,
    riskConfig: acc.riskConfig,
    pendingAfterSlConfig: acc.riskConfig.pendingAfterSl,
    sessionConfig: {
      ...store.state.sessionConfig,
      isSessionOpen: sess.ok,
      currentSpreadPips,
      sessions: {
        asia: store.state.sessionConfig.asia,
        london: store.state.sessionConfig.london,
        newYork: store.state.sessionConfig.newYork,
      },
    },
    newsConfig: {
      ...store.state.newsConfig,
      isNewsBlocked: newsCheck.blocked,
    },
    pendingAfterLoss: pLoss,
    pendingOrders: acc.pendingOrders || [],
    evaluation: enrichedEval,
    aiEvaluation: enrichedEval,
    openPositions: acc.openPositions,
    journal: filteredJournal.slice(0, 200),
    livePrice: currentPrice,
  };

  return {
    ok: true,
    type: "state",
    accountId: cleanAccountId,
    accountLabel: profile.label,
    tf: "5",
    timeframe: LOCKED_TF,
    broker: "exness",
    env: targetEnv,
    symbol: FOCUSED_SYMBOL,
    availableSymbols: [FOCUSED_SYMBOL],
    symbolSpec: spec,
    mt5Connected,
    liveFeedActive: isLiveFeedActive,
    liveFeedSource: mt5Connected ? marketFeed.liveFeedSource : "MT5_DISCONNECTED",
    livePrice: currentPrice,
    bid: acc.bid ?? marketFeed.bid ?? null,
    ask: acc.ask ?? marketFeed.ask ?? null,
    initialBalance: modalAwal,
    balance: displayedBalance,
    actualBalance,
    equity: Number(acc.equity ?? displayedBalance),
    netProfitUsd,
    roiPercent,
    pendingAfterLoss: pLoss,
    pendingOrders: acc.pendingOrders || [],
    marketCondition: {
      bias: enrichedEval.trendAlignment,
      session: sess.label,
      newsStatus: enrichedEval.newsStatus,
    },
    bars,
    state: flatState,
    ts: Date.now(),
  };
}

/* ================= WEBSOCKET BROADCAST TERISOLASI PER AKUN ================= */
let wss = null;

function sendWsPayloadToClient(ws, accountId, env) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    const cleanAccountId = normalizeAccountId(accountId || ws.clientAccountId || "account1");
    const store = getStore(cleanAccountId);
    const clientEnv = normalizeEnv(env || ws.clientEnv || store.state.activeEnv || "demo");
    const payload = buildStateResponsePayload(cleanAccountId, clientEnv, {
      date: "ALL",
      includeArchive: true,
    });
    ws.send(JSON.stringify({ ...payload, type: "snapshot" }));
  } catch (err) {
    writeVpsLog("ERROR", "WS_SEND", "Gagal mengirim payload ke klien WebSocket", { error: err.message });
  }
}

function flushWsBroadcast(accountId, envOverride = null) {
  const cleanAccountId = normalizeAccountId(accountId);
  const store = getStore(cleanAccountId);
  store.lastWsBroadcastAt = Date.now();
  if (store.wsBroadcastTimer) {
    clearTimeout(store.wsBroadcastTimer);
    store.wsBroadcastTimer = null;
  }
  if (!wss || !wss.clients || wss.clients.size === 0) return;

  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN && normalizeAccountId(client.clientAccountId) === cleanAccountId) {
      const targetEnv = envOverride || client.clientEnv || store.state.activeEnv || "demo";
      sendWsPayloadToClient(client, cleanAccountId, targetEnv);
    }
  });
}

function broadcastStateToClients(accountId, envOverride = null, immediate = false) {
  if (!wss || !wss.clients || wss.clients.size === 0) return;
  const cleanAccountId = normalizeAccountId(accountId);
  const store = getStore(cleanAccountId);

  if (immediate) {
    flushWsBroadcast(cleanAccountId, envOverride);
    return;
  }
  const elapsed = Date.now() - store.lastWsBroadcastAt;
  if (elapsed >= WS_BROADCAST_MIN_INTERVAL_MS) {
    flushWsBroadcast(cleanAccountId, envOverride);
    return;
  }
  if (!store.wsBroadcastTimer) {
    store.wsBroadcastTimer = setTimeout(() => {
      flushWsBroadcast(cleanAccountId, envOverride);
    }, Math.max(20, WS_BROADCAST_MIN_INTERVAL_MS - elapsed));
  }
}

/* ================= HTTP SERVER & ROUTING ================= */
function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Broker-Name, X-Account-Id, X-Account-Env, X-User-Email, X-Symbol, X-Bridge-Token",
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
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Broker-Name, X-Account-Id, X-Account-Env, X-User-Email, X-Symbol, X-Bridge-Token",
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
    /* ---- LOGIN ---- */
    if (req.method === "POST" && pathname === "/api/login") {
      const body = await readJsonBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const requestedSlot = body.accountId ? normalizeAccountIdStrict(body.accountId) : "";

      let matchedProfile = null;
      for (const slot of ACCOUNT_SLOTS) {
        const prof = ACCOUNT_PROFILES[slot];
        if (requestedSlot && prof.id !== requestedSlot) continue;
        if (email === prof.email && password === prof.password) {
          matchedProfile = prof;
          break;
        }
      }

      if (matchedProfile) {
        const token = issueSessionToken(matchedProfile.id, matchedProfile.email);
        writeVpsLog("INFO", "AUTH", `Login berhasil [${matchedProfile.label}]: ${email}`);
        return sendJson(res, 200, {
          ok: true,
          token,
          accountId: matchedProfile.id,
          accountLabel: matchedProfile.label,
          user: email,
          symbol: FOCUSED_SYMBOL,
          timeframe: LOCKED_TF,
        });
      }

      writeVpsLog("WARN", "AUTH", `Percobaan login gagal: ${email || "(kosong)"}`);
      return sendJson(res, 401, { ok: false, message: "Email, password, atau pilihan akun tidak sesuai" });
    }

    const body = (req.method === "POST" || req.method === "PATCH") ? await readJsonBody(req) : {};

    /* ---- MT5 BRIDGE ENDPOINTS ---- */
    if (req.method === "POST" && pathname.startsWith("/api/mt5/")) {
      const bridgeCheck = resolveBridgeAccountAndToken(req, body, parsedUrl);
      if (!bridgeCheck.ok) {
        writeVpsLog("WARN", "MT5_BRIDGE", bridgeCheck.reason, { path: pathname });
        return sendJson(res, 400, { ok: false, message: bridgeCheck.reason });
      }

      const mt5AccountId = bridgeCheck.accountId;
      const mt5Store = getStore(mt5AccountId);
      const mt5Env = normalizeEnv(body.env || body.accountEnv || req.headers["x-account-env"] || mt5Store.state.activeEnv || "demo");
      const acc = getSubAccount(mt5AccountId, mt5Env);
      markMt5Seen(mt5AccountId, mt5Env);

      if (pathname === "/api/mt5/open") {
        if (body.openPrice !== undefined && !Number.isNaN(Number(body.openPrice)) && Number(body.openPrice) > 10) {
          marketFeed.price = Number(Number(body.openPrice).toFixed(2));
        }
        const openedPos = recordMt5OpenedPosition(acc, body);
        saveStateToDisk(mt5AccountId, true);
        broadcastStateToClients(mt5AccountId, mt5Env, true);
        return sendJson(res, 200, { ok: true, accountId: mt5AccountId, position: openedPos, ...buildStateResponsePayload(mt5AccountId, mt5Env) });
      }

      if (pathname === "/api/mt5/pending-confirm") {
        const orderId = String(body.orderId || "").trim();
        const ticketNum = Number(body.ticket || 0);
        if (acc.pendingAfterLoss && (!orderId || acc.pendingAfterLoss.id === orderId)) {
          acc.pendingAfterLoss.ticket = ticketNum;
          acc.pendingAfterLoss.targetPrice = Number(body.targetPrice || acc.pendingAfterLoss.targetPrice);
        }
        saveStateToDisk(mt5AccountId, true);
        broadcastStateToClients(mt5AccountId, mt5Env, true);
        return sendJson(res, 200, { ok: true, accountId: mt5AccountId });
      }

      if (pathname === "/api/mt5/heartbeat" || pathname === "/api/mt5/tick") {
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
          const feedLabel = String(body.source || `MT5_${mt5AccountId.toUpperCase()}_LIVE`).trim();
          applyIncomingPrice(Number(body.price), feedLabel, {
            accountId: mt5AccountId,
            env: mt5Env,
            bid: body.bid,
            ask: body.ask,
            usdPerPointPerLot: body.usdPerPointPerLot,
          });
        } else {
          monitorAllAccountsPositions();
          refreshOpenPositionsMetrics(acc);
          saveStateToDisk(mt5AccountId, confirmedClosed || syncedPos);
          broadcastStateToClients(mt5AccountId, mt5Env, confirmedClosed || syncedPos);
        }

        const queuedCommands = Array.isArray(mt5Store.pendingMt5Commands[mt5Env]) ? [...mt5Store.pendingMt5Commands[mt5Env]] : [];
        mt5Store.pendingMt5Commands[mt5Env] = [];

        return sendJson(res, 200, {
          ok: true,
          accountId: mt5AccountId,
          symbol: FOCUSED_SYMBOL,
          timeframe: LOCKED_TF,
          broker: "exness",
          env: mt5Env,
          feedSource: marketFeed.liveFeedSource,
          balance: acc.balance,
          equity: acc.equity,
          livePrice: getCurrentPrice(),
          aiEvaluation: getSymbolEval(),
          commands: queuedCommands,
          needHistory: !marketFeed.barsAreReal,
        });
      }

      if (pathname === "/api/mt5/modify-confirm") {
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
          pos.sl = confirmedSl;
          pos.lastLockedSl = confirmedSl;
          pos.lockedSl = confirmedSl;
          const baseLock = String(body.lockStatus || pos.lockStatus || "PROFIT_LOCKED").replace(/\s*\(WAIT_MT5\)/g, "");
          pos.lockStatus = `${baseLock} CONFIRMED`;
          saveStateToDisk(mt5AccountId, true);
          broadcastStateToClients(mt5AccountId, mt5Env, true);
        }

        return sendJson(res, 200, { ok: true, accountId: mt5AccountId });
      }

      if (pathname === "/api/mt5/close-confirm") {
        const confirmedClosed = processMt5CloseConfirmations(acc, body);
        if (body.balance !== undefined && !Number.isNaN(Number(body.balance))) {
          applyBrokerBalanceSync(acc, Number(body.balance), body.equity);
        }

        saveStateToDisk(mt5AccountId, true);
        broadcastStateToClients(mt5AccountId, mt5Env, true);
        return sendJson(res, 200, { ok: true, accountId: mt5AccountId, confirmedClosed, ...buildStateResponsePayload(mt5AccountId, mt5Env) });
      }

      if (pathname === "/api/mt5/history") {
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
          .slice(-240);

        if (clean.length < 30) {
          return sendJson(res, 400, { ok: false, message: "Candle terlalu sedikit atau tidak valid", received: src.length });
        }

        marketFeed.bars = clean;
        marketFeed.barsAreReal = true;
        const lastClose = clean[clean.length - 1].close;
        marketFeed.aiEvaluation = evaluateSmartM5ScalpSetup(clean, lastClose, acc);
        for (const slotId of ACCOUNT_SLOTS) {
          broadcastStateToClients(slotId, null, true);
        }
        return sendJson(res, 200, { ok: true, accountId: mt5AccountId, count: clean.length });
      }
    }

    const accountId = resolveRequestAccountId(req, parsedUrl, body);
    const store = getStore(accountId);
    const targetEnv = resolveRequestEnv(accountId, req, parsedUrl, body);

    if (req.method === "POST" && pathname === "/api/broker/account") {
      store.state.activeEnv = targetEnv;
      const acc = getSubAccount(accountId, targetEnv);

      if (typeof body.syncBalanceFromBroker === "boolean") {
        acc.syncBalanceFromBroker = body.syncBalanceFromBroker;
        acc.brokerAccount.syncBalanceFromBroker = body.syncBalanceFromBroker;
      }
      if (body.balance !== undefined && parseLooseNumber(body.balance, NaN) >= 0) {
        applyBrokerBalanceSync(acc, body.balance, body.equity);
      }

      saveStateToDisk(accountId, true);
      broadcastStateToClients(accountId, targetEnv, true);
      return sendJson(res, 200, buildStateResponsePayload(accountId, targetEnv));
    }

    if (req.method === "GET" && pathname === "/api/state") {
      const dateParam = parsedUrl.searchParams.get("date") || "ALL";
      const includeArchiveParam = parsedUrl.searchParams.get("includeArchive") !== "0";
      return sendJson(
        res,
        200,
        buildStateResponsePayload(accountId, targetEnv, {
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

    /* ---- ENDPOINT TERPADU KONTROL ENGINE ---- */
    if (req.method === "POST" && pathname === "/api/control") {
      const acc = getSubAccount(accountId, targetEnv);

      if (body.mode === "AUTO" || body.mode === "MANUAL") {
        acc.isAutoExec = body.mode === "AUTO";
      }
      if (typeof body.paused === "boolean") {
        acc.isPaused = body.paused;
      }
      if (body.resetCircuitBreaker) {
        acc.cooldownUntil = 0;
        acc.lastLossAt = 0;
        acc.lastLossSide = null;
        acc.lastLossPrice = null;
        acc.manualGuardResetAt = Date.now();
      }
      if (body.cancelPendingOrders) {
        acc.pendingAfterLoss = null;
        acc.pendingOrders = [];
        queueMt5Command(accountId, targetEnv, {
          action: "CANCEL_PENDING",
          orderId: String(body.orderId || ""),
          ticket: Number(body.ticket || 0),
        });
      }
      if (body.manualAction) {
        const action = String(body.manualAction).toUpperCase();
        const result = await openSignalPositions(accountId, targetEnv, action, null, 1, "MANUAL");
        if (!result.ok) {
          return sendJson(res, 400, { ok: false, message: result.reason || "Order ditolak", ...buildStateResponsePayload(accountId, targetEnv) });
        }
      }
      if (body.closePositionId) {
        const targetId = body.closePositionId;
        const currentPrice = getCurrentPrice();
        if (targetId === "ALL") {
          for (const pos of acc.openPositions) {
            markPositionClosing(acc, pos, "MANUAL_CLOSE_ALL", currentPrice);
          }
          queueMt5Command(accountId, targetEnv, {
            action: "CLOSE_ALL",
            reason: "MANUAL_CLOSE_ALL",
          });
        } else {
          const pos = acc.openPositions.find((p) => p.id === targetId || String(p.ticket || "") === String(targetId));
          if (pos) markPositionClosing(acc, pos, "MANUAL_CLOSE", currentPrice);
        }
      }
      if (body.resetJournal) {
        const cleanBalance = Number(acc.initialBalance || 100);
        acc.balance = cleanBalance;
        acc.equity = cleanBalance;
        acc.openPositions = [];
        acc.pendingOrders = [];
        acc.journal = [];
        acc.archivedJournal = [];
        acc.pendingAfterLoss = null;
        acc.cooldownUntil = 0;
        acc.lastLossAt = 0;
        acc.lastLossSide = null;
        acc.lastLossPrice = null;
      }

      saveStateToDisk(accountId, true);
      broadcastStateToClients(accountId, targetEnv, true);
      return sendJson(res, 200, buildStateResponsePayload(accountId, targetEnv));
    }

    /* ---- ENDPOINT PENGATURAN ---- */
    if (
      req.method === "POST" &&
      (pathname === "/api/settings" ||
        pathname === "/api/settings/risk" ||
        pathname === "/api/settings/session" ||
        pathname === "/api/settings/news")
    ) {
      store.state.activeEnv = targetEnv;
      const acc = getSubAccount(accountId, targetEnv);

      if (body.riskConfig || body.pendingAfterSlConfig || pathname === "/api/settings/risk") {
        acc.riskConfig = sanitizeRiskConfig({
          ...(acc.riskConfig || {}),
          ...(body.riskConfig || {}),
          ...(body.pendingAfterSlConfig ? { pendingAfterSl: body.pendingAfterSlConfig } : {}),
        });
        if (!acc.riskConfig.pendingAfterSlEnabled) {
          acc.pendingAfterLoss = null;
          queueMt5Command(accountId, targetEnv, { action: "CANCEL_PENDING" });
        }
      }
      if (body.sessionConfig) {
        const sIn = body.sessionConfig;
        store.state.sessionConfig = {
          ...store.state.sessionConfig,
          ...sIn,
          asia: sIn.sessions?.asia ?? sIn.asia ?? store.state.sessionConfig.asia,
          london: sIn.sessions?.london ?? sIn.london ?? store.state.sessionConfig.london,
          newYork: sIn.sessions?.newYork ?? sIn.newYork ?? store.state.sessionConfig.newYork,
        };
        if (sIn.currentSpreadPips !== undefined && parseLooseNumber(sIn.currentSpreadPips, NaN) >= 0) {
          const sp = parseLooseNumber(sIn.currentSpreadPips, XAU_SPEC.defaultSpreadPips);
          acc.currentSpreadPips = sp;
          acc.spreadBySymbol = { [FOCUSED_SYMBOL]: sp };
        }
      }
      if (body.newsConfig) {
        store.state.newsConfig = { ...store.state.newsConfig, ...body.newsConfig };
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

      saveStateToDisk(accountId, true);
      broadcastStateToClients(accountId, targetEnv, true);
      writeVpsLog("INFO", "SETTINGS", `[${accountId.toUpperCase()}][${targetEnv.toUpperCase()}] Konfigurasi disimpan (${pathname})`);
      return sendJson(res, 200, buildStateResponsePayload(accountId, targetEnv));
    }

    if (req.method === "POST" && (pathname === "/api/import-backtest" || pathname === "/api/backtest/import")) {
      const acc = getSubAccount(accountId, targetEnv);
      const trades = Array.isArray(body.trades) ? body.trades : [];
      const replaceExisting = Boolean(body.replaceExisting);

      const normalized = trades.map((t, idx) => ({
        id: t.id || `bt_${accountId}_${targetEnv}_${Date.now()}_${idx}`,
        accountId,
        env: targetEnv,
        pair: FOCUSED_SYMBOL,
        timeframe: LOCKED_TF,
        side: String(t.side || "BUY").toUpperCase(),
        lot: Number(t.lot || 0.01),
        entry: Number(t.entry || getCurrentPrice()),
        slPips: Number(t.slPips || 25),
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
      saveStateToDisk(accountId, true);
      broadcastStateToClients(accountId, targetEnv, true);
      return sendJson(res, 200, { ok: true, importedCount: normalized.length, ...buildStateResponsePayload(accountId, targetEnv) });
    }

    /* ---- WEB ADMIN LOGIN (SANDI MASUK DASHBOARD) ---- */
    if (req.method === "POST" && pathname === "/api/web-admin/login") {
      const incoming = String(body.password || "");
      const a = Buffer.from(incoming);
      const b = Buffer.from(WEB_ADMIN_PASSWORD);
      const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
      if (!valid) {
        writeVpsLog("WARN", "WEB_ADMIN", "Sandi dashboard web salah");
        return sendJson(res, 401, { ok: false, message: "Sandi salah." });
      }
      const token = signAuthToken({ scope: "web_admin", iat: Date.now() });
      writeVpsLog("INFO", "WEB_ADMIN", "Login dashboard web berhasil");
      return sendJson(res, 200, { ok: true, token });
    }

    /* ---- STATUS SISTEM (DILINDUNGI SANDI WEB ADMIN) ---- */
    if (req.method === "GET" && pathname === "/api/web-admin/status") {
      if (!isWebAdminAuthorized(req)) {
        return sendJson(res, 401, { ok: false, message: "Sesi web admin tidak valid." });
      }
      const mem = process.memoryUsage();
      const users = loadAppUsers();
      return sendJson(res, 200, {
        ok: true,
        uptimeSec: Math.floor(process.uptime()),
        rssMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
        heapUsedMb: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
        wsClients: wss && wss.clients ? wss.clients.size : 0,
        feedSource: marketFeed.liveFeedSource,
        livePrice: getCurrentPrice(),
        barsCount: Array.isArray(marketFeed.bars) ? marketFeed.bars.length : 0,
        barsAreReal: marketFeed.barsAreReal,
        totalAppUsers: users.length,
        traderCount: users.filter((u) => u.role === "trader").length,
        viewerCount: users.filter((u) => u.role !== "trader").length,
        mt5: {
          account1: {
            demo: isMt5Connected("account1", "demo"),
            real: isMt5Connected("account1", "real"),
          },
          account2: {
            demo: isMt5Connected("account2", "demo"),
            real: isMt5Connected("account2", "real"),
          },
        },
        serverTimeWib: getTimestampWibFull(),
      });
    }

    /* ---- LOGIN & VERIFIKASI AKUN APLIKASI FLUTTER ---- */
    if (req.method === "POST" && pathname === "/api/auth/login") {
      const users = loadAppUsers();
      const uname = String(body.username || "").trim().toLowerCase();
      const user = users.find((u) => u.username.toLowerCase() === uname);
      if (!user || !verifyAppPassword(body.password, user.passwordHash)) {
        return sendJson(res, 401, { ok: false, message: "Username atau password salah." });
      }
      const token = signAuthToken({ scope: "app_user", id: user.id, username: user.username, role: user.role });
      return sendJson(res, 200, {
        ok: true,
        token,
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          canTrade: user.role === "trader",
          vpsUrl: user.vpsUrl,
        },
      });
    }

    if (req.method === "GET" && pathname === "/api/auth/me") {
      const decoded = verifyAuthToken(getBearerToken(req));
      if (!decoded || decoded.scope !== "app_user") {
        return sendJson(res, 401, { ok: false, message: "Token tidak valid." });
      }
      const user = loadAppUsers().find((u) => u.id === decoded.id);
      if (!user) return sendJson(res, 401, { ok: false, message: "Akun tidak ditemukan." });
      return sendJson(res, 200, {
        ok: true,
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          canTrade: user.role === "trader",
          vpsUrl: user.vpsUrl,
        },
      });
    }

    /* ---- CRUD MANAJEMEN AKUN FLUTTER (DILINDUNGI SANDI WEB ADMIN) ---- */
    if (pathname === "/api/admin/users" || pathname.startsWith("/api/admin/users/")) {
      if (!isWebAdminAuthorized(req)) {
        return sendJson(res, 401, { ok: false, message: "Akses ditolak. Silakan masukkan sandi admin terlebih dahulu." });
      }

      if (req.method === "GET" && pathname === "/api/admin/users") {
        const users = loadAppUsers().map(({ passwordHash, ...safe }) => safe);
        return sendJson(res, 200, { ok: true, users });
      }

      if (req.method === "POST" && pathname === "/api/admin/users") {
        const cleanUser = String(body.username || "").trim();
        const cleanVps = String(body.vpsUrl || "").trim().replace(/\/+$/, "");
        const cleanRole = body.role === "trader" ? "trader" : "viewer";
        if (!cleanUser || !body.password || !cleanVps) {
          return sendJson(res, 400, { ok: false, message: "Username, password, dan link VPS wajib diisi." });
        }
        const users = loadAppUsers();
        if (users.some((u) => u.username.toLowerCase() === cleanUser.toLowerCase())) {
          return sendJson(res, 409, { ok: false, message: "Username sudah terdaftar." });
        }
        const newUser = {
          id: `u_${Date.now()}`,
          username: cleanUser,
          passwordHash: hashAppPassword(body.password),
          role: cleanRole,
          vpsUrl: cleanVps,
          createdAt: new Date().toISOString(),
        };
        users.push(newUser);
        saveAppUsers(users);
        writeVpsLog("INFO", "APP_USERS", `Akun Flutter ditambah: ${cleanUser} (${cleanRole})`);
        const { passwordHash, ...safe } = newUser;
        return sendJson(res, 200, { ok: true, user: safe });
      }

      if (req.method === "PATCH" && pathname.startsWith("/api/admin/users/")) {
        const id = decodeURIComponent(pathname.split("/").pop() || "");
        const users = loadAppUsers();
        const idx = users.findIndex((u) => u.id === id);
        if (idx === -1) return sendJson(res, 404, { ok: false, message: "Akun tidak ditemukan." });
        if (body.role) users[idx].role = body.role === "trader" ? "trader" : "viewer";
        if (body.vpsUrl) users[idx].vpsUrl = String(body.vpsUrl).trim().replace(/\/+$/, "");
        if (body.password) users[idx].passwordHash = hashAppPassword(body.password);
        saveAppUsers(users);
        const { passwordHash, ...safe } = users[idx];
        return sendJson(res, 200, { ok: true, user: safe });
      }

      if (req.method === "DELETE" && pathname.startsWith("/api/admin/users/")) {
        const id = decodeURIComponent(pathname.split("/").pop() || "");
        const users = loadAppUsers();
        const next = users.filter((u) => u.id !== id);
        if (next.length === users.length) return sendJson(res, 404, { ok: false, message: "Akun tidak ditemukan." });
        saveAppUsers(next);
        writeVpsLog("INFO", "APP_USERS", `Akun Flutter dihapus: ${id}`);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (req.method === "GET" && pathname === "/api/analytics/accuracy") {
      return sendJson(res, 200, { ok: true, ...getShadowTrackingStats() });
    }

    return sendJson(res, 404, { ok: false, message: "Endpoint tidak ditemukan" });
  } catch (err) {
    writeVpsLog("ERROR", "HTTP_SERVER", err.message || "Internal Server Error", { path: pathname });
    return sendJson(res, 500, { ok: false, message: err.message || "Internal Server Error" });
  }
});

/* ================= WEBSOCKET SERVER PER AKUN ================= */
wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws, req) => {
  const reqUrl = new URL(req.url || "/ws", `http://${req.headers.host || "localhost"}`);
  const tokenParam = reqUrl.searchParams.get("token");
  const resolvedAccId =
    (tokenParam && activeAuthTokens.get(tokenParam)?.accountId) ||
    normalizeAccountId(reqUrl.searchParams.get("accountId") || reqUrl.searchParams.get("account") || "account1");

  const store = getStore(resolvedAccId);
  ws.clientAccountId = resolvedAccId;
  ws.clientEnv = normalizeEnv(reqUrl.searchParams.get("env") || store.state.activeEnv || "demo");

  sendWsPayloadToClient(ws, ws.clientAccountId, ws.clientEnv);

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg?.type === "ping") {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        }
      } else if (msg?.type === "subscribe") {
        if (msg.token && activeAuthTokens.has(msg.token)) {
          ws.clientAccountId = activeAuthTokens.get(msg.token).accountId;
        } else if (msg.accountId || msg.account) {
          ws.clientAccountId = normalizeAccountId(msg.accountId || msg.account);
        }
        if (msg.env) ws.clientEnv = normalizeEnv(msg.env);
        sendWsPayloadToClient(ws, ws.clientAccountId, ws.clientEnv);
      }
    } catch {}
  });
});

for (const slotId of ACCOUNT_SLOTS) {
  loadAccountStateFromDisk(slotId);
}

writeVpsLog("INFO", "BOOT", `Server GOLDPILOT Smart Scalp V4.2 Active (Exact Web SL/TP) berjalan di port ${PORT}`, {
  accounts: {
    account1: ACCOUNT_PROFILES.account1.email,
    account2: ACCOUNT_PROFILES.account2.email,
  },
  symbol: FOCUSED_SYMBOL,
  timeframe: LOCKED_TF,
  dataDir: DATA_DIR,
});

if (LIVE_PRICE_API_KEY) {
  connectRealtimePriceWebSocket();
  fetchRealtimeRestBackup();
  setInterval(fetchRealtimeRestBackup, LIVE_POLL_INTERVAL_MS);
}
setInterval(advanceMarketTick, 800);

process.on("SIGTERM", () => {
  isShuttingDown = true;
  for (const slotId of ACCOUNT_SLOTS) {
    saveStateToDisk(slotId, true);
    const s = getStore(slotId);
    if (s.wsBroadcastTimer) clearTimeout(s.wsBroadcastTimer);
  }
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  if (priceWs) {
    try { priceWs.close(); } catch {}
  }
  if (wss) {
    try { wss.close(); } catch {}
  }
});

server.listen(PORT, "0.0.0.0", () => {
  writeVpsLog("INFO", "HTTP_LISTEN", `Mendengarkan koneksi di 0.0.0.0:${PORT} (2 Akun Terisolasi)`);
});
