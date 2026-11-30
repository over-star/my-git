export interface UiFontPreset {
  id: string;
  label: string;
  stack: string;
}

export const UI_FONT_PRESETS: UiFontPreset[] = [
  {
    id: "default",
    label: "系统默认",
    stack:
      '"Geist", "Inter", "Segoe UI", system-ui, -apple-system, sans-serif',
  },
  {
    id: "yahei",
    label: "微软雅黑",
    stack: '"Microsoft YaHei", "微软雅黑", "PingFang SC", sans-serif',
  },
  {
    id: "pingfang",
    label: "思源 / 苹方",
    stack:
      '"PingFang SC", "Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei", sans-serif',
  },
  {
    id: "segoe",
    label: "Segoe UI",
    stack: '"Segoe UI", "Microsoft YaHei", system-ui, sans-serif',
  },
  {
    id: "mono",
    label: "等宽字体",
    stack:
      '"JetBrains Mono", "Cascadia Code", Consolas, "Microsoft YaHei", monospace',
  },
];

const DEFAULT_FONT_STACK = UI_FONT_PRESETS[0].stack;

export function isPresetUiFont(fontFamily?: string): boolean {
  const key = (fontFamily || "default").trim();
  return UI_FONT_PRESETS.some((p) => p.id === key);
}

export function resolveUiFontStack(fontFamily?: string): string {
  const key = (fontFamily || "").trim();
  if (!key || key === "default") return DEFAULT_FONT_STACK;
  const preset = UI_FONT_PRESETS.find((p) => p.id === key);
  if (preset) return preset.stack;
  const safeName = key.replace(/["\\;{}]/g, "").trim();
  if (!safeName) return DEFAULT_FONT_STACK;
  return `"${safeName}", "Microsoft YaHei", system-ui, -apple-system, sans-serif`;
}

export function getUiFontLabel(fontFamily?: string): string {
  const key = (fontFamily || "").trim() || "default";
  const preset = UI_FONT_PRESETS.find((p) => p.id === key);
  if (preset) return preset.label;
  return key;
}
