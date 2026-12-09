# iOS Simulator for Antigravity

为 Antigravity 打造的原生 MCP App + Agent 协同 iOS 模拟器插件。

## 核心特性

- **原生侧边栏 & 全屏集成**：通过 Antigravity 官方 MCP App (`aux_pane` + `global`) 接入，完整继承浅/深色主题，零 DOM 侵入。
- **无头高速镜像**：基于 CoreSimulator `IOSurface` 私有接口直接读取帧缓冲，经本地 WebSocket 二进制推流，最高 60fps，无需打开 `Simulator.app`，无需录屏权限；空闲 30 秒自动休眠零 CPU 占用。
- **多设备精准适配**：支持动态切换目标模拟器 UDID，自动读取设备真实屏幕倍率（2x / 3x），坐标映射精准。
- **完整输入转发**：支持鼠标点击/拖拽、滚轮自动映射为列表滑动、键盘 USB HID 映射、中英文输入与剪贴板同步，以及 Home / 锁屏 / 侧边键 / Siri / 摇一摇。
- **多点框选 UI 标注直通 AI**：开启「标注模式」后自动冻结当前帧，可连续框选或点选多个 UI 问题，自动合成带编号标注截图，一键「附着上下文」或「发给 AI 修复」。
- **内置开发者工具箱**：一键切换深浅色模式、Deep Link 跳转、GPS 模拟定位预设、Apple 官网同款 9:41 完美状态栏、已安装第三方 App 快捷启停、画质/帧率档位切换。
- **人机双驱动**：同步向 Antigravity Agent 暴露全套模拟器操控与视觉截图 MCP 工具，Agent 调试时你可以在侧边栏实时围观。

## 环境要求

- macOS + 完整版 Xcode（`xcode-select -p` 指向 `/Applications/Xcode.app/Contents/Developer`）
- 至少已下载一个 iOS Simulator Runtime
