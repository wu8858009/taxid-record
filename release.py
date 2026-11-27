"""一鍵發布新版：python release.py "這次改了什麼"

1. 從 web/app.js 讀版本號（VERSION），寫入 web/version.json
2. 打包 exe（build.py）
3. 建立 GitHub Release v版本，上傳 TaxIdRecord-版本.exe
4. 把下載網址、SHA-256 寫進 web/version.json，commit、推送 main 與 gh-pages（網頁版）
   → 網頁版 15 分鐘內自動重新載入；exe 啟動後（或每 6 小時）自動下載、替換並重新啟動

只打包不發布：python release.py --build-only
"""
import hashlib
import json
import re
import shutil
import subprocess
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO = "wu8858009/taxid-record"
NAME = "統編紀錄系統"


def run(*cmd, **kw):
    print(">", " ".join(str(c) for c in cmd))
    return subprocess.run(cmd, cwd=ROOT, check=True, **kw)


def main() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    notes = args[0] if args else ""
    m = re.search(r"const VERSION = '([\d.]+)'", (ROOT / "web" / "app.js").read_text(encoding="utf-8"))
    if not m:
        sys.exit("web/app.js 找不到 VERSION")
    ver = m.group(1)
    vfile = ROOT / "web" / "version.json"
    old = json.loads(vfile.read_text(encoding="utf-8")) if vfile.exists() else {}
    if "--build-only" not in sys.argv and old.get("version") == ver and old.get("sha256"):
        sys.exit(f"v{ver} 已經發布過了：請先把 web/app.js 的 VERSION 加一（index.html、sw.js 的 ?v= 也要加一）")
    # 打包進 exe 的 version.json 只需要版本號（exe 用它判斷自己是哪一版）
    vfile.write_text(json.dumps({"version": ver}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    run(sys.executable, "build.py")
    exe = ROOT / "dist" / f"{NAME}.exe"
    if "--build-only" in sys.argv:
        print(f"\n只打包：{exe}")
        return

    asset = ROOT / "build" / f"TaxIdRecord-{ver}.exe"  # 上傳用英文檔名，避免網址編碼問題
    shutil.copy2(exe, asset)
    data = asset.read_bytes()
    sha, size = hashlib.sha256(data).hexdigest(), len(data)
    tag = f"v{ver}"
    body = (notes or f"統編紀錄系統 v{ver}") + "\n\n已安裝的 exe 會自動下載這一版並重新啟動；第一次安裝請下載 TaxIdRecord-*.exe（可改名為 統編紀錄系統.exe）。"
    exists = subprocess.run(["gh", "release", "view", tag, "--repo", REPO], cwd=ROOT, capture_output=True).returncode == 0
    if exists:
        run("gh", "release", "upload", tag, str(asset), "--clobber", "--repo", REPO)
    else:
        run("gh", "release", "create", tag, str(asset), "--repo", REPO, "--title", f"{NAME} v{ver}", "--notes", body)

    info = {
        "version": ver,
        "notes": notes,
        "date": date.today().isoformat(),
        "exe": f"https://github.com/{REPO}/releases/download/{tag}/{asset.name}",
        "sha256": sha,
        "size": size,
    }
    vfile.write_text(json.dumps(info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    run("git", "add", "-A")
    if subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=ROOT).returncode:
        run("git", "commit", "-q", "-m", f"release v{ver}" + (f"：{notes}" if notes else ""))
    run("git", "push", "origin", "main")
    subprocess.run(["git", "branch", "-D", "gh-pages"], cwd=ROOT, capture_output=True)
    run("git", "subtree", "split", "--prefix", "web", "-b", "gh-pages")
    run("git", "push", "origin", "gh-pages")
    print(f"\n發布完成 v{ver}\n  exe：{info['exe']}\n  SHA-256：{sha}\n  網頁版：https://wu8858009.github.io/taxid-record/")


if __name__ == "__main__":
    main()
