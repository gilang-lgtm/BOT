//+------------------------------------------------------------------+
//|                                           ExnessVpsBridgeEA.mq5  |
//| Fokus XAU/USD & M5 | Scalp $0.50-$1.00 + Lock/Trail + Filters    |
//+------------------------------------------------------------------+
#property copyright "AI Trading Terminal"
#property version   "2.80"
#property strict

#include <Trade\Trade.mqh>
CTrade trade;

//--- Input Konfigurasi Koneksi & Eksekusi
input string InpServerUrl      = "https://github-e1wji6.helipod.app/api/mt5/tick"; // URL VPS Node.js
input string InpBridgeToken    = "281107";                                    // Samakan dengan MT5_BRIDGE_TOKEN di .env (opsional)
input string InpAccountEnv     = "demo";                                // "demo" atau "real"
input int    InpTickIntervalMs = 700;                                   // Interval kirim tick (ms) - stabil mengurangi HTTP 1003
input int    InpMagicNumber    = 202605;                                // Magic Number khusus M5 XAU
input int    InpSlippagePoints = 30;                                    // Toleransi slippage (points)

//--- Input SL & TP Langsung di MT5 (Target Scalp $0.50 - $1.00 @ 0.01 lot)
input double InpDefaultSlPips  = 8.0;                                   // Jarak SL default (pips; 1 pip = 0.10 pada XAU)
input double InpRiskRewardRatio= 1.0;                                   // Rasio TP terhadap SL (8p * 1.0 = 8p / $0.80; 1.25 = 10p / $1.00)
input bool   InpUseServerSlTp  = false;                                 // false = pakai SL/TP input EA agar konsisten dengan scalp

//--- Input Profit Lock & Trailing Stop di MT5 (Rapat untuk Scalp)
input bool   InpProfitLockEnabled = true;                               // Aktifkan Profit Lock di MT5
input double InpLockTriggerPips   = 3.5;                                // Profit tercapai (pips) untuk mengunci SL
input double InpLockSecurePips    = 1.5;                                // Kunci SL minimal di atas/bawah entry (pips)

input bool   InpTrailingStopEnabled = true;                             // Aktifkan Trailing Stop di MT5
input double InpTrailingStartPips   = 5.0;                              // Mulai trailing setelah profit (pips)
input double InpTrailingStepPips    = 2.5;                              // Jarak SL mengikuti harga saat trailing (pips)
input double InpTrailingMinMovePips = 0.5;                              // Minimum kenaikan SL (pips) sebelum modify order

//--- Input Filter Spread & Candle M5 Anti-Whipsaw
input bool   InpEnableScalpFilters = true;                               // Aktifkan filter spread & candle M5 di EA
input double InpMaxSpreadPips      = 2.5;                                // Maksimal spread diizinkan (pips)
input double InpMinCandleBodyPips  = 2.5;                                // Minimal body candle M5 tertutup (pips)
input double InpMinBodyRatio       = 0.45;                               // Minimal rasio body / range candle M5 (0.1 - 1.0)

//--- Input Detail Indikator Visual M5
input bool   InpShowEmaVisual  = true;                                  // Tampilkan indikator EMA di chart M5
input int    InpEmaFastPeriod  = 9;                                     // Periode EMA Cepat
input int    InpEmaMidPeriod   = 21;                                    // Periode EMA Menengah
input int    InpEmaTrendPeriod = 50;                                    // Periode EMA Tren
input bool   InpShowSwingLevels= true;                                  // Tampilkan garis Swing High & Low M5
input int    InpSwingLookback  = 12;                                    // Jumlah candle M5 tertutup untuk swing

//--- Konstanta Terkunci
const string          LOCKED_SYMBOL_LABEL = "XAU/USD";
const string          LOCKED_TF_LABEL     = "M5";
const ENUM_TIMEFRAMES LOCKED_TF           = PERIOD_M5;

const string OBJ_SWING_HIGH = "XAU_M5_SWING_HIGH";
const string OBJ_SWING_LOW  = "XAU_M5_SWING_LOW";

int      g_emaFastHandle  = INVALID_HANDLE;
int      g_emaMidHandle   = INVALID_HANDLE;
int      g_emaTrendHandle = INVALID_HANDLE;
datetime g_lastHistoryAt  = 0;
bool     g_isPolling      = false;

const double PIP = 0.10; // 1 pip = 0.10 harga (0.01 lot * $0.10/pip = $0.10 per pip)

string g_doneCmdKeys[];
string g_doneOrderIds[];
ulong  g_doneTickets[];

string g_pendingCloseJson = "";

bool IsXauSymbol(string sym)
{
   string upper = sym;
   StringToUpper(upper);
   return (StringFind(upper, "XAU") >= 0 || StringFind(upper, "GOLD") >= 0);
}

double GetMinBrokerStopDist()
{
   double point      = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   int    stopsLevel = (int)SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL);
   return MathMax(point * (stopsLevel + 2), point * 10.0);
}

void CalcBrokerSlTp(bool isBuy, double entryPrice, double slPips, double tpPips, double &outSl, double &outTp)
{
   int    digits  = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   double minDist = GetMinBrokerStopDist();

   double useSlPips = (slPips > 0.0) ? slPips : MathMax(0.5, InpDefaultSlPips);
   double useTpPips = (tpPips > 0.0) ? tpPips : MathMax(0.5, useSlPips * MathMax(0.1, InpRiskRewardRatio));

   double slDist = MathMax(minDist, useSlPips * PIP);
   double tpDist = MathMax(minDist, useTpPips * PIP);

   if(isBuy)
   {
      outSl = NormalizeDouble(entryPrice - slDist, digits);
      outTp = NormalizeDouble(entryPrice + tpDist, digits);
   }
   else
   {
      outSl = NormalizeDouble(entryPrice + slDist, digits);
      outTp = NormalizeDouble(entryPrice - tpDist, digits);
   }
}

bool CanExecuteScalpEntry(double bid, double ask, string &blockReason)
{
   if(!InpEnableScalpFilters) return true;

   double spreadPips = (ask - bid) / PIP;
   if(spreadPips > InpMaxSpreadPips)
   {
      blockReason = StringFormat("Spread %.1fp > batas %.1fp", spreadPips, InpMaxSpreadPips);
      return false;
   }

   double cOpen  = iOpen(_Symbol, LOCKED_TF, 1);
   double cClose = iClose(_Symbol, LOCKED_TF, 1);
   double cHigh  = iHigh(_Symbol, LOCKED_TF, 1);
   double cLow   = iLow(_Symbol, LOCKED_TF, 1);

   if(cOpen > 0.0 && cClose > 0.0 && cHigh >= cLow)
   {
      double bodyPips  = MathAbs(cClose - cOpen) / PIP;
      double rangePts  = MathMax(SymbolInfoDouble(_Symbol, SYMBOL_POINT), cHigh - cLow);
      double bodyRatio = MathAbs(cClose - cOpen) / rangePts;

      if(bodyPips < InpMinCandleBodyPips)
      {
         blockReason = StringFormat("Body M5 %.1fp < min %.1fp", bodyPips, InpMinCandleBodyPips);
         return false;
      }
      if(bodyRatio < InpMinBodyRatio)
      {
         blockReason = StringFormat("Body ratio %.0f%% < min %.0f%%", bodyRatio * 100.0, InpMinBodyRatio * 100.0);
         return false;
      }
   }

   return true;
}

void ManageProfitLockAndTrailing()
{
   if(!InpProfitLockEnabled && !InpTrailingStopEnabled) return;
   if(!IsXauSymbol(_Symbol)) return;

   int    digits  = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   double minDist = GetMinBrokerStopDist();
   double bid     = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask     = SymbolInfoDouble(_Symbol, SYMBOL_ASK);

   if(bid <= 0.0 || ask <= 0.0) return;

   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      if((int)PositionGetInteger(POSITION_MAGIC) != InpMagicNumber) continue;

      long posType = PositionGetInteger(POSITION_TYPE);
      bool isBuy   = (posType == POSITION_TYPE_BUY);
      if(!isBuy && posType != POSITION_TYPE_SELL) continue;

      double openPrice  = PositionGetDouble(POSITION_PRICE_OPEN);
      double curSl      = PositionGetDouble(POSITION_SL);
      double curTp      = PositionGetDouble(POSITION_TP);
      double curPrice   = isBuy ? bid : ask;

      double profitPips = isBuy ? ((curPrice - openPrice) / PIP) : ((openPrice - curPrice) / PIP);
      if(profitPips <= 0.0) continue;

      double desiredSl = curSl;
      string modeTag   = "";

      if(InpProfitLockEnabled && profitPips >= InpLockTriggerPips)
      {
         double secureDist = MathMax(minDist, MathMax(0.1, InpLockSecurePips) * PIP);
         double lockSl     = isBuy
                             ? NormalizeDouble(openPrice + secureDist, digits)
                             : NormalizeDouble(openPrice - secureDist, digits);

         if(isBuy)
         {
            if(lockSl < curPrice - minDist && (curSl == 0.0 || lockSl > curSl))
            {
               desiredSl = lockSl;
               modeTag   = "PROFIT_LOCK";
            }
         }
         else
         {
            if(lockSl > curPrice + minDist && (curSl == 0.0 || lockSl < curSl))
            {
               desiredSl = lockSl;
               modeTag   = "PROFIT_LOCK";
            }
         }
      }

      if(InpTrailingStopEnabled && profitPips >= InpTrailingStartPips)
      {
         double trailDist = MathMax(minDist, MathMax(0.5, InpTrailingStepPips) * PIP);
         double trailSl   = isBuy
                              ? NormalizeDouble(curPrice - trailDist, digits)
                              : NormalizeDouble(curPrice + trailDist, digits);

         if(isBuy)
         {
            if(trailSl < curPrice - minDist && (desiredSl == 0.0 || trailSl > desiredSl))
            {
               desiredSl = trailSl;
               modeTag   = "TRAILING_STOP";
            }
         }
         else
         {
            if(trailSl > curPrice + minDist && (desiredSl == 0.0 || trailSl < desiredSl))
            {
               desiredSl = trailSl;
               modeTag   = "TRAILING_STOP";
            }
         }
      }

      if(desiredSl > 0.0 && desiredSl != curSl)
      {
         double minMovePrice = MathMax(SymbolInfoDouble(_Symbol, SYMBOL_POINT), MathMax(0.1, InpTrailingMinMovePips) * PIP);
         double movedDist    = (curSl > 0.0) ? MathAbs(desiredSl - curSl) : MathAbs(desiredSl - openPrice);

         if(curSl == 0.0 || movedDist >= minMovePrice)
         {
            bool validSide = isBuy ? (desiredSl < curPrice - minDist) : (desiredSl > curPrice + minDist);
            if(validSide)
            {
               if(trade.PositionModify(ticket, desiredSl, curTp))
               {
                  PrintFormat("[BRIDGE] %s #%I64u (%s) | Profit: %.1f pips | SL: %.2f -> %.2f",
                              modeTag, ticket, isBuy ? "BUY" : "SELL", profitPips, curSl, desiredSl);
               }
               else
               {
                  PrintFormat("[BRIDGE] Gagal %s #%I64u: %d - %s",
                              modeTag, ticket, trade.ResultRetcode(), trade.ResultRetcodeDescription());
               }
            }
         }
      }
   }
}

double GetHandleValue(int handle, int shift = 1)
{
   if(handle == INVALID_HANDLE) return 0.0;
   double buf[];
   ArraySetAsSeries(buf, true);
   if(CopyBuffer(handle, 0, shift, 1, buf) == 1)
   {
      return buf[0];
   }
   return 0.0;
}

bool CalcM5SwingLevels(double &swingHigh, double &swingLow)
{
   int lookback = MathMax(3, InpSwingLookback);
   int hiIdx = iHighest(_Symbol, LOCKED_TF, MODE_HIGH, lookback, 1);
   int loIdx = iLowest(_Symbol, LOCKED_TF, MODE_LOW, lookback, 1);
   if(hiIdx < 0 || loIdx < 0) return false;

   swingHigh = iHigh(_Symbol, LOCKED_TF, hiIdx);
   swingLow  = iLow(_Symbol, LOCKED_TF, loIdx);
   return (swingHigh > 0 && swingLow > 0);
}

void UpdateSwingLines(double swingHigh, double swingLow)
{
   long chartId = ChartID();
   if(!InpShowSwingLevels || swingHigh <= 0 || swingLow <= 0)
   {
      ObjectDelete(chartId, OBJ_SWING_HIGH);
      ObjectDelete(chartId, OBJ_SWING_LOW);
      return;
   }

   if(ObjectFind(chartId, OBJ_SWING_HIGH) < 0)
   {
      ObjectCreate(chartId, OBJ_SWING_HIGH, OBJ_HLINE, 0, 0, swingHigh);
      ObjectSetInteger(chartId, OBJ_SWING_HIGH, OBJPROP_COLOR, clrOrangeRed);
      ObjectSetInteger(chartId, OBJ_SWING_HIGH, OBJPROP_STYLE, STYLE_DASH);
      ObjectSetInteger(chartId, OBJ_SWING_HIGH, OBJPROP_WIDTH, 1);
   }
   else
   {
      ObjectSetDouble(chartId, OBJ_SWING_HIGH, OBJPROP_PRICE, swingHigh);
   }

   if(ObjectFind(chartId, OBJ_SWING_LOW) < 0)
   {
      ObjectCreate(chartId, OBJ_SWING_LOW, OBJ_HLINE, 0, 0, swingLow);
      ObjectSetInteger(chartId, OBJ_SWING_LOW, OBJPROP_COLOR, clrDodgerBlue);
      ObjectSetInteger(chartId, OBJ_SWING_LOW, OBJPROP_STYLE, STYLE_DASH);
      ObjectSetInteger(chartId, OBJ_SWING_LOW, OBJPROP_WIDTH, 1);
   }
   else
   {
      ObjectSetDouble(chartId, OBJ_SWING_LOW, OBJPROP_PRICE, swingLow);
   }
}

void UpdateTopLeftComment(string syncStatus, double bid, double ask, double spreadPips, double balance, double equity)
{
   double emaFast  = GetHandleValue(g_emaFastHandle, 1);
   double emaMid   = GetHandleValue(g_emaMidHandle, 1);
   double emaTrend = GetHandleValue(g_emaTrendHandle, 1);

   double swingHigh = 0.0, swingLow = 0.0;
   CalcM5SwingLevels(swingHigh, swingLow);
   UpdateSwingLines(swingHigh, swingLow);

   string biasStr = "NETRAL";
   if(emaFast > emaMid && emaMid > emaTrend) biasStr = "BULLISH STACK (EMA9>21>50)";
   else if(emaFast < emaMid && emaMid < emaTrend) biasStr = "BEARISH STACK (EMA9<21<50)";
   else if(emaFast > emaMid) biasStr = "BULLISH TACTICAL (EMA9>21)";
   else if(emaFast < emaMid) biasStr = "BEARISH TACTICAL (EMA9<21)";

   string lockStr  = InpProfitLockEnabled ? StringFormat("ON (%.1fp->+%.1fp)", InpLockTriggerPips, InpLockSecurePips) : "OFF";
   string trailStr = InpTrailingStopEnabled ? StringFormat("ON (%.1fp/step %.1fp)", InpTrailingStartPips, InpTrailingStepPips) : "OFF";
   string fltStr   = InpEnableScalpFilters ? StringFormat("ON (sp<=%.1fp, body>=%.1fp)", InpMaxSpreadPips, InpMinCandleBodyPips) : "OFF";

   string info = StringFormat(
      "=== XAU/USD | M5 BRIDGE DETAIL ===\n"
      "Bridge    : %s | Env: %s (%s)\n"
      "Price     : Bid %.2f / Ask %.2f | Spread: %.1f pips\n"
      "Account   : Bal %.2f | Eq %.2f\n"
      "EMA %d/%d/%d : %.2f / %.2f / %.2f\n"
      "Swing M5  : High %.2f | Low %.2f\n"
      "Bias M5   : %s\n"
      "SL/TP MT5 : %.1f pips / RR %.2f\n"
      "Lock/Trail: %s | %s\n"
      "Filters   : %s",
      syncStatus,
      InpAccountEnv,
      _Symbol,
      bid,
      ask,
      spreadPips,
      balance,
      equity,
      InpEmaFastPeriod,
      InpEmaMidPeriod,
      InpEmaTrendPeriod,
      emaFast,
      emaMid,
      emaTrend,
      swingHigh,
      swingLow,
      biasStr,
      InpDefaultSlPips,
      InpRiskRewardRatio,
      lockStr,
      trailStr,
      fltStr
   );

   ChartSetString(ChartID(), CHART_COMMENT, info);
}

void AttachVisualIndicators()
{
   if(!InpShowEmaVisual) return;

   long chartId = ChartID();
   g_emaFastHandle  = iMA(_Symbol, LOCKED_TF, InpEmaFastPeriod, 0, MODE_EMA, PRICE_CLOSE);
   g_emaMidHandle   = iMA(_Symbol, LOCKED_TF, InpEmaMidPeriod, 0, MODE_EMA, PRICE_CLOSE);
   g_emaTrendHandle = iMA(_Symbol, LOCKED_TF, InpEmaTrendPeriod, 0, MODE_EMA, PRICE_CLOSE);

   if(g_emaFastHandle != INVALID_HANDLE)  ChartIndicatorAdd(chartId, 0, g_emaFastHandle);
   if(g_emaMidHandle != INVALID_HANDLE)   ChartIndicatorAdd(chartId, 0, g_emaMidHandle);
   if(g_emaTrendHandle != INVALID_HANDLE) ChartIndicatorAdd(chartId, 0, g_emaTrendHandle);
}

string JsonEscape(string s)
{
   StringReplace(s, "\\", "\\\\");
   StringReplace(s, "\"", "\\\"");
   return s;
}

bool IsCmdDone(const string key)
{
   for(int i = 0; i < ArraySize(g_doneCmdKeys); i++) if(g_doneCmdKeys[i] == key) return true;
   return false;
}

void MarkCmdDone(const string key)
{
   if(StringLen(key) == 0 || IsCmdDone(key)) return;
   int n = ArraySize(g_doneCmdKeys);
   if(n >= 400)
   {
      for(int i = 1; i < n; i++) g_doneCmdKeys[i - 1] = g_doneCmdKeys[i];
      g_doneCmdKeys[n - 1] = key;
      return;
   }
   ArrayResize(g_doneCmdKeys, n + 1);
   g_doneCmdKeys[n] = key;
}

bool IsOrderAlreadyOpened(const string orderId)
{
   if(StringLen(orderId) == 0) return false;
   for(int i = 0; i < ArraySize(g_doneOrderIds); i++) if(g_doneOrderIds[i] == orderId) return true;
   return false;
}

void MarkOrderOpened(const string orderId)
{
   if(StringLen(orderId) == 0 || IsOrderAlreadyOpened(orderId)) return;
   int n = ArraySize(g_doneOrderIds);
   if(n >= 400)
   {
      for(int i = 1; i < n; i++) g_doneOrderIds[i - 1] = g_doneOrderIds[i];
      g_doneOrderIds[n - 1] = orderId;
      return;
   }
   ArrayResize(g_doneOrderIds, n + 1);
   g_doneOrderIds[n] = orderId;
}

bool IsTicketClosedReported(ulong ticket)
{
   for(int i = 0; i < ArraySize(g_doneTickets); i++) if(g_doneTickets[i] == ticket) return true;
   return false;
}

void MarkTicketClosedReported(ulong ticket)
{
   if(ticket == 0 || IsTicketClosedReported(ticket)) return;
   int n = ArraySize(g_doneTickets);
   if(n >= 500)
   {
      for(int i = 1; i < n; i++) g_doneTickets[i - 1] = g_doneTickets[i];
      g_doneTickets[n - 1] = ticket;
      return;
   }
   ArrayResize(g_doneTickets, n + 1);
   g_doneTickets[n] = ticket;
}

string ExtractTagFromComment(string comment)
{
   int pos = StringFind(comment, "M5_");
   if(pos < 0) return "";
   string sub = StringSubstr(comment, pos + 3);
   int sep = StringFind(sub, "|");
   if(sep >= 0) sub = StringSubstr(sub, 0, sep);
   StringTrimLeft(sub);
   StringTrimRight(sub);
   return sub;
}

void QueueClosedPositionReport(ulong ticket, string shortTag, bool isBuy, double openPrice, double closePrice, double profitUsd, string reason)
{
   if(ticket > 0 && IsTicketClosedReported(ticket)) return;
   if(ticket > 0) MarkTicketClosedReported(ticket);

   double pips = (isBuy ? (closePrice - openPrice) : (openPrice - closePrice)) / PIP;
   string item = StringFormat(
      "{\"ticket\":%I64u,\"shortTag\":\"%s\",\"closePrice\":%.2f,\"pips\":%.1f,\"profitUsd\":%.2f,\"closeReason\":\"%s\"}",
      ticket,
      JsonEscape(shortTag),
      closePrice,
      pips,
      profitUsd,
      JsonEscape(reason)
   );

   if(StringLen(g_pendingCloseJson) > 0) g_pendingCloseJson += ",";
   g_pendingCloseJson += item;
}

void SyncClosedDealsFromHistory()
{
   static datetime lastScanTime = 0;
   datetime now = TimeCurrent();
   datetime fromTime = (lastScanTime > 0) ? (lastScanTime - 10) : (now - 3600);
   lastScanTime = now;

   if(!HistorySelect(fromTime, now + 60)) return;

   int totalDeals = HistoryDealsTotal();
   for(int i = 0; i < totalDeals; i++)
   {
      ulong dealTicket = HistoryDealGetTicket(i);
      if(dealTicket == 0) continue;

      if(HistoryDealGetString(dealTicket, DEAL_SYMBOL) != _Symbol) continue;
      if((int)HistoryDealGetInteger(dealTicket, DEAL_MAGIC) != InpMagicNumber) continue;

      long entryType = HistoryDealGetInteger(dealTicket, DEAL_ENTRY);
      if(entryType != DEAL_ENTRY_OUT && entryType != DEAL_ENTRY_OUT_BY) continue;

      ulong posId = (ulong)HistoryDealGetInteger(dealTicket, DEAL_POSITION_ID);
      if(posId == 0 || IsTicketClosedReported(posId)) continue;

      long dealType = HistoryDealGetInteger(dealTicket, DEAL_TYPE);
      bool wasBuy   = (dealType == DEAL_TYPE_SELL);
      double closePrice = HistoryDealGetDouble(dealTicket, DEAL_PRICE);
      double profitUsd  = HistoryDealGetDouble(dealTicket, DEAL_PROFIT) +
                          HistoryDealGetDouble(dealTicket, DEAL_SWAP) +
                          HistoryDealGetDouble(dealTicket, DEAL_COMMISSION);
      string comment    = HistoryDealGetString(dealTicket, DEAL_COMMENT);
      string shortTag   = ExtractTagFromComment(comment);

      double openPrice = closePrice;
      for(int j = 0; j < totalDeals; j++)
      {
         ulong inDeal = HistoryDealGetTicket(j);
         if(inDeal == 0) continue;
         if((ulong)HistoryDealGetInteger(inDeal, DEAL_POSITION_ID) == posId &&
            HistoryDealGetInteger(inDeal, DEAL_ENTRY) == DEAL_ENTRY_IN)
         {
            openPrice = HistoryDealGetDouble(inDeal, DEAL_PRICE);
            if(StringLen(shortTag) == 0)
               shortTag = ExtractTagFromComment(HistoryDealGetString(inDeal, DEAL_COMMENT));
            break;
         }
      }

      string reason = "SERVER_CLOSE";
      long dealReason = HistoryDealGetInteger(dealTicket, DEAL_REASON);
      if(dealReason == DEAL_REASON_SL) reason = "STOP_LOSS";
      else if(dealReason == DEAL_REASON_TP) reason = "TP_TARGET";
      else if(dealReason == DEAL_REASON_CLIENT) reason = "MANUAL_CLOSE";

      QueueClosedPositionReport(posId, shortTag, wasBuy, openPrice, closePrice, profitUsd, reason);
   }
}

int OnInit()
{
   if(!IsXauSymbol(_Symbol))
   {
      Alert("ERROR: EA ini dikunci khusus untuk XAU/USD! Simbol saat ini: ", _Symbol);
      Print("[BRIDGE] Inisialisasi dibatalkan. Simbol bukan XAU: ", _Symbol);
      return(INIT_FAILED);
   }

   if(_Period != LOCKED_TF)
   {
      Print("[BRIDGE] Mengalihkan chart dari ", EnumToString(_Period), " ke PERIOD_M5...");
      ChartSetSymbolPeriod(0, _Symbol, LOCKED_TF);
   }

   trade.SetExpertMagicNumber(InpMagicNumber);
   trade.SetDeviationInPoints(InpSlippagePoints);
   trade.SetTypeFillingBySymbol(_Symbol);

   AttachVisualIndicators();

   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double sp  = (bid > 0 && ask > 0) ? NormalizeDouble((ask - bid) * 10.0, 2) : 0.0;
   UpdateTopLeftComment("INIT", bid, ask, sp, AccountInfoDouble(ACCOUNT_BALANCE), AccountInfoDouble(ACCOUNT_EQUITY));

   EventSetMillisecondTimer(MathMax(300, InpTickIntervalMs));
   Print("[BRIDGE] Aktif | Scalp Mode | SL: ", InpDefaultSlPips, "p | RR: ", InpRiskRewardRatio,
         " | Lock: ", InpProfitLockEnabled, " | Trail: ", InpTrailingStopEnabled, " | Filters: ", InpEnableScalpFilters);
   return(INIT_SUCCEEDED);
}

void OnDeinit(const int reason)
{
   EventKillTimer();
   Comment("");

   long chartId = ChartID();
   ObjectDelete(chartId, OBJ_SWING_HIGH);
   ObjectDelete(chartId, OBJ_SWING_LOW);

   if(g_emaFastHandle != INVALID_HANDLE)  { IndicatorRelease(g_emaFastHandle);  g_emaFastHandle = INVALID_HANDLE; }
   if(g_emaMidHandle != INVALID_HANDLE)   { IndicatorRelease(g_emaMidHandle);   g_emaMidHandle = INVALID_HANDLE; }
   if(g_emaTrendHandle != INVALID_HANDLE) { IndicatorRelease(g_emaTrendHandle); g_emaTrendHandle = INVALID_HANDLE; }

   Print("[BRIDGE] Dihentikan. Reason: ", reason);
}

void OnTimer()
{
   ManageProfitLockAndTrailing();
   SyncClosedDealsFromHistory();
   SendTickAndPollCommands();
}

void OnTick()
{
   ManageProfitLockAndTrailing();

   static uint lastSyncMs = 0;
   uint nowMs = GetTickCount();
   uint intervalMs = (uint)MathMax(300, InpTickIntervalMs);
   if(nowMs - lastSyncMs >= intervalMs)
   {
      lastSyncMs = nowMs;
      SyncClosedDealsFromHistory();
      SendTickAndPollCommands();
   }
}

void SendTickAndPollCommands()
{
   if(g_isPolling || !IsXauSymbol(_Symbol)) return;

   double bid     = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask     = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   int    digits  = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   double balance = AccountInfoDouble(ACCOUNT_BALANCE);
   double equity  = AccountInfoDouble(ACCOUNT_EQUITY);

   if(bid <= 0 || ask <= 0) return;

   g_isPolling = true;

   double spreadPrice = ask - bid;
   double spreadPips  = NormalizeDouble(spreadPrice * 10.0, 2);
   double midPrice    = NormalizeDouble((bid + ask) / 2.0, digits);
   datetime m5BarTime = iTime(_Symbol, LOCKED_TF, 0);

   string closedPart = "";
   if(StringLen(g_pendingCloseJson) > 0)
   {
      closedPart = ",\"closedPositions\":[" + g_pendingCloseJson + "]";
   }

   string payload = StringFormat(
      "{\"symbol\":\"%s\",\"brokerSymbol\":\"%s\",\"timeframe\":\"%s\",\"env\":\"%s\",\"price\":%.2f,\"bid\":%.2f,\"ask\":%.2f,\"spreadPips\":%.2f,\"balance\":%.2f,\"equity\":%.2f,\"barTime\":%I64d,\"source\":\"MT5_XAU_M5_LIVE\"%s}",
      LOCKED_SYMBOL_LABEL,
      _Symbol,
      LOCKED_TF_LABEL,
      InpAccountEnv,
      midPrice,
      bid,
      ask,
      spreadPips,
      balance,
      equity,
      (long)m5BarTime,
      closedPart
   );

   char postData[];
   StringToCharArray(payload, postData, 0, StringLen(payload));

   char resultData[];
   string resultHeaders;
   string headers = "Content-Type: application/json\r\n"
                    "X-Symbol: XAU/USD\r\n"
                    "X-Account-Env: " + InpAccountEnv + "\r\n";

   if(StringLen(InpBridgeToken) > 0)
   {
      headers += "X-Bridge-Token: " + InpBridgeToken + "\r\n";
   }

   ResetLastError();
   int res = WebRequest("POST", InpServerUrl, headers, 2500, postData, resultData, resultHeaders);
   g_isPolling = false;

   if(res == 200)
   {
      g_pendingCloseJson = "";
      UpdateTopLeftComment("SYNC OK", bid, ask, spreadPips, balance, equity);
      string responseStr = CharArrayToString(resultData, 0, ArraySize(resultData));
      if(StringFind(responseStr, "\"needHistory\":true") >= 0) SendHistory();
      ProcessServerCommands(responseStr);
   }
   else if(res == -1)
   {
      int err = GetLastError();
      UpdateTopLeftComment("WEBREQUEST ERR " + IntegerToString(err), bid, ask, spreadPips, balance, equity);
      Print("[BRIDGE] WebRequest gagal (Error ", err, "). Pastikan URL ", InpServerUrl, " sudah diizinkan di Tools -> Options -> Expert Advisors.");
   }
   else
   {
      UpdateTopLeftComment("HTTP " + IntegerToString(res), bid, ask, spreadPips, balance, equity);
   }
}

void SendHistory()
{
   if(TimeCurrent() - g_lastHistoryAt < 30) return;
   g_lastHistoryAt = TimeCurrent();

   MqlRates r[];
   ArraySetAsSeries(r, false);
   int n = CopyRates(_Symbol, LOCKED_TF, 0, 200, r);
   if(n < 30) return;

   long offset = (long)MathRound((double)(TimeCurrent() - TimeGMT()) / 900.0) * 900;

   string json = "{\"bars\":[";
   for(int i = 0; i < n; i++)
   {
      if(i > 0) json += ",";
      json += StringFormat("{\"time\":%I64d,\"open\":%.2f,\"high\":%.2f,\"low\":%.2f,\"close\":%.2f}",
                           (long)r[i].time - offset, r[i].open, r[i].high, r[i].low, r[i].close);
   }
   json += "]}";

   char post[];
   StringToCharArray(json, post, 0, StringLen(json));
   char result[];
   string resHeaders;
   string headers = "Content-Type: application/json\r\nX-Account-Env: " + InpAccountEnv + "\r\n";
   if(StringLen(InpBridgeToken) > 0) headers += "X-Bridge-Token: " + InpBridgeToken + "\r\n";

   string url = InpServerUrl;
   StringReplace(url, "/api/mt5/tick", "/api/mt5/history");

   ResetLastError();
   int res = WebRequest("POST", url, headers, 8000, post, result, resHeaders);
   if(res == 200) Print("[BRIDGE] Riwayat ", n, " candle M5 terkirim ke server.");
}

void ClosePositionsByCommand(string targetOrderId, string targetShortTag, string targetSide)
{
   bool closeAll = (targetOrderId == "ALL" || (StringLen(targetOrderId) == 0 && StringLen(targetShortTag) == 0 && StringLen(targetSide) == 0));
   bool closedAny = false;

   if(!closeAll)
   {
      for(int i = PositionsTotal() - 1; i >= 0; i--)
      {
         ulong ticket = PositionGetTicket(i);
         if(ticket == 0) continue;
         if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
         if(PositionGetInteger(POSITION_MAGIC) != InpMagicNumber) continue;

         string comment = PositionGetString(POSITION_COMMENT);
         string posTag  = ExtractTagFromComment(comment);

         bool tagMatch = (StringLen(targetShortTag) > 0 && posTag == targetShortTag) ||
                         (StringLen(targetOrderId) > 0 && (posTag == targetOrderId || StringFind(comment, targetOrderId) >= 0));

         if(tagMatch)
         {
            if(trade.PositionClose(ticket))
            {
               closedAny = true;
               PrintFormat("[BRIDGE] Posisi #%I64u langsung ditutup (tag=%s)", ticket, posTag);
            }
            else
            {
               PrintFormat("[BRIDGE] Gagal menutup #%I64u: %d %s", ticket, trade.ResultRetcode(), trade.ResultRetcodeDescription());
            }
         }
      }
   }

   if(closeAll || !closedAny)
   {
      for(int i = PositionsTotal() - 1; i >= 0; i--)
      {
         ulong ticket = PositionGetTicket(i);
         if(ticket == 0) continue;
         if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
         if(PositionGetInteger(POSITION_MAGIC) != InpMagicNumber) continue;

         long posType = PositionGetInteger(POSITION_TYPE);
         string posSide = (posType == POSITION_TYPE_BUY) ? "BUY" : "SELL";

         if(!closeAll && StringLen(targetSide) > 0 && posSide != targetSide) continue;

         if(trade.PositionClose(ticket))
         {
            closedAny = true;
            PrintFormat("[BRIDGE] Posisi #%I64u ditutup via Magic/Side (%s)", ticket, posSide);
            if(!closeAll) break;
         }
         else
         {
            PrintFormat("[BRIDGE] Gagal menutup #%I64u: %d %s", ticket, trade.ResultRetcode(), trade.ResultRetcodeDescription());
         }
      }
   }

   if(closedAny)
   {
      SyncClosedDealsFromHistory();
   }
}

void ProcessServerCommands(string json)
{
   int searchFrom = 0;
   while(true)
   {
      int idxOpen  = StringFind(json, "\"action\":\"OPEN\"", searchFrom);
      int idxClose = StringFind(json, "\"action\":\"CLOSE\"", searchFrom);

      int cmdIdx = -1;
      string act = "";
      if(idxOpen >= 0 && (idxClose < 0 || idxOpen < idxClose))
      {
         cmdIdx = idxOpen;
         act = "OPEN";
      }
      else if(idxClose >= 0)
      {
         cmdIdx = idxClose;
         act = "CLOSE";
      }
      else
      {
         break;
      }

      searchFrom = cmdIdx + 12;

      string cmdId    = ExtractJsonString(json, "id", cmdIdx);
      string orderId  = ExtractJsonString(json, "orderId", cmdIdx);
      string shortTag = ExtractJsonString(json, "shortTag", cmdIdx);
      string side     = ExtractJsonString(json, "side", cmdIdx);
      string uniqueKey = act + "_" + (StringLen(cmdId) > 0 ? cmdId : orderId + "_" + IntegerToString(cmdIdx));

      if(IsCmdDone(uniqueKey)) continue;

      if(act == "CLOSE")
      {
         ClosePositionsByCommand(orderId, shortTag, side);
         MarkCmdDone(uniqueKey);
         continue;
      }

      if(act == "OPEN")
      {
         string dedupId = StringLen(shortTag) > 0 ? shortTag : orderId;
         if(StringLen(dedupId) > 0 && IsOrderAlreadyOpened(dedupId)) continue;

         double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
         double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);

         string blockReason = "";
         if(!CanExecuteScalpEntry(bid, ask, blockReason))
         {
            MarkCmdDone(uniqueKey);
            Print("[BRIDGE] OPEN dibatalkan oleh filter scalp: ", blockReason);
            continue;
         }

         double lot = ExtractJsonDouble(json, "lot", cmdIdx);
         if(lot <= 0) lot = 0.01;
         double minLot  = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
         double maxLot  = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
         double lotStep = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
         lot = MathMax(minLot, MathMin(maxLot, MathRound(lot / lotStep) * lotStep));

         double serverSlPips = InpUseServerSlTp ? ExtractJsonDouble(json, "slPips", cmdIdx) : 0.0;
         double serverTpPips = InpUseServerSlTp ? ExtractJsonDouble(json, "tpPips", cmdIdx) : 0.0;

         string commentTag = "M5_" + (StringLen(shortTag) > 0 ? shortTag : orderId);
         if(StringLen(commentTag) > 25) commentTag = StringSubstr(commentTag, 0, 25);

         bool executed = false;
         double slPrice = 0.0;
         double tpPrice = 0.0;

         if(side == "BUY")
         {
            CalcBrokerSlTp(true, ask, serverSlPips, serverTpPips, slPrice, tpPrice);
            executed = trade.Buy(lot, _Symbol, ask, slPrice, tpPrice, commentTag);
         }
         else if(side == "SELL")
         {
            CalcBrokerSlTp(false, bid, serverSlPips, serverTpPips, slPrice, tpPrice);
            executed = trade.Sell(lot, _Symbol, bid, slPrice, tpPrice, commentTag);
         }

         if(StringLen(dedupId) > 0) MarkOrderOpened(dedupId);
         MarkCmdDone(uniqueKey);

         if(executed)
            PrintFormat("[BRIDGE] Order M5 dieksekusi: %s %.2f lot | SL: %.2f | TP: %.2f | Tag: %s", side, lot, slPrice, tpPrice, commentTag);
         else
            Print("[BRIDGE] Gagal eksekusi order: ", side, " | Retcode: ", trade.ResultRetcode(), " - ", trade.ResultRetcodeDescription());
      }
   }
}

string ExtractJsonString(string json, string key, int startPos = 0)
{
   string pattern = "\"" + key + "\":\"";
   int p1 = StringFind(json, pattern, startPos);
   if(p1 < 0) return "";
   p1 += StringLen(pattern);
   int p2 = StringFind(json, "\"", p1);
   if(p2 < 0) return "";
   return StringSubstr(json, p1, p2 - p1);
}

double ExtractJsonDouble(string json, string key, int startPos = 0)
{
   string pattern = "\"" + key + "\":";
   int p1 = StringFind(json, pattern, startPos);
   if(p1 < 0) return 0.0;
   p1 += StringLen(pattern);
   int p2 = p1;
   while(p2 < StringLen(json))
   {
      ushort ch = StringGetCharacter(json, p2);
      if((ch >= '0' && ch <= '9') || ch == '.' || ch == '-') p2++;
      else break;
   }
   return StringToDouble(StringSubstr(json, p1, p2 - p1));
}
