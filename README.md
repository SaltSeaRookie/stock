# 台股看盤

這是一個以台股為主的看盤網頁，版面參考 [玩股網](https://www.wantgoo.com/stock)，並附上[鉅亨網的法人目標價](https://www.cnyes.com/twstock/board/ratediff.aspx)。

## 功能

- **自選股**：預設為台股前十大權值股（台積電、鴻海、聯發科、台達電、廣達、日月光投控、中信金、富邦金、中華電、國泰金）。
  - 可用代號或名稱搜尋並加入，也可移除，或一鍵「恢復預設」。
  - 清單存在瀏覽器的 localStorage，重新整理後仍會保留。
- **即時報價**：每 10 秒自動更新，紅漲綠跌，價格變動時會閃爍，漲跌停會標色。欄位可排序。
- **大盤指數**：加權指數、櫃買指數。
- **K 線圖**：當日、5 日、1 月、3 月、6 月、1 年、2 年、5 年，附 MA5、MA20、MA60、成交量，並以虛線標出最新的法人目標價。
- **法人目標價（中文顯示）**：
  - 個股頁：最新、平均、最高、最低目標價，與現價的差距，以及歷次評等明細。
  - 總表：近 1 月、3 月或 6 月的全部評等，可依代號、名稱或券商篩選，也可依評等篩選、只看自選股、依欄位排序，並一鍵加入自選。
  - 英文的券商名稱與評等會自動轉為中文，例如 Goldman Sachs → 高盛、Outperform → 優於大盤、Overweight → 加碼。
- 支援深色與淺色主題，手機版面也可使用。

## 啟動

需要 Node.js 18 以上，不需安裝任何套件：

```bash
npm start
```

接著打開 http://localhost:3000 。要換連接埠可設定 `PORT=8080 npm start`。

若在必須透過 HTTPS proxy 才能連外的環境（Node 22.21+），請加上 `NODE_USE_ENV_PROXY=1`。

## 資料來源

| 資料 | 來源 |
| --- | --- |
| 即時報價 | 證交所基本市況報導 (mis.twse.com.tw)；失敗時自動改用 Yahoo Finance |
| K 線、指數備援 | Yahoo Finance chart API |
| 股票名稱與搜尋 | 證交所每日收盤行情、櫃買中心 OpenAPI |
| 法人目標價 | 鉅亨網「國外法人(QFII)個股評等統計」，自動抓取全部分頁，快取 30 分鐘 |

所有外部請求都由 `server.js` 代理，以避開瀏覽器的 CORS 限制。資料僅供參考，不構成投資建議。

## 檔案結構

```
server.js            後端：API 代理、鉅亨網目標價解析與中文化
public/index.html    頁面
public/app.js        前端邏輯（自選股、報價、K 線、目標價）
public/style.css     樣式（深色/淺色）
public/vendor/       TradingView Lightweight Charts v4.1.3（Apache-2.0）
```
