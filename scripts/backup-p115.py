#!/usr/bin/env python3
"""
直连 115 的批量备份（绕开 OpenList）。

为什么不用 OpenList：其 v4.2.9 的 115 驱动在上传 GB 级文件时会在
hybrid_cache 里段错误崩溃，且 WebDAV PUT 不可续传，大文件永远传不完。
这里直接用 p115client 的分片上传接口。

与应用共享 upload-state.json（键为本地绝对路径），所以两边不会重复传。

用法：
  python3 scripts/backup-p115.py --dry-run
  python3 scripts/backup-p115.py
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path

for _s in (sys.stdout, sys.stderr):
    try:
        if hasattr(_s, "reconfigure"):
            _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

# 硬性约束：115 备份 100% 走国内物理网卡直连，绝不回退代理 / TUN（Fail-Closed）。
# 清空代理环境变量并显式 NO_PROXY=*，不读取 macOS 系统代理。
for _k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
    os.environ.pop(_k, None)
os.environ["NO_PROXY"] = "*"
os.environ["no_proxy"] = "*"

import ipaddress as _ipaddr
import re as _re
import socket as _socket
import subprocess as _subprocess
import urllib.parse as _urlparse
import urllib.request as _urlreq

# Fake-IP（xgCloud / sing-box DNS 劫持）与不可作为真实目标的网段。
_FAKE_NETS = (
    _ipaddr.ip_network("28.0.0.0/8"),
    _ipaddr.ip_network("198.18.0.0/15"),
    _ipaddr.ip_network("100.64.0.0/10"),
    _ipaddr.ip_network("240.0.0.0/4"),
)
_BAD_NETS = _FAKE_NETS + (
    _ipaddr.ip_network("0.0.0.0/8"),
    _ipaddr.ip_network("10.0.0.0/8"),
    _ipaddr.ip_network("127.0.0.0/8"),
    _ipaddr.ip_network("169.254.0.0/16"),
    _ipaddr.ip_network("172.16.0.0/12"),
    _ipaddr.ip_network("192.168.0.0/16"),
    _ipaddr.ip_network("224.0.0.0/4"),
)


def _ip_of(addr):
    return addr[0] if isinstance(addr, (tuple, list)) and addr else str(addr or "")


def _parse_ipv4(s):
    try:
        return _ipaddr.IPv4Address(str(s))
    except Exception:
        return None


def _is_fake_ip(s):
    ip = _parse_ipv4(s)
    return ip is not None and any(ip in net for net in _FAKE_NETS)


def _is_real_public_ipv4(s):
    ip = _parse_ipv4(s)
    return ip is not None and not any(ip in net for net in _BAD_NETS)


def _physical_ifindex():
    """用系统默认路由找出真正的物理出口，排除虚拟接口。"""
    out = _subprocess.check_output(["route", "-n", "get", "default"], text=True)
    m = _re.search(r"interface:\s*(\S+)", out)
    if not m:
        raise RuntimeError("找不到默认路由接口")
    name = m.group(1)
    if name.startswith(("utun", "ppp", "lo", "gif", "ipsec", "bridge")):
        raise RuntimeError(f"默认路由是虚拟接口 {name}，拒绝绑定")
    return _socket.if_nametoindex(name)


# Windows 没有 xgCloud TUN，默认路由就是物理网卡；macOS 找不到物理出口直接失败退出，
# 绝不降级放行（否则 35GB 上传会走 utun0 吃掉订阅流量）。
if os.name == "nt":
    _UP_IF_IDX = None
else:
    _UP_IF_IDX = _physical_ifindex()

if _UP_IF_IDX is not None:
    _orig_socket_init = _socket.socket.__init__

    def _bound_socket_init(self, family=_socket.AF_INET, type=_socket.SOCK_STREAM,
                           proto=0, fileno=None):
        _orig_socket_init(self, family, type, proto, fileno)
        try:
            if family == _socket.AF_INET:
                self.setsockopt(_socket.IPPROTO_IP, 25, _UP_IF_IDX)
            elif family == _socket.AF_INET6:
                self.setsockopt(_socket.IPPROTO_IPV6, 125, _UP_IF_IDX)
        except OSError:
            pass  # 某些 socket 类型不支持绑定时，维持原行为

    _socket.socket.__init__ = _bound_socket_init

# 国内 DoH（走已绑定物理网卡的 socket，绕开系统 DNS Fake-IP 与系统代理）。
_DOH_SERVERS = ("223.5.5.5", "1.12.12.12")
_DOH_OPENER = _urlreq.build_opener(_urlreq.ProxyHandler({}))
_DOH_CACHE = {}
_DOH_TTL = 300


def _doh_resolve(host):
    now = time.time()
    hit = _DOH_CACHE.get(host)
    if hit and hit[1] > now:
        return hit[0]
    errors = []
    for server in _DOH_SERVERS:
        try:
            url = f"https://{server}/resolve?name={_urlparse.quote(host)}&type=A"
            req = _urlreq.Request(url, headers={"Accept": "application/dns-json"})
            with _DOH_OPENER.open(req, timeout=5) as r:
                data = json.loads(r.read().decode("utf-8"))
            ips = [a["data"] for a in data.get("Answer", [])
                   if a.get("type") == 1 and _is_real_public_ipv4(a.get("data", ""))]
            if ips:
                ttl = min(int(data.get("TTL", 0) or _DOH_TTL), _DOH_TTL)
                _DOH_CACHE[host] = (ips, now + max(ttl, 30))
                return ips
            errors.append(f"{server}: 无真实公网 A 记录")
        except Exception as e:
            errors.append(f"{server}: {e}")
    raise _socket.gaierror(f"国内 DoH 解析失败，禁止回退 Fake-IP/代理: {host}; " + "; ".join(errors))


_orig_getaddrinfo = _socket.getaddrinfo


def _guarded_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    res = _orig_getaddrinfo(host, port, family, type, proto, flags)
    if not host or _is_real_public_ipv4(host) or (flags & _socket.AI_PASSIVE):
        return res
    # 只有系统返回 Fake-IP 时才改用国内 DoH；两个 DoH 都失败会直接抛 gaierror。
    if not any(_is_fake_ip(_ip_of(item[4])) for item in res):
        return res
    ips = _doh_resolve(host)
    out = []
    for ip in ips:
        for item in res:
            sockaddr = item[4]
            out.append((_socket.AF_INET, item[1], item[2], item[3], (ip, sockaddr[1])))
    return out


_socket.getaddrinfo = _guarded_getaddrinfo

from p115client import P115Client

def data_dir():
    """与录制 App 一致的数据目录，可用 LR_ROOT 覆盖。"""
    override = os.environ.get("LR_ROOT")
    if override:
        return os.path.abspath(override)
    if os.name == "nt":
        repo_root = Path(__file__).resolve().parent.parent
        if (repo_root / "config.json").is_file() or (repo_root / "package.json").is_file():
            return str(repo_root)
        portable = os.path.join(os.path.expanduser("~"), "live-auto-recorder")
        if os.path.isdir(portable):
            return portable
        return os.path.join(os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming"), "直播自动录制")
    return os.path.expanduser("~/Library/Application Support/直播自动录制")

STATE_DEFAULT = os.path.join(data_dir(), "upload-state.json")
COOKIE_DEFAULT = os.path.join(os.path.expanduser("~"), ".config", "115", "backup-cookie.txt")
FILE_SUFFIXES = (".mp4", ".srt", ".txt", ".md")


def load_state(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except FileNotFoundError:
        return {}


def save_state(path, state):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def child_id(client, pid, name):
    """返回 pid 下名为 name 的子目录 id，没有则 None"""
    offset = 0
    while True:
        resp = client.fs_files({"cid": pid, "limit": 1000, "offset": offset, "show_dir": 1})
        items = (resp or {}).get("data") or []
        for item in items:
            if item.get("n") == name and item.get("cid"):
                return int(item["cid"])
        if len(items) < 1000:
            return None
        offset += 1000


def ensure_dir(client, pid, name):
    found = child_id(client, pid, name)
    if found:
        return found
    resp = client.fs_mkdir(name, pid)
    cid = (resp or {}).get("cid") or (resp or {}).get("data", {}).get("cid")
    if cid:
        return int(cid)
    again = child_id(client, pid, name)
    if again:
        return again
    raise RuntimeError(f"建目录失败: {name} -> {resp}")


def collect(root):
    out = []
    for entry in sorted(os.listdir(root)):
        folder = os.path.join(root, entry)
        if not os.path.isdir(folder):
            continue
        for name in os.listdir(folder):
            if name.startswith(".") or not name.lower().endswith(FILE_SUFFIXES):
                continue
            # 成片用 _纯享版；边录边转的副产物用 .live.*（未命名主题.live.srt 等）
            # 两边都要备份，否则 upload-state 里没有记录，清理本地后状态会回退成「未转录/未生成」
            if "_纯享版" not in name and ".live." not in name:
                continue
            path = os.path.join(folder, name)
            try:
                st = os.stat(path)
            except OSError:
                continue
            out.append({"path": path, "size": st.st_size, "mtime": st.st_mtime, "folder": entry, "name": name})
    return sorted(out, key=lambda x: -x["mtime"])


def default_dir():
    """录像根目录：优先 config.json 的 outputDir（相对路径按数据目录解析）。"""
    try:
        import json
        cfg = json.loads((Path(data_dir()) / "config.json").read_text(encoding="utf-8-sig"))
        raw = (cfg.get("settings") or {}).get("outputDir") or ""
        if raw:
            p = Path(raw)
            return str(p if p.is_absolute() else Path(data_dir()) / p)
    except Exception:
        pass
    return "D:\\抖音录制" if os.name == "nt" else "/Volumes/DATA/抖音录制"


def _cleanup(state, state_path, keep_days):
    """只删「已上传且现场与记账一致」且超过保留期的文件；任何对不上的都留着。"""
    if not keep_days or keep_days <= 0:
        return 0
    cutoff = time.time() - keep_days * 86400
    removed = freed = 0
    # 摘要服务靠「有 .txt 但缺 .摘要.md」判定需要重新总结并推送。
    # 清理时必须先删 .txt/.srt，最后删 .摘要.md；否则扫盘撞上删除间隙会
    # 命中 .summary-cache 0.0s 重写摘要，把 7 天前的老场次又推一遍微信。
    def _cleanup_order(item):
        return 1 if str(item[0]).lower().endswith(".摘要.md") else 0

    for path_str, rec in sorted(list(state.items()), key=_cleanup_order):
        if not os.path.exists(path_str):
            continue
        if rec.get("at", 0) / 1000 > cutoff:
            continue                                    # 未过保留期
        try:
            st = os.stat(path_str)
        except OSError:
            continue
        if st.st_size != rec.get("size"):
            print(f"  跳过（大小与记账不符，不删）{os.path.basename(path_str)}", flush=True)
            continue
        if rec.get("mtimeMs") and int(st.st_mtime * 1000) != rec["mtimeMs"]:
            print(f"  跳过（修改时间已变，不删）{os.path.basename(path_str)}", flush=True)
            continue
        if str(path_str).lower().endswith(".摘要.md"):
            sibling_txt = str(path_str)[:-len(".摘要.md")] + ".txt"
            if os.path.exists(sibling_txt):
                print(f"  跳过（同名 .txt 仍在，避免摘要服务误重推）{os.path.basename(path_str)}", flush=True)
                continue
        try:
            os.remove(path_str)
            removed += 1
            freed += st.st_size
            del state[path_str]
            print(f"  已清理（超过 {keep_days} 天）{os.path.basename(path_str)}", flush=True)
        except OSError as e:
            print(f"  删除失败 {os.path.basename(path_str)}: {e}", flush=True)
    if removed:
        save_state(state_path, state)
        print(f"本地清理：删除 {removed} 个文件，释放 {freed / 1073741824:.2f} GB", flush=True)
    return removed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", default=default_dir())
    ap.add_argument("--root", default="直播录制备份")
    ap.add_argument("--state", default=STATE_DEFAULT)
    ap.add_argument("--cookie", default=COOKIE_DEFAULT)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--check-auth", action="store_true",
                    help="验证 115 cookie 在线鉴权是否有效并退出")
    ap.add_argument("--keep-days", type=int, default=7,
                    help="本地保留天数（默认 7；0=不删）。只删已确认上传且大小/时间戳一致的文件")
    args = ap.parse_args()

    cookie = Path(args.cookie).read_text(encoding="utf-8-sig").strip()
    client = P115Client(cookie)

    if args.check_auth:
        # 用备份同款 webapi 接口鉴权：user_my_info() 走的老端点会返回 115.com 跳转页。
        try:
            resp = client.fs_files({"cid": 0, "limit": 1, "show_dir": 1})
        except Exception as e:
            print(f"115 鉴权失败（网络或 DoH）: {e}", file=sys.stderr, flush=True)
            return 1
        if not isinstance(resp, dict) or not resp.get("state"):
            print(f"115 鉴权无效（需重新扫码登录）: {resp}", file=sys.stderr, flush=True)
            return 1
        uname, uid = "未知用户", "?"
        try:
            info = client.user_info()
            d = (info or {}).get("data") or {}
            uname = d.get("user_name") or d.get("uname") or uname
            uid = d.get("user_id") or d.get("uid") or uid
        except Exception:
            pass
        print(f"115 鉴权通过: {uname} (uid={uid})", flush=True)
        return 0

    state = load_state(args.state)

    files = collect(args.dir)
    todo = [f for f in files if not (state.get(f["path"]) or {}).get("size") == f["size"]]
    total = sum(f["size"] for f in todo)
    print(f"共 {len(files)} 个文件，已传 {len(files) - len(todo)} 个，"
          f"待传 {len(todo)} 个（{total / 1073741824:.2f} GB）", flush=True)

    if args.dry_run:
        for f in todo:
            print(f"  {f['size'] / 1048576:9.1f} MB  {f['folder']}/{f['name']}")
        return
    if not todo:
        print("全部已上传")

    root_id = ensure_dir(client, 0, args.root) if todo else None
    folder_ids = {}
    remote_index = {}   # folder -> {name: size}，用于跳过"已传但状态漏记"的文件

    def remote_sizes(folder, pid):
        if folder in remote_index:
            return remote_index[folder]
        idx = {}
        offset = 0
        while True:
            resp = client.fs_files({"cid": pid, "limit": 1000, "offset": offset, "show_dir": 1})
            items = (resp or {}).get("data") or []
            for it in items:
                if it.get("n") and not it.get("cid"):
                    idx[it["n"]] = int(it.get("s") or 0)
            if len(items) < 1000:
                break
            offset += 1000
        remote_index[folder] = idx
        return idx

    t0 = time.time()
    done_bytes = 0
    for i, f in enumerate(todo if todo else [], 1):
        folder = f["folder"]
        if folder not in folder_ids:
            folder_ids[folder] = ensure_dir(client, root_id, folder)
        pid = folder_ids[folder]
        # 远端已有同名同大小文件：说明传过了，只补状态，不重复上传
        if remote_sizes(folder, pid).get(f["name"]) == f["size"]:
            state[f["path"]] = {
                "size": f["size"], "mtimeMs": int(f["mtime"] * 1000),
                "remote": f"115:/{args.root}/{folder}/{f['name']}", "at": int(time.time() * 1000),
            }
            save_state(args.state, state)
            done_bytes += f["size"]
            print(f"[{i}/{len(todo)}] 跳过（远端已存在）{f['name'][:40]}", flush=True)
            continue
        started = time.time()
        try:
            resp = None
            for attempt in range(1, 4):
                resp = client.upload_file(f["path"], pid=pid, filename=f["name"])
                if (resp or {}).get("state") or (resp or {}).get("data", {}).get("state"):
                    break
                print(f"    第 {attempt} 次上传未成功，重试…", flush=True)
                time.sleep(5 * attempt)
            ok = (resp or {}).get("state") or (resp or {}).get("data", {}).get("state")
            if not ok:
                raise RuntimeError(str(resp)[:200])
            secs = time.time() - started
            state[f["path"]] = {
                "size": f["size"],
                "mtimeMs": int(f["mtime"] * 1000),
                "remote": f"115:/{args.root}/{folder}/{f['name']}",
                "at": int(time.time() * 1000),
            }
            save_state(args.state, state)
            done_bytes += f["size"]
            rate = f["size"] / 1048576 / max(secs, 1)          # MB/s
            eta = (total - done_bytes) / 1048576 / max(rate, 0.01) / 60  # 分钟
            print(f"[{i}/{len(todo)}] 完成 {f['name'][:40]} "
                  f"({f['size'] / 1048576:.0f}MB, {secs:.0f}s, {rate:.1f}MB/s) "
                  f"已传 {done_bytes / 1073741824:.2f}GB 剩余约 {eta:.0f} 分钟", flush=True)
        except Exception as e:
            print(f"[{i}/{len(todo)}] 失败 {f['name'][:40]}: {e}", flush=True)

    # ---- 本地保留清理 ----
    _cleanup(state, args.state, args.keep_days)

    print(f"结束，用时 {(time.time() - t0) / 60:.0f} 分钟", flush=True)


if __name__ == "__main__":
    sys.exit(main())
