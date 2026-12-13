// sim-slim.mjs
// 零外部依赖的 iOS 模拟器极速瘦身与内存测量模块
// 原理：原子合并写入 /private/var/tmp/com.apple.CoreSimulator.SimDevice.<UDID>/disabled.plist，
// 禁用开发无关的 ~170 个后台守护进程（小组件/Siri/Spotlight/iCloud/健康/遥测等），完全可逆。

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_STORE_ROOT = "/private/var/tmp";

export const SLIM_CATEGORIES = [
  {
    id: "widgets",
    name: "小组件与壁纸",
    approxMB: 675,
    labels: [
      "com.apple.PosterBoard",
      "com.apple.chronod",
      "com.apple.liveactivitiesd",
      "com.apple.navd",
    ],
  },
  {
    id: "siri",
    name: "Siri 与端侧智能",
    approxMB: 265,
    labels: [
      "com.apple.assistant_cdmd",
      "com.apple.assistant_service",
      "com.apple.siriactionsd",
      "com.apple.siriinferenced",
      "com.apple.siriknowledged",
      "com.apple.sirittsd",
      "com.apple.siri.context.service",
      "com.apple.siri.acousticsignature",
      "com.apple.corespeechd",
      "com.apple.voiced",
      "com.apple.voicebankingd",
      "com.apple.speechmodeltrainingd",
      "com.apple.intelligenceplatformd",
      "com.apple.intelligencecontextd",
      "com.apple.intelligenceflowd",
      "com.apple.intelligencetasksd",
      "com.apple.generativeexperiencesd",
      "com.apple.knowledgeconstructiond",
      "com.apple.naturallanguaged",
      "com.apple.textunderstandingd",
      "com.apple.modelcatalogd",
      "com.apple.modelmanagerd",
      "com.apple.mlhostd",
      "com.apple.mlruntimed",
      "com.apple.suggestd",
      "com.apple.parsecd",
      "com.apple.parsec-fbf",
      "com.apple.proactiveeventtrackerd",
    ],
  },
  {
    id: "search",
    name: "Spotlight 搜索",
    approxMB: 50,
    labels: [
      "com.apple.searchd",
      "com.apple.searchtoold",
      "com.apple.spotlightknowledged",
      "com.apple.spotlightknowledged.updater",
      "com.apple.corespotlightservice",
    ],
  },
  {
    id: "icloud",
    name: "iCloud 与账号同步",
    approxMB: 100,
    labels: [
      "com.apple.appleaccountd",
      "com.apple.appleaccounttransparencyd",
      "com.apple.appleidsetupd",
      "com.apple.akd",
      "com.apple.amsaccountsd",
      "com.apple.amsengagementd",
      "com.apple.amsondevicestoraged",
      "com.apple.cloudd",
      "com.apple.cloudphotod",
      "com.apple.ckdiscretionaryd",
      "com.apple.cloudsettingssyncagent",
      "com.apple.bird",
      "com.apple.syncdefaultsd",
      "com.apple.cdpd",
      "com.apple.sosd",
      "com.apple.SecureBackupDaemon",
      "com.apple.TrustedPeersHelper",
      "com.apple.protectedcloudstorage.protectedcloudkeysyncing",
      "com.apple.icloudmailagent",
      "com.apple.icloudsubscriptionoptimizerd",
      "com.apple.communicationtrustd",
    ],
  },
  {
    id: "store",
    name: "推送与内购 StoreKit",
    approxMB: 80,
    labels: [
      "com.apple.appstored",
      "com.apple.appstorecomponentsd",
      "com.apple.apsd",
      "com.apple.itunescloudd",
      "com.apple.itunesstored",
      "com.apple.storekitd",
      "com.apple.amsaccountsd",
      "com.apple.amsengagementd",
      "com.apple.amsondevicestoraged",
      "com.apple.passd",
      "com.apple.financed",
      "com.apple.videosubscriptionsd",
      "com.apple.assetsubscriptiond",
      "com.apple.musicd",
    ],
  },
  {
    id: "pim",
    name: "邮件/日历/通讯录",
    approxMB: 80,
    labels: [
      "com.apple.email.maild",
      "com.apple.exchangesyncd",
      "com.apple.dataaccess.dataaccessd",
      "com.apple.calaccessd",
      "com.apple.remindd",
      "com.apple.contactsd",
      "com.apple.contacts.postersyncd",
      "com.apple.peopled",
    ],
  },
  {
    id: "web",
    name: "Safari 同步与通用链接",
    approxMB: 50,
    labels: [
      "com.apple.SafariBookmarksSyncAgent",
      "com.apple.Safari.History",
      "com.apple.Safari.passwordbreachd",
      "com.apple.Safari.SafeBrowsing.Service",
      "com.apple.safarifetcherd",
      "com.apple.WebBookmarks.webbookmarksd",
      "com.apple.webkit.adattributiond",
      "com.apple.webkit.webpushd",
      "com.apple.webprivacyd",
      "com.apple.swcd",
    ],
  },
  {
    id: "family",
    name: "家庭与屏幕使用时间",
    approxMB: 65,
    labels: [
      "com.apple.familycircled",
      "com.apple.FamilyControlsAgent",
      "com.apple.familynotification",
      "com.apple.askpermissiond",
      "com.apple.asktod",
      "com.apple.ScreenTimeAgent",
      "com.apple.ScreenTimeSettingsAgent",
      "com.apple.UsageTrackingAgent",
    ],
  },
  {
    id: "health",
    name: "健康与智能家居",
    approxMB: 135,
    labels: [
      "com.apple.healthd",
      "com.apple.healthappd",
      "com.apple.healthcontentd",
      "com.apple.healtheventsd",
      "com.apple.healthrecordsd",
      "com.apple.finhealthd",
      "com.apple.homed",
      "com.apple.homeeventsd",
      "com.apple.fitcore",
      "com.apple.fitcore.session",
      "com.apple.fitnesscoachingd",
      "com.apple.fitnessintelligenced",
      "com.apple.activityawardsd",
      "com.apple.activitysharingd",
    ],
  },
  {
    id: "photos",
    name: "相册与媒体分析",
    approxMB: 60,
    labels: [
      "com.apple.photoanalysisd",
      "com.apple.photosface",
      "com.apple.mediaanalysisd",
      "com.apple.mediaanalysisd.service",
      "com.apple.mediastream.mstreamd",
      "com.apple.medialibraryd",
      "com.apple.assetsd",
      "com.apple.assetsd.nebulad",
    ],
  },
  {
    id: "apps",
    name: "新闻/天气/地图/提示",
    approxMB: 90,
    labels: [
      "com.apple.newsd",
      "com.apple.weatherd",
      "com.apple.Maps.mapssyncd",
      "com.apple.Maps.mapspushd",
      "com.apple.Maps.geocorrectiond",
      "com.apple.maps.destinationd",
      "com.apple.MapKit.SnapshotService",
      "com.apple.jetpackassetd",
      "com.apple.tipsd",
      "com.apple.gamesaved",
      "com.apple.GameController.gamecontrollerd",
    ],
  },
  {
    id: "messaging",
    name: "iMessage 与 FaceTime",
    approxMB: 60,
    labels: [
      "com.apple.identityservicesd",
      "com.apple.ids_simd",
      "com.apple.imautomatichistorydeletionagent",
      "com.apple.imcore.imtransferagent",
      "com.apple.imdpersistence.IMDPersistenceAgent",
      "com.apple.facetimemessagestored",
      "com.apple.telephonyutilities.callservicesd",
    ],
  },
  {
    id: "connectivity",
    name: "接力/CarPlay/查找",
    approxMB: 65,
    labels: [
      "com.apple.rapportd",
      "com.apple.companiond",
      "com.apple.carkitd",
      "com.apple.wcd",
      "com.apple.tvremoted",
      "com.apple.avatarsd",
      "com.apple.stickersd",
      "com.apple.sociallayerd",
      "com.apple.announced",
      "com.apple.navd",
      "com.apple.findmy.findmylocated",
    ],
  },
  {
    id: "telemetry",
    name: "广告与诊断遥测",
    approxMB: 105,
    labels: [
      "com.apple.ap.adprivacyd",
      "com.apple.ap.promotedcontentd",
      "com.apple.diagnosticextensionsd",
      "com.apple.feedbackd",
      "com.apple.rtcreportingd",
      "com.apple.securityuploadd",
      "com.apple.geoanalyticsd",
      "com.apple.triald",
      "com.apple.followupd",
      "com.apple.purplebuddy.budd",
      "com.apple.devicecheckd",
    ],
  },
  {
    id: "mdm",
    name: "设备管理 MDM",
    approxMB: 10,
    labels: [
      "com.apple.remotemanagementd",
      "com.apple.RemoteManagementAgent",
      "com.apple.managedassetsd",
    ],
  },
  {
    id: "other",
    name: "其他后台守护服务",
    approxMB: 225,
    labels: [
      "com.apple.financed",
      "com.apple.passd",
      "com.apple.merchantd",
      "com.apple.coreidvd",
      "com.apple.businessservicesd",
      "com.apple.deviceaccessd",
      "com.apple.replicatord",
      "com.apple.linkd",
      "com.apple.ind",
      "com.apple.storagedatad",
      "com.apple.StatusKitAgent",
      "com.apple.countryd",
      "com.apple.mobileassetd",
      "com.apple.managedconfiguration.passcodenagd",
      "com.apple.accessibility.axassetsd",
      "com.apple.ClipServices.clipserviced",
    ],
  },
];

// 永远保持启用的核心保护项（禁用会导致系统分享面板失效、Spotlight 内存泄漏或 XCUITest 变慢）
const ALWAYS_KEEP_LABELS = new Set([
  "com.apple.assistantd",
  "com.apple.gamed",
  "com.apple.sharingd",
]);

export function getAllManagedLabels() {
  const set = new Set();
  for (const cat of SLIM_CATEGORIES) {
    for (const lbl of cat.labels) {
      if (!ALWAYS_KEEP_LABELS.has(lbl)) set.add(lbl);
    }
  }
  return set;
}

export function computeDesiredDisabled(exceptCategories = []) {
  const exceptSet = new Set(exceptCategories || []);
  const desired = getAllManagedLabels();
  for (const cat of SLIM_CATEGORIES) {
    if (!exceptSet.has(cat.id)) continue;
    for (const lbl of cat.labels) desired.delete(lbl);
  }
  return desired;
}

function storeDir(udid, storeRoot = DEFAULT_STORE_ROOT) {
  return path.join(storeRoot, `com.apple.CoreSimulator.SimDevice.${udid}`);
}

function storePath(udid, storeRoot = DEFAULT_STORE_ROOT) {
  return path.join(storeDir(udid, storeRoot), "disabled.plist");
}

function escapeXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// 解析标准 XML plist dict 中的 <key>...</key><true/>|<false/>
export function parseDisabledPlist(xmlText) {
  const entries = {};
  const re = /<key>([^<]+)<\/key>\s*<(true|false)\s*\/>/g;
  let m;
  while ((m = re.exec(xmlText)) !== null) {
    entries[m[1]] = m[2] === "true";
  }
  return entries;
}

export function encodeDisabledPlist(entries) {
  const keys = Object.keys(entries).sort();
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
  ];
  for (const k of keys) {
    lines.push(`\t<key>${escapeXml(k)}</key>`);
    lines.push(`\t<${entries[k] ? "true" : "false"}/>`);
  }
  lines.push(`</dict>`, `</plist>`, "");
  return lines.join("\n");
}

export function readDisabledStore(udid, storeRoot = DEFAULT_STORE_ROOT) {
  const p = storePath(udid, storeRoot);
  if (!fs.existsSync(p)) return {};
  const text = fs.readFileSync(p, "utf8");
  return parseDisabledPlist(text);
}

// 原子合并写入 disabled.plist，完全保留系统自己管理的其他条目
export function writeDisabledStore(udid, toDisable = [], toEnable = [], storeRoot = DEFAULT_STORE_ROOT) {
  const entries = readDisabledStore(udid, storeRoot);
  for (const lbl of toDisable) {
    if (!ALWAYS_KEEP_LABELS.has(lbl)) entries[lbl] = true;
  }
  for (const lbl of toEnable) {
    entries[lbl] = false;
  }
  for (const keep of ALWAYS_KEEP_LABELS) {
    if (entries[keep]) entries[keep] = false;
  }

  const dir = storeDir(udid, storeRoot);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpFile = path.join(dir, `disabled.plist.${crypto.randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(tmpFile, encodeDisabledPlist(entries), { encoding: "utf8", mode: 0o644 });
  fs.renameSync(tmpFile, storePath(udid, storeRoot));
  return entries;
}

export function getSlimStatus(udid, storeRoot = DEFAULT_STORE_ROOT) {
  const managed = getAllManagedLabels();
  const entries = readDisabledStore(udid, storeRoot);
  let disabledCount = 0;
  for (const lbl of managed) {
    if (entries[lbl] === true) disabledCount += 1;
  }
  const activeCategories = SLIM_CATEGORIES.map((c) => {
    const off = c.labels.filter((l) => entries[l] === true).length;
    return {
      id: c.id,
      name: c.name,
      approxMB: c.approxMB,
      disabled: off === c.labels.length,
      disabledCount: off,
      total: c.labels.length,
    };
  });
  return {
    udid,
    isSlim: disabledCount >= Math.floor(managed.size * 0.4),
    disabledCount,
    managedTotal: managed.size,
    categories: activeCategories,
  };
}

// 统计指定已启动模拟器的实时进程数与真实独占物理内存（优先通过内核 proc_pid_rusage 读取 phys_footprint，避免 dyld 共享库在 200+ 子进程间被 RSS 重复累加）
export async function measureSimulatorStats(udid, footprintBin = "") {
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid=,ppid=,rss=,command="], {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 4000,
    });
    const procs = [];
    let rootPid = -1;
    for (const line of stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const rssKB = Number(m[3]);
      const cmd = m[4];
      procs.push({ pid, ppid, rssKB, cmd });
      if (cmd.includes("launchd_sim") && cmd.includes(udid)) {
        rootPid = pid;
      }
    }
    if (rootPid < 0) {
      return { ok: false, processCount: 0, memoryMB: 0 };
    }

    // BFS 找出 launchd_sim 进程树下所有子进程
    const childrenMap = new Map();
    for (const p of procs) {
      if (!childrenMap.has(p.ppid)) childrenMap.set(p.ppid, []);
      childrenMap.get(p.ppid).push(p);
    }
    const visited = new Set([rootPid]);
    const queue = [rootPid];
    const pidMap = new Map(procs.map((p) => [p.pid, p]));
    let totalRssKB = pidMap.get(rootPid)?.rssKB || 0;

    while (queue.length) {
      const cur = queue.shift();
      for (const child of childrenMap.get(cur) || []) {
        if (visited.has(child.pid)) continue;
        visited.add(child.pid);
        totalRssKB += child.rssKB;
        queue.push(child.pid);
      }
    }

    let memoryMB = Math.round(totalRssKB / 1024);
    if (footprintBin && fs.existsSync(footprintBin)) {
      try {
        const pidArgs = ["--footprint", ...Array.from(visited, String)];
        const { stdout: fpOut } = await execFileAsync(footprintBin, pidArgs, { timeout: 2000 });
        const bytes = Number(fpOut.trim());
        if (Number.isFinite(bytes) && bytes > 0) {
          memoryMB = Math.round(bytes / (1024 * 1024));
        }
      } catch {
        // 回退 RSS
      }
    }

    return {
      ok: true,
      rootPid,
      processCount: visited.size,
      memoryMB,
    };
  } catch {
    return { ok: false, processCount: 0, memoryMB: 0 };
  }
}
