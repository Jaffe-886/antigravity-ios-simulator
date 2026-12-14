// test-smoke.mjs
// 自动化回归测试套件：验证便携启动、MCP 协议、CSP 元数据、安全校验、评审单持久化与磁盘自动清理

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SimulatorManager, resolveSwipePreset } from "./sim-manager.mjs";
import { computeDesiredDisabled, getSlimStatus, readDisabledStore, writeDisabledStore } from "./sim-slim.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ios-sim-test-"));

console.log("0. 测试模拟器极速瘦身 (disabled.plist 原子写入、系统键保留与安全白名单)...");
{
  const fakeUdid = "11111111-2222-3333-4444-555555555555";
  const fakeRoot = path.join(tmpData, "launchd-root");
  // 先模拟系统已写入非托管项
  writeDisabledStore(fakeUdid, ["com.example.system-owned"], [], fakeRoot);
  // 瘦身但保留 store（推送/内购）
  const desired = [...computeDesiredDisabled(["store"])];
  writeDisabledStore(fakeUdid, desired, [], fakeRoot);
  const afterSlim = readDisabledStore(fakeUdid, fakeRoot);
  assert.equal(afterSlim["com.example.system-owned"], true, "非托管系统条目必须原样保留");
  assert.equal(afterSlim["com.apple.PosterBoard"], true, "小组件服务应被禁用");
  assert.equal(afterSlim["com.apple.apsd"], undefined, "exceptCategories=['store'] 时推送服务不应被禁用");
  assert.notEqual(afterSlim["com.apple.assistantd"], true, "assistantd 必须受保护不得禁用");
  assert.notEqual(afterSlim["com.apple.sharingd"], true, "sharingd 必须受保护不得禁用");
  assert.equal(getSlimStatus(fakeUdid, fakeRoot).isSlim, true);
  // 恢复原厂
  writeDisabledStore(fakeUdid, [], desired, fakeRoot);
  assert.equal(getSlimStatus(fakeUdid, fakeRoot).isSlim, false);
  console.log("   PASS: 极速瘦身 plist 原子读写、保留分类与安全白名单全部通过");
}

console.log("1. 测试安全输入校验、评审单持久化与磁盘自动回收...");
{
  const sim = new SimulatorManager({ pluginRoot: PLUGIN_ROOT, dataDir: tmpData });

  // 安全校验：非法 URL / 非法 Bundle ID 必须拒绝
  await assert.rejects(() => sim.openUrl("not-a-url"), /无效的 URL/);
  await assert.rejects(() => sim.launchApp("com.bad;rm -rf /"), /无效的 Bundle ID/);
  await assert.rejects(() => sim.terminateApp("bad id with space"), /无效的 Bundle ID/);

  // 语义手势预设校验
  const backPreset = resolveSwipePreset("back");
  assert.ok(backPreset && backPreset.x1 < 0.05 && backPreset.x2 > 0.75, "back 预设应从左边缘滑向右端");
  assert.ok(resolveSwipePreset("scroll_down")?.y2 < resolveSwipePreset("scroll_down")?.y1, "scroll_down 应向上推动内容");
  assert.equal(resolveSwipePreset("unknown_preset"), null);

  // 原生三大二进制编译缓存验证（sim-capture / sim-input / sim-vision）
  if (process.platform === "darwin") {
    const bins = await sim.ensureBinaries();
    assert.ok(fs.existsSync(bins.captureBin) && fs.existsSync(bins.inputBin) && fs.existsSync(bins.visionBin), "三个原生二进制应全部成功编译");
  }

  // 设备列表缓存与主动失效机制验证
  const d1 = await sim.listDevices();
  const t0 = Date.now();
  const d2 = await sim.listDevices();
  assert.deepEqual(d1, d2, "TTL 窗口内 listDevices 应直接命中内存缓存");
  assert.ok(Date.now() - t0 < 15, "内存缓存读取应小于 15ms");
  sim.invalidateDevicesCache();
  assert.equal(sim._devicesCache, null, "invalidateDevicesCache 应清空缓存");

  // 评审单 CRUD + 缩略图持久化
  const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const tinyThumb = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";
  const added = sim.addReview({
    title: "测试页面",
    imageDataUrl: tinyPng,
    thumbDataUrl: tinyThumb,
    items: [{ index: 1, comment: "按钮偏左" }],
    strokeCount: 1,
  });
  assert.ok(added.id && fs.existsSync(added.imagePath));
  assert.equal(added.thumbDataUrl, tinyThumb, "合法缩略图应被保存");

  // 写入 30 个过期临时文件，验证自动清理保留 25 个且不误删评审单引用的截图
  for (let i = 0; i < 30; i++) {
    const f = path.join(sim.screenshotDir, `old-${i}.jpg`);
    fs.writeFileSync(f, "x");
    const past = (Date.now() - (40 - i) * 1000) / 1000;
    fs.utimesSync(f, past, past);
  }
  sim._pruneStorage();
  assert.ok(fs.existsSync(added.imagePath), "受保护的评审单截图不应被清理");
  assert.ok(fs.readdirSync(sim.screenshotDir).length <= 26, "超出配额的旧截图应被自动清理");

  // 重建实例验证持久化恢复
  const sim2 = new SimulatorManager({ pluginRoot: PLUGIN_ROOT, dataDir: tmpData });
  assert.equal(sim2.listReviews().length, 1);
  assert.equal(sim2.listReviews()[0].title, "测试页面");
  assert.equal(sim2.listReviews()[0].thumbDataUrl, tinyThumb, "重启后缩略图应完整恢复");
  sim2.toggleReviewStatus(added.id);
  assert.equal(sim2.listReviews()[0].status, "resolved");
  sim2.deleteReview(added.id);
  assert.equal(sim2.listReviews().length, 0);

  // 多项目并行隔离测试：Project ↔ Simulator 持久化绑定、多会话池与多开防串台护栏
  const uA = "AAAAAAAA-1111-2222-3333-444444444444";
  const uB = "BBBBBBBB-1111-2222-3333-444444444444";
  sim2.bindProject({ project: "/Users/dev/project-alpha", bundleId: "com.alpha.app", udid: uA });
  sim2.bindProject({ project: "/Users/dev/project-beta", bundleId: "com.beta.app", udid: uB });

  // 验证重启后项目绑定持久化恢复
  const sim3 = new SimulatorManager({ pluginRoot: PLUGIN_ROOT, dataDir: tmpData });
  assert.equal(sim3.listProjectBindings().length, 2, "项目绑定应持久化恢复");
  assert.equal(sim3.findBindingByProject("/Users/dev/project-alpha/")?.udid, uA);
  assert.equal(sim3.findBindingByProject("project-beta")?.udid, uB);

  // 验证 Per-UDID 独立会话隔离（标注、OCR 缓存、投屏客户端互不串台）
  sim3.setAnnotations([{ id: "a1", comment: "Alpha Bug" }], uA);
  sim3.setAnnotations([{ id: "b1", comment: "Beta Bug" }], uB);
  assert.equal(sim3.getSessionSnapshot(uA).annotations[0].comment, "Alpha Bug");
  assert.equal(sim3.getSessionSnapshot(uB).annotations[0].comment, "Beta Bug");

  // 注入两台模拟 Booted 设备，验证未指定 udid/project 时触发多开防串台保护锁，传了 project 则精准路由！
  sim3._devicesCache = [
    { udid: uA, name: "iPhone 17 Pro (Alpha)", state: "Booted", osVersion: "iOS 27.2", osScore: 2702 },
    { udid: uB, name: "iPhone 17 Pro (Beta)", state: "Booted", osVersion: "iOS 27.2", osScore: 2702 },
  ];
  sim3._devicesCacheAt = Date.now();
  await assert.rejects(
    () => sim3.resolveAgentTargetUDID({ requireExplicitOnMultiBoot: true }),
    /同时运行了 2 台 iOS 模拟器/,
    "多开未传 udid/project 时必须拦截防止串台误点"
  );
  assert.equal(await sim3.resolveAgentTargetUDID({ project: "/Users/dev/project-alpha" }), uA);
  assert.equal(await sim3.resolveAgentTargetUDID({ project: "project-beta" }), uB);
  assert.equal(await sim3.resolveAgentTargetUDID({ udid: uB }), uB);

  sim3.unbindProject({ project: "/Users/dev/project-alpha" });
  assert.equal(sim3.listProjectBindings().length, 1);

  sim.dispose();
  sim2.dispose();
  sim3.dispose();
  console.log("   PASS: 安全校验、评审单持久化、多项目多会话隔离与防串台护栏全部通过");
}

console.log("2. 测试便携启动脚本 (bin/start-server.sh) 与 MCP 完整协议握手...");
await new Promise((resolve, reject) => {
  const proc = spawn("bash", [path.join(PLUGIN_ROOT, "bin", "start-server.sh"), `--data_dir=${tmpData}`], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const timer = setTimeout(() => {
    proc.kill("SIGTERM");
    reject(new Error("MCP 协议测试超时"));
  }, 8000);

  proc.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id === 1) {
        assert.equal(msg.result?.serverInfo?.name, "antigravity-ios-simulator");
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
      } else if (msg.id === 2) {
        const tools = msg.result?.tools || [];
        assert.ok(tools.length >= 30, `工具数应 >= 30，实际 ${tools.length}`);
        const openTool = tools.find((t) => t.name === "open_simulator");
        const eps = openTool?._meta?.["com.google.antigravity/ui"]?.entrypoints || [];
        assert.equal(eps.length, 2, "open_simulator 应注册 aux_pane 与 global 双入口");
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://ios-simulator/app.html" } }) + "\n");
      } else if (msg.id === 3) {
        const content = msg.result?.contents?.[0];
        assert.equal(content?.mimeType, "text/html;profile=mcp-app");
        assert.ok((content?.text || "").includes("sim-canvas"), "UI HTML 应包含持久化 #sim-canvas");
        const domains = content?._meta?.ui?.csp?.connectDomains || [];
        assert.ok(domains.some((u) => u.startsWith("ws://127.0.0.1:")), "resources/read 必须包含 WS CSP 放行");
        clearTimeout(timer);
        proc.kill("SIGTERM");
        console.log(`   PASS: MCP 协议、双入口、单文件 UI 与 WS CSP 校验全部通过`);
        resolve();
      }
    }
  });

  proc.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "1.0" } },
    }) + "\n"
  );
});

fs.rmSync(tmpData, { recursive: true, force: true });
console.log("ALL TESTS PASSED!");
