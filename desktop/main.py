"""統編紀錄系統 — Windows 桌面版（pywebview + WebView2，資料存 %APPDATA%\\TaxIdRecord）"""
import base64
import ctypes
import datetime as dt
import functools
import hashlib
import json
import os
import re
import ssl
import subprocess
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

# 自動更新：網頁版的 version.json 寫著最新版號與 exe 下載網址（GitHub Release）、SHA-256
UPDATE_URL = os.environ.get("TAXID_UPDATE_URL") or "https://wu8858009.github.io/taxid-record/version.json"
RELEASE_PREFIX = "https://github.com/wu8858009/taxid-record/releases/download/"
UPDATE_DIR = DATA_DIR / "update"
UPDATE_LOG = DATA_DIR / "update.log"
UPDATE_TEST = bool(os.environ.get("TAXID_UPDATE_URL"))  # 測試用：允許本機網址、原始碼執行
_update = {"ready": None}

_window = None


def _log(msg):
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        if UPDATE_LOG.exists() and UPDATE_LOG.stat().st_size > 200_000:
            UPDATE_LOG.write_text("", encoding="utf-8")
        with UPDATE_LOG.open("a", encoding="utf-8") as f:
            f.write(f"{dt.datetime.now():%Y-%m-%d %H:%M:%S} [{os.getpid()}] {msg}\n")
    except OSError:
        pass


def current_version():
    try:
        return str(json.loads((WEB_DIR / "version.json").read_text(encoding="utf-8"))["version"])
    except Exception:  # noqa: BLE001
        return "0"


def _vt(v):
    n = [int(x) for x in re.findall(r"\d+", str(v))][:4]
    return tuple(n + [0] * (4 - len(n)))


def _ssl_ctx():
    ctx = ssl.create_default_context()
    ctx.verify_flags &= ~getattr(ssl, "VERIFY_X509_STRICT", 0)
    return ctx


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _check_update():
    """查詢最新版；有新版就下載到 %APPDATA%\\TaxIdRecord\\update 並驗證 SHA-256，完成後通知畫面"""
    if not getattr(sys, "frozen", False) and not UPDATE_TEST:
        return  # 原始碼執行時不自動更新
    req = urllib.request.Request(f"{UPDATE_URL}?t={int(time.time())}", headers={"User-Agent": "TaxIdRecord-Updater", "Cache-Control": "no-cache"})
    with urllib.request.urlopen(req, timeout=15, context=_ssl_ctx()) as r:
        info = json.loads(r.read().decode("utf-8"))
    v, cur = str(info.get("version", "")), current_version()
    if _vt(v) <= _vt(cur):
        _log(f"檢查更新：已是最新版 v{cur}")
        return
    url, sha, size = str(info.get("exe") or ""), str(info.get("sha256") or "").lower(), int(info.get("size") or 0)
    if not sha or not (url.startswith(RELEASE_PREFIX) or (UPDATE_TEST and url.startswith("http://127.0.0.1:"))):
        _log(f"新版 v{v} 的下載資訊不完整或網址不在允許範圍，略過")
        return
    UPDATE_DIR.mkdir(parents=True, exist_ok=True)
    dest = UPDATE_DIR / f"TaxIdRecord-{v}.exe"
    if not (dest.exists() and _sha256(dest) == sha):
        _log(f"下載新版 v{v}：{url}")
        tmp = dest.with_suffix(".part")
        h, got = hashlib.sha256(), 0
        req = urllib.request.Request(url, headers={"User-Agent": "TaxIdRecord-Updater"})
        with urllib.request.urlopen(req, timeout=60, context=_ssl_ctx()) as r, tmp.open("wb") as f:
            for chunk in iter(lambda: r.read(1 << 16), b""):
                f.write(chunk); h.update(chunk); got += len(chunk)
        if h.hexdigest() != sha or (size and got != size):
            tmp.unlink(missing_ok=True)
            _log(f"新版 v{v} 驗證失敗（SHA-256 或大小不符），已刪除")
            return
        os.replace(tmp, dest)
    for old in UPDATE_DIR.glob("TaxIdRecord-*.exe"):  # 清掉更舊的下載
        if old != dest:
            old.unlink(missing_ok=True)
    _update["ready"] = {"version": v, "path": str(dest), "notes": str(info.get("notes") or "")}
    _log(f"新版 v{v} 已下載並驗證，等待重新啟動")
    _notify_update()


def _notify_update():
    u = _update["ready"]
    if u and _window:
        _window.evaluate_js(f"window.__taxidUpdate && window.__taxidUpdate({json.dumps(u['version'])}, {json.dumps(u['notes'])})")


def _update_loop():
    """啟動後 8 秒檢查一次，之後每 6 小時；已下載但使用者按「稍後」的話每 30 分鐘再提醒"""
    _window.events.loaded.wait(60)
    marker = UPDATE_DIR / "updated.json"
    try:  # 剛更新完：顯示提示
        m = json.loads(marker.read_text(encoding="utf-8"))
        marker.unlink(missing_ok=True)
        if m.get("to") == current_version():
            _log(f"已更新：v{m.get('from')} → v{m.get('to')}")
            time.sleep(1.5)
            _window.evaluate_js(f"setTimeout(() => window.__taxid && document.querySelector('#toast') && (() => {{ const t = document.querySelector('#toast'); t.textContent = '✓ 已自動更新到 v{m.get('to')}'; t.className = 'toast ok'; t.hidden = false; setTimeout(() => t.hidden = true, 5000); }})(), 300)")
    except (OSError, ValueError):
        pass
    time.sleep(float(os.environ.get("TAXID_UPDATE_DELAY", 8)))
    while True:
        if _update["ready"]:
            _notify_update()
            time.sleep(1800)
            continue
        try:
            _check_update()
        except Exception as e:  # noqa: BLE001 - 沒網路等，下次再試
            _log(f"檢查更新失敗：{type(e).__name__}: {e}")
        if not _update["ready"]:
            time.sleep(float(os.environ.get("TAXID_UPDATE_EVERY", 6 * 3600)))


def _ps_quote(s):
    return "'" + str(s).replace("'", "''") + "'"


def _apply_update():
    """寫好資料後呼叫：交給 PowerShell 等本程式結束 → 備份舊 exe → 換成新版 → 重新啟動"""
    u = _update["ready"]
    if not u:
        return "沒有可安裝的新版"
    target = os.environ.get("TAXID_UPDATE_TARGET") or (sys.executable if getattr(sys, "frozen", False) else "")
    if not target:
        return "原始碼執行中，請改用打包好的 exe"
    (UPDATE_DIR / "updated.json").write_text(json.dumps({"from": current_version(), "to": u["version"]}), encoding="utf-8")
    script = f"""
$src = {_ps_quote(u['path'])}; $dst = {_ps_quote(target)}; $log = {_ps_quote(UPDATE_LOG)}; $bak = {_ps_quote(UPDATE_DIR / 'previous.exe')}
function L($m) {{ Add-Content -LiteralPath $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' [updater] ' + $m) -Encoding UTF8 }}
$ok = $false
for ($i = 0; $i -lt 120; $i++) {{
  try {{
    Copy-Item -LiteralPath $dst -Destination $bak -Force -ErrorAction SilentlyContinue
    Copy-Item -LiteralPath $src -Destination $dst -Force -ErrorAction Stop
    $ok = $true; break
  }} catch {{ Start-Sleep -Milliseconds 500 }}
}}
if ($ok) {{ L ('replaced ' + $dst); Start-Process -FilePath $dst -WorkingDirectory (Split-Path -LiteralPath $dst) }}
else {{ L 'cannot overwrite, starting from update folder'; Start-Process -FilePath $src }}
"""
    enc = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    cmd = ["powershell", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-EncodedCommand", enc]
    # PowerShell 需要主控台：用隱藏主控台（CREATE_NO_WINDOW），不能用 DETACHED_PROCESS（會直接結束）。
    # 加 CREATE_BREAKAWAY_FROM_JOB，避免本程式結束時被一起關掉；不允許脫離時改用一般方式。
    # PyInstaller onefile 會把自己的暫存資料夾等資訊放在環境變數；不清掉的話，新 exe 會以為自己是舊程式的子程序而卡住
    env = {k: v for k, v in os.environ.items() if not (k.startswith("_PYI") or k.startswith("_MEI") or k == "_MEIPASS2")}
    env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    io = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, env=env)
    base = 0x08000000 | 0x00000200  # CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    try:
        subprocess.Popen(cmd, creationflags=base | 0x01000000, **io)
    except OSError:
        subprocess.Popen(cmd, creationflags=base, **io)
    _log(f"開始更新到 v{u['version']}，關閉程式")
    threading.Timer(0.4, _window.destroy).start()
    return True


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

    def apply_update(self):
        try:
            return _apply_update()
        except Exception as e:  # noqa: BLE001
            _log(f"更新失敗：{e!r}")
            return f"{type(e).__name__}: {e}"

    def version(self):
        return current_version()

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
    _log(f"啟動 v{current_version()}　{sys.executable if getattr(sys, 'frozen', False) else 'source'}")
    if selftest:
        webview.start(_selftest, (selftest,), **kwargs)
    else:
        webview.start(lambda: threading.Thread(target=_update_loop, daemon=True).start(), **kwargs)


if __name__ == "__main__":
    main()
