// icons.js
// 统一 14x14 精简 SVG 图标库与全局常量（语义色标、定位预设、USB HID 键盘映射）

export const SEMANTIC_COLORS = [
  { key: "1", color: "#ef4444", tag: "Bug" },
  { key: "2", color: "#fb923c", tag: "布局" },
  { key: "3", color: "#facc15", tag: "样式" },
  { key: "4", color: "#38bdf8", tag: "交互" },
  { key: "5", color: "#a78bfa", tag: "动效" },
  { key: "6", color: "#22c55e", tag: "确认" },
];

export const LOCATION_PRESETS = [
  { name: "北京", lat: 39.9042, lon: 116.4074 },
  { name: "上海", lat: 31.2304, lon: 121.4737 },
  { name: "旧金山", lat: 37.7749, lon: -122.4194 },
  { name: "东京", lat: 35.6762, lon: 139.6503 },
  { name: "伦敦", lat: 51.5074, lon: -0.1278 },
];

export const KEY_CODE_TO_HID = (() => {
  const m = new Map();
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (let i = 0; i < 26; i++) m.set(`Key${letters[i]}`, 4 + i);
  for (let i = 1; i <= 9; i++) m.set(`Digit${i}`, 29 + i);
  const pairs = [
    ["Digit0", 39], ["Enter", 40], ["NumpadEnter", 40], ["Escape", 41],
    ["Backspace", 42], ["Tab", 43], ["Space", 44], ["Minus", 45],
    ["Equal", 46], ["BracketLeft", 47], ["BracketRight", 48], ["Backslash", 49],
    ["Semicolon", 51], ["Quote", 52], ["Backquote", 53], ["Comma", 54],
    ["Period", 55], ["Slash", 56], ["ArrowRight", 79], ["ArrowLeft", 80],
    ["ArrowDown", 81], ["ArrowUp", 82], ["Delete", 76],
  ];
  for (const [k, v] of pairs) m.set(k, v);
  return m;
})();

export const ICONS = {
  refresh: `<svg width="13" height="13" viewBox="0 0 20 20" fill="none"><path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2M16.2 3.8v2.8h-2.8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  inspect: `<svg width="14" height="14" viewBox="0 0 20 20" fill="none"><rect x="3" y="3" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.5 2"/><path d="M10.5 10.5l6.2 2.4-2.6 1-1 2.6-2.6-6Z" fill="currentColor"/></svg>`,
  record: (active) =>
    `<svg width="14" height="14" viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="6.5" stroke="currentColor" stroke-width="1.5"/><circle cx="10" cy="10" r="3" fill="${active ? "#ef4444" : "currentColor"}"/></svg>`,
  annotate: `<svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M10 3.5a6.5 6.5 0 0 0-5.4 10.1L3.6 16.5l3-.8A6.5 6.5 0 1 0 10 3.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M10 7.2v5.6M7.2 10h5.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  list: `<svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M4 5.5h2M9 5.5h7M4 10h2M9 10h7M4 14.5h2M9 14.5h7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  sun: `<svg width="14" height="14" viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="3.5" stroke="currentColor" stroke-width="1.6"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M15.3 4.7l-1.4 1.4M6.1 13.9l-1.4 1.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  moon: `<svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M15.5 12.2A6 6 0 0 1 7.8 4.5a6.2 6.2 0 1 0 7.7 7.7Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
  camera: `<svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M7 5.5h6l1 1.5h2a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-6A1.5 1.5 0 0 1 4 7h2l1-1.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="10" cy="11.2" r="2.4" stroke="currentColor" stroke-width="1.5"/></svg>`,
  sliders: `<svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M4 6h12M4 10h12M4 14h12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="7" cy="6" r="1.5" fill="currentColor"/><circle cx="13" cy="10" r="1.5" fill="currentColor"/><circle cx="9" cy="14" r="1.5" fill="currentColor"/></svg>`,
  home: `<svg width="13" height="13" viewBox="0 0 20 20" fill="none"><rect x="5.5" y="2.8" width="9" height="14.4" rx="2.2" stroke="currentColor" stroke-width="1.4"/><path d="M8.3 14.4h3.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  phoneEmpty: `<svg width="52" height="52" viewBox="0 0 20 20" fill="none" style="color:var(--text-tertiary)"><rect x="5.25" y="1.75" width="9.5" height="16.5" rx="2.25" stroke="currentColor" stroke-width="1.2"/><path d="M8.5 3.6h3" stroke="currentColor" stroke-width="1" stroke-linecap="round"/><rect x="8.25" y="15.6" width="3.5" height="0.7" rx="0.35" fill="currentColor"/></svg>`,
};

export function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
