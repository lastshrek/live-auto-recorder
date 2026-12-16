#!/bin/bash
# 直播自动录制 macOS 一键升级：优雅退出 → 备份旧 app → 挂载新 dmg → 替换 → 重启
#
# 用法：
#   bash scripts/install-update-mac.sh              # 有录制时会拒绝执行
#   bash scripts/install-update-mac.sh --yes         # 跳过确认（仍做安全检查）
#   bash scripts/install-update-mac.sh --check       # 只检查，不改动
#
# 设计要点：
#   1. 只要 recording-jobs.json 里有 recording/stopping 就拒绝，绝不打断直播
#   2. 用 SIGTERM 走应用自带优雅停机（会等封存/转封装），不硬杀
#   3. 旧 app 移到备份目录，失败可回滚
#   4. 装完校验 asar 里确实含新阈值代码，再启动
set -euo pipefail

APP="/Applications/直播自动录制.app"
STATE_DIR="$HOME/Library/Application Support/直播自动录制"
JOBS="$STATE_DIR/recording-jobs.json"
BACKUP_DIR="$STATE_DIR/app-backups"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# 版本号从 package.json 读取，不再写死：npm run dist:mac 后直接跑本脚本即可升级
VERSION="$(node -p "require('$ROOT/package.json').version" 2>/dev/null || python3 -c "import json;print(json.load(open('$ROOT/package.json'))['version'])")"
[ -n "$VERSION" ] || die "无法从 package.json 读取版本号"
DMG="$ROOT/dist/直播自动录制-${VERSION}-mac-x64.dmg"
VOL="/Volumes/直播自动录制 ${VERSION}"
LOG="[upgrade]"

say() { printf '%s %s\n' "$LOG" "$*"; }
die() { printf '%s 错误: %s\n' "$LOG" "$*" >&2; exit 1; }

AUTOYES=0
CHECK_ONLY=0
for a in "$@"; do
  case "$a" in
    --yes) AUTOYES=1 ;;
    --check) CHECK_ONLY=1 ;;
    *) die "未知参数: $a" ;;
  esac
done

# ---------- 前置检查 ----------
[ -d "$APP" ] || die "找不到 $APP"
[ -f "$DMG" ] || die "找不到安装包 $DMG（先跑 npm run dist:mac）"

# 1) 录制任务检查：这是最重要的一道闸
if [ -f "$JOBS" ]; then
  BUSY=$(python3 - "$JOBS" <<'PY'
import json,sys
try:
    d=json.load(open(sys.argv[1]))
    jobs=d.get('jobs') if isinstance(d,dict) else d
    if isinstance(jobs,dict): jobs=list(jobs.values())
    busy=[(j.get('nickname'),j.get('status')) for j in jobs if j.get('status') in ('recording','stopping')]
    for n,s in busy: print('%s (%s)'%(n or '?',s))
except Exception as e:
    print('',end='')
PY
)
  if [ -n "$BUSY" ]; then
    say "当前有录制进行中，拒绝升级："
    printf '  - %s\n' "$BUSY"
    die "请等直播结束、所有任务收尾完成后再运行"
  fi
fi

# 2) 是否还有 ffmpeg 拉流进程（比状态文件更硬的一道保险）
FF=$(pgrep -fl "ffmpeg.*pull-flv|ffmpeg.*douyincdn" 2>/dev/null || true)
if [ -n "$FF" ]; then
  say "检测到仍在拉流的 ffmpeg："
  printf '  %s\n' "$FF" | head -5
  die "请等拉流进程结束后再运行"
fi

# 3) 当前主进程
PIDS=$(pgrep -f "^$APP/Contents/MacOS/直播自动录制" || true)
say "运行中的主进程: ${PIDS:-无}"

if [ "$CHECK_ONLY" = 1 ]; then
  say "--check 模式：检查通过，未做任何改动"
  exit 0
fi

if [ "$AUTOYES" != 1 ]; then
  printf '%s 准备升级：%s → %s\n' "$LOG" "$APP" "$DMG"
  read -r -p "$LOG 确认继续? [y/N] " ans
  [ "$ans" = "y" ] || [ "$ans" = "Y" ] || die "已取消"
fi

# ---------- 优雅退出 ----------
if [ -n "$PIDS" ]; then
  for pid in $PIDS; do
    say "向 PID $pid 发送 SIGTERM（优雅停机，等待封存/转封装）..."
    kill -TERM "$pid" 2>/dev/null || true
  done
  say "等待主进程退出（最多 20 分钟，超时会放弃升级，不会强杀）..."
  waited=0
  while [ "$waited" -lt 1200 ]; do
    alive=0
    for pid in $PIDS; do
      kill -0 "$pid" 2>/dev/null && alive=1 && break
    done
    [ "$alive" = 0 ] && break
    sleep 5
    waited=$((waited+5))
    if [ $((waited % 60)) = 0 ]; then say "  已等待 $((waited/60)) 分钟..."; fi
  done
  # 再等看门狗等辅助进程自行退出
  sleep 4
  LEFT=$(pgrep -f "$APP" || true)
  if [ -n "$LEFT" ]; then
    say "仍有残留进程，再等 30 秒："
    printf '  %s\n' "$LEFT" | head -5
    sleep 30
  fi
  LEFT=$(pgrep -f "$APP" || true)
  [ -z "$LEFT" ] || die "应用未能完全退出（$LEFT），已放弃升级；请手动退出后重试"
  say "应用已完全退出"
else
  say "应用未在运行，跳过退出步骤"
fi

# ---------- 备份旧 app ----------
STAMP=$(date +%Y%m%d-%H%M%S)
mkdir -p "$BACKUP_DIR"
BACKUP="$BACKUP_DIR/直播自动录制-旧版-$STAMP.app"
say "备份旧 app → $BACKUP"
mv "$APP" "$BACKUP"

# 回滚函数
rollback() {
  say "升级失败，尝试回滚..."
  [ -d "$APP" ] && rm -rf "$APP"
  [ -d "$BACKUP" ] && mv "$BACKUP" "$APP"
  say "已回滚到旧版"
}
trap 'rollback' ERR

# ---------- 挂载并安装 ----------
say "挂载 $DMG"
hdiutil attach -readonly -nobrowse "$DMG" >/dev/null
[ -d "$VOL/直播自动录制.app" ] || { hdiutil detach "$VOL" >/dev/null 2>&1 || true; die "dmg 内找不到 app"; }

say "校验新包 asar 含本次改动代码..."
if ! python3 - "$VOL/直播自动录制.app/Contents/Resources/app.asar" <<'PY'
import os,struct,json,sys
p=sys.argv[1]
f=open(p,'rb'); f.read(12); sz=struct.unpack('<I',f.read(4))[0]; f.seek(16)
hdr=json.loads(f.read(sz).decode())
def find(n,path=''):
    for k,v in n.items():
        p2=path+'/'+k
        if k=='scheduler.js' and 'core' in p2: return v
        if isinstance(v,dict) and 'files' in v:
            r=find(v['files'],p2)
            if r: return r
node=find(hdr['files'])
if not node: sys.exit(1)
f.seek(16+sz+int(node['offset']))
code=f.read(node['size']).decode('utf-8','replace')
sys.exit(0 if 'this.recordingCount >= this.cfg.settings.maxConcurrentRecordings' in code and "onEvent('offline'" in code else 1)
PY
then
  hdiutil detach "$VOL" >/dev/null 2>&1 || true
  die "新包校验失败（不含并发上限/下播通知代码），已中止"
fi
say "校验通过"

say "复制新 app → $APP"
cp -R "$VOL/直播自动录制.app" "$APP"
hdiutil detach "$VOL" >/dev/null 2>&1 || true
trap - ERR

# ---------- 启动 ----------
say "启动新版应用（已清空代理变量）..."
env -u ELECTRON_RUN_AS_NODE -u NODE_TLS_REJECT_UNAUTHORIZED \
    -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy -u ALL_PROXY -u all_proxy \
    open -a "$APP"
sleep 8

NEWPID=$(pgrep -f "^$APP/Contents/MacOS/直播自动录制" | head -1 || true)
if [ -z "$NEWPID" ]; then
  say "警告：未检测到新进程，请手动打开 $APP"
else
  say "新版已启动，PID $NEWPID"
fi

# ---------- 收尾 ----------
say "升级完成"
say "旧版备份在: ${BACKUP}（确认新版正常后可删除）"
say "可运行: launchctl print gui/$(id -u)/com.live-recorder.backup115 确认备份任务仍在"
