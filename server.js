import http from "http";
import fs from "fs";
import path from "path";
import { URL, fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const TERMINAL_EMAIL = String(process.env.TERMINAL_EMAIL || "jessicantik@gmail.com").trim().toLowerCase();
const TERMINAL_PASSWORD = String(process.env.TERMINAL_PASSWORD || "jessicantik");
const MIN_AI_SCORE = Number(process.env.MIN_AI_SCORE || 40);
const STATE_FILE_PATH = process.env.STATE_FILE_PATH || path.join(__dirname, "data", "terminal-state.json");

function getTodayIsoWib() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Jakarta" });
}

function getNowTimeWib() {
  return new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false }).slice(0, 5);
}

function createInitialBars(basePrice = 3630.0, count = 80) {
  const nowSec = Math.floor(Date.now() / 1000);
  const bars = [];
  let price = basePrice;

  for (let i = count - 1; i >= 0; i--) {
    const time = nowSec - i * 60;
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

const DEFAULT_STATE = {
  isAutoExec: true,
  isPaused: false,
  initialBalance: 10000,
  balance: 10000,
  currentSpreadPips: 1.8,
  livePrice: 3630.4,
  riskConfig: {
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
  },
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
    score: 75,
    decision: "VALID",
    setupType: "M1 SCALP MOMENTUM",
    side: "BUY",
    price: 3630.4,
    trend: "M1 Bullish",
    sweep: "Momentum Sync",
    reasons: [
      "+ Evaluasi arah scalping 1 menit (EMA 9/21 + momentum bar)",
      "+ Menolak BUY saat harga turun beruntun",
      "+ Proteksi Daily Drawdown & Spread Guard aktif",
    ],
  },
  bars: createInitialBars(3630.4, 80),
  openPositions: [],
  journal: [],
  lastAutoSignalAt: 0,
};

let state = JSON.parse(JSON.stringify(DEFAULT_STATE));
let lastMt5HeartbeatAt = 0;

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
    console.error("Gagal menyimpan state ke disk:", err.message);
  }
}

function loadStateFromDisk() {
  try {
    if (fs.existsSync(STATE_FILE_PATH)) {
      const raw = fs.readFileSync(STATE_FILE_PATH, "utf8");
      const parsed = JSON.parse(raw);
      state = {
        ...JSON.parse(JSON.stringify(DEFAULT_STATE)),
        ...parsed,
        riskConfig: {
          ...DEFAULT_STATE.riskConfig,
          ...(parsed.riskConfig || {}),
        },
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
      };
      if (!Array.isArray(state.bars) || state.bars.length === 0) {
        state.bars = createInitialBars(Number(state.livePrice || 3630.4), 80);
      }
      if (!Array.isArray(state.openPositions)) state.openPositions = [];
      if (!Array.isArray(state.journal)) state.journal = [];
      console.log(`State dimuat dari ${STATE_FILE_PATH} (Journal: ${state.journal.length}, Open: ${state.openPositions.length})`);
    } else {
      saveStateToDisk();
    }
  } catch (err) {
    console.error("Gagal memuat state dari disk, memakai default:", err.message);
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

// Evaluasi arah scalping 1 menit berdasarkan momentum harga, EMA 9 & EMA 21, serta pergerakan 3 bar terakhir
function evaluateM1ScalpSetup(bars, currentPrice) {
  const safeBars = Array.isArray(bars) ? bars : [];
  const closes = safeBars.map((b) => Number(b.close));
  if (closes.length > 0) {
    closes[closes.length - 1] = Number(currentPrice);
  }

  const lastBar = safeBars[safeBars.length - 1] || { open: currentPrice, close: currentPrice };
  const prevBar = safeBars[safeBars.length - 2] || lastBar;
  const thirdBar = safeBars[safeBars.length - 3] || prevBar;

  const ema9 = calcEma(closes.slice(-25), 9);
  const ema21 = calcEma(closes.slice(-40), 21);

  const delta3Bars = Number(currentPrice) - Number(thirdBar.open);
  const currentBarMove = Number(currentPrice) - Number(lastBar.open);
  const prevBarMove = Number(prevBar.close) - Number(prevBar.open);

  let bullPoints = 0;
  let bearPoints = 0;
  const reasons = [];

  // 1. Arah pergerakan 3 candle M1 terakhir (bobot utama agar tidak melawan penurunan)
  if (delta3Bars <= -0.25) {
    bearPoints += 35;
    reasons.push(`+ Harga turun ${Math.abs(delta3Bars).toFixed(2)} pts dalam 3 bar M1 (tekanan SELL)`);
  } else if (delta3Bars >= 0.25) {
    bullPoints += 35;
    reasons.push(`+ Harga naik +${delta3Bars.toFixed(2)} pts dalam 3 bar M1 (tekanan BUY)`);
  } else {
    reasons.push("- Pergerakan 3 bar M1 relatif datar / sideways");
  }

  // 2. Candle M1 berjalan & candle sebelumnya
  if (currentBarMove < -0.05 && prevBarMove <= 0) {
    bearPoints += 25;
    reasons.push("+ Candle M1 merah beruntun, momentum turun aktif");
  } else if (currentBarMove > 0.05 && prevBarMove >= 0) {
    bullPoints += 25;
    reasons.push("+ Candle M1 hijau beruntun, momentum naik aktif");
  } else if (currentBarMove < -0.05) {
    bearPoints += 15;
    reasons.push("+ Candle M1 saat ini sedang bergerak turun");
  } else if (currentBarMove > 0.05) {
    bullPoints += 15;
    reasons.push("+ Candle M1 saat ini sedang bergerak naik");
  }

  // 3. Posisi harga terhadap EMA 9 & EMA 21 cepat
  if (currentPrice < ema9 && ema9 <= ema21) {
    bearPoints += 25;
    reasons.push(`+ Harga (${Number(currentPrice).toFixed(2)}) di bawah EMA9 (${ema9.toFixed(2)}) & EMA21`);
  } else if (currentPrice > ema9 && ema9 >= ema21) {
    bullPoints += 25;
    reasons.push(`+ Harga (${Number(currentPrice).toFixed(2)}) di atas EMA9 (${ema9.toFixed(2)}) & EMA21`);
  } else if (currentPrice < ema9) {
    bearPoints += 15;
    reasons.push(`+ Harga di bawah EMA9 (${ema9.toFixed(2)}), pullback lemah`);
  } else {
    bullPoints += 15;
    reasons.push(`+ Harga di atas EMA9 (${ema9.toFixed(2)}), bounce jangka pendek`);
  }

  // 4. Penalti jika harga turun tajam tapi mencoba BUY (atau naik tajam tapi mencoba SELL)
  if (delta3Bars < -0.4 && currentBarMove < 0) {
    bearPoints += 10;
    bullPoints = Math.max(0, bullPoints - 25);
    reasons.push("- Filter anti-countertrend menahan BUY saat harga turun tajam");
  } else if (delta3Bars > 0.4 && currentBarMove > 0) {
    bullPoints += 10;
    bearPoints = Math.max(0, bearPoints - 25);
    reasons.push("- Filter anti-countertrend menahan SELL saat harga naik tajam");
  }

  const isBearish = bearPoints > bullPoints;
  const side = isBearish ? "SELL" : "BUY";
  const rawScore = Math.max(bullPoints, bearPoints);
  const score = Math.min(95, Math.max(35, rawScore + 10));
  const decision = score >= MIN_AI_SCORE ? "VALID" : "SKIP";

  return {
    timeframe: "M1",
    score,
    decision,
    setupType: "M1 SCALP MOMENTUM",
    side,
    price: Number(currentPrice),
    trend: isBearish ? "M1 Bearish" : "M1 Bullish",
    sweep: Math.abs(delta3Bars) >= 0.25 ? "Momentum Valid" : "Low Impulse",
    reasons: reasons.slice(0, 4),
  };
}

function calcFloatingMetrics(pos, currentPrice) {
  const entry = Number(pos.entry);
  const lot = Number(pos.lot || 0.01);
  const diffPoints = pos.side === "BUY" ? currentPrice - entry : entry - currentPrice;
  const pips = diffPoints * 10;
  const floatingUsd = diffPoints * 100 * lot;
  const slPips = Math.max(0.5, Number(pos.slPips || state.riskConfig.slPipsDefault || 10));
  const slUsd = Math.max(0.01, slPips * 0.1 * 100 * lot);
  const floatingR = floatingUsd / slUsd;
  return { pips, floatingUsd, floatingR, slUsd };
}

function getDailyStats() {
  const today = getTodayIsoWib();
  const todayClosed = state.journal.filter((j) => j.date === today && j.side !== "SKIP" && Number(j.r || 0) !== 0);
  const dailyR = todayClosed.reduce((acc, t) => acc + Number(t.r || 0), 0);
  const dailyUsd = todayClosed.reduce((acc, t) => acc + Number(t.profitUsd || 0), 0);
  const base = Number(state.initialBalance || state.balance || 10000);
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

function checkGuards() {
  const rCfg = state.riskConfig;
  const sCfg = state.sessionConfig;
  const { dailyR, dailyPct, consecLosses } = getDailyStats();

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
    if (state.openPositions.length >= Number(rCfg.maxOpenTrades || 10)) {
      return { blocked: true, reason: `Max Posisi Aktif (${state.openPositions.length}/${rCfg.maxOpenTrades})` };
    }
  }

  if (sCfg.spreadGuardEnabled && Number(state.currentSpreadPips) > Number(sCfg.maxSpreadPips || 3.5)) {
    return { blocked: true, reason: `Spread Tinggi (${state.currentSpreadPips}p > ${sCfg.maxSpreadPips}p)` };
  }

  const sess = getSessionStatusWib();
  if (!sess.ok) {
    return { blocked: true, reason: `Sesi Tutup (${sess.label})` };
  }

  return { blocked: false, reason: "" };
}

function computeLot(slPips) {
  const cfg = state.riskConfig;
  if (cfg.lotMode === "fixed_lot") {
    return Number(Math.max(0.01, Number(cfg.fixedLot || 0.01)).toFixed(2));
  }
  const riskMoney = Number(state.balance || 10000) * (Number(cfg.riskPercent || 1.0) / 100);
  const slUsdPerLot = Math.max(0.1, Number(slPips || 10) * 0.1 * 100);
  let lot = riskMoney / slUsdPerLot;
  lot = Math.min(lot, Number(cfg.maxLot || 0.5));
  return Number(Math.max(0.01, lot).toFixed(2));
}

function closeSinglePositionToJournal(pos, closePrice, pips, realizedUsd, reasonLabel) {
  const lot = Number(pos.lot || 0.01);
  const slPips = Math.max(0.5, Number(pos.slPips || state.riskConfig.slPipsDefault || 10));
  const slUsd = Math.max(0.01, slPips * 0.1 * 100 * lot);
  const roundedUsd = Number(realizedUsd.toFixed(2));
  const realizedR = Number((roundedUsd / slUsd).toFixed(2));

  state.balance = Number((Number(state.balance) + roundedUsd).toFixed(2));

  state.journal.unshift({
    id: pos.id,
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
}

function monitorPositionsIndividually(currentPrice) {
  const cfg = state.riskConfig || {};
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

  for (const pos of state.openPositions) {
    const { pips, floatingUsd, floatingR } = calcFloatingMetrics(pos, currentPrice);
    const entry = Number(pos.entry);
    const slPips = Math.max(0.5, Number(pos.slPips || slPipsDefault));
    const slPoints = slPips / 10;
    const hardSlPrice = pos.side === "BUY" ? entry - slPoints : entry + slPoints;
    const tpPrice = Number(pos.tp || (pos.side === "BUY" ? entry + (Number(pos.tpPips || 15) / 10) : entry - (Number(pos.tpPips || 15) / 10)));

    if (maxLossUsdPerPos > 0 && floatingUsd <= -Math.abs(maxLossUsdPerPos)) {
      const cappedLoss = -Math.min(Math.abs(floatingUsd), Math.abs(maxLossUsdPerPos));
      const cappedPips = -(Math.abs(cappedLoss) / (100 * Number(pos.lot || 0.01))) * 10;
      closeSinglePositionToJournal(pos, currentPrice, Number(cappedPips.toFixed(1)), cappedLoss, "MAX_LOSS_PER_POS");
      changed = true;
      continue;
    }

    const hitSl = pos.side === "BUY" ? currentPrice <= hardSlPrice : currentPrice >= hardSlPrice;
    if (hitSl) {
      const lossUsd = -Math.abs(slPips * 0.1 * 100 * Number(pos.lot || 0.01));
      closeSinglePositionToJournal(pos, hardSlPrice, -slPips, lossUsd, "STOP_LOSS");
      changed = true;
      continue;
    }

    const hitSinglePosTp =
      quickCloseEnabled &&
      targetUsdPerSinglePos > 0 &&
      floatingUsd >= targetUsdPerSinglePos &&
      pips >= minQuickPips;

    if (hitSinglePosTp) {
      closeSinglePositionToJournal(pos, currentPrice, Number(pips.toFixed(1)), Number(floatingUsd.toFixed(2)), "TP_PER_POS");
      changed = true;
      continue;
    }

    const hitFullTp = pos.side === "BUY" ? currentPrice >= tpPrice : currentPrice <= tpPrice;
    if (hitFullTp) {
      closeSinglePositionToJournal(pos, tpPrice, Number(pips.toFixed(1)), Number(floatingUsd.toFixed(2)), "TP_TARGET");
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

  if (changed || stillOpen.length !== state.openPositions.length) {
    state.openPositions = stillOpen;
    saveStateToDisk();
  }
}

function openSignalPositions(side, tfLabel = "M1", scoreOverride = null, customEntries = null) {
  if (side === "SKIP") {
    state.journal.unshift({
      id: `skip_${Date.now()}`,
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

  const guard = checkGuards();
  if (guard.blocked) {
    return { ok: false, blocked: true, reason: guard.reason };
  }

  const cfg = state.riskConfig;
  const maxOpen = Number(cfg.maxOpenTrades || 10);
  const availableSlots = Math.max(0, maxOpen - state.openPositions.length);
  if (availableSlots <= 0) {
    return { ok: false, blocked: true, reason: `Max Posisi Aktif (${maxOpen})` };
  }

  const entriesCount = Math.min(
    availableSlots,
    Math.max(1, Number(customEntries ?? cfg.entriesPerSignal ?? 2))
  );
  const slPips = Math.max(0.5, Number(cfg.slPipsDefault ?? 10.0));
  const tpPips = Number((slPips * Number(cfg.rrTarget || 1.5)).toFixed(1));
  const lot = computeLot(slPips);
  const entryPrice = Number(state.livePrice || 3630.4);
  const score = Number(scoreOverride ?? state.aiEvaluation.score ?? 75);

  const slDelta = slPips / 10;
  const tpDelta = tpPips / 10;
  const slPrice = side === "BUY" ? entryPrice - slDelta : entryPrice + slDelta;
  const tpPrice = side === "BUY" ? entryPrice + tpDelta : entryPrice - tpDelta;

  const created = [];
  for (let i = 1; i <= entriesCount; i++) {
    const pos = {
      id: `pos_${Date.now()}_${i}_${Math.floor(Math.random() * 1000)}`,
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
    state.openPositions.push(pos);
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
  return { ok: true, opened: created.length, positions: created };
}

function advanceMarketTick() {
  if (state.isPaused) return;

  const mt5Recent = Date.now() - lastMt5HeartbeatAt < 12000;
  if (!mt5Recent) {
    const prevPrice = Number(state.livePrice || 3630.4);
    const wave = Math.sin(Date.now() / 4500) * 0.22 + (Math.random() - 0.48) * 0.35;
    const nextPrice = Number(Math.max(1500, prevPrice + wave).toFixed(2));
    state.livePrice = nextPrice;

    const nowSec = Math.floor(Date.now() / 1000);
    const currentMinuteSec = Math.floor(nowSec / 60) * 60;
    const lastBar = state.bars[state.bars.length - 1];

    if (!lastBar || lastBar.time < currentMinuteSec) {
      state.bars.push({
        time: currentMinuteSec,
        open: prevPrice,
        high: Number(Math.max(prevPrice, nextPrice).toFixed(2)),
        low: Number(Math.min(prevPrice, nextPrice).toFixed(2)),
        close: nextPrice,
      });
      if (state.bars.length > 200) state.bars.shift();
    } else {
      lastBar.close = nextPrice;
      lastBar.high = Number(Math.max(lastBar.high, nextPrice).toFixed(2));
      lastBar.low = Number(Math.min(lastBar.low, nextPrice).toFixed(2));
    }

    const evalM1 = evaluateM1ScalpSetup(state.bars, nextPrice);
    state.aiEvaluation = evalM1;

    if (
      state.isAutoExec &&
      state.openPositions.length === 0 &&
      Date.now() - Number(state.lastAutoSignalAt || 0) >= 30000
    ) {
      const guard = checkGuards();
      if (!guard.blocked && evalM1.score >= MIN_AI_SCORE) {
        state.lastAutoSignalAt = Date.now();
        openSignalPositions(evalM1.side, "M1", evalM1.score);
      }
    }
  }

  monitorPositionsIndividually(Number(state.livePrice));
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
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
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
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
        return sendJson(res, 200, { ok: true, user: email });
      }
      return sendJson(res, 401, { ok: false, message: "Email atau password salah" });
    }

    if (req.method === "GET" && pathname === "/api/state") {
      const tf = parsedUrl.searchParams.get("tf") || "1";
      const sess = getSessionStatusWib();
      const mt5Connected = Date.now() - lastMt5HeartbeatAt < 12000;
      return sendJson(res, 200, {
        ok: true,
        tf,
        mt5Connected,
        livePrice: state.livePrice,
        marketCondition: {
          bias: state.aiEvaluation?.side === "SELL" ? "M1 Bearish / Sell" : "M1 Bullish / Buy",
          session: sess.label,
          newsStatus: state.newsConfig?.enabled ? "GUARD ON" : "NONE",
        },
        bars: state.bars,
        state,
      });
    }

    if (req.method === "POST" && pathname === "/api/settings") {
      const body = await readJsonBody(req);
      if (body.riskConfig) {
        state.riskConfig = { ...state.riskConfig, ...body.riskConfig };
      }
      if (body.sessionConfig) {
        state.sessionConfig = { ...state.sessionConfig, ...body.sessionConfig };
      }
      if (body.newsConfig) {
        state.newsConfig = { ...state.newsConfig, ...body.newsConfig };
      }
      if (body.initialBalance !== undefined && !Number.isNaN(Number(body.initialBalance))) {
        state.initialBalance = Number(body.initialBalance);
      }
      if (body.currentSpreadPips !== undefined && !Number.isNaN(Number(body.currentSpreadPips))) {
        state.currentSpreadPips = Number(body.currentSpreadPips);
      }
      saveStateToDisk();
      return sendJson(res, 200, { ok: true, state });
    }

    if (req.method === "POST" && pathname === "/api/mode") {
      const body = await readJsonBody(req);
      if (typeof body.isAutoExec === "boolean") state.isAutoExec = body.isAutoExec;
      if (typeof body.isPaused === "boolean") state.isPaused = body.isPaused;
      saveStateToDisk();
      return sendJson(res, 200, { ok: true, state });
    }

    if (req.method === "POST" && pathname === "/api/trade/manual") {
      const body = await readJsonBody(req);
      const action = String(body.action || "BUY").toUpperCase();
      const tfLabel = String(body.timeframe || "M1").toUpperCase();
      const result = openSignalPositions(action, tfLabel);
      if (!result.ok) {
        return sendJson(res, 400, { ok: false, message: result.reason || "Order ditolak", state });
      }
      return sendJson(res, 200, { ok: true, opened: result.opened, state });
    }

    if (req.method === "POST" && pathname === "/api/trade/close") {
      const body = await readJsonBody(req);
      const targetId = body.id;
      const currentPrice = Number(state.livePrice || 3630.4);

      if (targetId === "ALL") {
        for (const pos of state.openPositions) {
          const { pips, floatingUsd } = calcFloatingMetrics(pos, currentPrice);
          closeSinglePositionToJournal(pos, currentPrice, pips, floatingUsd, "MANUAL_CLOSE_ALL");
        }
        state.openPositions = [];
      } else {
        const idx = state.openPositions.findIndex((p) => p.id === targetId);
        if (idx === -1) {
          return sendJson(res, 404, { ok: false, message: "Posisi tidak ditemukan", state });
        }
        const [pos] = state.openPositions.splice(idx, 1);
        const { pips, floatingUsd } = calcFloatingMetrics(pos, currentPrice);
        closeSinglePositionToJournal(pos, currentPrice, pips, floatingUsd, "MANUAL_CLOSE");
      }

      saveStateToDisk();
      return sendJson(res, 200, { ok: true, state });
    }

    if (req.method === "POST" && pathname === "/api/journal/reset") {
      const initBal = Number(state.initialBalance || DEFAULT_STATE.initialBalance);
      state.journal = [];
      state.openPositions = [];
      state.balance = initBal;
      saveStateToDisk();
      return sendJson(res, 200, { ok: true, message: "Jurnal dan posisi berhasil direset", state });
    }

    if (req.method === "POST" && pathname === "/api/import-backtest") {
      const body = await readJsonBody(req);
      const trades = Array.isArray(body.trades) ? body.trades : [];
      const replaceExisting = Boolean(body.replaceExisting);

      const normalized = trades.map((t, idx) => ({
        id: t.id || `bt_${Date.now()}_${idx}`,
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

      state.journal = replaceExisting ? normalized : [...normalized, ...state.journal];
      saveStateToDisk();
      return sendJson(res, 200, { ok: true, importedCount: normalized.length, state });
    }

    if (req.method === "POST" && (pathname === "/api/mt5/heartbeat" || pathname === "/api/mt5/tick")) {
      const body = await readJsonBody(req);
      lastMt5HeartbeatAt = Date.now();
      if (body.price !== undefined && !Number.isNaN(Number(body.price))) {
        state.livePrice = Number(body.price);
        state.aiEvaluation = evaluateM1ScalpSetup(state.bars, state.livePrice);
        monitorPositionsIndividually(state.livePrice);
      }
      if (body.spreadPips !== undefined && !Number.isNaN(Number(body.spreadPips))) {
        state.currentSpreadPips = Number(body.spreadPips);
      }
      return sendJson(res, 200, { ok: true, livePrice: state.livePrice, aiEvaluation: state.aiEvaluation });
    }

    return sendJson(res, 404, { ok: false, message: "Endpoint tidak ditemukan" });
  } catch (err) {
    return sendJson(res, 500, { ok: false, message: err.message || "Internal Server Error" });
  }
});

loadStateFromDisk();
setInterval(advanceMarketTick, 1500);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`AI Trading Terminal server berjalan di port ${PORT}`);
});
