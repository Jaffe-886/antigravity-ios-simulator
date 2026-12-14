# iOS Simulator for Antigravity

面向 Antigravity 的原生 MCP App + Agent 协同 iOS 模拟器工作台，让你无需切出 IDE 即可实时操控 iOS 模拟器、跨页圈画标注 UI 问题、框选录屏生成 AI 分镜，并让 Agent 精准协同调试。

## 核心能力

- **原生侧边栏 & 全屏双入口**：支持右侧栏（`aux_pane`）与左侧全屏（`global`），自动同步暗/亮色主题，窄栏自动折叠为纯图标。
- **零闪烁 60fps 无头镜像**：通过 CoreSimulator `IOSurface` 直接取帧，无需启动 `Simulator.app`、无需录屏权限；本地 WebSocket 二进制推流（断连自动降级 30fps 去重 RPC），GPU 侧视口自适应降采样，画面静止 0% CPU。
- **多项目双窗口并行隔离 & 防串台**：后端按 `UDID` 池化管理独立的视频流与 HID 触控会话，支持多个 Antigravity 项目窗口**同时 60fps 独立投屏与操控不同模拟器**（互不跳屏）；内置一键新建「开机即瘦身（~1.0GB）」项目专属模拟器、`另一窗口使用中` 防误关保护，以及 `sim_bind_project` 项目绑定与多开防串台护栏，杜绝不同窗口的 AI 互相误点。
- **多设备管理与防假死**：顶栏实时显示运行中模拟器数量，一键切换 / 启动 / 关闭 / 彻底删除 / 关闭闲置设备、刷新连接与强制重启假死模拟器。
- **一键极速瘦身（最高降 ~78% 内存）**：原子写入 `launchd_sim` `disabled.plist` 禁用小组件/Siri/Spotlight/iCloud/健康/遥测等 ~170 个开发无关后台服务（内置安全白名单保护系统分享面板与 XCUITest），支持按需保留「推送/内购、相册、通用链接、iCloud、健康」等分类，可随时一键恢复原厂，并实时展示进程数与内存占用。
- **跨页标注、自由涂鸦与持久化评审清单**：
  - 标注模式支持 **`操作页面 (V)` / `框选 (R)` / `画笔 (D)` / `箭头 (A)`** 与 **`1~6` 语义色标**（`1 Bug` / `2 布局` / `3 样式` / `4 交互` / `5 动效` / `6 确认`）及 `⌘Z` 撤销。
  - 随时切到「操作页面 (`V`)」自动归档本页标注并切去下一页继续标，最后一键打包所有页面标注图发给 AI。
  - 评审清单持久化保存在 `${PLUGIN_DATA}/reviews.json`，支持标记「待修复 / 已修复」与批量发送。
- **主动式元素审查**：默认关闭零开销，点顶栏「审查」后自动识别控件包围框，悬停贴合高亮并显示逻辑点尺寸，单击即可选中标注。
- **随意框选录屏 + AI 时序分镜**：拖拽选区或全屏录制（录制期间不挡鼠标正常操作），停止后自动保存视频并合成最多 9 帧带时间戳的高清分镜大图发给 AI 分析。
- **AI 深度自主操控**：内置 31 个 MCP 工具，支持 Set-of-Mark (`@t1/@t2`) + `10×20` 坐标网格截图、语义点击、等待文字/动画稳定、多步批处理 `sim_batch`、`sim_diagnose` 视觉+日志一键诊断以及侧边栏蓝色 AI 动作实时可视化。

## 环境要求

- macOS + 完整版 Xcode（`xcode-select -p` 指向 `/Applications/Xcode.app/Contents/Developer`）
- Node.js 18+（内置 `bin/start-server.sh` 自动探测本机 Node 路径）
- 至少已下载一个 iOS Simulator Runtime

## 安装方式

在终端执行以下两条命令：

```bash
git clone https://github.com/Jaffe-886/antigravity-ios-simulator.git ~/.gemini/config/plugins/ios-simulator
cd ~/.gemini/config/plugins/ios-simulator/server && npm install --omit=dev
```

安装完成后**无需重启 Antigravity**，直接点击右侧栏 `+` 菜单选择 **iOS Simulator**（或从左侧边栏全屏打开）即可使用；首次打开会自动根据本机 Xcode 版本编译并缓存原生助手。

## 版权声明

Copyright (c) 2026 Jaffe-886. **All Rights Reserved（非开源项目）**。

本插件仅允许个人下载并在本机 Antigravity 中免费安装使用。未经版权所有者书面授权，严禁修改、二次分发、重新打包或用于任何商业用途，详见 [LICENSE](./LICENSE)。

## 本地开发与验证

```bash
# 重新构建单文件前端 UI
cd server && npm run build:ui

# 运行自动化回归测试（协议、安全校验、持久化、磁盘自动回收）
cd server && npm test

# 启动本地 Mock Host 宿主页进行浏览器端到端预览
cd server && npm run harness
```
