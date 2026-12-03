# AGENTS.md — tadb (Tern Native ADB Console)

## 1. 项目概述
`tadb` 是面向 Stencil Tern 终端的 `adb` 原生界面包装器：
- **核心前端**：基于 `tern-sdk`（TSP 协议）构建原生 UI（设备卡片、实时截屏预览、结构化 `logcat`、性能图表、快捷操作）。
- **回退机制**：在非 Tern 环境、嵌套复用器（`tmux` / `zellij` / `screen`）或带命令行参数调用时，直接透传给系统 `adb`。
- **宿主插件**：配套轻量 Luau 插件（`tern-plugin/`），在 Tern 状态栏显示在线设备并提供快捷键唤起。

## 2. 技术栈与常用命令
- **运行时 / 语言**：Bun + TypeScript（严格模式）
- **UI 协议**：`tern-sdk`（TSP v1）
- **宿主插件**：Luau（`plugin.toml` + `window.luau`）
- **外部依赖**：本机 PATH 中的 `adb` 与 `tern` CLI

```bash
# 安装依赖
bun install

# 本地运行（需在 Tern 终端内测试原生渲染）
bun run src/index.ts

# 类型检查
bun x tsc --noEmit

# 运行单元测试
bun test

# 构建单文件可执行程序（可选）
bun build src/index.ts --compile --outfile dist/tadb
```

## 3. 架构硬性约束（必须遵守）
1. 多设备安全：所有设备级 adb 命令必须显式携带 -s <serial>，禁止依赖默认单设备。
2. 禁止轮询设备列表：必须通过 TCP 连接 127.0.0.1:5037 监听 host:track-devices 事件流；若连接被拒，先执行 adb start-server 后重连。
3. 严格管理子进程生命周期：切换目标设备、切换离开监控 Tab、或进程收到 SIGINT/SIGTERM/退出时，必须显式 kill 所有派生的 logcat / dumpsys 子进程，杜绝僵尸进程。
4. 渲染背压与节流：禁止对 logcat 逐行触发 TSP 渲染。必须写入固定容量 Ring Buffer（默认 1000 条），并以 50–100ms 间隔批量推送 UI 更新。
5. 截屏零落盘优先：截屏预览直接读取 adb -s <serial> exec-out screencap -p 的 stdout PNG 二进制流送入 image 节点；仅在用户主动点击“保存”时写盘。
6. 不模拟交互式 Shell：单条非交互命令在面板内展示结果；交互式 adb shell 必须通过 tern CLI 新开普通 Tern 窗格运行。
7. 无损回退：检测到 TMUX / ZELLIJ / STY 环境变量、非 Tern 环境或用户传入子命令参数时，直接以 stdio: "inherit" 透传给系统 adb 并返回相同退出码。

## 5. 任务执行规范
• 每次按顺序从 TODO.md 认领一个未完成 Task。
• 涉及解析逻辑（parsers.ts）或数据结构（RingBuffer）的改动，必须同步补充单元测试。
• 完成每个 Task 前，必须执行 bun x tsc --noEmit 与 bun test 确保全绿。
• 验收通过后，更新 TODO.md 对应项为 [x]，并保持提交粒度清晰（一个 Task 对应一次 commit）。
