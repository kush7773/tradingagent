//+------------------------------------------------------------------+
//|                                           mt5_server.mq5         |
//|                File-based Bridge for OpenClaw v5                 |
//+------------------------------------------------------------------+
#property copyright "OpenClaw"
#property version   "5.00"
#property strict

// File paths for command/response exchange
// Node.js writes CMD_FILE, EA reads it, EA writes RSP_FILE, Node.js reads it
#define CMD_FILE  "openclaw_cmd.json"
#define RSP_FILE  "openclaw_rsp.json"
#define DONE_FILE "openclaw_done.flag"

int OnInit()
  {
   Print("OpenClaw File Bridge v5 started. Watching for commands in MT5 common folder.");
   EventSetMillisecondTimer(300);
   return(INIT_SUCCEEDED);
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
   Print("OpenClaw File Bridge stopped.");
  }

//--- Helper: extract string value from JSON by key
string JsonExtract(string json, string key)
  {
   string search = "\"" + key + "\"";
   int pos = StringFind(json, search);
   if(pos < 0) return "";
   pos += StringLen(search);
   while(pos < StringLen(json) &&
         (StringGetCharacter(json,pos)==':' || StringGetCharacter(json,pos)==' ')) pos++;
   bool isStr = (StringGetCharacter(json,pos) == '"');
   if(isStr) pos++;
   string result = "";
   while(pos < StringLen(json))
     {
      ushort ch = StringGetCharacter(json, pos);
      if(isStr  && ch == '"') break;
      if(!isStr && (ch == ',' || ch == '}')) break;
      result += ShortToString(ch);
      pos++;
     }
   return result;
  }

ENUM_TIMEFRAMES ParseTF(string tf)
  {
   if(tf=="M1")  return PERIOD_M1;
   if(tf=="M5")  return PERIOD_M5;
   if(tf=="M15") return PERIOD_M15;
   if(tf=="M30") return PERIOD_M30;
   if(tf=="H1")  return PERIOD_H1;
   if(tf=="H4")  return PERIOD_H4;
   if(tf=="D1")  return PERIOD_D1;
   return PERIOD_M15;
  }

string CandlesToJson(string symbol, ENUM_TIMEFRAMES tf, int count)
  {
   MqlRates rates[];
   int n = 0;

   //--- Try chart's own live buffer first: CopyRates(NULL,0,...) reads from the
   //    chart's internal data series (same data visible on screen), not the global
   //    terminal history store which can be stale on MetaQuotes demo accounts.
   int chartBars = iBars(NULL, PERIOD_CURRENT);
   Print("OpenClaw debug: iBars=", chartBars, " chart=", _Symbol, "/", EnumToString(_Period));

   if(chartBars > 10)
      n = CopyRates(NULL, 0, 0, MathMin(count, chartBars), rates);

   if(n <= 0)
     {
      //--- Fallback: read from terminal history store (may be stale)
      n = CopyRates(symbol, tf, 0, count, rates);
      Print("OpenClaw debug: fallback CopyRates n=", n);
     }

   if(n <= 0) return "[]";

   Print("OpenClaw debug: n=", n, " newest_t=", rates[0].time, " oldest_t=", rates[n-1].time);

   //--- rates[0]=newest, rates[n-1]=oldest → output oldest first
   string j = "[";
   for(int i = n-1; i >= 0; i--)
     {
      if(i < n-1) j += ",";
      j += "{\"t\":" + IntegerToString(rates[i].time)
         + ",\"o\":" + DoubleToString(rates[i].open,  5)
         + ",\"h\":" + DoubleToString(rates[i].high,  5)
         + ",\"l\":" + DoubleToString(rates[i].low,   5)
         + ",\"c\":" + DoubleToString(rates[i].close, 5)
         + ",\"v\":" + IntegerToString(rates[i].tick_volume)
         + "}";
     }
   return j + "]";
  }

string ProcessCommand(string req)
  {
   string action = JsonExtract(req, "action");
   Print("OpenClaw command: ", action);
   
   if(action == "balance")
     {
      return "{\"ok\":true,\"balance\":"   + DoubleToString(AccountInfoDouble(ACCOUNT_BALANCE),2)
           + ",\"equity\":"               + DoubleToString(AccountInfoDouble(ACCOUNT_EQUITY),2)
           + ",\"margin\":"               + DoubleToString(AccountInfoDouble(ACCOUNT_MARGIN),2)
           + ",\"free_margin\":"          + DoubleToString(AccountInfoDouble(ACCOUNT_MARGIN_FREE),2)
           + "}";
     }
   
   if(action == "get_candles")
     {
      string sym  = JsonExtract(req, "symbol");
      string tfS  = JsonExtract(req, "timeframe");
      string cntS = JsonExtract(req, "count");
      if(sym == "") sym = _Symbol;
      if(tfS == "") tfS = "M15";
      int    cnt  = (cntS != "") ? (int)StringToInteger(cntS) : 30;
      ENUM_TIMEFRAMES tf = ParseTF(tfS);
      SymbolSelect(sym, true);   // ensure symbol is in Market Watch
      double bid = SymbolInfoDouble(sym, SYMBOL_BID);
      string candles = CandlesToJson(sym, tf, cnt);
      return "{\"ok\":true,\"symbol\":\"" + sym + "\",\"tf\":\"" + tfS + "\""
           + ",\"bid\":" + DoubleToString(bid,5)
           + ",\"candles\":" + candles + "}";
     }
   
   if(action == "place_trade")
     {
      string sym   = JsonExtract(req, "symbol");
      string type  = JsonExtract(req, "type");
      double lot   = StringToDouble(JsonExtract(req, "lot"));
      double sl    = StringToDouble(JsonExtract(req, "sl"));
      double tp    = StringToDouble(JsonExtract(req, "tp"));
      if(sym == "") sym = _Symbol;
      if(lot <= 0) lot  = 0.01;
      
      ENUM_ORDER_TYPE ot;
      if (type == "buy") ot = ORDER_TYPE_BUY;
      else if (type == "sell") ot = ORDER_TYPE_SELL;
      else if (type == "buy_limit") ot = ORDER_TYPE_BUY_LIMIT;
      else if (type == "sell_limit") ot = ORDER_TYPE_SELL_LIMIT;
      else ot = ORDER_TYPE_BUY; // default
      
      double price = (ot == ORDER_TYPE_BUY)
                     ? SymbolInfoDouble(sym, SYMBOL_ASK)
                     : SymbolInfoDouble(sym, SYMBOL_BID);
      string limitPriceStr = JsonExtract(req, "price");
      if(ot == ORDER_TYPE_BUY_LIMIT || ot == ORDER_TYPE_SELL_LIMIT)
        {
         if(limitPriceStr == "" || StringToDouble(limitPriceStr) <= 0.0)
            return "{\"ok\":false,\"msg\":\"limit order requires a valid price field\"}";
          price = StringToDouble(limitPriceStr);
         }
      
      MqlTradeRequest tr = {}; MqlTradeResult res = {};
      tr.action   = (ot == ORDER_TYPE_BUY || ot == ORDER_TYPE_SELL) ? TRADE_ACTION_DEAL : TRADE_ACTION_PENDING;
      tr.symbol   = sym;
      tr.volume   = lot;
      tr.type     = ot;
      tr.price    = price;
      tr.sl       = sl;
      tr.tp       = tp;
      tr.deviation= 20;
      tr.magic    = 888888;
      tr.comment  = "OpenClaw SMC";
      
      if(OrderSend(tr, res) && res.retcode == TRADE_RETCODE_DONE)
        return "{\"ok\":true,\"ticket\":" + IntegerToString(res.order) + ",\"price\":" + DoubleToString(res.price,5) + "}";
      return "{\"ok\":false,\"retcode\":" + IntegerToString(res.retcode) + ",\"msg\":\"" + res.comment + "\"}";
     }
   
   if(action == "get_open_trades")
     {
      int total = PositionsTotal();
      string j = "{\"ok\":true,\"trades\":[";
      for(int i = 0; i < total; i++)
        {
         ulong tk = PositionGetTicket(i);
         if(tk == 0) continue;
         if(i > 0) j += ",";
         j += "{\"ticket\":" + IntegerToString(tk)
            + ",\"symbol\":\"" + PositionGetString(POSITION_SYMBOL) + "\""
            + ",\"type\":\"" + (PositionGetInteger(POSITION_TYPE)==POSITION_TYPE_BUY?"buy":"sell") + "\""
            + ",\"lot\":"   + DoubleToString(PositionGetDouble(POSITION_VOLUME),2)
            + ",\"open\":"  + DoubleToString(PositionGetDouble(POSITION_PRICE_OPEN),5)
            + ",\"cur\":"   + DoubleToString(PositionGetDouble(POSITION_PRICE_CURRENT),5)
            + ",\"sl\":"    + DoubleToString(PositionGetDouble(POSITION_SL),5)
            + ",\"tp\":"    + DoubleToString(PositionGetDouble(POSITION_TP),5)
            + ",\"pnl\":"   + DoubleToString(PositionGetDouble(POSITION_PROFIT),2)
            + "}";
        }
      return j + "]}";
     }
     
   if(action == "get_orders")
     {
      int total = OrdersTotal();
      string j = "{\"ok\":true,\"orders\":[";
      for(int i = 0; i < total; i++)
        {
         ulong tk = OrderGetTicket(i);
         if(tk == 0) continue;
         if(i > 0) j += ",";
         
         long typeInt = OrderGetInteger(ORDER_TYPE);
         string typeStr = "unknown";
         if(typeInt == ORDER_TYPE_BUY_LIMIT) typeStr = "buy_limit";
         else if(typeInt == ORDER_TYPE_SELL_LIMIT) typeStr = "sell_limit";
         else if(typeInt == ORDER_TYPE_BUY_STOP) typeStr = "buy_stop";
         else if(typeInt == ORDER_TYPE_SELL_STOP) typeStr = "sell_stop";
         
         j += "{\"ticket\":" + IntegerToString(tk)
            + ",\"symbol\":\"" + OrderGetString(ORDER_SYMBOL) + "\""
            + ",\"type\":\"" + typeStr + "\""
            + ",\"lot\":"   + DoubleToString(OrderGetDouble(ORDER_VOLUME_INITIAL),2)
            + ",\"price\":" + DoubleToString(OrderGetDouble(ORDER_PRICE_OPEN),5)
            + ",\"sl\":"    + DoubleToString(OrderGetDouble(ORDER_SL),5)
            + ",\"tp\":"    + DoubleToString(OrderGetDouble(ORDER_TP),5)
            + "}";
        }
      return j + "]}";
     }
     
   if(action == "cancel_order")
     {
      ulong tk = (ulong)StringToInteger(JsonExtract(req, "ticket"));
      if(!OrderSelect(tk))
        return "{\"ok\":false,\"msg\":\"order not found\"}";
      MqlTradeRequest tr = {}; MqlTradeResult res = {};
      tr.action = TRADE_ACTION_REMOVE;
      tr.order  = tk;
      if(OrderSend(tr,res) && res.retcode==TRADE_RETCODE_DONE)
        return "{\"ok\":true,\"ticket\":" + IntegerToString(tk) + "}";
      return "{\"ok\":false,\"retcode\":" + IntegerToString(res.retcode) + "}";
     }

   if(action == "move_sl")
     {
      ulong  tk    = (ulong)StringToInteger(JsonExtract(req, "ticket"));
      double newSl = StringToDouble(JsonExtract(req, "sl"));
      if(!PositionSelectByTicket(tk))
        return "{\"ok\":false,\"msg\":\"position not found\"}";
      MqlTradeRequest tr = {}; MqlTradeResult res = {};
      tr.action   = TRADE_ACTION_SLTP;
      tr.symbol   = PositionGetString(POSITION_SYMBOL);
      tr.sl       = newSl;
      tr.tp       = PositionGetDouble(POSITION_TP);
      tr.position = tk;
      if(OrderSend(tr,res) && res.retcode==TRADE_RETCODE_DONE)
        return "{\"ok\":true,\"ticket\":" + IntegerToString(tk) + ",\"sl\":" + DoubleToString(newSl,5) + "}";
      return "{\"ok\":false,\"retcode\":" + IntegerToString(res.retcode) + "}";
     }
   
   if(action == "close_trade")
     {
      ulong tk = (ulong)StringToInteger(JsonExtract(req, "ticket"));
      if(!PositionSelectByTicket(tk))
        return "{\"ok\":false,\"msg\":\"position not found\"}";
      long   pt  = PositionGetInteger(POSITION_TYPE);
      string sym = PositionGetString(POSITION_SYMBOL);
      double vol = PositionGetDouble(POSITION_VOLUME);
      double px  = (pt==POSITION_TYPE_BUY) ? SymbolInfoDouble(sym,SYMBOL_BID) : SymbolInfoDouble(sym,SYMBOL_ASK);
      MqlTradeRequest tr = {}; MqlTradeResult res = {};
      tr.action    = TRADE_ACTION_DEAL;
      tr.symbol    = sym;
      tr.volume    = vol;
      tr.type      = (pt==POSITION_TYPE_BUY) ? ORDER_TYPE_SELL : ORDER_TYPE_BUY;
      tr.price     = px;
      tr.position  = tk;
      tr.deviation = 20;
      if(OrderSend(tr,res) && res.retcode==TRADE_RETCODE_DONE)
        return "{\"ok\":true,\"ticket\":" + IntegerToString(tk) + "}";
      return "{\"ok\":false,\"retcode\":" + IntegerToString(res.retcode) + "}";
     }
   
   if(action == "get_recent_deals")
     {
      // Returns all deals (fills + closes) since a given unix timestamp.
      // Used by live_trader.js to detect trades that filled AND closed between heartbeats.
      string sinceStr = JsonExtract(req, "since");
      datetime since  = (sinceStr != "") ? (datetime)StringToInteger(sinceStr)
                                         : (datetime)(TimeCurrent() - 600); // default: last 10 min

      if(!HistorySelect(since, TimeCurrent() + 1))
         return "{\"ok\":false,\"msg\":\"HistorySelect failed\"}";

      int total = HistoryDealsTotal();
      string j = "{\"ok\":true,\"deals\":[";
      bool first = true;
      for(int i = 0; i < total; i++)
        {
         ulong dk = HistoryDealGetTicket(i);
         if(dk == 0) continue;
         long dealType = HistoryDealGetInteger(dk, DEAL_TYPE);
         if(dealType != DEAL_TYPE_BUY && dealType != DEAL_TYPE_SELL) continue; // skip balance/credit
         long entryType = HistoryDealGetInteger(dk, DEAL_ENTRY);
         string entryStr = (entryType == DEAL_ENTRY_IN)    ? "in"
                         : (entryType == DEAL_ENTRY_OUT)   ? "out"
                         :                                   "inout";
         if(!first) j += ",";
         first = false;
         j += "{\"ticket\":"  + IntegerToString(dk)
            + ",\"order\":"   + IntegerToString(HistoryDealGetInteger(dk, DEAL_ORDER))
            + ",\"position\":" + IntegerToString(HistoryDealGetInteger(dk, DEAL_POSITION_ID))
            + ",\"symbol\":\"" + HistoryDealGetString(dk, DEAL_SYMBOL) + "\""
            + ",\"type\":\""  + (dealType==DEAL_TYPE_BUY?"buy":"sell") + "\""
            + ",\"entry\":\"" + entryStr + "\""
            + ",\"volume\":"  + DoubleToString(HistoryDealGetDouble(dk, DEAL_VOLUME), 2)
            + ",\"price\":"   + DoubleToString(HistoryDealGetDouble(dk, DEAL_PRICE),  5)
            + ",\"profit\":"  + DoubleToString(HistoryDealGetDouble(dk, DEAL_PROFIT), 2)
            + ",\"time\":"    + IntegerToString(HistoryDealGetInteger(dk, DEAL_TIME))
            + "}";
        }
      return j + "]}";
     }

   if(action == "dump_history")
     {
      string sym  = JsonExtract(req, "symbol");
      string tfS  = JsonExtract(req, "timeframe");
      string cntS = JsonExtract(req, "count");
      if(sym == "") sym = "XAUUSD";
      if(tfS == "") tfS = "M15";
      int cnt = (cntS != "") ? (int)StringToInteger(cntS) : 5000;

      ENUM_TIMEFRAMES tf = ParseTF(tfS);
      SymbolSelect(sym, true);

      MqlRates rates[];
      int n = CopyRates(sym, tf, 0, cnt, rates);
      if(n <= 0)
        return "{\"ok\":false,\"msg\":\"No data returned. Scroll chart back to load history first.\"}";

      string fname = sym + "_" + tfS + ".csv";
      int fh = FileOpen(fname, FILE_WRITE|FILE_CSV|FILE_COMMON|FILE_ANSI, ',');
      if(fh == INVALID_HANDLE)
        return "{\"ok\":false,\"msg\":\"Cannot open file for writing\"}";

      FileWrite(fh, "time", "open", "high", "low", "close", "volume");
      for(int i = n-1; i >= 0; i--)
        {
         FileWrite(fh,
            IntegerToString(rates[i].time),
            DoubleToString(rates[i].open,  5),
            DoubleToString(rates[i].high,  5),
            DoubleToString(rates[i].low,   5),
            DoubleToString(rates[i].close, 5),
            IntegerToString(rates[i].tick_volume));
        }
      FileClose(fh);

      return "{\"ok\":true,\"file\":\"" + fname + "\",\"bars\":" + IntegerToString(n) + "}";
     }

   return "{\"ok\":false,\"msg\":\"unknown action: " + action + "\"}";
  }

void OnTimer()
  {
   // Check if a command file exists
   if(!FileIsExist(CMD_FILE, FILE_COMMON)) return;
   
   // Read the command
   int fh = FileOpen(CMD_FILE, FILE_READ|FILE_TXT|FILE_COMMON|FILE_ANSI);
   if(fh == INVALID_HANDLE) return;
   string cmd = "";
   while(!FileIsEnding(fh)) cmd += FileReadString(fh);
   FileClose(fh);
   
   if(StringLen(cmd) == 0) return;
   
   // Delete command file immediately (so we don't re-process)
   FileDelete(CMD_FILE, FILE_COMMON);
   
   // Process and write response
   string rsp = ProcessCommand(cmd);
   
   int rh = FileOpen(RSP_FILE, FILE_WRITE|FILE_TXT|FILE_COMMON|FILE_ANSI);
   if(rh != INVALID_HANDLE)
     {
      FileWriteString(rh, rsp);
      FileClose(rh);
      Print("OpenClaw response written: ", rsp);
     }
  }
//+------------------------------------------------------------------+
