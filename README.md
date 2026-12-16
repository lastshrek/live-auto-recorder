<p align="center">
  <img src="./assets/readme/hero.gif" width="100%" alt="直播自动录制：多主播开播监控、原画直拷不转码、断流续录、全量解码校验与本地离线方言字幕转写">
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#录制画质与命名">画质与命名</a> ·
  <a href="#离线语音转文字">离线字幕</a> ·
  <a href="#115-自动备份与历史三列状态">115 备份</a> ·
  <a href="#平台支持与配置">平台与配置</a> ·
  <a href="#打包测试与架构">打包与架构</a>
</p>

监控一批抖音主播，开播即自动录制。核心是 **直拷录制 + 崩溃可恢复 + 校验不过绝不替换已有文件**——无人值守长期运行时，最怕的不是漏录，而是录完文件损坏或被意外覆盖。

默认按 **原画** 直拷录制；想省磁盘可切到 **最低画质**（通常省 70–85%）。支持 Windows / macOS 双平台，内置 **完全离线** 的方言字幕转写与 115 备份状态追踪。

---

## 为什么不同

<p align="center">
  <img src="./assets/readme/architecture-highlights.svg" width="100%" alt="核心工程机制与实测对比：1 路与 6 路直拷资源占用、崩溃原子恢复与三条件孤儿 ffmpeg 识别、离线 Qwen3-ASR 方言转写与产物驱动三列状态">
</p>

- **多主播并发直拷**：轮询秒级发现开播，按画质偏好选档直接 `-c copy` 写盘，不二次压缩，CPU 占用极低。
- **断流自动续录合并**：拉流卡顿或超时自动切分片重连，下播后按数据包指纹唯一匹配裁剪重放区并合并成单文件。
- **全量解码校验兜底**：录完完整解码验证，通过才替换/清理源分片；断流边缘的封装层 dts 抖动自动微调兼容，真损坏则优先保留原件。
- **断电崩溃可续做**：`recording-jobs.json` + `.bak` 原子记录阶段与分片；重启先通过三条件精准检测孤儿 `ffmpeg`，绝不按进程名误杀。
- **超大文件自动拆段**：超过 `15.5 GB`（十进制）的成片按关键帧拆分为上传分段，原文件归档保留。

## 工作原理

<p align="center">
  <img src="./assets/readme/workflow.svg" width="100%" alt="一场录像的五个阶段与双安全保护：开播发现、直拷录制、全量校验、合并拆分、原子归档，以及底部的校验失败安全回退与异步转写备份支线">
</p>

> 后处理默认以低 CPU 优先级运行，支持**静音时段**（可跨午夜）和单任务**暂停/继续/取消/重试**（挂起同一媒体进程保留进度）；空间不足自动等待恢复，源文件已被删的任务自动结案不死循环重试。

---

## 快速开始

前提：安装 [Node.js](https://nodejs.org/) **22.12 或更高版本**（`electron@45` 硬性要求，低于此版本 `npm install` 会直接报错）。仓库不含 `node_modules`，首次必须先安装依赖再启动。

```bash
npm install     # 安装依赖并按平台下载 Electron 与 ffmpeg（约 300MB）
npm start       # 启动仪表盘（或双击平台启动器）
```

也可双击启动器：Windows 用 `启动直播录制.bat`，macOS 用 `启动直播录制.command`（详见 [使用说明-macOS.md](使用说明-macOS.md)）。

**打开仪表盘后的 4 步日常操作：**
1. **添加监控**：粘贴直播间链接或房间号（支持批量与个人主页链接），可选备注名。
2. **状态自动置顶**：列表按 `录制中/封存中 > 直播中 > 主页监控 > 离线` 编排，左侧色条一眼区分（红=录制中、蓝=在播未录）。
3. **独立观播**：直播中可弹独立窗口（支持全屏），关闭观播窗口**不影响**录制。
4. **常驻托盘**：关闭主窗口 = 收进托盘/菜单栏继续录制；真正退出请点托盘图标 → 退出（会优雅封存当前录像）。

<details>
<summary><strong>Windows 安装注意（国内镜像、ffmpeg-static 手动补齐、ntsuspend 说明）</strong></summary>

`npm install` 需要从 GitHub Release 下载三个平台组件，国内直连容易失败：

| 组件 | 用途 | 未装上的后果 |
|---|---|---|
| `electron` | 应用运行时 | **无法启动**（致命） |
| `ffmpeg-static` | 录制核心 | **无法录制**（致命） |
| `ntsuspend` | 单任务暂停（可选依赖） | 仅「暂停后处理任务」不可用，不影响启动与录制 |

国内网络建议先设镜像再装（PowerShell）：

```powershell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
npm install --registry=https://registry.npmmirror.com
```

- 若 `ffmpeg-static` 下载失败，可挂代理重试，或手动下载 [ffmpeg-win32-x64.gz](https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-win32-x64.gz) 解压为 `node_modules/ffmpeg-static/ffmpeg.exe`。
- `ntsuspend` 位于 `optionalDependencies`，装不上不会中断安装，相关报错可直接忽略。
- 不要把程序放在 `C:\Program Files`（写盘需提权）；首次运行请放行 Windows 防火墙。完整部署细节见 [Windows完整链路部署手册.md](Windows完整链路部署手册.md)。

</details>

<details>
<summary><strong>macOS 首次启动与一键安全升级脚本（scripts/install-update-mac.sh）</strong></summary>

- 首次双击 `启动直播录制.command` 若提示「无法验证开发者」，请 **右键 → 打开 → 打开**。
- 已安装打包版（`/Applications/直播自动录制.app`）时，打包新版后可用一键脚本安全升级：

```bash
bash scripts/install-update-mac.sh --check   # 仅检查是否有直播在录，不改动
bash scripts/install-update-mac.sh           # 优雅退出 → 备份旧版 → 替换 → 校验 asar → 重启
bash scripts/install-update-mac.sh --yes     # 跳过交互确认（仍严格执行安全检查）
```

> 只要 `recording-jobs.json` 中存在 `recording` 或 `stopping` 任务，脚本会直接拒绝执行，绝不打断直播；升级失败自动回滚旧版。

</details>

---

## 录制、画质与命名

### 画质偏好（直拷不转码）

`quality` 只决定从平台多档流里选哪一档，**所有档位均为原样直拷**：

| 设置值 | 取档规则 | 估算体积（每小时·路） |
|---|---|---|
| `highest`（出厂默认） | 原画优先，画质最好 | 约 2–4 GB |
| `lowest` | **稳定取平台提供的最低档，绝不回落原画** | 约 0.3–0.8 GB（通常省 70–85%） |
| `FULL_HD1` / `HD1` / `SD1` / `SD2` | 指定档位（缺失时向下回落；`SD2` 为末位，缺失会回落原画） | 视主播推流而定 |

> 想稳定省空间请选 `lowest`，不要选 `SD2`。默认值仅首次运行无 `config.json` 时生效，已有配置保持不变。

### 保存路径与产物命名

- **保存路径热校验**：在「设置 → 保存路径」修改时实时检测目录可写性与剩余空间；目录不存在会自动创建，不可写直接拒绝。**录制或收尾期间禁止改路径**，避免配置与落盘位置错位；改路径后历史记录仍可正常播放旧目录录像。
- **目录与文件名**：按 `recordings/主播名_房间号/` 归类（同一房间改名不裂目录），成片命名格式：

```text
2026-10-26_示例主播_13-29-13_示例主题_纯享版.mp4
```

- **跨午夜归属（按上海时间）**：起录在 `06:00` 前，或跨午夜且结束在 `09:00` 前，日期归属结束日并标记 `凌晨`（如 `2026-10-27凌晨_..._23-56-30_...`）。文件名中的时间始终为实际起录时刻，同名自动递增序号，**绝不覆盖已有文件**。
- **主播列表与主页导入**：支持顶部搜索（主播名/房间号/标题）、状态筛选（录制中/主页监控/需要留意/离线）、表头吸顶与操作按钮悬停显隐；离线导入个人主页链接后，首次开播自动转为房间号秒级监控。

---

## 离线语音转文字

基于 **sherpa-onnx + Qwen3-ASR 0.6B (int8)** 在本地纯 CPU 运行，无需显卡，**音频全程不出本机**。支持 31 种语言与 22 种中文方言，方言口音保留原词（不强行洗成普通话）。

### 安装与使用

前提：安装 Python **3.9+**（推荐 **3.12**，Windows 安装时勾选 **Add Python to PATH**）。依赖隔离安装在 `runtime/asr/venv/`，不污染系统 Python，删除 `runtime/` 即可完全卸载。

```bash
npm run transcribe:setup                              # 建独立 venv + 装依赖 + 下载模型（约 850MB，仅一次）
npm run transcribe:check                              # 体检环境，缺项明确提示
npm run transcribe -- "recordings/主播名/某场.mp4"    # 转写单个文件（同目录产出 .srt + .txt）
npm run transcribe -- recordings/主播名 --all          # 递归批量转写整个目录
npm run transcribe -- 某场.mp4 --language Sichuan --hotwords "专名1,专名2"
```

### 自动调度、进度与取消

- **自动转写（默认关闭）**：在「设置 → 录完自动转字幕」或 `config.json`（`"autoTranscribe": true`）开启；也可随时在录像浏览窗口点「转字幕」手动补跑。
- **智能让路**：仅当**并发录制 ≥ 3 场**（默认并发上限 `6` 的一半：`ceil(maxConcurrentRecordings / 2)`）时自动排队让路；录制 1–2 场时照常并行转写，互不影响。
- **实时进度与可取消**：后处理面板显示当前阶段、段数、百分比和剩余时间（收起时顶栏徽标显示百分比）；排队与运行中的任务均可随时**取消**，不影响录像文件。
- **重启续做**：进度持久化至 `transcribe-state.json`，重启后自动补记已完成项、重新入队未完成项；失败与已取消任务**不自动重试**，避免坏文件空耗 CPU。

### 选型依据与耗时参考

| 方案 | 结论 |
|---|---|
| **sherpa-onnx + Qwen3-ASR** | ✅ 采用。Apache-2.0，全平台预编译 wheel，纯 CPU 运行，覆盖 22 种中文方言 |
| 官方 `qwen-asr`（PyTorch） | ❌ 仅官方支持 CUDA，Mac 与纯 CPU 未受支持 |
| `qwen3-asr-rs`（Rust） | ❌ 无预编译二进制，需本地 Rust 工具链编译 |
| SenseVoice | ❌ 不覆盖北方官话细分口音，易被洗成普通话 |
| 云端 API | ❌ 需上传录音，不接受 |

实测参考（Apple M4 Pro，4 线程，0.6B int8，常驻内存 ~1.9 GB，模型 ~950 MB，识别速度 **16–31× 实时**）：

| 录像时长 | 预计耗时（4 核 8GB 笔记本约慢一倍） |
|---|---|
| 1 分钟 | 7–9 秒 |
| 1 小时 | 4–8 分钟 |
| 4 小时 | 15–30 分钟 |

<details>
<summary><strong>展开：国内镜像、方言表、津门虎球队热词自定义、CLI 选项与开发实现注意事项</strong></summary>

#### 国内 pip 镜像与模型手动放置
```bash
# macOS / Linux
LR_PIP_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple npm run transcribe:setup
# Windows (PowerShell)
$env:LR_PIP_INDEX="https://pypi.tuna.tsinghua.edu.cn/simple"; npm run transcribe:setup
```
若模型从 GitHub Release 下载慢，可手动下载 [sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2) 放到 `runtime/asr/models/`。

#### CLI 常用选项
| 选项 | 说明 |
|---|---|
| `--all` | 递归处理子目录 |
| `--hotwords "词1,词2"` | 手动热词偏置（传入后不再叠加自动/球队热词） |
| `--language Tianjin` | 语种/方言提示，默认跟随设置（出厂 `Tianjin`）；`auto` 或留空=自动识别 |
| `--no-auto-hotwords` | 关闭从主播名推导自动热词 |
| `--threads N` | 线程数，默认 CPU 核数减一 |
| `--max-speech N` | 单段最长秒数，默认 15 |
| `--no-srt` / `--no-txt` | 仅输出其中一种 |
| `--keep-audio` | 保留临时抽取的 wav 便于排查 |

#### 方言可选值（`asrLanguage` 白名单）
`Tianjin`（默认）、`Chinese`（普通话）、`Dongbei`、`Sichuan`、`Henan`、`Shandong`、`Shaanxi`、`Shanxi`、`Hebei`、`Anhui`、`Hubei`、`Hunan`、`Jiangxi`、`Zhejiang`、`Yunnan`、`Guizhou`、`Gansu`、`Ningxia`、`Fujian`、`Cantonese (Guangdong accent)`、`Cantonese (Hong Kong accent)`、`Wu language`、`Minnan language`、`English`；留空或 `auto` 为自动识别。提示是“倾向”而非硬约束，旧版 `sherpa-onnx` 无 `set_option` 时自动降级并在结果标注 `stats.languageSupported: false`。

#### 天津津门虎球队热词与自动热词克制原则
- 内置 2026 赛季津门虎易错外援/专名词表，默认开启且**只取前 6 个**，与自动推导的主播名（硬编码上限 4 个）合计封顶 12 个。
- **为何必须限量**：实测同一段 60 秒音频，热词 `2 个` 时人名完全统一；堆到 `5 个` 以上可能把整段输出冲成热词串导致真实内容丢失；`10 个` 时出现 `system` 等垃圾输出。
- **自定义词表**：在应用数据目录（macOS 为 `~/Library/Application Support/直播自动录制`）新建 `hotwords-team.txt`，一行一词、`#` 注释，按重要性排序；存在该文件时会**整张替换**内置表。

#### 几个实现上的坑（改代码前必读）
- **必须 VAD 切片再识别**：Qwen3-ASR 受 `max_total_len` 限制，整段长音频送入会因占位符溢出输出为空；固定流程为 VAD 切成 ≤15 秒语音段再逐段识别，且相邻短段（间隔 ≤0.35s 且合并后 ≤15s）由 `merge_short()` 合并。
- **必须按 512 采样点（32ms）分块喂 VAD**：一次性 `accept_waveform` 长音频会覆盖缓冲里未取走的结果。
- **固定音频规格**：ffmpeg 统一输出 16kHz / 单声道 / 16-bit PCM 给 Python，免去 Windows 侧 `soundfile`/`librosa` 编译依赖。
- **方言提示走流级选项**：必须通过 `stream.set_option("language", ...)` 设置，而非 `from_qwen3_asr()` 形参。
- **精度与时间戳限制**：0.6B 为体积与精度折中（WER 5.2% vs 1.7B 的 3.6%）；时间戳精度到句（VAD 段边界），不产逐字时间戳。

</details>

---

## 115 自动备份与历史三列状态

### 历史记录三列状态（磁盘产物驱动）

历史列表（`history.json`）自动与磁盘同步（文件删掉后保留日志条目并标为「文件已删除」），右侧三列直接依据**磁盘真实产物**判定，不依赖外部服务内部状态，重装或换机器照样准确：

| 列 | 判定依据 | 常见显示 |
|---|---|---|
| **转录** | 同目录 `.txt` / `.srt`（进行中取队列实时进度） | 已转录 / 转录中 N% / 待转录 / 转录失败 / 未转录 |
| **推送** | 同目录 `.摘要.md` | 已推送 / 未生成 |
| **备份** | `upload-state.json` 中是否记录该主 mp4 | 已备份 / 待备份 |

> **v1.0.2 兜底优化**：本地录像与字幕在上传 115 并按保留天数自动清理后，历史列表会自动按 `upload-state.json` 兜底识别，继续准确显示「已转录 / 已推送 / 已备份」，不会回退为「未转录」。状态每 2 秒刷新，按文件修改时间自动失效缓存。

### 115 备份两条路径

- **应用内备份（OpenList 中转）**：在「设置」抽屉可开启「录完自动备份到 115 网盘」、配置本地保留天数与本机 OpenList（`127.0.0.1:5244`）管理员密码；上传完通过 OpenList 原生接口校验远端文件大小一致才记账，录制期间自动让路。
- **外部脚本直连 115（推荐用于 GB 级大文件）**：OpenList v4.2.9 的 115 驱动在 WebDAV 上传 GB 级文件时存在崩溃问题；大文件长期稳定备份请使用 `scripts/backup-p115.py` 每日定时直连方案，配置与踩坑详见 [115备份说明.md](115备份说明.md)。

---

## 平台支持与配置

**核心录制、校验、合并、拆分与离线转写链路在 Windows / macOS 完全一致**，仅系统级配套能力有差异且缺失项自动降级：

| 能力 | Windows | macOS |
|---|---|---|
| 录制、转封装、校验、合并、超大拆分、离线字幕 | 支持 | 支持 |
| 托盘常驻 / 开机自启 / 录制防休眠 | 支持 | 支持（菜单栏 / 登录项） |
| 后处理单任务暂停 / 继续 | `ntsuspend`（可选） | `SIGSTOP` / `SIGCONT` |
| 崩溃自动拉起与孤儿 `ffmpeg` 检测 | 计划任务 + PowerShell / CIM | `app-watchdog.cjs` + `ps -axo` |

### 最小配置示例（`config.json`）

界面可改项均建议在界面操作；直接编辑 `config.json` 也会在 **10 秒内热重载**，无需重启：

```json
{
  "watchlist": [
    { "rid": "123456789012", "name": "示例主播" },
    { "rid": "987654321098", "name": "另一个主播", "hours": "19:00-23:00", "titleFilter": "复盘" }
  ],
  "settings": {
    "pollIntervalSec": 3,
    "maxConcurrentRecordings": 6,
    "quality": "highest",
    "minFreeGB": 5,
    "autoPartMerge": true,
    "autoTranscribe": false
  }
}
```

<details>
<summary><strong>展开：完整配置键参考与硬件/网络环境详表</strong></summary>

#### 常用设置键
| 键 | 默认值 | 说明 |
|---|---|---|
| `pollIntervalSec` | `3` | 轮询间隔（秒），越小开播发现越快 |
| `maxConcurrentRecordings` | `6` | 最大同时录制数（转写让路阈值为其一半，默认 `≥ 3` 场） |
| `minFreeGB` | `5` | 磁盘剩余低于此值停止开新录制 |
| `segment` | `"0"` | 分段策略：`0`=不分段，`90`=90 分钟，`500MB`=按大小 |
| `quality` | `"highest"` | 画质偏好：`highest` / `lowest` / `FULL_HD1` / `HD1` / `SD1` / `SD2` |
| `autoPartMerge` | `true` | 断流或定时分片最终合并为单文件 |
| `keepDays` | `0` | 录像保留天数，`0`=永久 |
| `postConcurrency` | `2` | 后处理并发数，机器负载高时可调回 `1` |
| `autoTranscribe` | `false` | 录完自动转字幕（纯 CPU 密集，默认关） |
| `asrLanguage` | `"Tianjin"` | 方言/语种提示，`""`=自动识别 |
| `teamHotwords` / `teamHotwordsLimit` | `true` / `6` | 球队热词开关与条数上限（0–25，与主播名合计封顶 12） |
| `outputDir` | `"recordings"` | 录像保存目录（相对路径按数据目录解析，支持绝对路径） |

主播项可选字段：`maxSec`（单段时长上限，测试用）、`titleFilter`（正则过滤直播标题）、`hours`（值守时段）。

#### 运行环境与硬件参考
- **Node.js**：`≥ 22.12.0`；**Python（仅字幕需要）**：`3.9+`（推荐 `3.12`，避开旧版 `numpy` 回退）。
- **磁盘剩余**：建议 `≥ 20 GB`（依赖 ~600 MB + 离线模型与 venv ~1 GB + 录像空间）；6 路原画并发写盘约 `15–25 MB/s`，推荐 SSD。
- **内存与 CPU**：最低 `4 GB / 2 核`（仅录制无压力，实测 1 路直拷 ~35 MB RAM / CPU≈0），开启离线转写推荐 `8 GB+ / 4 核+`。
- **网络**：下行建议 `≥ 10 Mbps/路`；运行时除抖音接口外无外网依赖，转字幕完全离线。

</details>

---

## 打包、测试与架构

```bash
npm run dist:win     # 打包 Windows 安装包 (NSIS)，须在 Windows 上执行
npm run dist:mac     # 打包 macOS dmg (x64 + arm64)，须在 macOS 上执行
npm test             # 全部单元测试（隔离目录，不连平台、不改配置）
npm run test:ui      # Electron 界面测试
```

### 说明与限制

- **开播首 1–3 秒**：受轮询间隔与流发布延迟限制物理上拿不到，调小 `pollIntervalSec` 可压缩窗口。
- **画质上限**：受限于主播推流质量与平台网页端提供的档位；个别主播可能遇到原画登录墙（界面支持扫码登录）。
- **拉流停滞与断电**：约 15 秒无媒体进度自动重连续录；硬崩溃可能留下损坏尾部，自动恢复仅发布通过全量校验的产物。
- 请仅用于个人观看存档，勿二次传播。

<details>
<summary><strong>展开：打包数据目录、应用图标生成、源码架构与已知取舍</strong></summary>

#### 打包后的数据目录
打包版代码位于只读 `resources/app.asar`，运行数据（`config.json`、`recordings/`、`logs/`、`history.json`、`recording-jobs.json`、`transcribe-state.json`、`runtime/`）落在可写目录：
- **Windows**：默认 exe 所在安装目录（便携布局；若安装目录不可写则自动退回 `%APPDATA%\直播自动录制`）。卸载前请先移走默认目录内的录像，或将保存路径设在安装目录外。
- **macOS / Linux**：Electron `userData`（macOS 为 `~/Library/Application Support/直播自动录制`）。
- 支持环境变量 `LR_ROOT=<绝对路径>` 强制指定数据目录；开发期（`npm start`）继续使用仓库根目录。
- 注意：`ffmpeg-static` 与 `src/transcribe/` 必须保留在 `electron-builder.json` 的 `asarUnpack` 中。

#### 应用图标
图标源文件在 `build/icon.svg`（深色圆角底 + 白色圆环 + 红色录制点，与本页主视觉同源），修改后在 macOS（依赖 Chrome + ImageMagick）运行 `npm run icon` 按尺寸单独重绘生成 `icon.icns` / `icon.ico` / `icon.png` / `icon-dock.png`。

#### 源码目录结构
```text
src/
  bootstrap.cjs          启动引导：单实例锁、独立启动、stdio 重定向
  main.js                主进程：窗口 / 托盘 / 通知 / IPC
  core/
    session.js           抖音会话：热身页 + 页面内 fetch
    scheduler.js         调度器：状态机、并发上限、磁盘水位、配置热重载、GUI 快照
    adapter/douyin.js    平台适配：房间信息 + 画质档选择
    recorder.js          ffmpeg 封装：直拷录制 / 续录 / 转封装 / 损坏尾部恢复
    postprocess.js       收尾队列：并发车道、单任务暂停恢复
    job-store.js         任务与分片记录的原子持久化
    recovery.js          启动恢复、失败持久化、退避与手动重试
    history-reconcile.js 历史记录与磁盘状态一致性维护
    history-status.js    历史「转录 / 推送 / 备份」三列产物与 upload-state 兜底判定
    video-names.js       成片命名、跨午夜规则、防覆盖发布计划
    upload-queue.js      115 / OpenList 备份队列与原生接口远端大小校验
    upload-split.js      超大 MP4 按关键帧拆分为上传分段
    media.js             数据包指纹：重放区识别与媒体错误判断
    orphan-process.js    三条件精准结束本应用遗留的孤儿 ffmpeg
    process-query.js     跨平台进程查询（Windows CIM / macOS ps）
    process-control.js   进程挂起 / 恢复与 CPU 降优先级
    transcribe*.js       离线转写编排、并发让路队列、运行时配置
    hotwords.js          自动热词与津门虎球队热词管理
    flv-tail*.js         工作线程 FLV 尾部结构检查
  transcribe/run_asr.py  Python 引擎：sherpa-onnx + Qwen3-ASR、VAD 切片、SRT 输出
  util/                  平台能力表、录像目录浏览器、心跳与 watchdog
  gui/                   原生 JS + CSS 仪表盘（无框架依赖）
scripts/
  setup-transcribe.cjs   跨平台离线转写一键准备
  transcribe-cli.cjs     离线转写命令行
  install-update-mac.sh  macOS 安全一键升级脚本
  backup-p115.py         115 网盘直连定时备份脚本
```

#### 已知设计取舍
- **主页监控节流**：尚未拿到房间号的主播通过隐藏页扫描 DOM，首屏后开启 1Hz 后台节流与 10 秒扫描下限，大幅降低常驻 CPU；识别出房间号后永久切换为秒级监控。
- **界面增量刷新**：每秒刷新仅更新时长/体积数字，不重建表格 DOM，保留滚动位置、悬停与焦点；窗口隐藏时跳过重绘。
- **兼容旧字段**：`settings.keepRaw` 已不再影响单文件产物；旧 `segmentMin` 读取时自动迁移为 `segment`；`companies` / `companyId` 自动清理。

</details>

<details>
<summary><strong>更新日志（v1.0.2 及近期演进）</strong></summary>

### v1.0.1 – v1.0.2（2026-11-30 ~ 2026-12-01）
- **历史三列兜底修复**：本地录像与字幕备份清理后，自动按 `upload-state.json` 兜底显示「已转录 / 已推送 / 已备份」。
- **OpenList 原生校验与密码入口**：远端文件大小校验改用 OpenList 原生接口（避免 302 误判）；设置抽屉新增 OpenList 管理员密码输入框。
- **转写让路阈值放宽**：改为仅在并发录制 `≥ 3` 场（上限一半）时让路，1–2 场录制期间照常并行转写。
- **macOS 一键安全升级**：新增 `scripts/install-update-mac.sh`，有录制时拒绝执行，支持备份回滚与 asar 校验；底部 toast 到点自动关闭。

### 2026-11-18
- 字幕转写进度可视化（阶段、段数、百分比、剩余时间与顶栏徽标）、支持排队与运行中随时取消，重启后自动续做。
- 历史列表新增「转录 / 推送 / 备份」三列，完全按磁盘产物判定。
- 在播主播自动置顶（录制中 > 直播中 > 主页监控 > 离线）；分片合并兼容断流边缘 dts 抖动。

### 2026-11-17
- 转写默认天津话、内置 2026 赛季津门虎热词表；移除公司分组、优化首页状态色条与表头吸顶、常驻资源优化。

</details>
