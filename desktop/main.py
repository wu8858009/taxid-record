"""統編紀錄系統 — Windows 桌面版（pywebview + WebView2，資料存 %APPDATA%\\TaxIdRecord）"""
import base64
import ctypes
import datetime as dt
import functools
import json
import os
import ssl
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import webview

APP_TITLE = "統編紀錄系統"

if getattr(sys, "frozen", False):
    WEB_DIR = Path(sys._MEIPASS) / "web"
else:
    WEB_DIR = Path(__file__).resolve().parent.parent / "web"

DATA_DIR = Path(os.environ.get("TAXID_DATA") or Path(os.environ.get("APPDATA", Path.home())) / "TaxIdRecord")
DATA_FILE = DATA_DIR / "data.json"
BACKUP_DIR = DATA_DIR / "backups"
KEEP_BACKUPS = 30
FILE_TYPES = {
    ".xlsx": "Excel 活頁簿 (*.xlsx)",
    ".json": "JSON 備份 (*.json)",
}
GCIS = "https://data.gcis.nat.gov.tw/od/data/api/5F64D864-61CB-4D0D-8AD9-492047CC1EA6"

_window = None


class Api:
    """給網頁呼叫的介面（window.pywebview.api.*）"""

    def load(self):
        if not DATA_FILE.exists():
            return ""
        return DATA_FILE.read_text(encoding="utf-8")

    def save(self, text):
        try:
            json.loads(text)  # 不寫入損壞的內容
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            tmp = DATA_FILE.with_suffix(".tmp")
            tmp.write_text(text, encoding="utf-8")
            os.replace(tmp, DATA_FILE)
            _daily_backup(text)
            return True
        except Exception as e:  # noqa: BLE001 - 錯誤訊息回傳給網頁顯示
            return f"{type(e).__name__}: {e}"

    def data_path(self):
        return str(DATA_FILE)

    def open_url(self, url):
        """用預設瀏覽器開啟 Google 試算表（只允許 Google 網址）"""
        if not str(url).startswith("https://docs.google.com/"):
            return False
        return webbrowser.open(url)

    def lookup(self, no):
        """備援查詢：直接問經濟部商工登記 API（g0v 連不上時用）"""
        no = "".join(c for c in str(no) if c.isdigit())
        if len(no) != 8:
            return None
        q = urllib.parse.urlencode({"$format": "json", "$filter": f"Business_Accounting_NO eq {no}", "$skip": 0, "$top": 1})
        try:
            req = urllib.request.Request(f"{GCIS}?{q}", headers={"User-Agent": "Mozilla/5.0 TaxIdRecord"})
            ctx = ssl.create_default_context()
            # 政府網站憑證缺 Subject Key Identifier，Python 3.13 的嚴格模式會擋；只關嚴格旗標，憑證照樣驗證
            ctx.verify_flags &= ~getattr(ssl, "VERIFY_X509_STRICT", 0)
            with urllib.request.urlopen(req, timeout=10, context=ctx) as r:
                body = r.read().decode("utf-8", "replace").strip()
            data = json.loads(body) if body else []
            return data[0] if data else None
        except Exception as e:  # noqa: BLE001
            return {"error": f"{type(e).__name__}: {e}"}

    def export_file(self, b64, filename):
        """另存新檔（Excel 或 JSON 備份）；回傳儲存路徑，取消時回傳空字串"""
        ext = Path(filename).suffix.lower()
        docs = Path.home() / "Documents"
        out = os.environ.get("TAXID_EXPORT_DIR")  # 自我測試時不跳對話框
        if out:
            res = str(Path(out) / filename)
        else:
            res = _window.create_file_dialog(
                webview.FileDialog.SAVE,
                directory=str(docs if docs.exists() else Path.home()),
                save_filename=filename,
                file_types=(FILE_TYPES.get(ext, "所有檔案 (*.*)"),),
            )
        if not res:
            return ""
        path = Path(res[0] if isinstance(res, (list, tuple)) else res)
        if ext and path.suffix.lower() != ext:
            path = path.with_suffix(ext)
        path.write_bytes(base64.b64decode(b64))
        return str(path)


def _daily_backup(text):
    """每天保留一份資料快照，最多 KEEP_BACKUPS 份"""
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    (BACKUP_DIR / f"data_{dt.date.today():%Y%m%d}.json").write_text(text, encoding="utf-8")
    for old in sorted(BACKUP_DIR.glob("data_*.json"))[:-KEEP_BACKUPS]:
        old.unlink(missing_ok=True)


class _QuietHandler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript", ".webmanifest": "application/manifest+json"}

    def log_message(self, *args):  # --windowed 時沒有 stderr
        pass


def _serve_web():
    """只綁本機的靜態伺服器（pywebview 會把 file://...?desktop=1 的問號編碼掉，所以不用 file://）"""
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(_QuietHandler, directory=str(WEB_DIR)))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{httpd.server_address[1]}/index.html?desktop=1"


def _single_instance():
    if os.environ.get("TAXID_DATA"):
        return True  # 測試用的獨立資料夾不受限制
    ctypes.windll.kernel32.CreateMutexW(None, False, "TaxIdRecord_SingleInstance")
    if ctypes.windll.kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
        ctypes.windll.user32.MessageBoxW(None, "程式已經在執行中。", APP_TITLE, 0x40)
        return False
    return True


def _selftest(out_path):
    """TAXID_SELFTEST=<結果檔>：啟動後自動操作畫面、寫出結果並關閉"""
    result = {"ok": False}
    js = _window.evaluate_js
    try:
        _window.events.loaded.wait(30)
        for _ in range(100):
            if js("!!(window.__taxid && window.__taxid.ready)"):
                break
            time.sleep(0.2)
        # 新增一筆：輸入統編 → 自動查詢帶入公司名稱 → 儲存
        js("document.querySelector('[data-act=add]').click()")
        time.sleep(0.3)
        js("(() => { const i = document.querySelector('#f-no'); i.value = '22099131'; i.dispatchEvent(new Event('input', {bubbles: true})); })()")
        for _ in range(60):
            name = js("document.querySelector('#f-name') && document.querySelector('#f-name').value")
            if name:
                break
            time.sleep(0.25)
        result["lookup_name"] = name
        result["valid_msg"] = js("document.querySelector('#f-st').innerText")
        js("document.querySelector('#f-tags').value = '客戶'; document.querySelector('.modal form').requestSubmit()")
        time.sleep(0.3)
        # 匯入表格（含 Excel 吃掉開頭 0 的統編）
        result["import"] = js("window.__taxid.importRows([['統一編號','公司名稱','電話','分類'],['04595257','測試商行','02-1234','廠商'],['4595257','重複','',''],['84182118','碧潭股份有限公司','','廠商'],['123','壞資料','','']])")
        # 備援查詢（Python 直接問經濟部）
        result["gcis"] = Api().lookup("22099131")
        result["gcis_ok"] = bool(result["gcis"] and result["gcis"].get("Company_Name"))
        # 經濟部網站本身當機（HTTP 5xx）不算程式錯誤，只記錄
        result["gcis_down"] = bool(result["gcis"] and "HTTP Error 5" in str(result["gcis"].get("error", "")))
        # 搜尋 + Enter 複製
        js("(() => { const q = document.querySelector('#q'); q.value = '碧潭'; q.dispatchEvent(new Event('input', {bubbles: true})); })()")
        time.sleep(0.3)
        result["search_rows"] = js("document.querySelectorAll('#list .item').length")
        js("document.querySelector('#q').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))")
        time.sleep(0.3)
        result["toast"] = js("document.querySelector('#toast').innerText")
        js("window.__taxid.flush()")
        time.sleep(0.8)
        saved = json.loads(DATA_FILE.read_text(encoding="utf-8"))
        result["saved"] = [(x["no"], x["name"], x["uses"]) for x in saved["items"]]
        # 匯出 Excel
        js("window.__taxid.exportXlsx()")
        exp = Path(os.environ.get("TAXID_EXPORT_DIR", "."))
        xl = None
        for _ in range(40):
            xl = next(iter(exp.glob("*.xlsx")), None)
            if xl:
                break
            time.sleep(0.25)
        result["xlsx"] = str(xl) if xl else None
        result["window"] = [_window.width, _window.height]
        nos = {x[0] for x in result["saved"]}
        result["ok"] = bool(
            result["lookup_name"] == "台灣積體電路製造股份有限公司" and result["import"] == {"add": 2, "upd": 0}
            and nos == {"22099131", "04595257", "84182118"} and result["search_rows"] == 1 and "84182118" in (result["toast"] or "")
            and any(x[0] == "84182118" and x[2] == 1 for x in result["saved"]) and result["xlsx"] and (result["gcis_ok"] or result["gcis_down"])
        )
    except Exception as e:  # noqa: BLE001
        result["error"] = repr(e)
    Path(out_path).write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    _window.destroy()


def _fit_screen(w=1180, h=820):
    """視窗大小不超過螢幕工作區，並置中"""
    try:
        wa = webview.screens[0].frame
        w, h = min(w, wa.Width - 40), min(h, wa.Height - 40)
        return dict(width=w, height=h, x=wa.X + (wa.Width - w) // 2, y=wa.Y + (wa.Height - h) // 2)
    except Exception:  # noqa: BLE001
        return dict(width=w, height=h)


def main():
    global _window
    if not _single_instance():
        return
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    url = _serve_web()
    _window = webview.create_window(APP_TITLE, url, js_api=Api(), min_size=(400, 560), text_select=True, **_fit_screen())
    selftest = os.environ.get("TAXID_SELFTEST")
    kwargs = dict(private_mode=False, storage_path=str(DATA_DIR / "webview"), gui="edgechromium")
    if selftest:
        webview.start(_selftest, (selftest,), **kwargs)
    else:
        webview.start(**kwargs)


if __name__ == "__main__":
    main()
