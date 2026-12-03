# TODO.md — tadb 开发任务清单

## Milestone 1：工程骨架、TSP 握手与基础设备闭环（MVP）

- [x] **Task 1.1：项目初始化与环境回退**
  - 初始化 Bun + TypeScript 工程，配置 `tsconfig.json` 与 `tern-sdk`。
  - 实现 `src/index.ts`：检测 Tern/TSP 环境、复用器环境变量（`TMUX`/`ZELLIJ`/`STY`）与 CLI 参数；非 UI 场景直接透传系统 `adb`。
  - **DoD**：普通终端运行 `tadb devices` 与 `adb devices` 行为和退出码一致；Tern 中运行 `tadb` 成功渲染空白原生 Surface。

- [x] **Task 1.2：ADB 协议层与设备实时监听**
  - 实现 `src/adb/tracker.ts`：连接 `127.0.0.1:5037` 发送 `host:track-devices`，解析设备增删与状态变更（含自动 `adb start-server` 重连）。
  - 实现 `src/adb/client.ts`：封装通用命令执行器，强制注入 `-s <serial>`。
  - 实现 `src/adb/parsers.ts` 及 `tests/parsers.test.ts`：覆盖 `devices -l` 解析单测。
  - **DoD**：插拔设备或开关无线调试时 500ms 内刷新状态，无轮询子进程，单测通过。

- [x] **Task 1.3：设备卡片、截屏预览与常用应用操作**
  - 实现 `src/ui/devices.tsx`：用 `card` / `rows` 渲染在线设备（型号、序列号、连接方式、电量），点击切换当前目标设备。
  - 实现 `src/ui/screen.tsx`：通过 `exec-out screencap -p` 内存流渲染 `image` 节点，提供“刷新”和“保存到本地”按钮。
  - 接入第三方应用列表（`pm list packages -3`）及快捷按钮：**强停（force-stop）**、**清数据（pm clear）**、**重启应用**。
  - **DoD**：Tern 内完成“选设备 -> 截屏预览 -> 强停/清数据”完整闭环。

---

## Milestone 2：高性能结构化 `logcat` 视图

- [x] **Task 2.1：Logcat 流解析与内存节流引擎**
  - 实现 `src/adb/logcat.ts`：运行 `adb -s <serial> logcat -v epoch`，解析时间戳、PID、TID、级别（V/D/I/W/E/F）、Tag 与正文，合并多行异常堆栈。
  - 实现固定容量（默认 1000 条）Ring Buffer 与 50–100ms 批量节流推送机制。
  - 补充 `tests/logcat.test.ts` 覆盖解析、堆栈合并与 Ring Buffer 覆写边界。
  - **DoD**：单测全绿；高频日志流下内存稳定、不阻塞 PTY/TSP 渲染。

- [ ] **Task 2.2：过滤交互与堆栈折叠**
  - 实现 `src/ui/logcat.tsx`：顶部提供级别筛选、包名/PID 过滤、关键词搜索、暂停/恢复滚动、清空按钮。
  - 异常堆栈以可折叠区块渲染。
  - 确保切换设备或退出程序时销毁旧 `logcat` 子进程。
  - **DoD**：过滤响应流畅；切换设备无僵尸进程残留。

---

## Milestone 3：性能监控图表与 Shell 联动

- [ ] **Task 3.1：`dumpsys` 指标采集与实时图表**
  - 扩展 `src/adb/parsers.ts`：解析 `dumpsys meminfo <pkg>`（PSS 内存）与 `dumpsys battery`（电量/温度），补充对应单测。
  - 实现 `src/ui/monitor.tsx`：按 1–2s 间隔采样，使用 TSP `chart` 节点绘制实时折线图。
  - 切离监控 Tab 或退出时自动清理定时器与子进程。
  - **DoD**：监控曲线实时刷新，切走后无后台残留采样。

- [ ] **Task 3.2：单条指令框与交互式 Shell 逃生舱**
  - 底部接入原生输入框，执行非交互式 `adb -s <serial> shell <cmd>` 并在面板展示输出。
  - 提供“打开交互式 Shell”按钮，调用 `tern` CLI 新开普通 Tern 窗格运行 `adb -s <serial> shell`。
  - **DoD**：单条指令输出正常；点击按钮可拉起独立原生终端窗格。

---

## Milestone 4：Tern 宿主插件集成

- [ ] **Task 4.1：Luau 状态栏与快捷入口**
  - 编写 `tern-plugin/plugin.toml` 与 `tern-plugin/window.luau`。
  - 在 Tern 状态栏显示当前在线 ADB 设备数及当前设备名，绑定快捷键一键分屏启动 `tadb`。
  - **DoD**：插件在 Tern 中无报错加载，快捷键可在任意工作区唤起 `tadb`。

