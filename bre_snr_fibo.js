// bre_snr_fibo.js
// Strategi mandiri: BRE SNR + FIBO (diadaptasi dari EA v2.15 untuk XAU/USD)

export const STRATEGY_META = {
  id: "bre_snr_fibo",
  name: "BRE SNR + FIBO",
  symbol: "XAU/USD",
  defaultLot: 0.01,
  defaultSlPips: 8.0,
  defaultTpPips: 8.0,
};

const DEFAULT_CFG = {
  fiboLookback: 20,
  h1Lookback: 24,
  h4Lookback: 24,
  snrTolerance: 1.0,
  slBuffer: 0.2,
  slDollar: 3.0,
  tpDollar: 6.0,
  lot: 0.01,
  waitForCandleClose: true,
  useAdxFilter: true,
  adxPeriod: 14,
  minAdx: 15.0,
  notifyWatch: true,
  notifyConfirmed: true,
  notifyTouch: false,
  pushPrefix: "BRE SNR:",
};

function isValidBar(b) {
  return (
    b &&
    Number.isFinite(Number(b.open)) &&
    Number.isFinite(Number(b.high)) &&
    Number.isFinite(Number(b.low)) &&
    Number.isFinite(Number(b.close)) &&
    Number(b.high) >= Number(b.low)
  );
}

function highestHigh(bars, lookback, endExclusiveIdx) {
  if (!Array.isArray(bars) || bars.length === 0 || endExclusiveIdx <= 0) return 0;
  const start = Math.max(0, endExclusiveIdx - Math.max(2, lookback));
  let maxVal = -Infinity;
  for (let i = start; i < endExclusiveIdx; i++) {
    const h = Number(bars[i].high);
    if (h > maxVal) maxVal = h;
  }
  return Number.isFinite(maxVal) ? maxVal : 0;
}

function lowestLow(bars, lookback, endExclusiveIdx) {
  if (!Array.isArray(bars) || bars.length === 0 || endExclusiveIdx <= 0) return 0;
  const start = Math.max(0, endExclusiveIdx - Math.max(2, lookback));
  let minVal = Infinity;
  for (let i = start; i < endExclusiveIdx; i++) {
    const l = Number(bars[i].low);
    if (l < minVal) minVal = l;
  }
  return Number.isFinite(minVal) ? minVal : 0;
}

function calcAdx(bars, period = 14) {
  const safe = (Array.isArray(bars) ? bars : []).filter(isValidBar);
  const p = Math.max(2, Number(period || 14));
  if (safe.length < p * 2 + 1) return { adx: 0, isSideways: true };

  const trList = [];
  const plusDmList = [];
  const minusDmList = [];

  for (let i = 1; i < safe.length; i++) {
    const cur = safe[i];
    const prev = safe[i - 1];
    const h = Number(cur.high);
    const l = Number(cur.low);
    const prevH = Number(prev.high);
    const prevL = Number(prev.low);
    const prevC = Number(prev.close);

    const tr = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
    const upMove = h - prevH;
    const downMove = prevL - l;

    trList.push(tr);
    plusDmList.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDmList.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }

  let smoothTr = trList.slice(0, p).reduce((a, b) => a + b, 0);
  let smoothPlusDm = plusDmList.slice(0, p).reduce((a, b) => a + b, 0);
  let smoothMinusDm = minusDmList.slice(0, p).reduce((a, b) => a + b, 0);

  const dxList = [];
  for (let i = p; i < trList.length; i++) {
    if (i > p) {
      smoothTr = smoothTr - smoothTr / p + trList[i];
      smoothPlusDm = smoothPlusDm - smoothPlusDm / p + plusDmList[i];
      smoothMinusDm = smoothMinusDm - smoothMinusDm / p + minusDmList[i];
    }
    const plusDi = smoothTr > 0 ? (100 * smoothPlusDm) / smoothTr : 0;
    const minusDi = smoothTr > 0 ? (100 * smoothMinusDm) / smoothTr : 0;
    const diSum = plusDi + minusDi;
    dxList.push(diSum > 0 ? (100 * Math.abs(plusDi - minusDi)) / diSum : 0);
  }

  if (dxList.length < p) return { adx: 0, isSideways: true };

  let adx = dxList.slice(0, p).reduce((a, b) => a + b, 0) / p;
  for (let i = p; i < dxList.length; i++) {
    adx = (adx * (p - 1) + dxList[i]) / p;
  }

  return { adx: Number(adx.toFixed(2)), isSideways: adx < p };
}

function calcLevels(bars, cfg) {
  const safe = (Array.isArray(bars) ? bars : []).filter(isValidBar);
  if (safe.length < 4) {
    return {
      ok: false,
      fib382: 0,
      fib50: 0,
      fib618: 0,
      fib786: 0,
      resH1: 0,
      supH1: 0,
      resH4: 0,
      supH4: 0,
    };
  }

  const endIdx = safe.length - 1;
  const highest = highestHigh(safe, cfg.fiboLookback, endIdx);
  const lowest = lowestLow(safe, cfg.fiboLookback, endIdx);
  const range = highest - lowest;

  const fib382 = range > 0 ? Number((highest - range * 0.382).toFixed(2)) : 0;
  const fib50 = range > 0 ? Number((highest - range * 0.5).toFixed(2)) : 0;
  const fib618 = range > 0 ? Number((highest - range * 0.618).toFixed(2)) : 0;
  const fib786 = range > 0 ? Number((highest - range * 0.786).toFixed(2)) : 0;

  return {
    ok: range > 0,
    highest,
    lowest,
    fib382,
    fib50,
    fib618,
    fib786,
    resH1: Number(highestHigh(safe, cfg.h1Lookback, endIdx).toFixed(2)),
    supH1: Number(lowestLow(safe, cfg.h1Lookback, endIdx).toFixed(2)),
    resH4: Number(highestHigh(safe, cfg.h4Lookback, endIdx).toFixed(2)),
    supH4: Number(lowestLow(safe, cfg.h4Lookback, endIdx).toFixed(2)),
  };
}

function nearLevel(price, level, tol) {
  return Number(level) > 0 && Math.abs(Number(price) - Number(level)) <= Number(tol);
}

function isBullishEngulfing(cur, prev) {
  return (
    Number(cur.close) > Number(cur.open) &&
    Number(prev.close) < Number(prev.open) &&
    Number(cur.close) > Number(prev.open) &&
    Number(cur.open) < Number(prev.close)
  );
}

function isBearishEngulfing(cur, prev) {
  return (
    Number(cur.close) < Number(cur.open) &&
    Number(prev.close) > Number(prev.open) &&
    Number(cur.close) < Number(prev.open) &&
    Number(cur.open) > Number(prev.close)
  );
}

export function evaluate(ctx = {}) {
  const cfg = { ...DEFAULT_CFG, ...(ctx.config || {}) };
  const safe = (Array.isArray(ctx.bars) ? ctx.bars : []).filter(isValidBar);
  const price = Number(ctx.price ?? ctx.currentPrice ?? safe[safe.length - 1]?.close ?? 0);

  if (safe.length < 4 || !Number.isFinite(price) || price <= 0) {
    return {
      strategy: STRATEGY_META.id,
      status: "NO DATA",
      side: "SKIP",
      shouldOpen: false,
      score: 0,
      price,
      reasons: ["Data candle belum cukup"],
    };
  }

  const levels = calcLevels(safe, cfg);
  const adxInfo = calcAdx(safe, cfg.adxPeriod);
  const isSideways = cfg.useAdxFilter ? adxInfo.adx < Number(cfg.minAdx) : false;

  const sigIdx = cfg.waitForCandleClose ? safe.length - 2 : safe.length - 1;
  const prevIdx = Math.max(0, sigIdx - 1);
  const confirmBar = safe[safe.length - 2];
  const sigBar = safe[sigIdx];
  const prevBar = safe[prevIdx];

  const signalHigh = Number(sigBar.high);
  const signalLow = Number(sigBar.low);
  const range = signalHigh - signalLow;

  if (range <= 0) {
    return {
      strategy: STRATEGY_META.id,
      status: "NO ENTRY",
      side: "SKIP",
      shouldOpen: false,
      score: 25,
      price,
      levels,
      adx: adxInfo.adx,
      reasons: ["Range candle tidak valid"],
    };
  }

  const tol = Number(cfg.snrTolerance);
  const touchSup =
    nearLevel(sigBar.low, levels.supH1, tol) ||
    nearLevel(sigBar.low, levels.supH4, tol) ||
    nearLevel(sigBar.low, levels.fib618, tol) ||
    nearLevel(sigBar.low, levels.fib786, tol) ||
    nearLevel(sigBar.close, levels.supH1, tol) ||
    nearLevel(sigBar.close, levels.supH4, tol) ||
    nearLevel(sigBar.close, levels.fib618, tol) ||
    nearLevel(sigBar.close, levels.fib786, tol);

  const touchRes =
    nearLevel(sigBar.high, levels.resH1, tol) ||
    nearLevel(sigBar.high, levels.resH4, tol) ||
    nearLevel(sigBar.high, levels.fib382, tol) ||
    nearLevel(sigBar.high, levels.fib50, tol) ||
    nearLevel(sigBar.close, levels.resH1, tol) ||
    nearLevel(sigBar.close, levels.resH4, tol) ||
    nearLevel(sigBar.close, levels.fib382, tol) ||
    nearLevel(sigBar.close, levels.fib50, tol);

  const bullEng = isBullishEngulfing(sigBar, prevBar);
  const bearEng = isBearishEngulfing(sigBar, prevBar);

  const bodyLow = Math.min(Number(sigBar.open), Number(sigBar.close));
  const bodyHigh = Math.max(Number(sigBar.open), Number(sigBar.close));
  const pinBull = bodyLow - Number(sigBar.low) > range * 0.6;
  const pinBear = Number(sigBar.high) - bodyHigh > range * 0.6;

  const buyWatch = touchSup && (bullEng || pinBull);
  const sellWatch = touchRes && (bearEng || pinBear);

  const ask = Number.isFinite(Number(ctx.ask)) ? Number(ctx.ask) : price;
  const bid = Number.isFinite(Number(ctx.bid)) ? Number(ctx.bid) : price;

  let buyConfirmed = false;
  let sellConfirmed = false;

  if (!isSideways) {
    if (cfg.waitForCandleClose) {
      buyConfirmed = buyWatch && Number(confirmBar.close) > signalHigh;
      sellConfirmed = sellWatch && Number(confirmBar.close) < signalLow;
    } else {
      buyConfirmed = buyWatch && ask > signalHigh;
      sellConfirmed = sellWatch && bid < signalLow;
    }
  }

  let status = "NO ENTRY";
  let side = "SKIP";
  let shouldOpen = false;
  let score = 40;

  if (isSideways) {
    status = "SIDEWAYS - NO ENTRY";
    score = 30;
  } else if (buyConfirmed) {
    status = "BUY CONFIRMED";
    side = "BUY";
    shouldOpen = true;
    score = 86;
  } else if (sellConfirmed) {
    status = "SELL CONFIRMED";
    side = "SELL";
    shouldOpen = true;
    score = 86;
  } else if (buyWatch) {
    status = "BUY WATCH";
    side = "BUY";
    score = 68;
  } else if (sellWatch) {
    status = "SELL WATCH";
    side = "SELL";
    score = 68;
  } else if (touchSup || touchRes) {
    status = "SNR TOUCH";
    side = touchSup ? "BUY" : "SELL";
    score = 54;
  }

  const slPips = Number((Number(cfg.slDollar) / (Number(cfg.lot) * 10)).toFixed(1));
  const tpPips = Number((Number(cfg.tpDollar) / (Number(cfg.lot) * 10)).toFixed(1));

  return {
    strategy: STRATEGY_META.id,
    status,
    side,
    shouldOpen,
    score,
    price,
    slPips,
    tpPips,
    adx: adxInfo.adx,
    isSideways,
    levels,
    reasons: [
      isSideways ? `- Sideways (ADX ${adxInfo.adx} < ${cfg.minAdx})` : `+ ADX ${adxInfo.adx} valid`,
      touchSup ? `+ Support/Fib low touch (tol ${tol})` : "",
      touchRes ? `+ Resistance/Fib high touch (tol ${tol})` : "",
      bullEng || pinBull ? `+ Bullish ${bullEng ? "Engulfing" : "Pin Bar"}` : "",
      bearEng || pinBear ? `+ Bearish ${bearEng ? "Engulfing" : "Pin Bar"}` : "",
    ].filter(Boolean),
  };
}

export default {
  ...STRATEGY_META,
  evaluate,
  analyze: evaluate,
};
