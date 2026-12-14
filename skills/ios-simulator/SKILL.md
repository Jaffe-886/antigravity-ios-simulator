---
name: ios-simulator
description: >-
  在 Antigravity 中直接驱动与可视化调试 iOS 模拟器：打开右侧栏/全屏无头镜像面板、
  执行触控/滑动/输入/硬件按键、截取高清画面做视觉验证、切换深浅色与定位、读取日志，
  以及响应用户在模拟器面板中提交的带编号 UI 标注反馈。
---

# iOS Simulator 插件使用指南

当你正在开发或调试 iOS / SwiftUI / React Native / Expo / Flutter 应用，或用户要求打开、查看、操作 iOS 模拟器时，使用 `ios-simulator_sim` MCP Server 提供的工具：

## 1. 打开可视化无头镜像面板
- 调用 `open_simulator`（参数全部可选）即可在 Antigravity 右侧栏打开无头镜像面板，用户无需切到 `Simulator.app` 就能实时看到你的每一步操作。
- 用户也可以自己从右侧栏 `+` 菜单或左侧导航栏直接打开 **iOS Simulator**。

## 2. 人机协同精准操控最佳实践
1. **先用 `sim_inspect_screen` 极速看懂页面**：毫秒级通过 macOS 原生 Vision OCR 获取全部文字与短引用 `@t1, @t2...`，省 token 且极快。
2. **优先语义点击与语义手势，告别盲猜坐标**：
   - 看到按钮/文字直接用 `sim_tap(text: "登录")` 或 `sim_tap(ref: "@t3")`（如点击标签下方输入框可搭配 `offsetY: 0.05`）。
   - 页面返回、滚动与下拉刷新优先使用 `sim_swipe(preset: "back" | "scroll_down" | "scroll_up" | "pull_refresh" | "dismiss_modal")`；弹出/收起虚拟软键盘使用 `sim_button(button: "keyboard")`。
   - 遇到无文字的纯图标按钮时，调用 `sim_screenshot(som: true, grid: true)` 获取带 `@t` 编号框 + 10×20 坐标网格的截图再精准点击。
3. **用 `sim_batch` + `wait_text` 一次跑完多步流程**：
   - 将多步交互合并为一次 `sim_batch`（例如 `tap(text:"手机号") → type("138...") → tap(text:"登录") → wait_text("首页")`），自动等动画稳定并返回结果截图。
   - 等待页面异步加载优先用 `sim_wait_text`（支持 `disappear: true` 等待加载提示消失）或 `sim_wait_settled`。
4. **环境调试、一键诊断与内存极速瘦身**：
   - 遇到白屏、报错或点击无响应时，直接调用 `sim_diagnose` 一次性拿回「稳定高清截图 + 设备信息 + 近期报错日志」。
   - 多开模拟器或本机内存紧张时，调用 `sim_slim(enable: true)` 可一键禁用 ~170 个无关后台服务（内存占用最高直降约 78%），支持 `exceptCategories` 保留指定服务或 `enable: false` 一键恢复原厂。
   - `sim_appearance` 一键切换 `light` / `dark` 验证主题适配；`sim_open_url` 测试 Deep Link；`sim_app_control` 管理 App。

## 3. 多项目同时开发与防串台规范（关键）
当本机同时打开两个或多个 iOS 项目并开启了 `≥ 2` 台模拟器时：
1. **先锁定当前项目的专属模拟器**：
   - 调用 `sim_list_devices` 查看已启动设备及其 `绑定项目` / `窗口投屏中` 状态；
   - 若已有闲置模拟器，调用 `sim_bind_project(action: "bind", project: "<当前工作区路径>", udid: "<UDID>")` 绑定；
   - 若当前运行中的模拟器正被另一个项目占用，直接调用 `sim_bind_project(action: "create", project: "<当前工作区路径>", newDeviceName: "iPhone · <项目名>")`，一键新建一台开机即瘦身（~0.9GB）的独立模拟器并自动绑定。
2. **后续所有工具调用传入 `project` 或 `udid`**：
   - 在 `sim_tap`、`sim_swipe`、`sim_type`、`sim_screenshot`、`sim_inspect_screen`、`sim_batch` 等工具中始终传入 `project`（或 `udid`），确保多窗口并行 100% 物理隔离不误点。
   - 若用户从面板发送了 UI 标注或录屏反馈，请直接优先使用反馈文本中附带的 `目标模拟器 UDID`。

## 4. 处理用户的 UI 标注反馈
当用户在面板的「标注模式」中圈选问题并点击「附着上下文」或「发给 AI 修复」时，你会收到：
- 带编号的逻辑点坐标描述（如 `[#1] 区域 (x, y, w×h pt)`）
- 一张合成了彩色编号框的标注截图（`sim://screenshot/...` 或本地图片路径）

请先读取该标注截图，将每个编号与项目源码中的对应组件/样式精确对齐，然后一次性完成修复，并在修复后通过 `sim_screenshot` 回归验证。
