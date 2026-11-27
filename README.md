# 統編紀錄系統

記錄公司統一編號與發票抬頭。網頁版（PWA，可加到手機主畫面）和 Windows 桌面版（exe）共用同一套畫面。

## 功能
- 輸入統編即時檢查碼驗證（財政部 112 年新規則：可被 5 整除）
- 輸入正確統編自動帶入公司名稱、負責人、地址、登記狀態（歇業／解散會標紅）
- 搜尋統編、名稱、電話、聯絡人、地址、備註；Enter 直接複製第一筆統編
- 紀錄裡沒有的公司 → 一鍵「到經濟部資料搜尋」，找到後直接加入
- 點統編或名稱就複製；記錄使用次數，依最近使用／最常使用排序；★ 常用置頂
- 分類標籤篩選、大字顯示（給客人或同事看）
- 匯出 Excel（統編保留開頭 0）、匯入 Excel／CSV（自動辨識欄位、補回被 Excel 吃掉的 0、Big5 CSV 也可）
- 批次更新公司資料、JSON 完整備份／還原
- 大字顯示附 Code 128 條碼／QR Code（收銀掃描槍可讀）（v1.3）
- 重複資料檢查：名稱相同、簡稱、統編打錯一碼、同電話＋同地址，可一鍵合併或標記「不是重複」（v1.3）
- 每週自動檢查歇業：雲端每週一 08:00 查詢所有統編，狀態變歇業／解散或登記名稱改變就寄 Email（v1.3，需在 Apps Script 執行 setupWeekly 授權）

## Google 雲端同步（v1.1）
- 工具 → Google 雲端同步：輸入雲端網址與同步密碼（第一次連線時設定），電腦與手機自動同步
- 資料存在 Google 試算表「統編紀錄 雲端資料」的「統編紀錄」分頁，可直接在試算表修改或新增；要刪除請在「已刪除」填「是」
- 後端程式：cloud/Code.gs（clasp 管理，.clasp.json 不進版控）。更新：`cd cloud && clasp push --force && clasp update-deployment <部署ID>`
- 測試請用模擬後端，不要對正式網址送 ping（第一次 ping 會設定密碼）

## 資料位置
- 網頁版：該裝置瀏覽器的 localStorage（換手機前請先備份）
- 桌面版：`%APPDATA%\TaxIdRecord\data.json`，每天自動備份到 `backups\`（保留 30 份）

## 公司資料來源
- 主要：g0v 公司資料 API（company.g0v.ronny.tw，資料來自經濟部商工登記公示資料）
- 桌面版備援：經濟部商工登記 API（data.gcis.nat.gov.tw）

## 自動更新（v1.4）
- 網頁版：每 15 分鐘與切回畫面時檢查 version.json，有新版就在沒有操作時自動重新載入
- exe：啟動後與每 6 小時檢查一次，從 GitHub Release 下載新版並驗證 SHA-256，倒數 10 秒（操作中會等）後自動換檔並重新啟動；舊版備份在 `%APPDATA%\TaxIdRecord\update\previous.exe`，紀錄在 `update.log`
- 發布新版：改 web/app.js 的 VERSION（index.html、sw.js 的 `?v=` 也加一）→ `python release.py "這次改了什麼"`
- 測試：`TAXID_UPDATE_URL=http://127.0.0.1:埠/version.json`、`TAXID_UPDATE_DELAY=1`（允許本機網址）

## 開發
- 網頁：`cd web && python -m http.server 8803` → http://127.0.0.1:8803/
- 桌面：`python desktop/main.py`
- 打包：`python build.py` → `dist\統編紀錄系統.exe`
- 自我測試：設定 `TAXID_DATA=<資料夾>`、`TAXID_SELFTEST=<結果.json>`、`TAXID_EXPORT_DIR=<資料夾>` 後執行 exe
- 修改 web/ 後：index.html 與 sw.js 的 `?v=` 和 CACHE 版本要一起加 1，再重新打包
