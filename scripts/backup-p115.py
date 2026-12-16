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

for _k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
    os.environ.pop(_k, None)

# 115 备份流量强制从当前物理网卡直出，避免被 xgCloud 的 TUN 隧道吃掉订阅流量。
# 按“接口索引”绑定而非具体 IP：换 Wi-Fi / 插网线 / 换机器都能自动适配。
# IP_BOUND_IF=25(IPPROTO_IP)、IPV6_BOUND_IF=125(IPPROTO_IPV6)，仅作用于本进程，
# 不改系统路由、不改 xgCloud 配置，其他进程走 VPN 的行为不变。
import re as _re
import socket as _socket
import subprocess as _subprocess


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


try:
    # Windows 没有 xgCloud TUN，默认路由就是物理网卡，无需绑定。
    _UP_IF_IDX = None if os.name == "nt" else _physical_ifindex()
except Exception as _e:
    # 无法确定出口时跳过绑定，保证备份优先继续，不让脚本崩。
    print(f"[warn] 无法确定物理出口，跳过接口绑定: {_e}", flush=True)
    _UP_IF_IDX = None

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
        try:
            resp = client.user_my_info()
        except Exception as e:
            print(f"115 鉴权失败: {e}", file=sys.stderr, flush=True)
            return 1
        if not isinstance(resp, dict) or not resp.get("state"):
            print(f"115 鉴权无效: {resp}", file=sys.stderr, flush=True)
            return 1
        data = resp.get("data") or {}
        print(f"115 鉴权通过: {data.get('uname') or '未知用户'} (uid={data.get('uid') or '?'})", flush=True)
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
    # 只删「已上传且现场与记账一致」的文件；任何对不上的都留着，宁可占空间也不丢数据。
    if args.keep_days and args.keep_days > 0:
        cutoff = time.time() - args.keep_days * 86400
        removed = freed = 0
        for path_str, rec in list(state.items()):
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
            try:
                os.remove(path_str)
                removed += 1
                freed += st.st_size
                del state[path_str]
                print(f"  已清理（超过 {args.keep_days} 天）{os.path.basename(path_str)}", flush=True)
            except OSError as e:
                print(f"  删除失败 {os.path.basename(path_str)}: {e}", flush=True)
        if removed:
            save_state(args.state, state)
            print(f"本地清理：删除 {removed} 个文件，释放 {freed / 1073741824:.2f} GB", flush=True)

    print(f"结束，用时 {(time.time() - t0) / 60:.0f} 分钟", flush=True)


if __name__ == "__main__":
    sys.exit(main())
