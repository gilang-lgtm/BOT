import fs from "node:fs";
import http from "node:http";
import { runEngine } from "./engine.js";
import { runScalp } from "./scalp.js";
import { runHybrid } from "./hybrid.js";
import { fetchClosedBars, labelOf } from "./data.js";
import { makeExecutor } from "./executor.js";

const {
  PAIRS = "twelvedata:XAU/USD",
  STRATEGIES = "hybrid,scalp",
  SMC_TF = "15",
  SCALP_TF = "5",
  EXECUTION = "paper",
  AUTO_EXECUTE = "true",      // AI langsung mengeksekusi jika skor >= MIN_AI_SCORE
  MIN_AI_SCORE = "50",
  SIGNAL_TTL_MIN = "10",
  GEMINI_API_KEY,
  GEMINI_MODEL = "gemini-3.1-flash-lite-preview",
  AI_FILTER = "true",
  MAX_PER_DAY = "200",
  JOURNAL_FILE = "./journal.csv",
  STATE_FILE = "./state.json",
  PORT = "3000",
  ALLOWED_ORIGIN = "*",       // Isi domain website jika sudah live, misal: "https://domainanda.com"
} = process.env;

if (AI_FILTER === "true" && !GEMINI_API_KEY) {
  console.error("AI_FILTER=true membutuhkan GEMINI_API_KEY dari Google AI Studio");
  process.exit(1);
}

let executor;
try {
  executor = makeExecutor(EXECUTION);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

const STRATS = {
  smc:    { label: "SMC",              tf: Number(SMC_TF),   run: runEngine, hasZones: true },
  scalp:  { label: "FOREX SCALPING",   tf: Number(SCALP_TF), run: runScalp,  hasZones: false },
  hybrid: { label: "HYBRID LIQUIDITY", tf: Number(SCALP_TF), run: runHybrid, hasZones: false },
};
const tfName = (m) => (m === 60 ? "H1" : `M${m}`);
const ttlMs = Number(SIGNAL_TTL_MIN) * 60_000;
const jobs = [];

for (const spec of PAIRS.split(",").map((s) => s.trim()).filter(Boolean)) {
  for (const key of STRATEGIES.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!STRATS[key]) {
      console.error(`Strategi tidak dikenal: "${key}" (pakai hybrid / scalp / smc)`);
      process.exit(1);
    }
    jobs.push({ spec, key, pair: labelOf(spec), ...STRATS[key] });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- State Global Bot & Web Dashboard ----------
let dayKey = "";
let dayCount = 0;
let isPaused = false;
let isAutoExec = AUTO_EXECUTE === "true";
let minScore = Number(MIN_AI_SCORE);

let latestBars = [];
let latestIndicators = { price: "-", ema20: "-", ema50: "-", atr14: "-" };
let latestAiEval = null;
let pendingSignal = null;
const sseClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function aiBudgetOk() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayKey) {
    dayKey = today;
    dayCount = 0;
  }
  return dayCount < Number(MAX_PER_DAY);
}

function calcIndicatorsForAI(bars) {
  if (!bars || bars.length < 50) {
    return { price: "-", ema20: "-", ema50: "-", atr14: "-" };
  }
  const closes = bars.map((b) => b.c);
  const ema = (arr, p) => {
    const k = 2 / (p + 1);
    let cur = arr.slice(0, p).reduce((a, b) => a + b, 0) / p;
    for (let i = p; i < arr.length; i++) cur = arr[i] * k + cur * (1 - k);
    return cur;
  };
  let atrSum = 0;
  for (let i = bars.length - 14; i < bars.length; i++) {
    const tr = Math.max(
      bars[i].h - bars[i].l,
      Math.abs(bars[i].h - bars[i - 1].c),
      Math.abs(bars[i].l - bars[i - 1].c)
    );
    atrSum += tr;
  }
  return {
    price: bars[bars.length - 1].c.toFixed(2),
    ema20: ema(closes, 20).toFixed(2),
    ema50: ema(closes, 50).toFixed(2),
    atr14: (atrSum / 14).toFixed(2),
  };
}

// ---------- Gemini AI Evaluator ----------
async function analyzeWithGemini(job, signal, recentBars) {
  dayCount++;
  const wibTime = new Date().toLocaleTimeString("id-ID", { timeZone: "Asia/Jakarta" });
  const ind = calcIndicatorsForAI(recentBars);

  const candlesSummary = recentBars
    .slice(-30)
    .map((b) => `${new Date(b.t).toISOString().slice(11, 16)} O:${b.o} H:${b.h} L:${b.l} C:${b.c}`)
    .join("\n");

  const prompt = `
Kamu adalah Validator Setup Price Action & Likuiditas Institusional untuk ${job.pair}.
Fokus analisismu adalah Model Hybrid EMA20 + Likuiditas ICT/SMC.
Kamu bertindak sebagai evaluator yang objektif, disiplin, dan berbasis bukti nyata (evidence).
WAJIB: Tulis seluruh isi reasons_for, reasons_against, warnings, dan summary dalam Bahasa Indonesia yang jelas, padat, dan natural untuk trader.

KONTEKS PASAR:
Waktu saat ini: ${wibTime} WIB
Pair: ${job.pair}
Timeframe: ${tfName(job.tf)}
Strategi: ${job.label}
Arah kandidat: ${signal.side}
Entry awal: ${signal.entry}
SL awal: ${signal.sl}
TP1 awal: ${signal.tp1}
Alasan teknikal awal: ${signal.reason}

INDIKATOR TEKNIKAL (Terhitung):
EMA 20: ${ind.ema20}
EMA 50: ${ind.ema50}
ATR (14): ${ind.atr14}

DATA HARGA:
30 candle terakhir (UTC):
${candlesSummary}

KERANGKA EVALUASI:
1. TREN & KONTEKS PASAR: Evaluasi arah tren berdasarkan EMA20 (${ind.ema20}), EMA50 (${ind.ema50}), dan 30 candle terakhir.
2. ANALISA LIKUIDITAS: Cari Equal Highs/Lows, Swing High/Low, BSL/SSL, dan konfirmasi Liquidity Sweep / Reclaim.
3. DISPLACEMENT & STRUKTUR PASAR: Evaluasi dorongan candle terhadap ATR14 (${ind.atr14}) serta konfirmasi MSS / CHoCH / BOS.
4. LOKASI ENTRY & RISIKO: Periksa apakah entry segar, SL logis, dan tidak melawan momentum besar.
5. PENILAIAN SKOR (0-100):
  - Trend alignment (0-20), Liquidity quality (0-20), Structure confirmation (0-20), Displacement (0-15), Entry location (0-15), Volatility & session (0-10).
6. ATURAN KEPUTUSAN:
  - APPROVE: Skor >= 75, arah didukung bukti kuat.
  - CAUTION: Skor 50-74, setup layak dengan catatan risiko terukur.
  - REJECT: Skor < 50, ada kontradiksi fatal atau setup lemah.
  - WAIT_CONFIRMATION: Sinyal awal terlihat tapi struktur belum lengkap.
  - INSUFFICIENT_DATA: Data tidak cukup.

NILAI PARAMETER STANDAR:
- trend_alignment: "Strong" | "Valid" | "Weak" | "Unknown"
- pullback_quality: "Optimal" | "Good" | "Shallow" | "Late" | "Invalid" | "Unknown"
- volatility: "Low" | "Normal" | "High" | "Unknown"
- news_risk: "Low" | "Moderate" | "High" | "Unknown"

Balas HANYA dengan JSON valid sesuai schema tanpa Markdown.`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  const payloadBody = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          decision: {
            type: "STRING",
            enum: ["APPROVE", "CAUTION", "REJECT", "WAIT_CONFIRMATION", "INSUFFICIENT_DATA"],
          },
          score: { type: "INTEGER" },
          setup_type: { type: "STRING", enum: ["REVERSAL", "CONTINUATION", "UNKNOWN"] },
          trend_alignment: { type: "STRING", enum: ["Strong", "Valid", "Weak", "Unknown"] },
          pullback_quality: {
            type: "STRING",
            enum: ["Optimal", "Good", "Shallow", "Late", "Invalid", "Unknown"],
          },
          volatility: { type: "STRING", enum: ["Low", "Normal", "High", "Unknown"] },
          news_risk: { type: "STRING", enum: ["Low", "Moderate", "High", "Unknown"] },
          liquidity_sweep: {
            type: "STRING",
            enum: ["Confirmed", "Possible", "Not_detected", "Unknown"],
          },
          displacement: { type: "STRING", enum: ["Bullish", "Bearish", "Weak", "None", "Unknown"] },
          structure_confirmation: {
            type: "STRING",
            enum: ["Bullish_MSS", "Bearish_MSS", "BOS", "None", "Unknown"],
          },
          poi_quality: { type: "STRING", enum: ["Strong", "Valid", "Weak", "None", "Unknown"] },
          entry_status: { type: "STRING", enum: ["Valid", "Early", "Late", "Invalid", "Unknown"] },
          rr_valid: { type: "BOOLEAN" },
          reasons_for: { type: "ARRAY", items: { type: "STRING" } },
          reasons_against: { type: "ARRAY", items: { type: "STRING" } },
          warnings: { type: "ARRAY", items: { type: "STRING" } },
          summary: { type: "STRING" },
        },
        required: [
          "decision", "score", "setup_type", "trend_alignment", "pullback_quality",
          "volatility", "news_risk", "liquidity_sweep", "displacement",
          "structure_confirmation", "poi_quality", "entry_status", "rr_valid",
          "reasons_for", "reasons_against", "warnings", "summary",
        ],
      },
    },
  };

  let res;
  for (let attempt = 1; attempt <= 2; attempt++) {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payloadBody),
    });
    if (res.status !== 503) break;
    await sleep(3000);
  }

  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) throw new Error("Respon Gemini kosong");
  return JSON.parse(rawText);
}

// ---------- Jurnal CSV ----------
const COLS = [
  "id", "waktu", "ts", "strategi", "pair", "tf", "side",
  "entry", "sl", "tp1", "tp2", "rr1", "rr2", "status", "hasil_r", "aksi", "catatan",
];
const esc = (v) => String(v ?? "").replace(/[,\r\n]+/g, " ").trim();

// Konversi selisih harga ke pips (XAU/USD: 1 pip = 0.10 | Forex mayor: 1 pip = 0.0001)
function calcPips(pair, priceA, priceB) {
  const diff = Math.abs(Number(priceA) - Number(priceB));
  if (Number.isNaN(diff)) return 0;
  const p = String(pair).toUpperCase();
  const mult = p.includes("XAU") || p.includes("GOLD") ? 10 : p.includes("JPY") ? 100 : 10000;
  return Math.round(diff * mult * 10) / 10;
}

function readJournal() {
  if (!fs.existsSync(JOURNAL_FILE)) return [];
  const lines = fs.readFileSync(JOURNAL_FILE, "utf8").split("\n").filter(Boolean);
  if (lines[0] !== COLS.join(",")) {
    fs.renameSync(JOURNAL_FILE, JOURNAL_FILE.replace(/\.csv$/, "") + `.lama-${Date.now()}.csv`);
    return [];
  }
  return lines.slice(1).map((l) => {
    const c = l.split(",");
    const row = Object.fromEntries(COLS.map((k, i) => [k, c[i] ?? ""]));
    row.sl_pips = calcPips(row.pair, row.entry, row.sl);
    row.tp_pips = calcPips(row.pair, row.entry, row.tp1);
    const scoreMatch = String(row.catatan || "").match(/(\d+)\/100/);
    row.score = scoreMatch ? scoreMatch[1] : "-";
    return row;
  });
}

function writeJournal(rows) {
  const out = [COLS.join(","), ...rows.map((r) => COLS.map((k) => esc(r[k])).join(","))].join("\n") + "\n";
  fs.writeFileSync(JOURNAL_FILE, out);
}

function updateRow(id, fn) {
  const rows = readJournal();
  const row = rows.find((r) => r.id === id);
  if (!row) return null;
  fn(row);
  writeJournal(rows);
  return row;
}

function summarize(rows) {
  const closed = rows.filter((r) => r.status === "SL" || r.status === "TP1" || r.status === "EXPIRED");
  const wins = closed.filter((r) => Number(r.hasil_r || 0) > 0).length;
  return {
    closed: closed.length,
    wins,
    losses: closed.length - wins,
    open: rows.filter((r) => r.status === "OPEN").length,
    winRate: closed.length ? (wins / closed.length) * 100 : 0,
    totalR: closed.reduce((s, r) => s + Number(r.hasil_r || 0), 0),
  };
}

function getDashboardSnapshot() {
  const rows = readJournal();
  const aiRows = rows.filter((r) => r.aksi === "DIAMBIL");
  const s = summarize(aiRows);

  return {
    config: {
      pair: jobs[0]?.pair || "XAU/USD",
      strategies: jobs.map((j) => j.label),
      isPaused,
      isAutoExec,
      minScore,
      dayCount,
      maxPerDay: Number(MAX_PER_DAY),
      marketClosed: marketClosed(),
    },
    indicators: latestIndicators,
    bars: latestBars.slice(-90),
    aiEval: latestAiEval,
    pendingSignal,
    stats: {
      totalExecuted: aiRows.length,
      closed: s.closed,
      wins: s.wins,
      losses: s.losses,
      open: s.open,
      winRate: Math.round(s.winRate),
      totalR: Number(s.totalR.toFixed(2)),
    },
    openPositions: aiRows.filter((r) => r.status === "OPEN").reverse(),
    history: rows.slice(-40).reverse(),
  };
}

// ---------- Penanganan Sinyal Baru & Broadcast ke Website ----------
async function handleSignal(job, e, bars, isTest = false) {
  if (isPaused && !isTest) {
    console.log(`[PAUSED] Sinyal ${e.id} dilewati karena bot sedang di-pause.`);
    return;
  }
  if (readJournal().some((r) => r.id === e.id)) return;
  const tf = tfName(job.tf);
  const stale = !isTest && Date.now() - (e.time + job.tf * 60_000) > ttlMs;
  if (stale) return;

  const side = e.side;
  const entry = e.entry;
  const sl = e.sl;
  const tp = e.tp1;
  let reason = e.reason;
  let aiDecisionTag = "";
  let aiScore = 70;
  let aiApproved = true;

  if (AI_FILTER === "true" && aiBudgetOk()) {
    try {
      const ai = await analyzeWithGemini(job, e, bars);
      reason = ai.summary || reason;
      aiScore = ai.score;
      aiDecisionTag = `[${ai.decision} ${ai.score}/100] `;
      aiApproved = ai.score >= minScore && ai.decision !== "REJECT";

      latestAiEval = {
        ...ai,
        pair: job.pair,
        tf,
        side,
        entry,
        sl,
        tp,
        time: new Date().toISOString(),
      };
    } catch (err) {
      console.error("Gemini gagal, fallback ke sinyal teknikal murni:", err.message);
    }
  }

  let aksiStatus = "MENUNGGU";
  if (isAutoExec) {
    pendingSignal = null;
    if (aiApproved) {
      try {
        await executor.open({ pair: job.pair, entry, sl, tp1: tp }, side);
        aksiStatus = "DIAMBIL";
      } catch (err) {
        aksiStatus = "GAGAL";
        console.error("Gagal eksekusi order:", err.message);
      }
    } else {
      aksiStatus = "SKIP";
    }
  } else {
    pendingSignal = {
      id: e.id,
      pair: job.pair,
      tf,
      side,
      entry,
      sl,
      tp,
      reason,
      score: aiScore,
    };
  }

  const rows = readJournal();
  rows.push({
    id: e.id,
    waktu: new Date(e.time + job.tf * 60_000).toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" }),
    ts: e.time + job.tf * 60_000,
    strategi: job.label,
    pair: job.pair,
    tf,
    side,
    entry: Number(entry).toFixed(Math.abs(entry) < 20 ? 5 : 2),
    sl: Number(sl).toFixed(Math.abs(sl) < 20 ? 5 : 2),
    tp1: Number(tp).toFixed(Math.abs(tp) < 20 ? 5 : 2),
    tp2: Number(tp).toFixed(Math.abs(tp) < 20 ? 5 : 2),
    rr1: String(e.rr1),
    rr2: String(e.rr1),
    status: "OPEN",
    hasil_r: "",
    aksi: aksiStatus,
    catatan: `${aiDecisionTag}${reason}`,
  });
  writeJournal(rows);
  broadcast("update", getDashboardSnapshot());
  console.log(`Sinyal diproses (${aksiStatus}):`, e.id);
}

// ---------- Hasil Sinyal & Trailing Stop ----------
async function handleResult(e) {
  const row = updateRow(e.id, (r) => {
    if (r.status !== "OPEN") return;
    r.status = e.outcome;
    r.hasil_r = String(e.r ?? 0);
  });
  if (!row) return;

  broadcast("update", getDashboardSnapshot());
  console.log(`Hasil sinyal (${e.outcome}):`, e.id, `(${e.r ?? 0}R)`);
}

// ---------- Jadwal & Pemantauan Candle ----------
async function sweepExpired() {
  const now = Date.now();
  const expired = readJournal().filter((r) => r.aksi === "MENUNGGU" && now - Number(r.ts) > ttlMs);
  for (const r of expired) {
    updateRow(r.id, (x) => { x.aksi = "TIDAK DIJAWAB"; });
  }
  if (expired.length) {
    pendingSignal = null;
    broadcast("update", getDashboardSnapshot());
  }
}

const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { return {}; } };
const saveState = (s) => fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));

function marketClosed(d = new Date()) {
  const day = d.getUTCDay();
  const h = d.getUTCHours();
  return day === 6 || (day === 0 && h < 21) || (day === 5 && h >= 22);
}

async function processJob(job, attempt = 1) {
  const tfMs = job.tf * 60_000;
  const bars = await fetchClosedBars(job.spec, job.tf, process.env);

  latestBars = bars;
  latestIndicators = calcIndicatorsForAI(bars);

  const lastBar = bars[bars.length - 1].t;
  const stateKey = `${job.spec}|${job.key}`;
  const state = loadState();

  const expected = Math.floor(Date.now() / tfMs) * tfMs - tfMs;
  if (lastBar < expected && attempt === 1 && !marketClosed()) {
    await sleep(25_000);
    return processJob(job, 2);
  }

  if (state[stateKey] == null) {
    state[stateKey] = lastBar;
    saveState(state);
    broadcast("update", getDashboardSnapshot());
    console.log(`[${job.pair} ${job.label}] baseline di ${new Date(lastBar).toISOString()}`);
    return;
  }

  const prefix = `${job.pair}-${job.key}-${job.tf}`;
  const events = job
    .run(bars)
    .map((e) => ({ ...e, id: e.id.replace("{PAIR}", prefix) }))
    .filter((e) => e.time > state[stateKey])
    .sort((a, b) => a.time - b.time);

  for (const e of events) {
    if (e.type === "signal") await handleSignal(job, e, bars);
    else await handleResult(e);
  }

  state[stateKey] = lastBar;
  saveState(state);
  broadcast("update", getDashboardSnapshot());
  const wib = new Date().toLocaleTimeString("id-ID", { timeZone: "Asia/Jakarta" });
  console.log(`[${wib} WIB] Cek ${job.pair} ${job.label} | Candle: ${new Date(lastBar).toISOString()} | Event baru: ${events.length}`);
}

let queue = Promise.resolve();
function cycle(tf) {
  queue = queue.then(async () => {
    await sweepExpired().catch(() => {});
    if (marketClosed()) return;
    for (const job of jobs.filter((j) => j.tf === tf)) {
      try { await processJob(job); } catch (e) { console.error(`[${job.pair} ${job.label}] gagal: ${e.message}`); }
      await sleep(8000);
    }
  });
  return queue;
}

function scheduleNext(tf) {
  const tfMs = tf * 60_000;
  const now = Date.now();
  const next = Math.floor(now / tfMs) * tfMs + tfMs + 10_000;
  setTimeout(async () => { await cycle(tf); scheduleNext(tf); }, next - now);
}

async function initInitialChartData() {
  try {
    const job = jobs[0];
    if (job) {
      const bars = await fetchClosedBars(job.spec, job.tf, process.env);
      latestBars = bars;
      latestIndicators = calcIndicatorsForAI(bars);
    }
  } catch (e) {
    console.error("Gagal memuat candle awal:", e.message);
  }
}

// ---------- HTTP & API Server untuk Website Frontend ----------
function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try { resolve(JSON.parse(body || "{}")); } catch { resolve({}); }
    });
  });
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

http.createServer(async (req, res) => {
  setCors(res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);

  // 1. Stream Real-Time SSE untuk Website
  if (url.pathname === "/api/stream") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`event: update\ndata: ${JSON.stringify(getDashboardSnapshot())}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  // 2. Endpoint JSON State
  if (url.pathname === "/api/state" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(getDashboardSnapshot()));
    return;
  }

  // 3. Kontrol Auto-Execute & Pause dari Website
  if (url.pathname === "/api/control" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (typeof body.isAutoExec === "boolean") isAutoExec = body.isAutoExec;
    if (typeof body.isPaused === "boolean") isPaused = body.isPaused;
    if (body.minScore) minScore = Number(body.minScore);
    broadcast("update", getDashboardSnapshot());
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // 4. Eksekusi Order Manual dari Website
  if (url.pathname === "/api/order" && req.method === "POST") {
    const { id, action } = await readJsonBody(req);
    const row = readJournal().find((r) => r.id === id);
    if (row && row.aksi === "MENUNGGU") {
      if (action === "SKIP") {
        updateRow(id, (r) => { r.aksi = "SKIP"; });
      } else if (action === "BUY" || action === "SELL") {
        await executor.open(row, action);
        updateRow(id, (r) => { r.aksi = "DIAMBIL"; r.side = action; });
      }
      pendingSignal = null;
      broadcast("update", getDashboardSnapshot());
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // 5. Tombol Tes Sinyal AI dari Website
  if (url.pathname === "/api/simulate" && req.method === "POST") {
    const job = jobs[0];
    if (!latestBars.length) await initInitialChartData();
    const last = latestBars[latestBars.length - 1] || { t: Date.now(), c: 3650.0 };
    const side = Math.random() > 0.45 ? "BUY" : "SELL";
    const entry = last.c;
    const sl = side === "BUY" ? Number((entry - 3.0).toFixed(2)) : Number((entry + 3.0).toFixed(2));
    const tp1 = side === "BUY" ? Number((entry + 4.5).toFixed(2)) : Number((entry - 4.5).toFixed(2));

    await handleSignal(job, {
      id: `SIM-${Date.now()}`,
      time: last.t,
      side,
      entry,
      sl,
      tp1,
      rr1: 1.5,
      reason: `Simulasi ${side} Liquidity Sweep + Displacement MSS di ${side === "BUY" ? "atas" : "bawah"} EMA20`,
    }, latestBars, true);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // 6. Reset Jurnal dari Website
  if (url.pathname === "/api/reset" && req.method === "POST") {
    if (fs.existsSync(JOURNAL_FILE)) {
      fs.renameSync(JOURNAL_FILE, JOURNAL_FILE.replace(/\.csv$/, "") + `-arsip-${Date.now()}.csv`);
    }
    writeJournal([]);
    latestAiEval = null;
    pendingSignal = null;
    broadcast("update", getDashboardSnapshot());
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // 7. Unduh File CSV Jurnal
  if (url.pathname === "/api/journal.csv") {
    const csv = fs.existsSync(JOURNAL_FILE) ? fs.readFileSync(JOURNAL_FILE, "utf8") : COLS.join(",") + "\n";
    res.writeHead(200, {
      "Content-Type": "text/csv",
      "Content-Disposition": 'attachment; filename="journal-ai-trading.csv"',
    });
    res.end(csv);
    return;
  }

  // Default Healthcheck
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    status: "Web Trading Engine Aktif",
    autoExecute: isAutoExec,
    webClients: sseClients.size,
  }));
}).listen(Number(PORT), "0.0.0.0", () => console.log(`Web API Server berjalan di port ${PORT}`));

await initInitialChartData();

const tfs = [...new Set(jobs.map((j) => j.tf))];
console.log(`Gemini Auto-Trading Engine aktif (Web-Only). Strategi: ${jobs.map((j) => j.label).join(", ")}`);

setInterval(() => sweepExpired().catch(() => {}), 60_000);
for (const tf of tfs) { await cycle(tf); scheduleNext(tf); }
