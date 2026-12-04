# tadb — Tern Native ADB Console

面向 Stencil Tern 终端的原生 `adb` 控制台，基于 `@stencil-hq/tern`（Tern Surface Protocol）构建原生界面。

在非 Tern 环境、嵌套终端复用器（`tmux` / `zellij` / `screen`）或带命令行参数调用时，`tadb` 会自动以 `stdio: inherit` 无损透传系统 `adb`，保持一致的行为和退出码。

## 环境要求

- 系统 `PATH` 中已安装 `adb`（Android Platform Tools）
  - macOS：可通过 Homebrew 安装 `android-platform-tools`
  - Windows：可通过 winget 安装 `Google.PlatformTools`
- 使用原生界面需运行在 Tern 终端中（普通终端运行自动透传 `adb`）
- 使用 GitHub Releases 预编译包时**无需安装 Bun 或 Git**

## 安装

### 方式一：一行命令安装预编译包（推荐，零依赖）

**macOS / Linux：**

```bash
curl -fsSL https://raw.githubusercontent.com/pumachen/tadb/main/install.sh | bash
```

**Windows(PowerShell)**

```ps1
irm https://raw.githubusercontent.com/pumachen/tadb/main/install.ps1 | iex
```

### 方式二：使用仓库内置安装脚本

克隆仓库后在项目根目录执行对应平台的安装脚本：

**macOS / Linux：**

```bash
./install.sh
```

常用参数：

- `--version <tag>`：安装指定 Release 版本（默认 `latest`）
- `--dir <path>`：自定义安装目录（默认 `~/.local/bin`）
- `--from-source`：使用本机 Bun 从源码编译
- `--no-plugin`：跳过 Tern 宿主插件安装
- `--link-plugin`：本地开发模式，使用 `tern plugin link` 链接插件
- `--uninstall`：卸载已安装的 `tadb` 与 Tern 插件

**Windows (PowerShell)：**

```powershell
.\install.ps1
```

脚本会自动安装 `tadb.exe` 到 `%LOCALAPPDATA%\tadb\bin`、写入用户 `Path` 环境变量并安装 Tern 插件。支持参数：`-Version`、`-InstallDir`、`-FromSource`、`-NoPlugin`、`-LinkPlugin`、`-Uninstall`。

### 手动安装 Tern 宿主插件（可选）

```bash
# 安装插件副本
tern plugin install ./tern-plugin --force

# 或开发模式链接
tern plugin link ./tern-plugin
```

安装后**重启 Tern 窗口**生效：状态栏实时显示在线 ADB 设备数与主设备名，按 `Ctrl+Alt+A`（或在命令面板搜索 `Open tadb`）即可一键分屏启动 `tadb`。

## 使用说明

### 1. 启动与回退规则

- **在 Tern 中直接运行 `tadb`**（无参数）：启动原生图形控制台。
- **更新到最新 Release**：运行 `tadb update` 自动检测并下载安装对应平台的 GitHub Release（支持 `--check`、`--version <tag>`、`--force`、`--dir <path>`、`--no-plugin`）。
- **任意终端带其他参数运行**（例如 `tadb devices`、`tadb -s <serial> shell`）：直接透传系统 `adb`。
- **在非 Tern 终端或 `tmux` / `zellij` / `screen` 中运行**：自动回退为系统 `adb`。
- **手动禁用原生界面**：设置环境变量 `TERN_TSP=0`。

### 2. 功能页签一览

| 页签 | 核心功能 |
| --- | --- |
| **设备与应用** | 直连 `127.0.0.1:5037` (`host:track-devices`) 实时监听设备热插拔（无轮询）；点击卡片切换目标设备；USB 设备一键「转无线 (:5555)」、Wi-Fi 设备一键「断开无线」；安装 APK（支持直接拖入路径、`-r/-d/-g/-t` 参数开关与当前目录 `.apk` 自动扫描）；管理第三方应用（自动检测 `Debuggable` 状态、一键**开启 Debuggable** 并支持 Split APK 重签重装或仅导出 APK、重启 / 强停 / 带确认条的清数据）。 |
| **无线连接与配对** | 支持三种模式：**IP 与端口连接**（独立 IP + 端口输入、自动识别粘贴的 `IP:Port`、连接/断开、最近连接记录一键重连）、**二维码配对**（Android 11+ 内存 PNG 二维码 + `adb mdns services` 自动配对并连接）、**配对码配对**（`adb pair <IP:Port> <6位配对码>`）；底部展示局域网 mDNS 发现的无线调试设备。 |
| **截屏预览** | 通过 `adb -s <serial> exec-out screencap -p` 内存流直接渲染截屏（零落盘）；支持随时刷新与按需「保存到本地」导出 PNG。 |
| **Logcat** | 结构化解析 `logcat -v epoch`，自动合并并折叠多行异常堆栈；1000 条固定容量 Ring Buffer + 75ms 批量节流；支持级别筛选、包名/PID 过滤、关键词搜索、暂停/恢复滚动与清空；切换设备或离开页签自动销毁子进程。 |
| **性能监控** | 按 1.5s 间隔采样 `dumpsys meminfo <pkg>`（PSS / Java Heap / Native Heap / Graphics）与 `dumpsys battery`（电量 / 温度），使用原生折线图实时展示；切离页签自动清理定时器。 |
| **Shell** | 底部常驻单条指令输入框，按回车执行非交互式 `adb -s <serial> shell <cmd>` 并在面板查看带退出码的输出历史；点击「打开交互式 Shell」通过 `tern` CLI 新开独立原生窗格运行 `adb -s <serial> shell`。 |

### 3. 常用快捷键

- `Tab` / `Shift+Tab`：切换功能页签
- `r`：刷新当前页签数据（设备页刷新应用与电量、截屏页重新截屏、无线页扫描局域网 mDNS）
- `Enter`：在输入框聚焦时提交（执行 Shell 指令、安装 APK、IP 连接/配对、解析包名 PID）
- `Esc`：输入框聚焦时失焦；非输入状态时退出 `tadb`
- `q` / `Ctrl+C`：安全退出并清理所有后台子进程与定时器
- `Ctrl+Alt+A`（Tern 全局插件快捷键）：分屏一键唤起 `tadb`

### 4. 可选环境变量

| 变量名 | 说明 |
| --- | --- |
| `TADB_ADB_PATH` | 自定义 `adb` 可执行文件路径 |
| `TADB_TERN_PATH` | 自定义 `tern` CLI 路径 |
| `TADB_BIN` | Tern 插件启动 `tadb` 时使用的可执行文件路径 |
| `TADB_CONFIG_DIR` | 自定义配置与最近无线连接记录保存目录 |
| `TERN_TSP=0` | 强制关闭 TSP 原生界面并回退到系统 `adb` |

## 本地开发与测试

```bash
# 安装依赖
bun install

# 开发模式运行（需在 Tern 终端内）
bun run src/index.ts

# 类型检查
bun x tsc --noEmit

# 运行单元测试
bun test

# 本地编译单文件可执行程序
bun run build
```
