export type ConflictLayoutMode = "split" | "three-pane";

export interface LayoutPrefs {
  sidebarWidth: number;
  changesLeftRatio: number;
  changesUnstagedRatio: number;
  historyBottomRatio: number;
  historyDetailLeftRatio: number;
  conflictLayoutMode: ConflictLayoutMode;
  conflictFilesWidth: number;
  conflictTopRatio: number;
  conflictThreePaneLeftRatio: number;
  conflictThreePaneRightRatio: number;
}

export const DEFAULT_LAYOUT: LayoutPrefs = {
  sidebarWidth: 296,
  changesLeftRatio: 0.34,
  changesUnstagedRatio: 0.5,
  historyBottomRatio: 0.46,
  historyDetailLeftRatio: 0.42,
  conflictLayoutMode: "three-pane",
  conflictFilesWidth: 232,
  conflictTopRatio: 0.56,
  conflictThreePaneLeftRatio: 0.3333,
  conflictThreePaneRightRatio: 0.3333,
};

const LAYOUT_CACHE_KEY = "gitpulse:layout:v1";

export function clamp(val: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, val));
}

function pickNumber(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return clamp(value, min, max);
}

function pickConflictLayoutMode(value: unknown): ConflictLayoutMode {
  return value === "split" || value === "three-pane"
    ? value
    : DEFAULT_LAYOUT.conflictLayoutMode;
}

export interface RawLayoutPrefs extends Partial<Omit<LayoutPrefs, "conflictLayoutMode">> {
  conflictLayoutMode?: string;
}

export function normalizeLayout(raw?: RawLayoutPrefs | null): LayoutPrefs {
  if (!raw) return { ...DEFAULT_LAYOUT };
  let left = pickNumber(
    raw.conflictThreePaneLeftRatio,
    DEFAULT_LAYOUT.conflictThreePaneLeftRatio,
    0.18,
    0.42
  );
  let right = pickNumber(
    raw.conflictThreePaneRightRatio,
    DEFAULT_LAYOUT.conflictThreePaneRightRatio,
    0.18,
    0.42
  );
  if (left + right > 0.78) {
    const scale = 0.78 / (left + right);
    left = Number((left * scale).toFixed(4));
    right = Number((right * scale).toFixed(4));
  }
  return {
    sidebarWidth: Math.round(
      pickNumber(raw.sidebarWidth, DEFAULT_LAYOUT.sidebarWidth, 200, 560)
    ),
    changesLeftRatio: pickNumber(
      raw.changesLeftRatio,
      DEFAULT_LAYOUT.changesLeftRatio,
      0.18,
      0.65
    ),
    changesUnstagedRatio: pickNumber(
      raw.changesUnstagedRatio,
      DEFAULT_LAYOUT.changesUnstagedRatio,
      0.15,
      0.85
    ),
    historyBottomRatio: pickNumber(
      raw.historyBottomRatio,
      DEFAULT_LAYOUT.historyBottomRatio,
      0.2,
      0.75
    ),
    historyDetailLeftRatio: pickNumber(
      raw.historyDetailLeftRatio,
      DEFAULT_LAYOUT.historyDetailLeftRatio,
      0.2,
      0.75
    ),
    conflictLayoutMode: pickConflictLayoutMode(raw.conflictLayoutMode),
    conflictFilesWidth: Math.round(
      pickNumber(
        raw.conflictFilesWidth,
        DEFAULT_LAYOUT.conflictFilesWidth,
        168,
        420
      )
    ),
    conflictTopRatio: pickNumber(
      raw.conflictTopRatio,
      DEFAULT_LAYOUT.conflictTopRatio,
      0.22,
      0.78
    ),
    conflictThreePaneLeftRatio: left,
    conflictThreePaneRightRatio: right,
  };
}

export function hasPersistedLayout(raw?: RawLayoutPrefs | null): boolean {
  if (!raw) return false;
  return (
    (raw.sidebarWidth ?? 0) > 0 ||
    (raw.changesLeftRatio ?? 0) > 0 ||
    (raw.changesUnstagedRatio ?? 0) > 0 ||
    (raw.historyBottomRatio ?? 0) > 0 ||
    (raw.historyDetailLeftRatio ?? 0) > 0 ||
    raw.conflictLayoutMode === "split" ||
    raw.conflictLayoutMode === "three-pane" ||
    (raw.conflictFilesWidth ?? 0) > 0 ||
    (raw.conflictTopRatio ?? 0) > 0 ||
    (raw.conflictThreePaneLeftRatio ?? 0) > 0 ||
    (raw.conflictThreePaneRightRatio ?? 0) > 0
  );
}

export function loadCachedLayout(): LayoutPrefs {
  try {
    const str = window.localStorage.getItem(LAYOUT_CACHE_KEY);
    if (!str) return { ...DEFAULT_LAYOUT };
    return normalizeLayout(JSON.parse(str));
  } catch {
    return { ...DEFAULT_LAYOUT };
  }
}

export function saveCachedLayout(layout: LayoutPrefs): void {
  try {
    window.localStorage.setItem(LAYOUT_CACHE_KEY, JSON.stringify(layout));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}
