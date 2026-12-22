#!/usr/bin/env python3
"""
115 TV 端扫码登录：生成 TV 端二维码 → 轮询确认 → 写入 backup-cookie.txt。

复用 backup-p115.py 的 Fail-Closed 国内直连环境（禁代理、绑定物理网卡、
Fake-IP 自动走国内 DoH），登录态同样 100% 不经过 xgCloud 隧道。

用法：
  /Users/lastshrek/.local/share/p115venv/bin/python scripts/login-115-tv.py
"""
import importlib.util
import json
import os
import sys
import time
from pathlib import Path

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(SCRIPT_DIR)
spec = importlib.util.spec_from_file_location("backup_p115", os.path.join(SCRIPT_DIR, "backup-p115.py"))
bp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bp)  # 施加禁代理 / 物理网卡绑定 / DoH 防护

OPENER = bp._DOH_OPENER
QR_PATH = os.path.join(ROOT, "work", "115-tv-login-qr.png")
COOKIE_PATH = os.path.expanduser("~/.config/115/backup-cookie.txt")
TIMEOUT_SEC = 300


def get_json(url, data=None, headers=None, timeout=15):
    req = bp._urlreq.Request(url, data=data, headers=headers or {"Accept": "application/json"})
    with OPENER.open(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def save_cookie(cookie_dict):
    order = ("UID", "CID", "SEID", "KID")
    parts = [f"{k}={cookie_dict[k]}" for k in order if cookie_dict.get(k)]
    for k, v in cookie_dict.items():
        if k not in order and v:
            parts.append(f"{k}={v}")
    cookie = "; ".join(parts)
    path = Path(COOKIE_PATH)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(cookie + "\n")
    return cookie


def main():
    tok = get_json("https://qrcodeapi.115.com/api/1.0/web/1.0/token/")
    if not tok.get("state") or not tok.get("data"):
        print(f"获取二维码 token 失败: {tok}", flush=True)
        return 1
    d = tok["data"]
    uid, tm, sign = d["uid"], d["time"], d["sign"]
    print(f"二维码已生成（TV 端绑定），用「115生活」手机 App 扫一扫并确认：{d.get('qrcode')}", flush=True)

    os.makedirs(os.path.dirname(QR_PATH), exist_ok=True)
    with OPENER.open(f"https://qrcodeapi.115.com/api/1.0/web/1.0/qrcode?uid={uid}", timeout=10) as r:
        png = r.read()
    with open(QR_PATH, "wb") as f:
        f.write(png)
    print(f"QR_PNG={QR_PATH}", flush=True)

    deadline = time.time() + TIMEOUT_SEC
    last_status = None
    while time.time() < deadline:
        try:
            # get/status 是长轮询（服务端会挂起约 30 秒等状态变化），超时须大于 30s。
            st = get_json(
                f"https://qrcodeapi.115.com/get/status/?uid={uid}&time={tm}&sign={sign}&_={int(time.time() * 1000)}",
                timeout=40,
            )
            status = (st.get("data") or {}).get("status")
            if status != last_status:
                print(f"扫码状态: {status}", flush=True)
                last_status = status
            if status == 2:
                body = bp._urlparse.urlencode({"account": uid, "app": "tv"}).encode("utf-8")
                login = get_json(
                    "https://passportapi.115.com/app/1.0/tv/1.0/login/qrcode/",
                    data=body,
                    headers={"Content-Type": "application/x-www-form-urlencoded"},
                )
                ck = ((login.get("data") or {}).get("cookie")) or {}
                if not ck.get("UID") or not ck.get("CID") or not ck.get("SEID"):
                    print(f"登录响应缺少 cookie: {login}", flush=True)
                    return 1
                save_cookie(ck)
                client = bp.P115Client("; ".join(f"{k}={v}" for k, v in ck.items()))
                check = client.fs_files({"cid": 0, "limit": 1, "show_dir": 1})
                if not isinstance(check, dict) or not check.get("state"):
                    print(f"写入后鉴权未通过: {check}", flush=True)
                    return 1
                print(f"115 TV 登录成功，cookie 已写入 {COOKIE_PATH}（鉴权通过）", flush=True)
                return 0
            if status in (-1, -2):
                print("二维码已过期或被取消，请重新运行", flush=True)
                return 1
        except Exception as e:
            print(f"轮询异常（继续等待）: {e}", flush=True)
        time.sleep(2)
    print("等待扫码超时", flush=True)
    return 1


if __name__ == "__main__":
    sys.exit(main())
