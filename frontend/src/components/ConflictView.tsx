import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  Check,
  CheckCircle2,
  Code2,
  Columns2,
  Columns3,
  Edit3,
  ExternalLink,
  FoldVertical,
  GitMerge,
  Link2,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  RotateCcw,
  Rows2,
  UnfoldVertical,
  WrapText,
  XCircle,
} from "lucide-react";
import type {
  RepoLocation,
  RepoStatus,
} from "../../bindings/gitpulse/internal/git/models";
import { GitService } from "../../bindings/gitpulse";
import { AITool } from "./ai/AITool";
import { ConflictThreePaneView } from "./ConflictThreePaneView";
import { ConfirmDangerModal } from "./Dialogs";
import { SplitHandle } from "./SplitHandle";
import {
  buildMergedText,
  buildSideBySideDiffRows,
  buildThreeWayConflictDocumentWithMeta,
  buildTwoWayConflictDocumentWithMeta,
  type ChangeSegment,
  type ConflictChoice,
  type ConflictDocumentSegment,
  type ConflictSegment,
  extractConflictLabels,
  getSegmentResolvedLines,
  hasConflictMarkers,
  hasExternalDiskEdits,
  isSideSelected,
  type NormalSegment,
  parseConflictDocument,
  type SideBySideDiffRow,
  toggleConflictSide,
} from "../utils/conflictParser";
import type { IntraLineSegment } from "../utils/intraLineDiff";
import {
  type ConflictLayoutMode,
  DEFAULT_LAYOUT,
  type LayoutPrefs,
} from "../utils/layout";

interface ConflictViewProps {
  repo: RepoLocation;
  status: RepoStatus | null;
  layoutMode: ConflictLayoutMode;
  filesWidth: number;
  topRatio: number;
  threePaneLeftRatio: number;
  threePaneRightRatio: number;
  mainSidebarCollapsed: boolean;
  onToggleMainSidebar: () => void;
  onChangeLayout: (patch: Partial<LayoutPrefs>, persist: boolean) => void;
  onRefresh: () => Promise<void>;
  onNotify: (type: "success" | "error" | "info", msg: string) => void;
  onGoToChanges: () => void;
}

interface FileDraftState {
  rawOriginal: string;
  segments: ConflictDocumentSegment[];
  rawMode: boolean;
  rawDraft: string;
  rawDirty: boolean;
  customDraftsById: Record<string, string[]>;
  isBinary?: boolean;
  isTruncated?: boolean;
  fileSize?: number;
  useCRLF?: boolean;
  usedFallbackDiff?: boolean;
  diskChangedNotice?: boolean;
  dirty?: boolean;
}

function splitFilePath(fullPath: string): { name: string; dir: string } {
  const idx = fullPath.lastIndexOf("/");
  if (idx < 0) return { name: fullPath, dir: "" };
  return { name: fullPath.slice(idx + 1), dir: fullPath.slice(0, idx) };
}

function formatFileSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function getMergeStateLabels(state: string): {
  name: string;
  abortTitle: string;
  abortBtn: string;
  abortDesc: string;
  continueBtn: string;
} {
  switch (state) {
    case "rebase":
      return {
        name: "Rebase",
        abortTitle: "确认中止当前 Rebase？",
        abortBtn: "中止 Rebase",
        abortDesc:
          "这将执行 git rebase --abort，放弃当前变基中的冲突解决改动并恢复分支。",
        continueBtn: "继续 Rebase",
      };
    case "cherry-pick":
      return {
        name: "Cherry-pick",
        abortTitle: "确认中止当前 Cherry-pick？",
        abortBtn: "中止 Cherry-pick",
        abortDesc:
          "这将执行 git cherry-pick --abort，放弃当前拣选中的冲突解决改动。",
        continueBtn: "继续 Cherry-pick",
      };
    case "revert":
      return {
        name: "Revert",
        abortTitle: "确认中止当前 Revert？",
        abortBtn: "中止 Revert",
        abortDesc:
          "这将执行 git revert --abort，放弃当前回退中的冲突解决改动。",
        continueBtn: "继续 Revert",
      };
    default:
      return {
        name: "Merge",
        abortTitle: "确认中止当前合并？",
        abortBtn: "中止合并",
        abortDesc:
          "这将中止正在进行的合并并放弃所有未提交的冲突解决改动，恢复工作区到 HEAD。",
        continueBtn: "完成合并提交",
      };
  }
}

function getChoiceBadge(seg: ConflictSegment): {
  label: string;
  className: string;
} {
  switch (seg.choice) {
    case "ours":
      return {
        label: "已选: Ours",
        className: "bg-[#e0f2fe] text-[#0369a1] border-[#bae6fd]",
      };
    case "theirs":
      return {
        label: "已选: Theirs",
        className: "bg-[#ede9fe] text-[#6d28d9] border-[#ddd6fe]",
      };
    case "both_ours_first":
      return {
        label: "已选: Ours → Theirs",
        className: "bg-[#ccfbf1] text-[#0f766e] border-[#99f6e4]",
      };
    case "both_theirs_first":
      return {
        label: "已选: Theirs → Ours",
        className: "bg-[#ccfbf1] text-[#0f766e] border-[#99f6e4]",
      };
    case "neither":
      return {
        label: "已选: 均不保留",
        className: "bg-[#f1f5f9] text-[#475569] border-[#cbd5e1]",
      };
    case "custom":
      return {
        label: "已手改",
        className: "bg-[#fef3c7] text-[#b45309] border-[#fde68a]",
      };
    case "unresolved":
    default:
      return {
        label: "待解决",
        className: "bg-[#fef2f2] text-[#dc2626] border-[#fecaca]",
      };
  }
}

function renderIntraLineText(
  text: string,
  segs: IntraLineSegment[] | undefined,
  highlightClass: string
) {
  if (!segs || segs.length === 0) return text || " ";
  return segs.map((s, idx) =>
    s.changed ? (
      <span key={idx} className={highlightClass}>
        {s.text}
      </span>
    ) : (
      <React.Fragment key={idx}>{s.text}</React.Fragment>
    )
  );
}

const AlignedDiffRows: React.FC<{
  rows: SideBySideDiffRow[];
  wrapLines: boolean;
  unresolved?: boolean;
  oursDimmed?: boolean;
  theirsDimmed?: boolean;
  oursStrike?: boolean;
  theirsStrike?: boolean;
  changeOrigin?: "ours" | "theirs" | "both_same";
}> = ({
  rows,
  wrapLines,
  unresolved = false,
  oursDimmed = false,
  theirsDimmed = false,
  oursStrike = false,
  theirsStrike = false,
  changeOrigin,
}) => {
  if (rows.length === 0) {
    return (
      <div className="grid grid-cols-2 divide-x divide-[#e2e8f0] font-mono text-[11px] italic text-[#94a3b8]">
        <div className="px-3 py-1.5">(空)</div>
        <div className="px-3 py-1.5">(空)</div>
      </div>
    );
  }

  const preCls = wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre";

  const renderHalf = (side: "left" | "right") => {
    const isLeft = side === "left";
    const dimmed = isLeft ? oursDimmed : theirsDimmed;
    const strike = isLeft ? oursStrike : theirsStrike;

    return (
      <div
        className={`min-w-0 overflow-x-auto conflict-code-scroll ${
          dimmed ? "opacity-45" : ""
        }`}
      >
        <div className={wrapLines ? "w-full" : "min-w-max"}>
          {rows.map((row, idx) => {
            const isModify = row.kind === "modify";
            const isOnlyLeft = row.kind === "only-left";
            const isOnlyRight = row.kind === "only-right";
            const isNonConflict = changeOrigin !== undefined;
            const text = isLeft ? row.leftText : row.rightText;
            const lineNo = isLeft ? row.leftLineNo : row.rightLineNo;
            const segs = isLeft ? row.leftSegs : row.rightSegs;

            let gutter = " ";
            let bg = "";
            let gutterColor = "text-[#94a3b8]";
            let intraHighlight = isLeft
              ? "bg-[#7dd3fc]/75 text-[#0c4a6e] rounded-[2px]"
              : "bg-[#c4b5fd]/80 text-[#3b0764] rounded-[2px]";

            if (isNonConflict) {
              // Calm IDEA-style non-conflict colors: blue/green for new side, muted gray for unchanged base side
              const isNew =
                changeOrigin === "both_same" ||
                (changeOrigin === "ours" && isLeft) ||
                (changeOrigin === "theirs" && !isLeft);
              if (text === null) {
                bg = "bg-[#f1f5f9]/70";
              } else if (isModify || (isLeft ? isOnlyLeft : isOnlyRight) || changeOrigin === "both_same") {
                if (isNew) {
                  gutter = (isLeft ? isOnlyLeft : isOnlyRight) ? "+" : "~";
                  bg = (isLeft ? isOnlyLeft : isOnlyRight)
                    ? "bg-[#dcfce7]/55"
                    : "bg-[#dbeafe]/55";
                  gutterColor = (isLeft ? isOnlyLeft : isOnlyRight)
                    ? "text-[#16a34a]"
                    : "text-[#2563eb]";
                  intraHighlight = (isLeft ? isOnlyLeft : isOnlyRight)
                    ? "bg-[#86efac]/75 text-[#052e16] rounded-[2px]"
                    : "bg-[#93c5fd]/75 text-[#172554] rounded-[2px]";
                } else {
                  gutter = " ";
                  bg = "bg-[#f1f5f9]/85";
                  gutterColor = "text-[#94a3b8]";
                  intraHighlight = "bg-[#cbd5e1]/80 text-[#334155] rounded-[2px]";
                }
              }
            } else if (unresolved) {
              gutter = isModify
                ? "!"
                : (isLeft ? isOnlyLeft : isOnlyRight)
                ? "!"
                : " ";
              bg =
                text === null
                  ? "bg-[#f1f5f9]/75"
                  : isModify || (isLeft ? isOnlyLeft : isOnlyRight)
                  ? "bg-[#fee2e2]/55"
                  : "bg-[#fef2f2]/55";
              gutterColor = gutter !== " " ? "text-[#dc2626]" : "text-[#94a3b8]";
              intraHighlight = "bg-[#fecaca]/85 text-[#7f1d1d] rounded-[2px]";
            } else {
              gutter = isModify
                ? "~"
                : isLeft
                ? isOnlyLeft
                  ? "+"
                  : " "
                : isOnlyRight
                ? "+"
                : " ";
              bg =
                text === null
                  ? "bg-[#f1f5f9]/75"
                  : isModify
                  ? isLeft
                    ? "bg-[#e0f2fe]/50"
                    : "bg-[#ede9fe]/50"
                  : isLeft
                  ? isOnlyLeft
                    ? "bg-[#dbeafe]/65"
                    : ""
                  : isOnlyRight
                  ? "bg-[#e9d5ff]/55"
                  : "";
              gutterColor =
                gutter === "+" || gutter === "~"
                  ? isLeft
                    ? "text-[#0284c7]"
                    : "text-[#7c3aed]"
                  : "text-[#94a3b8]";
              intraHighlight = isLeft
                ? "bg-[#bae6fd]/85 text-[#0c4a6e] rounded-[2px]"
                : "bg-[#ddd6fe]/85 text-[#4c1d95] rounded-[2px]";
            }

            return (
              <div key={idx} className={`flex ${bg}`}>
                <span className="w-9 shrink-0 select-none text-right pr-2 text-[#64748b]/75 bg-black/[0.02] border-r border-black/[0.06]">
                  {lineNo ?? ""}
                </span>
                <span
                  className={`w-4 shrink-0 select-none text-center font-bold ${gutterColor}`}
                >
                  {text !== null ? gutter : ""}
                </span>
                <pre
                  className={`px-1.5 flex-1 ${preCls} ${
                    text === null
                      ? "select-none text-transparent"
                      : strike
                      ? "line-through text-[#94a3b8]"
                      : "text-[#0f172a]"
                  }`}
                >
                  {text === null
                    ? " "
                    : renderIntraLineText(text, segs, intraHighlight)}
                </pre>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div className="grid grid-cols-2 divide-x divide-[#eef2f6] font-mono text-[11.5px] leading-[20px]">
      {renderHalf("left")}
      {renderHalf("right")}
    </div>
  );
};

interface FoldedSliceResult {
  top: { line: string; leftLineNo: number; rightLineNo: number }[];
  foldedCount: number;
  bottom: { line: string; leftLineNo: number; rightLineNo: number }[];
}

function computeFoldedSlice(
  lines: string[],
  leftStartLine: number,
  rightStartLine: number,
  isFirst: boolean,
  isLast: boolean,
  expanded: boolean
): FoldedSliceResult {
  const mapped = lines.map((line, i) => ({
    line,
    leftLineNo: leftStartLine + i,
    rightLineNo: rightStartLine + i,
  }));
  if (expanded || lines.length <= 10) {
    return { top: mapped, foldedCount: 0, bottom: [] };
  }
  if (isFirst && !isLast) {
    const keepBottom = mapped.slice(-4);
    return {
      top: [],
      foldedCount: lines.length - keepBottom.length,
      bottom: keepBottom,
    };
  }
  if (!isFirst && isLast) {
    const keepTop = mapped.slice(0, 4);
    return {
      top: keepTop,
      foldedCount: lines.length - keepTop.length,
      bottom: [],
    };
  }
  return {
    top: mapped.slice(0, 3),
    foldedCount: lines.length - 6,
    bottom: mapped.slice(-3),
  };
}

const NormalCodeRows: React.FC<{
  segment: NormalSegment;
  startLine: number;
  rightStartLine?: number;
  isFirst: boolean;
  isLast: boolean;
  expanded: boolean;
  onExpand: () => void;
  twoColumns?: boolean;
  wrapLines?: boolean;
}> = ({
  segment,
  startLine,
  rightStartLine,
  isFirst,
  isLast,
  expanded,
  onExpand,
  twoColumns = false,
  wrapLines = false,
}) => {
  const slice = computeFoldedSlice(
    segment.lines,
    startLine,
    rightStartLine ?? startLine,
    isFirst,
    isLast,
    expanded
  );
  const preCls = wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre";

  const renderLines = (
    items: { line: string; leftLineNo: number; rightLineNo: number }[]
  ) => {
    if (items.length === 0) return null;
    if (!twoColumns) {
      return (
        <div className="overflow-x-auto conflict-code-scroll font-mono text-[11.5px] leading-[20px]">
          <div className={wrapLines ? "w-full" : "min-w-max"}>
            {items.map(({ line, leftLineNo }) => (
              <div key={leftLineNo} className="flex hover:bg-[#f8fafc]/80">
                <span className="w-10 shrink-0 select-none text-right pr-2 text-[#94a3b8] bg-[#fafbfc] border-r border-[#f1f5f9]">
                  {leftLineNo}
                </span>
                <pre className={`px-2.5 text-[#334155] flex-1 ${preCls}`}>
                  {line || " "}
                </pre>
              </div>
            ))}
          </div>
        </div>
      );
    }
    return (
      <div className="grid grid-cols-2 divide-x divide-[#f1f5f9] font-mono text-[11.5px] leading-[20px]">
        <div className="min-w-0 overflow-x-auto conflict-code-scroll">
          <div className={wrapLines ? "w-full" : "min-w-max"}>
            {items.map(({ line, leftLineNo }) => (
              <div key={`l-${leftLineNo}`} className="flex hover:bg-[#f8fafc]/80">
                <span className="w-9 shrink-0 select-none text-right pr-2 text-[#94a3b8] bg-[#fafbfc] border-r border-[#f1f5f9]">
                  {leftLineNo}
                </span>
                <span className="w-4 shrink-0 select-none" />
                <pre className={`px-1.5 text-[#334155] flex-1 ${preCls}`}>
                  {line || " "}
                </pre>
              </div>
            ))}
          </div>
        </div>
        <div className="min-w-0 overflow-x-auto conflict-code-scroll">
          <div className={wrapLines ? "w-full" : "min-w-max"}>
            {items.map(({ line, rightLineNo }) => (
              <div key={`r-${rightLineNo}`} className="flex hover:bg-[#f8fafc]/80">
                <span className="w-9 shrink-0 select-none text-right pr-2 text-[#94a3b8] bg-[#fafbfc] border-r border-[#f1f5f9]">
                  {rightLineNo}
                </span>
                <span className="w-4 shrink-0 select-none" />
                <pre className={`px-1.5 text-[#334155] flex-1 ${preCls}`}>
                  {line || " "}
                </pre>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div>
      {renderLines(slice.top)}
      {slice.foldedCount > 0 && (
        <button
          type="button"
          onClick={onExpand}
          className="group w-full h-[22px] px-3 bg-white hover:bg-[#f8fafc] text-[10.5px] text-[#94a3b8] hover:text-[#0284c7] flex items-center gap-2 cursor-pointer transition-colors"
        >
          <div className="flex-1 idea-fold-hatch opacity-70 group-hover:opacity-100" />
          <span className="shrink-0 flex items-center gap-1 whitespace-nowrap">
            <UnfoldVertical className="w-3 h-3" />
            展开 {slice.foldedCount} 行未修改代码
          </span>
          <div className="flex-1 idea-fold-hatch opacity-70 group-hover:opacity-100" />
        </button>
      )}
      {renderLines(slice.bottom)}
    </div>
  );
};

export const ConflictView: React.FC<ConflictViewProps> = ({
  repo,
  status,
  layoutMode,
  filesWidth,
  topRatio,
  threePaneLeftRatio,
  threePaneRightRatio,
  mainSidebarCollapsed,
  onToggleMainSidebar,
  onChangeLayout,
  onRefresh,
  onNotify,
  onGoToChanges,
}) => {
  const conflicted = status?.conflicted ?? [];
  const mergeState = status?.mergeState ?? "";
  const mergeMeta = getMergeStateLabels(mergeState);
  const isRebase = mergeState === "rebase";

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, FileDraftState>>({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [opBusy, setOpBusy] = useState<"continue" | "skip" | null>(null);
  const [abortConfirmOpen, setAbortConfirmOpen] = useState(false);
  const [rawDiscardConfirmOpen, setRawDiscardConfirmOpen] = useState(false);
  const [mergeSummary, setMergeSummary] = useState("");
  const [mergeDescription, setMergeDescription] = useState("");
  const [committingMerge, setCommittingMerge] = useState(false);

  const [filesCollapsed, setFilesCollapsed] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const [syncScroll, setSyncScroll] = useState(true);
  const [activeConflictIdx, setActiveConflictIdx] = useState<number>(0);
  const [activeChangeIdx, setActiveChangeIdx] = useState<number>(-1);
  const [showNonConflictChanges, setShowNonConflictChanges] = useState(true);
  const [showFullContext, setShowFullContext] = useState(false);
  const [expandedNormalIds, setExpandedNormalIds] = useState<
    Record<string, boolean>
  >({});
  const [expandedBaseIds, setExpandedBaseIds] = useState<
    Record<string, boolean>
  >({});
  const [editingSplitCustomIds, setEditingSplitCustomIds] = useState<
    Record<string, boolean>
  >({});

  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const compareScrollRef = useRef<HTMLDivElement | null>(null);
  const resultScrollRef = useRef<HTMLDivElement | null>(null);
  const threePaneScrollRef = useRef<HTMLDivElement | null>(null);
  const [flashConflictIdx, setFlashConflictIdx] = useState<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const syncSourceRef = useRef<"top" | "bottom" | "jump" | null>(null);
  const syncTimerRef = useRef<number | null>(null);
  const syncIgnoreRef = useRef<{ top: number | null; bottom: number | null }>({
    top: null,
    bottom: null,
  });
  const syncRafRef = useRef<number | null>(null);
  const splitDragRef = useRef<{ ratio: number; height: number }>({
    ratio: topRatio,
    height: 1,
  });
  const filesDragStartRef = useRef<number>(filesWidth);
  const compareBlockRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const resultBlockRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const compareChangeRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const resultChangeRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const threePaneBlockRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const threePaneChangeRefs = useRef<Record<number, HTMLDivElement | null>>({});

  const draftKey = selectedPath ? `${repo.path}::${selectedPath}` : "";
  const currentDraft = draftKey ? drafts[draftKey] : undefined;

  useEffect(() => {
    if (conflicted.length > 0) {
      if (!selectedPath || !conflicted.some((f) => f.path === selectedPath)) {
        setSelectedPath(conflicted[0].path);
      }
    } else {
      setSelectedPath(null);
    }
  }, [conflicted, repo.path, selectedPath]);

  // Clear stale summary/description when merge state or target branch changes
  useEffect(() => {
    setMergeSummary("");
    setMergeDescription("");
  }, [repo.path, mergeState, status?.mergeBranch]);

  useEffect(() => {
    if (conflicted.length !== 0 || mergeState !== "merge") {
      return;
    }
    let cancelled = false;
    GitService.GetMergeCommitMessage(repo.path)
      .then((msg) => {
        if (cancelled) return;
        if (msg.summary) {
          setMergeSummary((cur) => (cur.trim() ? cur : msg.summary));
        }
        if (msg.description) {
          setMergeDescription((cur) => (cur.trim() ? cur : msg.description));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [repo.path, conflicted.length, mergeState, status?.mergeBranch]);

  const loadFileFromDisk = useCallback(
    async (filePath: string, forceReset = false) => {
      const key = `${repo.path}::${filePath}`;
      if (!forceReset && drafts[key]) return;
      setLoading(true);
      try {
        const res = await GitService.GetConflictFile(repo.path, filePath);
        if (res.truncated) {
          setDrafts((prev) => ({
            ...prev,
            [key]: {
              rawOriginal: "",
              segments: [],
              rawMode: false,
              rawDraft: "",
              rawDirty: false,
              customDraftsById: {},
              isTruncated: true,
              fileSize: res.fileSize,
            },
          }));
          setActiveConflictIdx(0);
          return;
        }
        if (res.isBinary) {
          setDrafts((prev) => ({
            ...prev,
            [key]: {
              rawOriginal: "",
              segments: [],
              rawMode: false,
              rawDraft: "",
              rawDirty: false,
              customDraftsById: {},
              isBinary: true,
            },
          }));
          setActiveConflictIdx(0);
          return;
        }
        const rawContent = res.rawContent ?? "";
        const useCRLF = Boolean(res.useCRLF) || rawContent.includes("\r\n");
        const raw = rawContent.replace(/\r\n/g, "\n");
        const labels = extractConflictLabels(
          raw,
          status?.branch || "HEAD",
          status?.mergeBranch || "Incoming"
        );

        let segments: ConflictDocumentSegment[];
        let usedFallbackDiff = false;

        if (hasConflictMarkers(raw) && res.hasOurs && res.hasTheirs) {
          const built = res.hasBase
            ? buildThreeWayConflictDocumentWithMeta(
                res.baseContent ?? "",
                res.oursContent ?? "",
                res.theirsContent ?? "",
                labels
              )
            : buildTwoWayConflictDocumentWithMeta(
                res.oursContent ?? "",
                res.theirsContent ?? "",
                labels
              );

          if (hasExternalDiskEdits(raw, built.segments)) {
            segments = parseConflictDocument(raw);
          } else {
            segments = built.segments;
            usedFallbackDiff = built.usedFallbackDiff;
          }
        } else {
          segments = parseConflictDocument(raw);
        }

        setDrafts((prev) => ({
          ...prev,
          [key]: {
            rawOriginal: raw,
            segments,
            rawMode: false,
            rawDraft: raw,
            rawDirty: false,
            customDraftsById: {},
            useCRLF,
            usedFallbackDiff,
            diskChangedNotice: false,
            dirty: false,
          },
        }));
        setActiveConflictIdx(0);
        setActiveChangeIdx(-1);
      } catch (err) {
        onNotify("error", `读取冲突文件失败: ${err}`);
      } finally {
        setLoading(false);
      }
    },
    [drafts, onNotify, repo.path, status?.branch, status?.mergeBranch]
  );

  useEffect(() => {
    if (!selectedPath) return;
    void loadFileFromDisk(selectedPath, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo.path, selectedPath]);

  // Check if active file was changed externally when window regains focus
  useEffect(() => {
    if (!selectedPath) return;
    const onFocus = () => {
      const key = `${repo.path}::${selectedPath}`;
      const existing = drafts[key];
      if (!existing || existing.isBinary || existing.isTruncated) return;
      GitService.GetConflictFile(repo.path, selectedPath)
        .then((res) => {
          if (res.truncated || res.isBinary) return;
          const nextRaw = (res.rawContent ?? "").replace(/\r\n/g, "\n");
          if (nextRaw === existing.rawOriginal) return;
          if (!existing.dirty && !existing.rawDirty) {
            void loadFileFromDisk(selectedPath, true);
          } else {
            setDrafts((prev) => {
              const cur = prev[key];
              if (!cur) return prev;
              return { ...prev, [key]: { ...cur, diskChangedNotice: true } };
            });
          }
        })
        .catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [drafts, loadFileFromDisk, repo.path, selectedPath]);

  const updateCurrentDraft = (
    updater: (prev: FileDraftState) => FileDraftState
  ) => {
    if (!draftKey) return;
    setDrafts((prev) => {
      const cur = prev[draftKey];
      if (!cur) return prev;
      return { ...prev, [draftKey]: updater(cur) };
    });
  };

  const conflictSegments = useMemo(
    () =>
      (currentDraft?.segments ?? []).filter(
        (s): s is ConflictSegment => s.kind === "conflict"
      ),
    [currentDraft]
  );

  const changeSegments = useMemo(
    () =>
      (currentDraft?.segments ?? []).filter(
        (s): s is ChangeSegment => s.kind === "change"
      ),
    [currentDraft]
  );

  const diffRowsBySegmentId = useMemo(() => {
    const map: Record<string, SideBySideDiffRow[]> = {};
    for (const seg of currentDraft?.segments ?? []) {
      if (seg.kind === "conflict" || seg.kind === "change") {
        map[seg.id] = buildSideBySideDiffRows(
          seg.oursLines,
          seg.theirsLines,
          seg.oursStartLine,
          seg.theirsStartLine
        );
      }
    }
    return map;
  }, [currentDraft]);

  const resolvedCount = useMemo(
    () => conflictSegments.filter((c) => c.choice !== "unresolved").length,
    [conflictSegments]
  );
  const unresolvedList = useMemo(
    () => conflictSegments.filter((c) => c.choice === "unresolved"),
    [conflictSegments]
  );

  const mergedText = useMemo(() => {
    if (!currentDraft) return "";
    if (currentDraft.rawMode) return currentDraft.rawDraft;
    return buildMergedText(currentDraft.segments);
  }, [currentDraft]);

  const remainingMarkers = useMemo(
    () => hasConflictMarkers(mergedText),
    [mergedText]
  );

  const readyToResolve = useMemo(() => {
    if (!currentDraft || currentDraft.isTruncated || currentDraft.isBinary) {
      return false;
    }
    if (currentDraft.rawMode) return !remainingMarkers;
    return unresolvedList.length === 0 && !remainingMarkers;
  }, [currentDraft, remainingMarkers, unresolvedList.length]);

  const resultSegmentStartLines = useMemo(() => {
    if (!currentDraft) return [];
    let lineCursor = 1;
    return currentDraft.segments.map((seg) => {
      const start = lineCursor;
      const lines = getSegmentResolvedLines(seg);
      lineCursor += lines.length;
      return start;
    });
  }, [currentDraft]);

  const primaryLabels = useMemo(() => {
    const first = conflictSegments[0];
    return {
      ours: first?.oursLabel || status?.branch || "HEAD",
      theirs: first?.theirsLabel || status?.mergeBranch || "Incoming",
    };
  }, [conflictSegments, status?.branch, status?.mergeBranch]);

  useEffect(() => {
    return () => {
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
      }
      if (syncRafRef.current !== null) {
        window.cancelAnimationFrame(syncRafRef.current);
      }
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
    };
  }, []);

  const lockScrollSync = useCallback(
    (source: "top" | "bottom" | "jump", ms: number) => {
      syncSourceRef.current = source;
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
      }
      syncTimerRef.current = window.setTimeout(() => {
        syncSourceRef.current = null;
        syncTimerRef.current = null;
      }, ms);
    },
    []
  );

  const claimScrollDriver = useCallback((side: "top" | "bottom") => {
    if (syncSourceRef.current === "jump") {
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    }
    syncSourceRef.current = side;
    syncIgnoreRef.current[side] = null;
  }, []);

  const handleSplitPaneScroll = useCallback(
    (sourceSide: "top" | "bottom") => {
      if (!syncScroll || layoutMode !== "split") return;
      const targetSide: "top" | "bottom" =
        sourceSide === "top" ? "bottom" : "top";
      const sourceEl =
        sourceSide === "top"
          ? compareScrollRef.current
          : resultScrollRef.current;
      const targetEl =
        sourceSide === "top"
          ? resultScrollRef.current
          : compareScrollRef.current;
      if (!sourceEl || !targetEl) return;

      // Ignore synthetic scroll event generated by our own assignment
      const ignored = syncIgnoreRef.current[sourceSide];
      if (ignored !== null) {
        syncIgnoreRef.current[sourceSide] = null;
        if (Math.abs(sourceEl.scrollTop - ignored) < 2.5) {
          return;
        }
      }

      if (syncSourceRef.current === "jump") return;
      if (syncSourceRef.current && syncSourceRef.current !== sourceSide) return;

      if (syncRafRef.current !== null) {
        window.cancelAnimationFrame(syncRafRef.current);
      }

      syncRafRef.current = window.requestAnimationFrame(() => {
        syncRafRef.current = null;
        const maxSource = Math.max(
          0,
          sourceEl.scrollHeight - sourceEl.clientHeight
        );
        const maxTarget = Math.max(
          0,
          targetEl.scrollHeight - targetEl.clientHeight
        );
        if (maxTarget === 0) return;

        const srcTop = sourceEl.scrollTop;
        let nextTargetTop = 0;

        if (srcTop <= 0.5) {
          nextTargetTop = 0;
        } else if (maxSource === 0 || srcTop >= maxSource - 0.5) {
          nextTargetTop = maxTarget;
        } else {
          // Dual-edge (top + bottom) segment-anchored mapping:
          // keeps both panes locked while scrolling inside tall conflicts
          // and lands smoothly on (maxSource, maxTarget) with zero jump.
          const srcRect = sourceEl.getBoundingClientRect();
          const tgtRect = targetEl.getBoundingClientRect();
          const anchors: { s: number; t: number }[] = [{ s: 0, t: 0 }];
          const pushAnchor = (sY: number, tY: number) => {
            if (sY >= maxSource || tY >= maxTarget) return;
            const last = anchors[anchors.length - 1];
            if (sY > last.s + 0.5 && tY >= last.t) {
              anchors.push({ s: sY, t: tY });
            }
          };
          const pushPair = (
            sEl: HTMLElement | null | undefined,
            tEl: HTMLElement | null | undefined
          ) => {
            if (!sEl || !tEl) return;
            const sR = sEl.getBoundingClientRect();
            const tR = tEl.getBoundingClientRect();
            const sTopY = sR.top - srcRect.top + srcTop;
            const tTopY = tR.top - tgtRect.top + targetEl.scrollTop;
            const sBotY = sTopY + sR.height;
            const tBotY = tTopY + tR.height;
            pushAnchor(sTopY, tTopY);
            pushAnchor(sBotY, tBotY);
          };

          for (const seg of currentDraft?.segments ?? []) {
            if (seg.kind === "conflict") {
              const topEl = compareBlockRefs.current[seg.conflictIndex];
              const botEl = resultBlockRefs.current[seg.conflictIndex];
              pushPair(
                sourceSide === "top" ? topEl : botEl,
                sourceSide === "top" ? botEl : topEl
              );
            } else if (seg.kind === "change") {
              const topEl = compareChangeRefs.current[seg.changeIndex];
              const botEl = resultChangeRefs.current[seg.changeIndex];
              pushPair(
                sourceSide === "top" ? topEl : botEl,
                sourceSide === "top" ? botEl : topEl
              );
            }
          }

          anchors.push({ s: maxSource, t: maxTarget });

          let i = 0;
          while (i < anchors.length - 2 && anchors[i + 1].s <= srcTop) {
            i++;
          }
          const a = anchors[i];
          const b = anchors[i + 1];
          const span = Math.max(1, b.s - a.s);
          const ratio = Math.max(0, Math.min(1, (srcTop - a.s) / span));
          nextTargetTop = Math.max(
            0,
            Math.min(maxTarget, a.t + ratio * (b.t - a.t))
          );
        }

        if (Math.abs(targetEl.scrollTop - nextTargetTop) < 0.5) return;
        syncIgnoreRef.current[targetSide] = nextTargetTop;
        targetEl.scrollTop = nextTargetTop;
      });
    },
    [currentDraft?.segments, layoutMode, syncScroll]
  );

  const scrollElIntoContainerCenter = useCallback(
    (container: HTMLElement | null, target: HTMLElement | null) => {
      if (!container || !target) return;
      const cRect = container.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      const offset = tRect.top - cRect.top + container.scrollTop;
      const desired =
        offset - Math.max(0, (container.clientHeight - tRect.height) / 2);
      const maxScroll = Math.max(
        0,
        container.scrollHeight - container.clientHeight
      );
      container.scrollTo({
        top: Math.max(0, Math.min(maxScroll, desired)),
        behavior: "smooth",
      });
    },
    []
  );

  const jumpToConflict = useCallback(
    (idx: number) => {
      setActiveConflictIdx(idx);
      setActiveChangeIdx(-1);
      setFlashConflictIdx(idx);
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
      flashTimerRef.current = window.setTimeout(() => {
        setFlashConflictIdx(null);
        flashTimerRef.current = null;
      }, 650);

      if (layoutMode === "three-pane") {
        scrollElIntoContainerCenter(
          threePaneScrollRef.current,
          threePaneBlockRefs.current[idx]
        );
      } else {
        lockScrollSync("jump", 650);
        scrollElIntoContainerCenter(
          compareScrollRef.current,
          compareBlockRefs.current[idx]
        );
        scrollElIntoContainerCenter(
          resultScrollRef.current,
          resultBlockRefs.current[idx]
        );
      }
    },
    [layoutMode, lockScrollSync, scrollElIntoContainerCenter]
  );

  const jumpToChange = (idx: number) => {
    setActiveChangeIdx(idx);
    if (layoutMode === "three-pane") {
      scrollElIntoContainerCenter(
        threePaneScrollRef.current,
        threePaneChangeRefs.current[idx]
      );
    } else {
      lockScrollSync("jump", 650);
      scrollElIntoContainerCenter(
        compareScrollRef.current,
        compareChangeRefs.current[idx]
      );
      scrollElIntoContainerCenter(
        resultScrollRef.current,
        resultChangeRefs.current[idx]
      );
    }
  };

  const stepChange = (delta: -1 | 1) => {
    if (changeSegments.length === 0) return;
    const base = activeChangeIdx < 0 ? (delta > 0 ? -1 : 0) : activeChangeIdx;
    const next =
      (base + delta + changeSegments.length) % changeSegments.length;
    jumpToChange(next);
  };

  const stepConflict = useCallback(
    (delta: -1 | 1) => {
      if (conflictSegments.length === 0) return;
      const next =
        (activeConflictIdx + delta + conflictSegments.length) %
        conflictSegments.length;
      jumpToConflict(next);
    },
    [activeConflictIdx, conflictSegments.length, jumpToConflict]
  );

  const setSegmentChoice = (segmentId: string, choice: ConflictChoice) => {
    updateCurrentDraft((d) => ({
      ...d,
      dirty: true,
      segments: d.segments.map((s) => {
        if (s.kind === "normal" || s.id !== segmentId) return s;
        if (choice === "custom" && s.choice !== "custom") {
          const cached = d.customDraftsById[segmentId];
          return {
            ...s,
            choice,
            customLines:
              cached !== undefined
                ? [...cached]
                : s.choice === "unresolved"
                ? [...s.oursLines]
                : getSegmentResolvedLines(s),
          };
        }
        return { ...s, choice };
      }),
    }));
  };

  const toggleSideForSegment = (
    segmentId: string,
    side: "ours" | "theirs"
  ) => {
    updateCurrentDraft((d) => ({
      ...d,
      dirty: true,
      segments: d.segments.map((s) => {
        if (s.kind === "normal" || s.id !== segmentId) return s;
        const nextChoice = toggleConflictSide(s.choice, side);
        if (s.kind === "change" && nextChoice === "unresolved") {
          return { ...s, choice: s.defaultChoice };
        }
        return { ...s, choice: nextChoice };
      }),
    }));
  };

  const swapBothOrderForSegment = (segmentId: string) => {
    updateCurrentDraft((d) => ({
      ...d,
      dirty: true,
      segments: d.segments.map((s) => {
        if (s.kind === "normal" || s.id !== segmentId) return s;
        if (s.choice === "both_ours_first") {
          return { ...s, choice: "both_theirs_first" };
        }
        if (s.choice === "both_theirs_first") {
          return { ...s, choice: "both_ours_first" };
        }
        return s;
      }),
    }));
  };

  const updateCustomLinesForSegment = (segmentId: string, text: string) => {
    const normalized = text.replace(/\r\n/g, "\n");
    const lines = normalized === "" ? [] : normalized.split("\n");
    updateCurrentDraft((d) => ({
      ...d,
      dirty: true,
      customDraftsById: {
        ...d.customDraftsById,
        [segmentId]: lines,
      },
      segments: d.segments.map((s) =>
        s.kind !== "normal" && s.id === segmentId
          ? { ...s, choice: "custom", customLines: lines }
          : s
      ),
    }));
  };

  const applyAllChoice = (choice: ConflictChoice) => {
    updateCurrentDraft((d) => ({
      ...d,
      dirty: true,
      rawMode: false,
      rawDirty: false,
      segments: d.segments.map((s) => {
        if (s.kind === "conflict") return { ...s, choice };
        if (s.kind === "change" && choice === "unresolved") {
          return { ...s, choice: s.defaultChoice };
        }
        return s;
      }),
    }));
  };

  const toggleRawMode = () => {
    if (!currentDraft) return;
    if (!currentDraft.rawMode) {
      const built = buildMergedText(currentDraft.segments);
      updateCurrentDraft((d) => ({
        ...d,
        rawMode: true,
        rawDraft: built,
        rawDirty: false,
      }));
      return;
    }

    if (!currentDraft.rawDirty) {
      updateCurrentDraft((d) => ({ ...d, rawMode: false, rawDirty: false }));
      return;
    }

    if (hasConflictMarkers(currentDraft.rawDraft)) {
      const reparsed = parseConflictDocument(currentDraft.rawDraft);
      updateCurrentDraft((d) => ({
        ...d,
        rawMode: false,
        rawDirty: false,
        dirty: true,
        segments: reparsed,
      }));
      onNotify("info", "已根据源码编辑内容重新解析冲突块。");
      return;
    }

    // P0 fix: never silently drop raw edits when conflict markers have been removed
    setRawDiscardConfirmOpen(true);
  };

  const handleMarkResolved = useCallback(async () => {
    if (
      !selectedPath ||
      !currentDraft ||
      currentDraft.isBinary ||
      currentDraft.isTruncated
    ) {
      return;
    }
    if (!readyToResolve) {
      onNotify(
        "error",
        "仍有未解决的冲突或残留的冲突标记 (<<<<<<< / ======= / >>>>>>>)。"
      );
      return;
    }
    setSaving(true);
    try {
      const outText = currentDraft.useCRLF
        ? mergedText.replace(/\r?\n/g, "\r\n")
        : mergedText;
      await GitService.SaveResolvedConflict(
        repo.path,
        selectedPath,
        outText,
        true
      );
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[draftKey];
        return next;
      });
      onNotify("success", `已保存并暂存解决后的文件：${selectedPath}`);
      await onRefresh();
    } catch (err) {
      onNotify("error", `保存冲突解决失败: ${err}`);
    } finally {
      setSaving(false);
    }
  }, [
    currentDraft,
    draftKey,
    mergedText,
    onNotify,
    onRefresh,
    readyToResolve,
    repo.path,
    selectedPath,
  ]);

  // Keyboard shortcuts for fast conflict resolution
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!selectedPath || !currentDraft || currentDraft.isBinary || currentDraft.isTruncated) {
        return;
      }
      const activeEl = document.activeElement as HTMLElement | null;
      const tag = activeEl?.tagName?.toUpperCase();
      const editable =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        Boolean(activeEl?.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        if (readyToResolve && !saving) {
          e.preventDefault();
          void handleMarkResolved();
        }
        return;
      }

      if (editable || currentDraft.rawMode) return;

      if ((e.altKey && e.key === "ArrowDown") || (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "j")) {
        e.preventDefault();
        stepConflict(1);
      } else if ((e.altKey && e.key === "ArrowUp") || (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "k")) {
        e.preventDefault();
        stepConflict(-1);
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && conflictSegments[activeConflictIdx]) {
        const seg = conflictSegments[activeConflictIdx];
        const k = e.key.toLowerCase();
        if (k === "o") {
          e.preventDefault();
          toggleSideForSegment(seg.id, "ours");
        } else if (k === "t") {
          e.preventDefault();
          toggleSideForSegment(seg.id, "theirs");
        } else if (k === "b") {
          e.preventDefault();
          setSegmentChoice(seg.id, "both_ours_first");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const handleResolveSpecialSide = async (side: "ours" | "theirs") => {
    if (!selectedPath) return;
    setSaving(true);
    try {
      const res = await GitService.ResolveConflictSide(
        repo.path,
        selectedPath,
        side
      );
      if (!res.success) {
        onNotify("error", res.message || `采用 ${side} 失败`);
        return;
      }
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[draftKey];
        return next;
      });
      onNotify("success", res.message || `已采用 ${side} 版本并暂存`);
      await onRefresh();
    } catch (err) {
      onNotify("error", String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleAbortMerge = async () => {
    setAbortConfirmOpen(false);
    try {
      const res = await GitService.AbortMerge(repo.path);
      if (res.success) {
        setDrafts({});
        onNotify("info", res.message);
        await onRefresh();
        onGoToChanges();
      } else {
        onNotify("error", res.message);
      }
    } catch (err) {
      onNotify("error", String(err));
    }
  };

  const handleContinueOp = async () => {
    if (opBusy) return;
    setOpBusy("continue");
    try {
      const res = await GitService.ContinueInProgressOp(repo.path);
      if (res.success) {
        onNotify("success", res.message);
        await onRefresh();
        onGoToChanges();
      } else if (res.errorCode === "CONFLICT") {
        onNotify("error", "遇到新的冲突，请继续在下方解决。");
        await onRefresh();
      } else {
        onNotify("error", res.message);
      }
    } catch (err) {
      onNotify("error", String(err));
    } finally {
      setOpBusy(null);
    }
  };

  const handleSkipRebase = async () => {
    if (opBusy) return;
    setOpBusy("skip");
    try {
      const res = await GitService.SkipRebase(repo.path);
      if (res.success) {
        onNotify("info", res.message);
        await onRefresh();
        onGoToChanges();
      } else if (res.errorCode === "CONFLICT") {
        onNotify("error", "下一个提交也存在冲突。");
        await onRefresh();
      } else {
        onNotify("error", res.message);
      }
    } catch (err) {
      onNotify("error", String(err));
    } finally {
      setOpBusy(null);
    }
  };

  if (conflicted.length === 0) {
    const mergeInProgress = mergeState !== "";
    const isStandardMerge = mergeState === "merge";
    const handleCommitMerge = async () => {
      if (!mergeSummary.trim() || committingMerge) return;
      setCommittingMerge(true);
      try {
        const res = await GitService.Commit(
          repo.path,
          mergeSummary.trim(),
          mergeDescription.trim(),
          false
        );
        if (!res.success) {
          onNotify("error", res.message || "提交合并失败");
          return;
        }
        setMergeSummary("");
        setMergeDescription("");
        onNotify("success", "已完成合并提交");
        await onRefresh();
        onGoToChanges();
      } catch (err) {
        onNotify("error", String(err));
      } finally {
        setCommittingMerge(false);
      }
    };

    return (
      <div className="flex-1 flex flex-col items-center justify-center bg-[#f8fafc] gap-3 p-6">
        <CheckCircle2 className="w-10 h-10 text-[#16a34a] opacity-80" />
        <div className="text-sm font-semibold text-[#0b1c30]">
          当前没有合并冲突
        </div>
        <div className="text-xs text-[#64748b] max-w-md text-center">
          {mergeInProgress
            ? isStandardMerge
              ? "所有冲突文件已解决并暂存，已自动生成合并提交信息，可确认后直接提交或前往工作区检查。"
              : `所有冲突文件已解决，可以继续完成当前的 ${mergeMeta.name} 操作。`
            : "工作区没有未解决的冲突文件。执行 Pull / Merge / Rebase / Cherry-pick / Revert 产生冲突时会在此显示。"}
        </div>
        {mergeInProgress && (
          <div className="w-full max-w-lg mt-1 bg-white border border-[#e2e8f0] rounded-xl shadow-xs p-3.5 flex flex-col gap-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[#0b1c30]">
                {isStandardMerge
                  ? "自动生成的合并提交信息"
                  : `${mergeMeta.name} 操作已就绪`}
              </span>
              <span className="px-1.5 py-0.5 rounded bg-[#f0fdf4] border border-[#bbf7d0] text-[#15803d] text-[10px] font-mono uppercase">
                {mergeState}
              </span>
            </div>
            {isStandardMerge && (
              <>
                <input
                  type="text"
                  value={mergeSummary}
                  onChange={(e) => setMergeSummary(e.target.value)}
                  placeholder="Merge commit summary..."
                  className="w-full px-2.5 py-1.5 rounded bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-xs font-medium text-[#0b1c30] outline-none"
                />
                <textarea
                  rows={2}
                  value={mergeDescription}
                  onChange={(e) => setMergeDescription(e.target.value)}
                  placeholder="补充说明（可选）..."
                  className="w-full px-2.5 py-1.5 rounded bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[11px] font-mono text-[#0b1c30] outline-none resize-none"
                />
              </>
            )}
            <div className="flex items-center justify-end gap-2 pt-0.5 flex-wrap">
              <button
                onClick={() => setAbortConfirmOpen(true)}
                className="px-3 py-1.5 rounded-md bg-[#fef2f2] border border-[#fecaca] text-[#dc2626] text-xs font-medium hover:bg-[#fee2e2] cursor-pointer"
              >
                {mergeMeta.abortBtn}
              </button>
              {isRebase && (
                <button
                  disabled={opBusy !== null}
                  onClick={handleSkipRebase}
                  className="px-3 py-1.5 rounded-md bg-white border border-[#cbd5e1] text-[#334155] text-xs font-medium hover:bg-[#f8fafc] disabled:opacity-45 cursor-pointer"
                >
                  {opBusy === "skip" ? "跳过中..." : "跳过此提交"}
                </button>
              )}
              <button
                onClick={onGoToChanges}
                className="px-3 py-1.5 rounded-md bg-white border border-[#cbd5e1] text-[#334155] text-xs font-medium hover:bg-[#f8fafc] cursor-pointer"
              >
                前往工作区面板
              </button>
              {isStandardMerge ? (
                <button
                  disabled={!mergeSummary.trim() || committingMerge}
                  onClick={handleCommitMerge}
                  className="px-3.5 py-1.5 rounded-md bg-[#16a34a] hover:bg-[#15803d] disabled:opacity-45 text-white text-xs font-medium cursor-pointer flex items-center gap-1"
                >
                  <Check className="w-3.5 h-3.5" />
                  {committingMerge ? "正在提交..." : mergeMeta.continueBtn}
                </button>
              ) : (
                <button
                  disabled={opBusy !== null}
                  onClick={handleContinueOp}
                  className="px-3.5 py-1.5 rounded-md bg-[#16a34a] hover:bg-[#15803d] disabled:opacity-45 text-white text-xs font-medium cursor-pointer flex items-center gap-1"
                >
                  <Check className="w-3.5 h-3.5" />
                  {opBusy === "continue" ? "执行中..." : mergeMeta.continueBtn}
                </button>
              )}
            </div>
          </div>
        )}
        <ConfirmDangerModal
          open={abortConfirmOpen}
          title={mergeMeta.abortTitle}
          description={mergeMeta.abortDesc}
          confirmLabel={mergeMeta.abortBtn}
          onCancel={() => setAbortConfirmOpen(false)}
          onConfirm={handleAbortMerge}
        />
      </div>
    );
  }

  const topPanePercent = Math.round(topRatio * 1000) / 10;

  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-[#f8fafc] p-2 gap-2">
      {/* Top Conflict Banner */}
      <div className="px-3 py-1.5 bg-white border border-[#fecaca] rounded-lg flex items-center justify-between gap-3 shrink-0 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-6 h-6 rounded-md bg-[#fef2f2] text-[#dc2626] flex items-center justify-center shrink-0">
            <AlertTriangle className="w-3.5 h-3.5" />
          </div>
          <div className="flex items-center gap-2 flex-wrap min-w-0">
            <span className="text-xs font-semibold text-[#0b1c30]">
              合并冲突解决器
            </span>
            <span className="px-1.5 py-0.5 rounded bg-[#dc2626] text-white text-[10px] font-mono font-bold">
              剩余 {conflicted.length} 个文件
            </span>
            {mergeState && (
              <span className="px-1.5 py-0.5 rounded bg-[#fef3c7] text-[#b45309] text-[10px] font-mono font-semibold uppercase">
                {mergeState}
              </span>
            )}
            {isRebase && (
              <span
                title="Git Rebase 期间语义与 Merge 相反：OURS (:2:) 是你要变基上去的目标分支，THEIRS (:3:) 是当前正在重放的提交。"
                className="px-1.5 py-0.5 rounded bg-[#fffbeb] border border-[#fde68a] text-[#92400e] text-[10px]"
              >
                Rebase 提示: Ours=目标分支 · Theirs=重放提交
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
          <button
            type="button"
            onClick={onToggleMainSidebar}
            title={
              mainSidebarCollapsed ? "展开分支侧边栏" : "折叠分支侧边栏以释放空间"
            }
            className="flex items-center gap-1 px-2 py-1 rounded bg-white border border-[#e2e8f0] hover:bg-[#f8fafc] text-[11px] font-medium text-[#334155] cursor-pointer"
          >
            {mainSidebarCollapsed ? (
              <PanelLeftOpen className="w-3.5 h-3.5" />
            ) : (
              <PanelLeftClose className="w-3.5 h-3.5" />
            )}
            {mainSidebarCollapsed ? "分支栏" : "收起分支栏"}
          </button>
          {selectedPath && (
            <>
              <button
                onClick={() => void loadFileFromDisk(selectedPath, true)}
                title="从磁盘重新读取当前冲突文件"
                className="flex items-center gap-1 px-2 py-1 rounded bg-white border border-[#e2e8f0] hover:bg-[#f8fafc] text-[11px] font-medium text-[#334155] cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                重载
              </button>
              <button
                onClick={() => GitService.OpenInEditor(repo.path, selectedPath)}
                className="flex items-center gap-1 px-2 py-1 rounded bg-white border border-[#e2e8f0] hover:border-[#cbd5e1] text-[11px] font-medium text-[#334155] cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                外部编辑器
              </button>
            </>
          )}
          <button
            onClick={() => setAbortConfirmOpen(true)}
            className="flex items-center gap-1 px-2 py-1 rounded bg-[#fef2f2] border border-[#fecaca] hover:bg-[#fee2e2] text-[11px] font-medium text-[#dc2626] cursor-pointer"
          >
            <XCircle className="w-3.5 h-3.5" />
            {mergeMeta.abortBtn}
          </button>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 flex min-h-0">
        {/* Conflicted Files Sidebar (Collapsible + Resizable) */}
        {!filesCollapsed && (
          <>
            <div
              style={{ width: filesWidth }}
              className="shrink-0 bg-white border border-[#e2e8f0] rounded-lg flex flex-col overflow-hidden"
            >
              <div className="h-8 px-2.5 bg-[#f8fafc] border-b border-[#e2e8f0] flex items-center justify-between text-[11px] font-semibold text-[#0b1c30]">
                <span className="flex items-center gap-1.5 min-w-0 truncate">
                  <GitMerge className="w-3.5 h-3.5 text-[#dc2626] shrink-0" />
                  冲突文件 ({conflicted.length})
                </span>
                <button
                  type="button"
                  onClick={() => setFilesCollapsed(true)}
                  title="收起冲突文件列表"
                  className="p-0.5 rounded hover:bg-[#e2e8f0] text-[#64748b] cursor-pointer"
                >
                  <PanelLeftClose className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-1.5 flex flex-col gap-1">
                {conflicted.map((f) => {
                  const active = f.path === selectedPath;
                  const { name, dir } = splitFilePath(f.path);
                  const fileDraft = drafts[`${repo.path}::${f.path}`];
                  const fileBlocks = (fileDraft?.segments ?? []).filter(
                    (s): s is ConflictSegment => s.kind === "conflict"
                  );
                  const fileResolved = fileBlocks.filter(
                    (s) => s.choice !== "unresolved"
                  ).length;
                  return (
                    <button
                      key={f.path}
                      onClick={() => setSelectedPath(f.path)}
                      title={f.path}
                      className={`w-full text-left px-2.5 py-1.5 rounded-md flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                        active
                          ? "bg-[#f0f9ff] text-[#0b1c30] border border-[#bae6fd]"
                          : "hover:bg-[#f8fafc] text-[#334155] border border-transparent"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="font-mono text-[11.5px] font-medium truncate">
                          {name}
                        </div>
                        {dir && (
                          <div className="font-mono text-[10px] text-[#64748b] truncate">
                            {dir}
                          </div>
                        )}
                      </div>
                      {fileBlocks.length > 0 ? (
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold shrink-0 ${
                            fileResolved === fileBlocks.length
                              ? "bg-[#dcfce7] text-[#15803d]"
                              : "bg-[#fef2f2] text-[#dc2626]"
                          }`}
                        >
                          {fileResolved}/{fileBlocks.length}
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded bg-[#fef2f2] text-[#dc2626] text-[10px] font-bold shrink-0">
                          U
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
            <SplitHandle
              direction="horizontal"
              variant="gap"
              title="拖拽调整冲突文件列表宽度 · 双击重置"
              onDragStart={() => {
                filesDragStartRef.current = filesWidth;
              }}
              onDragMove={(dx) => {
                const next = Math.max(
                  168,
                  Math.min(420, Math.round(filesDragStartRef.current + dx))
                );
                onChangeLayout({ conflictFilesWidth: next }, false);
              }}
              onDragEnd={() => onChangeLayout({}, true)}
              onReset={() =>
                onChangeLayout(
                  { conflictFilesWidth: DEFAULT_LAYOUT.conflictFilesWidth },
                  true
                )
              }
            />
          </>
        )}

        {/* Resolver Workspace */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 gap-2">
          {loading || !currentDraft ? (
            <div className="flex-1 bg-white border border-[#e2e8f0] rounded-lg flex items-center justify-center text-xs text-[#64748b]">
              正在加载冲突文件...
            </div>
          ) : (
            <>
              {/* Workspace Toolbar */}
              <div className="px-2.5 py-1.5 bg-white border border-[#e2e8f0] rounded-lg flex items-center justify-between gap-2 flex-wrap shrink-0">
                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                  {filesCollapsed && (
                    <button
                      type="button"
                      onClick={() => setFilesCollapsed(false)}
                      title="展开冲突文件列表"
                      className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#f8fafc] border border-[#e2e8f0] hover:bg-[#f1f5f9] text-[11px] text-[#334155] cursor-pointer"
                    >
                      <PanelLeftOpen className="w-3.5 h-3.5" />
                      <span>{conflicted.length}</span>
                    </button>
                  )}
                  <span
                    title={selectedPath ?? ""}
                    className="font-mono text-xs font-semibold text-[#0b1c30] truncate max-w-[240px]"
                  >
                    {selectedPath}
                  </span>

                  {conflictSegments.length > 0 && !currentDraft.rawMode && (
                    <>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                          unresolvedList.length === 0
                            ? "bg-[#f0fdf4] border-[#bbf7d0] text-[#15803d]"
                            : "bg-[#fef2f2] border-[#fecaca] text-[#dc2626]"
                        }`}
                      >
                        {resolvedCount} / {conflictSegments.length} 已解决
                      </span>

                      <div className="flex items-center gap-1 pl-1 border-l border-[#e2e8f0]">
                        <button
                          type="button"
                          onClick={() => stepConflict(-1)}
                          title="上一处冲突 (K / Alt+↑)"
                          className="p-1 rounded hover:bg-[#f1f5f9] text-[#475569] cursor-pointer"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <div className="flex items-center gap-1 flex-wrap max-w-[220px]">
                          {conflictSegments.map((c) => {
                            const isResolved = c.choice !== "unresolved";
                            const isFocused =
                              activeConflictIdx === c.conflictIndex;
                            return (
                              <button
                                key={c.id}
                                type="button"
                                onClick={() => jumpToConflict(c.conflictIndex)}
                                title={`冲突 #${c.conflictIndex + 1} (第 ${c.startLine}–${c.endLine} 行)`}
                                className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer border transition-colors ${
                                  isFocused ? "ring-2 ring-[#0284c7]/40 " : ""
                                }${
                                  isResolved
                                    ? "bg-[#dcfce7] border-[#86efac] text-[#15803d]"
                                    : "bg-[#fef2f2] border-[#fecaca] text-[#dc2626]"
                                }`}
                              >
                                #{c.conflictIndex + 1}
                              </button>
                            );
                          })}
                        </div>
                        <button
                          type="button"
                          onClick={() => stepConflict(1)}
                          title="下一处冲突 (J / Alt+↓)"
                          className="p-1 rounded hover:bg-[#f1f5f9] text-[#475569] cursor-pointer"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {changeSegments.length > 0 && (
                        <div className="flex items-center gap-1 pl-1.5 border-l border-[#e2e8f0]">
                          <button
                            type="button"
                            onClick={() =>
                              setShowNonConflictChanges((v) => !v)
                            }
                            className={`px-2 py-0.5 rounded-full text-[10.5px] font-medium border cursor-pointer transition-colors ${
                              showNonConflictChanges
                                ? "bg-[#dbeafe] border-[#93c5fd] text-[#1d4ed8]"
                                : "bg-[#f8fafc] border-[#e2e8f0] hover:bg-[#f1f5f9] text-[#64748b]"
                            }`}
                          >
                            {showNonConflictChanges
                              ? `隐藏非冲突 (${changeSegments.length})`
                              : `非冲突 (${changeSegments.length})`}
                          </button>
                          {showNonConflictChanges && (
                            <>
                              <button
                                type="button"
                                onClick={() => stepChange(-1)}
                                title="上一处非冲突修改点"
                                className="p-1 rounded hover:bg-[#f1f5f9] text-[#475569] cursor-pointer"
                              >
                                <ArrowUp className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => stepChange(1)}
                                title="下一处非冲突修改点"
                                className="p-1 rounded hover:bg-[#f1f5f9] text-[#475569] cursor-pointer"
                              >
                                <ArrowDown className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {conflictSegments.length > 0 && !currentDraft.rawMode && (
                    <>
                      <button
                        type="button"
                        onClick={() => applyAllChoice("unresolved")}
                        title="重置所有冲突选择"
                        className="px-2 py-1 rounded bg-white border border-[#e2e8f0] hover:bg-[#f8fafc] text-[#475569] text-[11px] font-medium cursor-pointer flex items-center gap-1"
                      >
                        <RotateCcw className="w-3 h-3" />
                        重置
                      </button>

                      {/* Layout Mode Switcher */}
                      <div className="flex items-center rounded border border-[#e2e8f0] bg-[#f8fafc] p-0.5">
                        <button
                          type="button"
                          onClick={() =>
                            onChangeLayout(
                              { conflictLayoutMode: "three-pane" },
                              true
                            )
                          }
                          title="三栏合并布局：左 Ours | 中 Result | 右 Theirs"
                          className={`px-2 py-0.5 rounded text-[11px] font-medium flex items-center gap-1 cursor-pointer transition-colors ${
                            layoutMode === "three-pane"
                              ? "bg-[#0284c7] text-white shadow-xs"
                              : "text-[#475569] hover:text-[#0b1c30]"
                          }`}
                        >
                          <Columns3 className="w-3 h-3" />
                          三栏
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onChangeLayout({ conflictLayoutMode: "split" }, true)
                          }
                          title="上下双栏布局：上对比 | 下结果"
                          className={`px-2 py-0.5 rounded text-[11px] font-medium flex items-center gap-1 cursor-pointer transition-colors ${
                            layoutMode === "split"
                              ? "bg-[#0284c7] text-white shadow-xs"
                              : "text-[#475569] hover:text-[#0b1c30]"
                          }`}
                        >
                          <Rows2 className="w-3 h-3" />
                          双栏
                        </button>
                      </div>

                      <button
                        type="button"
                        onClick={() => setWrapLines((v) => !v)}
                        title="切换代码自动换行"
                        className={`px-2 py-1 rounded border text-[11px] font-medium cursor-pointer flex items-center gap-1 ${
                          wrapLines
                            ? "bg-[#e0f2fe] border-[#bae6fd] text-[#0369a1]"
                            : "bg-white border-[#e2e8f0] hover:bg-[#f8fafc] text-[#475569]"
                        }`}
                      >
                        <WrapText className="w-3 h-3" />
                        换行
                      </button>

                      <button
                        type="button"
                        onClick={() => setShowFullContext((v) => !v)}
                        className="px-2 py-1 rounded bg-white border border-[#e2e8f0] hover:bg-[#f8fafc] text-[#475569] text-[11px] font-medium cursor-pointer flex items-center gap-1"
                      >
                        {showFullContext ? (
                          <FoldVertical className="w-3 h-3" />
                        ) : (
                          <UnfoldVertical className="w-3 h-3" />
                        )}
                        {showFullContext ? "折叠" : "展开"}
                      </button>
                    </>
                  )}

                  {conflictSegments.length > 0 && (
                    <button
                      type="button"
                      onClick={toggleRawMode}
                      className={`px-2 py-1 rounded border text-[11px] font-medium cursor-pointer flex items-center gap-1 ${
                        currentDraft.rawMode
                          ? "bg-[#0284c7] border-[#0284c7] text-white"
                          : "bg-white border-[#e2e8f0] hover:bg-[#f8fafc] text-[#334155]"
                      }`}
                    >
                      {currentDraft.rawMode ? (
                        <>
                          <Columns2 className="w-3 h-3" />
                          返回可视化
                        </>
                      ) : (
                        <>
                          <Code2 className="w-3 h-3" />
                          源码编辑
                        </>
                      )}
                    </button>
                  )}

                  {!currentDraft.isBinary &&
                    !currentDraft.isTruncated &&
                    conflictSegments.length > 0 && (
                      <button
                        onClick={() => void handleMarkResolved()}
                        disabled={saving || !readyToResolve}
                        title="保存并暂存 (Ctrl+Enter)"
                        className="flex items-center gap-1 px-2.5 py-1 rounded bg-[#16a34a] hover:bg-[#15803d] text-white text-[11px] font-medium disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer transition-colors shrink-0"
                      >
                        <Check className="w-3.5 h-3.5" />
                        {saving ? "保存中..." : "完成并暂存"}
                      </button>
                    )}
                </div>
              </div>

              {/* Contextual Warning Banners */}
              {currentDraft.diskChangedNotice && selectedPath && (
                <div className="px-3 py-1.5 bg-[#fffbeb] border border-[#fde68a] rounded-lg flex items-center justify-between gap-2 text-[11px] text-[#92400e] shrink-0">
                  <span>磁盘文件已在外部被修改，当前仍保留你的编辑草稿。</span>
                  <button
                    type="button"
                    onClick={() => void loadFileFromDisk(selectedPath, true)}
                    className="px-2 py-0.5 rounded bg-white border border-[#fcd34d] hover:bg-[#fef3c7] text-[#92400e] font-medium cursor-pointer"
                  >
                    丢弃草稿并重载
                  </button>
                </div>
              )}

              {currentDraft.usedFallbackDiff && !currentDraft.rawMode && (
                <div className="px-3 py-1.5 bg-[#fffbeb] border border-[#fde68a] rounded-lg text-[11px] text-[#92400e] shrink-0">
                  该文件差异行过多（超过 diff 计算上限），已安全合并为大冲突块展示；建议仔细核对或使用外部编辑器处理。
                </div>
              )}

              {/* Special Case: Truncated Large File (>2MB) */}
              {currentDraft.isTruncated ? (
                <div className="flex-1 flex flex-col items-center justify-center bg-white border border-[#e2e8f0] rounded-lg p-6 gap-4">
                  <div className="max-w-md text-center flex flex-col gap-1.5">
                    <div className="text-sm font-semibold text-[#0b1c30]">
                      文件过大（{formatFileSize(currentDraft.fileSize)}），已禁用内置文本编辑
                    </div>
                    <div className="text-xs text-[#64748b]">
                      为避免超过 2 MB 上限导致文件被截断损坏，请直接选择保留 Ours / Theirs 完整版本，或点击外部编辑器处理：
                    </div>
                  </div>
                  <div className="flex items-center gap-2.5 flex-wrap justify-center">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleResolveSpecialSide("ours")}
                      className="px-4 py-2 rounded-md bg-[#0284c7] hover:bg-[#0369a1] text-white text-xs font-medium cursor-pointer disabled:opacity-45"
                    >
                      采用 Ours 完整版本
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleResolveSpecialSide("theirs")}
                      className="px-4 py-2 rounded-md bg-[#7c3aed] hover:bg-[#6d28d9] text-white text-xs font-medium cursor-pointer disabled:opacity-45"
                    >
                      采用 Theirs 完整版本
                    </button>
                    {selectedPath && (
                      <button
                        type="button"
                        onClick={() =>
                          GitService.OpenInEditor(repo.path, selectedPath)
                        }
                        className="px-4 py-2 rounded-md bg-white border border-[#cbd5e1] hover:bg-[#f8fafc] text-[#334155] text-xs font-medium cursor-pointer"
                      >
                        用外部编辑器打开
                      </button>
                    )}
                  </div>
                </div>
              ) : currentDraft.isBinary ? (
                <div className="flex-1 flex flex-col items-center justify-center bg-white border border-[#e2e8f0] rounded-lg p-6 gap-4">
                  <div className="max-w-md text-center flex flex-col gap-1.5">
                    <div className="text-sm font-semibold text-[#0b1c30]">
                      二进制文件冲突
                    </div>
                    <div className="text-xs text-[#64748b]">
                      该文件为二进制文件，不支持文本逐行合并。请选择保留当前分支（Ours）或传入分支（Theirs）的版本并自动暂存：
                    </div>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleResolveSpecialSide("ours")}
                      className="px-4 py-2 rounded-md bg-[#0284c7] hover:bg-[#0369a1] text-white text-xs font-medium cursor-pointer disabled:opacity-45"
                    >
                      采用 Ours 版本
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleResolveSpecialSide("theirs")}
                      className="px-4 py-2 rounded-md bg-[#7c3aed] hover:bg-[#6d28d9] text-white text-xs font-medium cursor-pointer disabled:opacity-45"
                    >
                      采用 Theirs 版本
                    </button>
                  </div>
                </div>
              ) : conflictSegments.length === 0 ? (
                <div className="flex-1 flex flex-col min-h-0 bg-white border border-[#e2e8f0] rounded-lg overflow-hidden">
                  <div className="p-4 bg-[#fffbeb] border-b border-[#fde68a] flex items-center justify-between gap-4 flex-wrap">
                    <div className="text-xs text-[#92400e]">
                      <div className="font-semibold mb-0.5">
                        未检测到文本冲突标记 (&lt;&lt;&lt;&lt;&lt;&lt;&lt; / ======= / &gt;&gt;&gt;&gt;&gt;&gt;&gt;)
                      </div>
                      <div className="text-[11px]">
                        该文件可能是「一方修改、另一方删除」的树冲突、二进制文件，或已在外部处理完冲突标记。你可以直接选择保留哪一侧版本并标记解决：
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0 flex-wrap">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => handleResolveSpecialSide("ours")}
                        className="px-3 py-1.5 rounded bg-[#0284c7] hover:bg-[#0369a1] text-white text-xs font-medium cursor-pointer disabled:opacity-45"
                      >
                        采用 Ours 版本
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => handleResolveSpecialSide("theirs")}
                        className="px-3 py-1.5 rounded bg-[#7c3aed] hover:bg-[#6d28d9] text-white text-xs font-medium cursor-pointer disabled:opacity-45"
                      >
                        采用 Theirs 版本
                      </button>
                      <button
                        type="button"
                        disabled={saving || remainingMarkers}
                        onClick={() => void handleMarkResolved()}
                        className="px-3 py-1.5 rounded bg-[#16a34a] hover:bg-[#15803d] text-white text-xs font-medium cursor-pointer disabled:opacity-45 flex items-center gap-1"
                      >
                        <Check className="w-3.5 h-3.5" />
                        保留当前内容并暂存
                      </button>
                    </div>
                  </div>
                  <textarea
                    value={currentDraft.rawDraft}
                    onChange={(e) =>
                      updateCurrentDraft((d) => ({
                        ...d,
                        rawMode: true,
                        rawDirty: true,
                        dirty: true,
                        rawDraft: e.target.value,
                      }))
                    }
                    spellCheck={false}
                    className="flex-1 w-full p-3 font-mono text-[12px] leading-[19px] text-[#0b1c30] outline-none resize-none bg-white"
                  />
                </div>
              ) : currentDraft.rawMode ? (
                /* Raw Text Editor Mode */
                <div className="flex-1 flex flex-col min-h-0 bg-white border border-[#e2e8f0] rounded-lg overflow-hidden">
                  <div className="h-9 px-3 bg-[#f8fafc] border-b border-[#e2e8f0] flex items-center justify-between shrink-0">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-[#0b1c30]">
                        源码手动编辑模式
                      </span>
                      {remainingMarkers ? (
                        <span className="px-1.5 py-0.5 rounded bg-[#fef2f2] text-[#dc2626] text-[10px] font-mono font-semibold">
                          存在未清理的冲突标记
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded bg-[#dcfce7] text-[#15803d] text-[10px] font-mono font-semibold">
                          无残留标记 · 可暂存
                        </span>
                      )}
                    </div>
                    <span className="text-[10.5px] text-[#64748b]">
                      Ctrl+Enter 保存并暂存
                    </span>
                  </div>
                  <textarea
                    value={currentDraft.rawDraft}
                    onChange={(e) =>
                      updateCurrentDraft((d) => ({
                        ...d,
                        rawDirty: true,
                        dirty: true,
                        rawDraft: e.target.value,
                      }))
                    }
                    spellCheck={false}
                    className="flex-1 w-full p-3 font-mono text-[12px] leading-[19px] text-[#0b1c30] outline-none resize-none bg-white"
                  />
                </div>
              ) : (
                <div className="flex-1 flex min-w-0 min-h-0 gap-1.5">
                  {layoutMode === "three-pane" ? (
                    <ConflictThreePaneView
                      repoPath={repo.path}
                      selectedPath={selectedPath}
                      segments={currentDraft.segments}
                      diffRowsBySegmentId={diffRowsBySegmentId}
                      resultSegmentStartLines={resultSegmentStartLines}
                      primaryLabels={primaryLabels}
                      isRebase={isRebase}
                      activeConflictIdx={activeConflictIdx}
                      activeChangeIdx={activeChangeIdx}
                      showNonConflictChanges={showNonConflictChanges}
                      showFullContext={showFullContext}
                      wrapLines={wrapLines}
                      expandedNormalIds={expandedNormalIds}
                      expandedBaseIds={expandedBaseIds}
                      leftRatio={threePaneLeftRatio}
                      rightRatio={threePaneRightRatio}
                      onChangeRatios={onChangeLayout}
                      onResetRatios={() =>
                        onChangeLayout(
                          {
                            conflictThreePaneLeftRatio:
                              DEFAULT_LAYOUT.conflictThreePaneLeftRatio,
                            conflictThreePaneRightRatio:
                              DEFAULT_LAYOUT.conflictThreePaneRightRatio,
                          },
                          true
                        )
                      }
                      onExpandNormal={(id) =>
                        setExpandedNormalIds((prev) => ({
                          ...prev,
                          [id]: true,
                        }))
                      }
                      onToggleBase={(id) =>
                        setExpandedBaseIds((prev) => ({
                          ...prev,
                          [id]: !prev[id],
                        }))
                      }
                      onFocusConflict={(idx) => {
                        setActiveConflictIdx(idx);
                        setActiveChangeIdx(-1);
                      }}
                      onFocusChange={(idx) => setActiveChangeIdx(idx)}
                      onToggleSide={toggleSideForSegment}
                      onSetChoice={setSegmentChoice}
                      onSwapBothOrder={swapBothOrderForSegment}
                      onUpdateCustomLines={updateCustomLinesForSegment}
                      onApplyAll={applyAllChoice}
                      getChoiceBadge={getChoiceBadge}
                      blockRefs={threePaneBlockRefs}
                      changeRefs={threePaneChangeRefs}
                      scrollContainerRef={threePaneScrollRef}
                      flashConflictIdx={flashConflictIdx}
                    />
                  ) : (
                    /* Fork-Style Top/Bottom Split View */
                    <div
                      ref={splitContainerRef}
                      className="flex-1 flex flex-col min-w-0 min-h-0"
                    >
                      {/* Top Pane: Side-by-Side Ours vs Theirs Comparison */}
                      <div
                        style={{ height: `${topPanePercent}%` }}
                        className="min-h-[150px] bg-white border border-[#e2e8f0] rounded-lg flex flex-col overflow-hidden"
                      >
                        <div className="grid grid-cols-2 divide-x divide-[#e2e8f0] bg-[#f8fafc] border-b border-[#e2e8f0] shrink-0 h-8 items-center">
                          <div className="px-2.5 flex items-center justify-between gap-2 min-w-0 h-full">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="w-2 h-2 rounded-full bg-[#0284c7] shrink-0" />
                              <span className="text-[11px] font-semibold text-[#0f172a] truncate">
                                {isRebase ? "目标分支" : "OURS"}
                                <span className="font-mono font-normal text-[#64748b] ml-1">
                                  {primaryLabels.ours}
                                </span>
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={() => applyAllChoice("ours")}
                              className="px-1.5 py-0.5 rounded bg-white hover:bg-[#e0f2fe] border border-[#e2e8f0] hover:border-[#bae6fd] text-[#0369a1] text-[10px] font-medium cursor-pointer shrink-0 transition-colors"
                            >
                              全采 Ours
                            </button>
                          </div>
                          <div className="px-2.5 flex items-center justify-between gap-2 min-w-0 h-full">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="w-2 h-2 rounded-full bg-[#7c3aed] shrink-0" />
                              <span className="text-[11px] font-semibold text-[#0f172a] truncate">
                                {isRebase ? "重放提交" : "THEIRS"}
                                <span className="font-mono font-normal text-[#64748b] ml-1">
                                  {primaryLabels.theirs}
                                </span>
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={() => applyAllChoice("theirs")}
                              className="px-1.5 py-0.5 rounded bg-white hover:bg-[#ede9fe] border border-[#e2e8f0] hover:border-[#ddd6fe] text-[#6d28d9] text-[10px] font-medium cursor-pointer shrink-0 transition-colors"
                            >
                              全采 Theirs
                            </button>
                          </div>
                        </div>

                        <div
                          ref={compareScrollRef}
                          onPointerEnter={() => claimScrollDriver("top")}
                          onWheel={() => claimScrollDriver("top")}
                          onPointerDown={() => claimScrollDriver("top")}
                          onScroll={() => handleSplitPaneScroll("top")}
                          className="flex-1 overflow-y-auto divide-y divide-[#f1f5f9]"
                        >
                          {(() => {
                            type TopRenderUnit =
                              | {
                                  kind: "segment";
                                  seg: ConflictDocumentSegment;
                                  segIdx: number;
                                }
                              | {
                                  kind: "folded-non-conflict";
                                  id: string;
                                  segments: (NormalSegment | ChangeSegment)[];
                                  changeCount: number;
                                  lineCount: number;
                                  isFirst: boolean;
                                  isLast: boolean;
                                };

                            const units: TopRenderUnit[] = [];
                            const segs = currentDraft.segments;

                            if (showNonConflictChanges || showFullContext) {
                              segs.forEach((seg, segIdx) => {
                                units.push({ kind: "segment", seg, segIdx });
                              });
                            } else {
                              let idx = 0;
                              while (idx < segs.length) {
                                const seg = segs[idx];
                                if (
                                  seg.kind === "conflict" ||
                                  (seg.kind === "change" &&
                                    seg.choice !== seg.defaultChoice)
                                ) {
                                  units.push({
                                    kind: "segment",
                                    seg,
                                    segIdx: idx,
                                  });
                                  idx++;
                                  continue;
                                }
                                const runStart = idx;
                                const run: (NormalSegment | ChangeSegment)[] = [];
                                let changeCount = 0;
                                let lineCount = 0;
                                while (
                                  idx < segs.length &&
                                  segs[idx].kind !== "conflict" &&
                                  !(
                                    segs[idx].kind === "change" &&
                                    (segs[idx] as ChangeSegment).choice !==
                                      (segs[idx] as ChangeSegment).defaultChoice
                                  )
                                ) {
                                  const s = segs[idx] as
                                    | NormalSegment
                                    | ChangeSegment;
                                  run.push(s);
                                  if (s.kind === "change") {
                                    changeCount++;
                                    lineCount += Math.max(
                                      s.oursLines.length,
                                      s.theirsLines.length
                                    );
                                  } else {
                                    lineCount += s.lines.length;
                                  }
                                  idx++;
                                }
                                if (changeCount === 0 && run.length === 1) {
                                  units.push({
                                    kind: "segment",
                                    seg: run[0],
                                    segIdx: runStart,
                                  });
                                } else {
                                  units.push({
                                    kind: "folded-non-conflict",
                                    id: `folded-run-${runStart}-${idx}`,
                                    segments: run,
                                    changeCount,
                                    lineCount,
                                    isFirst: runStart === 0,
                                    isLast: idx === segs.length,
                                  });
                                }
                              }
                            }

                            const renderSingleSegment = (
                              seg: ConflictDocumentSegment,
                              segIdx: number
                            ) => {
                              if (seg.kind === "normal") {
                                return (
                                  <NormalCodeRows
                                    key={seg.id}
                                    segment={seg}
                                    startLine={seg.oursStartLine}
                                    rightStartLine={seg.theirsStartLine}
                                    isFirst={segIdx === 0}
                                    isLast={segIdx === segs.length - 1}
                                    expanded={
                                      showFullContext ||
                                      Boolean(expandedNormalIds[seg.id])
                                    }
                                    onExpand={() =>
                                      setExpandedNormalIds((prev) => ({
                                        ...prev,
                                        [seg.id]: true,
                                      }))
                                    }
                                    twoColumns
                                    wrapLines={wrapLines}
                                  />
                                );
                              }

                              if (seg.kind === "change") {
                                const isOursOrigin = seg.origin === "ours";
                                const isTheirsOrigin = seg.origin === "theirs";
                                const isFocusedChange =
                                  activeChangeIdx === seg.changeIndex;
                                const isOverridden =
                                  seg.choice !== seg.defaultChoice;
                                const showBase = Boolean(
                                  expandedBaseIds[seg.id]
                                );
                                const rows = diffRowsBySegmentId[seg.id] ?? [];
                                const oursSelected = isSideSelected(
                                  seg.choice,
                                  "ours"
                                );
                                const theirsSelected = isSideSelected(
                                  seg.choice,
                                  "theirs"
                                );

                                return (
                                  <div
                                    key={seg.id}
                                    ref={(el) => {
                                      compareChangeRefs.current[
                                        seg.changeIndex
                                      ] = el;
                                    }}
                                    onClick={() =>
                                      setActiveChangeIdx(seg.changeIndex)
                                    }
                                    className={`group/chg my-1.5 mx-1.5 rounded-md border overflow-hidden transition-shadow ${
                                      isFocusedChange
                                        ? "border-[#0284c7] ring-1 ring-[#0284c7]/25"
                                        : isOursOrigin
                                        ? "border-[#bae6fd]"
                                        : isTheirsOrigin
                                        ? "border-[#ddd6fe]"
                                        : "border-[#cbd5e1]"
                                    }`}
                                  >
                                    <div className="px-2.5 h-[20px] bg-[#f8fafc]/90 flex items-center justify-between gap-2">
                                      <div className="flex items-center gap-1.5">
                                        <span className="font-mono text-[10px] font-medium text-[#475569]">
                                          修改 #{seg.changeIndex + 1}
                                        </span>
                                        <span className="text-[9.5px] text-[#94a3b8]">
                                          {isOverridden
                                            ? "已手动切换"
                                            : "自动合并"}
                                        </span>
                                      </div>
                                      <div className="flex items-center gap-1 opacity-55 group-hover/chg:opacity-100 transition-opacity">
                                        {isOverridden && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              setSegmentChoice(
                                                seg.id,
                                                seg.defaultChoice
                                              );
                                            }}
                                            className="px-1.5 h-[16px] rounded hover:bg-white text-[#64748b] text-[9.5px] cursor-pointer"
                                          >
                                            恢复
                                          </button>
                                        )}
                                        {seg.baseLines.length > 0 && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              setExpandedBaseIds((prev) => ({
                                                ...prev,
                                                [seg.id]: !prev[seg.id],
                                              }));
                                            }}
                                            className="px-1.5 py-0.5 rounded bg-white border border-[#fde68a] hover:bg-[#fffbeb] text-[#92400e] text-[10px] cursor-pointer"
                                          >
                                            {showBase ? "收起 Base" : "Base"}
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                    {showBase && seg.baseLines.length > 0 && (
                                      <pre className="px-3 py-1.5 font-mono text-[11px] leading-[18px] text-[#78350f] bg-[#fffbeb] border-b border-[#fde68a] overflow-x-auto conflict-code-scroll whitespace-pre">
                                        {seg.baseLines.join("\n")}
                                      </pre>
                                    )}
                                    <div className="grid grid-cols-2 divide-x divide-[#e2e8f0] border-b border-[#e2e8f0]">
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setSegmentChoice(seg.id, "ours");
                                        }}
                                        className={`px-2.5 py-1 flex items-center justify-between text-left cursor-pointer text-[10.5px] font-semibold ${
                                          seg.choice === "ours"
                                            ? "bg-[#e0f2fe] text-[#0369a1]"
                                            : "bg-[#f8fafc] hover:bg-[#f0f9ff] text-[#64748b]"
                                        }`}
                                      >
                                        <span>
                                          采用 Ours ({primaryLabels.ours})
                                        </span>
                                        <span className="font-mono text-[10px] opacity-75">
                                          {seg.oursLines.length} 行
                                        </span>
                                      </button>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setSegmentChoice(seg.id, "theirs");
                                        }}
                                        className={`px-2.5 py-1 flex items-center justify-between text-left cursor-pointer text-[10.5px] font-semibold ${
                                          seg.choice === "theirs"
                                            ? "bg-[#ede9fe] text-[#6d28d9]"
                                            : "bg-[#f8fafc] hover:bg-[#faf5ff] text-[#64748b]"
                                        }`}
                                      >
                                        <span>
                                          采用 Theirs ({primaryLabels.theirs})
                                        </span>
                                        <span className="font-mono text-[10px] opacity-75">
                                          {seg.theirsLines.length} 行
                                        </span>
                                      </button>
                                    </div>
                                    <AlignedDiffRows
                                      rows={rows}
                                      wrapLines={wrapLines}
                                      changeOrigin={seg.origin}
                                      oursDimmed={
                                        !oursSelected && seg.choice !== "custom"
                                      }
                                      theirsDimmed={
                                        !theirsSelected &&
                                        seg.choice !== "custom"
                                      }
                                      oursStrike={
                                        !oursSelected &&
                                        seg.choice !== "custom" &&
                                        isOursOrigin
                                      }
                                      theirsStrike={
                                        !theirsSelected &&
                                        seg.choice !== "custom" &&
                                        isTheirsOrigin
                                      }
                                    />
                                  </div>
                                );
                              }

                              const oursChecked = isSideSelected(
                                seg.choice,
                                "ours"
                              );
                              const theirsChecked = isSideSelected(
                                seg.choice,
                                "theirs"
                              );
                              const isBoth = oursChecked && theirsChecked;
                              const badge = getChoiceBadge(seg);
                              const isFocused =
                                activeConflictIdx === seg.conflictIndex;
                              const isFlashing =
                                flashConflictIdx === seg.conflictIndex;
                              const showBase = Boolean(expandedBaseIds[seg.id]);
                              const rows = diffRowsBySegmentId[seg.id] ?? [];
                              const isUnresolved = seg.choice === "unresolved";
                              const ribbonTint = isUnresolved
                                ? "bg-[#fef2f2]/85"
                                : seg.choice === "ours"
                                ? "bg-[#f0f9ff]/90"
                                : seg.choice === "theirs"
                                ? "bg-[#faf5ff]/90"
                                : isBoth
                                ? "bg-[#f0fdfa]/90"
                                : seg.choice === "custom"
                                ? "bg-[#fffbeb]/90"
                                : "bg-[#f8fafc]";

                              return (
                                <div
                                  key={seg.id}
                                  ref={(el) => {
                                    compareBlockRefs.current[
                                      seg.conflictIndex
                                    ] = el;
                                  }}
                                  onClick={() => {
                                    setActiveConflictIdx(seg.conflictIndex);
                                    setActiveChangeIdx(-1);
                                  }}
                                  className={`group/conflict relative my-1.5 mx-1.5 rounded-md border overflow-hidden transition-all duration-200 ${
                                    isFlashing
                                      ? "z-20 border-[#0284c7] ring-2 ring-[#0284c7]/40"
                                      : isFocused
                                      ? "z-10 border-[#0284c7]/80 ring-1 ring-[#0284c7]/20"
                                      : isUnresolved
                                      ? "border-[#fca5a5]"
                                      : seg.choice === "ours"
                                      ? "border-[#bae6fd]"
                                      : seg.choice === "theirs"
                                      ? "border-[#ddd6fe]"
                                      : isBoth
                                      ? "border-[#99f6e4]"
                                      : seg.choice === "custom"
                                      ? "border-[#fcd34d]"
                                      : "border-[#cbd5e1]"
                                  }`}
                                >
                                  <div
                                    className={`px-2.5 h-[22px] flex items-center justify-between gap-2 overflow-x-auto conflict-code-scroll ${ribbonTint}`}
                                  >
                                    <div className="flex items-center gap-1.5 shrink-0">
                                      <span
                                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                          isUnresolved
                                            ? "bg-[#ef4444]"
                                            : "bg-[#16a34a]"
                                        }`}
                                      />
                                      <span
                                        className={`font-mono text-[10px] font-semibold px-1 rounded transition-colors ${
                                          isFocused
                                            ? "bg-[#0284c7] text-white"
                                            : "text-[#334155]"
                                        }`}
                                      >
                                        #{seg.conflictIndex + 1}
                                      </span>
                                      <span className="text-[9.5px] font-medium text-[#64748b]">
                                        {badge.label.replace(/^已选:\s*/, "")}
                                      </span>
                                    </div>
                                    <div
                                      className={`flex items-center gap-0.5 shrink-0 transition-opacity ${
                                        isFocused
                                          ? "opacity-100"
                                          : "opacity-55 group-hover/conflict:opacity-100"
                                      }`}
                                    >
                                      {!isUnresolved && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setSegmentChoice(
                                              seg.id,
                                              "unresolved"
                                            );
                                          }}
                                          title="重置此冲突块"
                                          className="px-1 h-[18px] rounded hover:bg-white/80 text-[#64748b] hover:text-[#dc2626] flex items-center gap-0.5 text-[10px] cursor-pointer transition-colors"
                                        >
                                          <RotateCcw className="w-2.5 h-2.5" />
                                          重置
                                        </button>
                                      )}
                                      {(seg.baseLines.length > 0 ||
                                        seg.baseLabel) && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setExpandedBaseIds((prev) => ({
                                              ...prev,
                                              [seg.id]: !prev[seg.id],
                                            }));
                                          }}
                                          className={`px-1.5 h-[18px] rounded text-[10px] font-medium cursor-pointer transition-colors ${
                                            showBase
                                              ? "bg-[#fde68a] text-[#78350f]"
                                              : "text-[#92400e] hover:bg-white/80"
                                          }`}
                                        >
                                          Base
                                        </button>
                                      )}
                                      <AITool
                                        kind="conflict"
                                        label="AI 合并"
                                        repoPath={repo.path}
                                        input={() => {
                                          const prev = segs[segIdx - 1];
                                          const next = segs[segIdx + 1];
                                          return {
                                            conflict: {
                                              path: selectedPath ?? "",
                                              base: seg.baseLines,
                                              ours: seg.oursLines,
                                              theirs: seg.theirsLines,
                                              before:
                                                prev?.kind === "normal"
                                                  ? prev.lines.slice(-8)
                                                  : [],
                                              after:
                                                next?.kind === "normal"
                                                  ? next.lines.slice(0, 8)
                                                  : [],
                                            },
                                          };
                                        }}
                                        onApply={(result) => {
                                          if (result.merged === null) return;
                                          updateCustomLinesForSegment(
                                            seg.id,
                                            result.merged
                                          );
                                          setActiveConflictIdx(
                                            seg.conflictIndex
                                          );
                                          requestAnimationFrame(() =>
                                            scrollElIntoContainerCenter(
                                              resultScrollRef.current,
                                              resultBlockRefs.current[
                                                seg.conflictIndex
                                              ]
                                            )
                                          );
                                        }}
                                      />
                                      {isBoth && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            swapBothOrderForSegment(seg.id);
                                          }}
                                          className="px-1.5 h-[18px] rounded hover:bg-white/80 text-[#0f766e] text-[10px] font-medium flex items-center gap-0.5 cursor-pointer"
                                        >
                                          <ArrowLeftRight className="w-2.5 h-2.5" />
                                          {seg.choice === "both_ours_first"
                                            ? "左→右"
                                            : "右→左"}
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setSegmentChoice(seg.id, "neither");
                                        }}
                                        className={`px-1.5 h-[18px] rounded text-[10px] font-medium cursor-pointer transition-colors ${
                                          seg.choice === "neither"
                                            ? "bg-[#334155] text-white"
                                            : "text-[#475569] hover:bg-white/80"
                                        }`}
                                      >
                                        全弃
                                      </button>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setSegmentChoice(seg.id, "custom");
                                          setEditingSplitCustomIds((prev) => ({
                                            ...prev,
                                            [seg.id]: true,
                                          }));
                                          requestAnimationFrame(() =>
                                            scrollElIntoContainerCenter(
                                              resultScrollRef.current,
                                              resultBlockRefs.current[
                                                seg.conflictIndex
                                              ]
                                            )
                                          );
                                        }}
                                        className={`px-1.5 h-[18px] rounded text-[10px] font-medium flex items-center gap-0.5 cursor-pointer transition-colors ${
                                          seg.choice === "custom"
                                            ? "bg-[#d97706] text-white"
                                            : "text-[#475569] hover:bg-white/80"
                                        }`}
                                      >
                                        <Edit3 className="w-2.5 h-2.5" />
                                        手改
                                      </button>
                                    </div>
                                  </div>

                                  {showBase &&
                                    (seg.baseLines.length > 0 ||
                                      seg.baseLabel) && (
                                      <div className="bg-[#fffbeb] border-b border-[#fde68a] px-3 py-1.5 font-mono text-[11px] leading-[18px] text-[#78350f] overflow-x-auto conflict-code-scroll">
                                        <div className="font-sans text-[10px] font-semibold text-[#92400e] mb-0.5">
                                          共同祖先 BASE (
                                          {seg.baseLabel || "ancestor"} ·{" "}
                                          {seg.baseLines.length} 行)
                                        </div>
                                        <pre className={wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre"}>
                                          {seg.baseLines.join("\n") || "(空)"}
                                        </pre>
                                      </div>
                                    )}

                                  <div className="grid grid-cols-2 divide-x divide-[#eef2f6] border-b border-[#eef2f6]">
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        toggleSideForSegment(seg.id, "ours");
                                      }}
                                      className={`px-2.5 h-[22px] flex items-center justify-between gap-2 text-left cursor-pointer transition-colors ${
                                        oursChecked
                                          ? "bg-[#e0f2fe]/80 text-[#0369a1]"
                                          : isUnresolved
                                          ? "bg-[#fef2f2]/45 hover:bg-[#e0f2fe]/60 text-[#b91c1c] hover:text-[#0369a1]"
                                          : "bg-[#f8fafc] hover:bg-[#e0f2fe]/50 text-[#64748b]"
                                      }`}
                                    >
                                      <span className="flex items-center gap-1.5 text-[10px] font-medium truncate">
                                        <span
                                          className={`w-3 h-3 rounded border flex items-center justify-center shrink-0 ${
                                            oursChecked
                                              ? "bg-[#0284c7] border-[#0284c7] text-white"
                                              : "bg-white border-[#cbd5e1]"
                                          }`}
                                        >
                                          {oursChecked && (
                                            <Check className="w-2 h-2" />
                                          )}
                                        </span>
                                        采用 Ours ({seg.oursLabel || "HEAD"})
                                      </span>
                                      <span className="font-mono text-[9.5px] opacity-70 shrink-0">
                                        {seg.oursLines.length} 行
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        toggleSideForSegment(seg.id, "theirs");
                                      }}
                                      className={`px-2.5 h-[22px] flex items-center justify-between gap-2 text-left cursor-pointer transition-colors ${
                                        theirsChecked
                                          ? "bg-[#ede9fe]/80 text-[#6d28d9]"
                                          : isUnresolved
                                          ? "bg-[#fef2f2]/45 hover:bg-[#ede9fe]/60 text-[#b91c1c] hover:text-[#6d28d9]"
                                          : "bg-[#f8fafc] hover:bg-[#ede9fe]/50 text-[#64748b]"
                                      }`}
                                    >
                                      <span className="flex items-center gap-1.5 text-[10px] font-medium truncate">
                                        <span
                                          className={`w-3 h-3 rounded border flex items-center justify-center shrink-0 ${
                                            theirsChecked
                                              ? "bg-[#7c3aed] border-[#7c3aed] text-white"
                                              : "bg-white border-[#cbd5e1]"
                                          }`}
                                        >
                                          {theirsChecked && (
                                            <Check className="w-2 h-2" />
                                          )}
                                        </span>
                                        采用 Theirs (
                                        {seg.theirsLabel || "Incoming"})
                                      </span>
                                      <span className="font-mono text-[9.5px] opacity-70 shrink-0">
                                        {seg.theirsLines.length} 行
                                      </span>
                                    </button>
                                  </div>

                                  <AlignedDiffRows
                                    rows={rows}
                                    wrapLines={wrapLines}
                                    unresolved={isUnresolved}
                                    oursDimmed={
                                      seg.choice !== "unresolved" &&
                                      !oursChecked &&
                                      seg.choice !== "custom"
                                    }
                                    theirsDimmed={
                                      seg.choice !== "unresolved" &&
                                      !theirsChecked &&
                                      seg.choice !== "custom"
                                    }
                                    oursStrike={
                                      seg.choice !== "unresolved" &&
                                      !oursChecked &&
                                      seg.choice !== "custom"
                                    }
                                    theirsStrike={
                                      seg.choice !== "unresolved" &&
                                      !theirsChecked &&
                                      seg.choice !== "custom"
                                    }
                                  />
                                </div>
                              );
                            };

                            return units.map((unit) => {
                              if (unit.kind === "segment") {
                                return renderSingleSegment(
                                  unit.seg,
                                  unit.segIdx
                                );
                              }
                              if (expandedNormalIds[unit.id]) {
                                return (
                                  <React.Fragment key={unit.id}>
                                    {unit.segments.map((s) =>
                                      renderSingleSegment(s, segs.indexOf(s))
                                    )}
                                  </React.Fragment>
                                );
                              }
                              const hiddenLines = Math.max(0, unit.lineCount);
                              return (
                                <button
                                  key={unit.id}
                                  type="button"
                                  onClick={() =>
                                    setExpandedNormalIds((prev) => ({
                                      ...prev,
                                      [unit.id]: true,
                                    }))
                                  }
                                  className="group w-full h-[22px] px-3 bg-white hover:bg-[#f8fafc] text-[10.5px] text-[#94a3b8] hover:text-[#0284c7] flex items-center gap-2 cursor-pointer transition-colors"
                                >
                                  <div className="flex-1 idea-fold-hatch opacity-70 group-hover:opacity-100" />
                                  <span className="shrink-0 flex items-center gap-1 whitespace-nowrap">
                                    <UnfoldVertical className="w-3 h-3" />
                                    展开 {hiddenLines} 行未冲突代码（含{" "}
                                    {unit.changeCount} 处非冲突修改）
                                  </span>
                                  <div className="flex-1 idea-fold-hatch opacity-70 group-hover:opacity-100" />
                                </button>
                              );
                            });
                          })()}
                        </div>
                      </div>

                      <SplitHandle
                        direction="vertical"
                        variant="gap"
                        title="上下拖拽调整对比区与结果区高度 · 双击重置"
                        onDragStart={() => {
                          const h =
                            splitContainerRef.current?.getBoundingClientRect()
                              .height ?? 1;
                          splitDragRef.current = {
                            ratio: topRatio,
                            height: Math.max(h, 1),
                          };
                        }}
                        onDragMove={(_, dy) => {
                          const next = Math.max(
                            0.22,
                            Math.min(
                              0.78,
                              splitDragRef.current.ratio +
                                dy / splitDragRef.current.height
                            )
                          );
                          onChangeLayout(
                            { conflictTopRatio: Number(next.toFixed(4)) },
                            false
                          );
                        }}
                        onDragEnd={() => onChangeLayout({}, true)}
                        onReset={() =>
                          onChangeLayout(
                            {
                              conflictTopRatio: DEFAULT_LAYOUT.conflictTopRatio,
                            },
                            true
                          )
                        }
                      />

                      {/* Bottom Pane: Live Merged Result Output */}
                      <div className="flex-1 min-h-[140px] flex flex-col bg-white border border-[#e2e8f0] rounded-lg overflow-hidden">
                        <div className="h-9 px-3 bg-[#f8fafc] border-b border-[#e2e8f0] flex items-center justify-between gap-2 shrink-0">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="text-xs font-semibold text-[#0b1c30]">
                              合并结果实时预览
                            </span>
                            {unresolvedList.length > 0 ? (
                              <button
                                type="button"
                                onClick={() =>
                                  jumpToConflict(
                                    unresolvedList[0].conflictIndex
                                  )
                                }
                                className="px-2 py-0.5 rounded bg-[#fef2f2] hover:bg-[#fee2e2] text-[#dc2626] text-[10.5px] font-medium cursor-pointer"
                              >
                                还有 {unresolvedList.length} 处待处理 · 点击定位
                              </button>
                            ) : (
                              <span className="px-2 py-0.5 rounded bg-[#dcfce7] text-[#15803d] text-[10.5px] font-medium">
                                所有冲突已解决，可暂存 (Ctrl+Enter)
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => setSyncScroll((v) => !v)}
                            title={
                              syncScroll
                                ? "已开启对比区与结果区同步滚动（点击关闭）"
                                : "已关闭同步滚动（点击开启）"
                            }
                            className={`px-2 py-0.5 rounded border text-[10.5px] font-medium flex items-center gap-1 cursor-pointer shrink-0 transition-colors ${
                              syncScroll
                                ? "bg-[#e0f2fe] border-[#bae6fd] text-[#0369a1]"
                                : "bg-white border-[#e2e8f0] hover:bg-[#f1f5f9] text-[#64748b]"
                            }`}
                          >
                            <Link2 className="w-3 h-3" />
                            同步滚动
                          </button>
                        </div>

                        <div
                          ref={resultScrollRef}
                          onPointerEnter={() => claimScrollDriver("bottom")}
                          onWheel={() => claimScrollDriver("bottom")}
                          onPointerDown={() => claimScrollDriver("bottom")}
                          onScroll={() => handleSplitPaneScroll("bottom")}
                          className="flex-1 overflow-y-auto divide-y divide-[#f1f5f9]"
                        >
                          {currentDraft.segments.map((seg, segIdx) => {
                            const outStartLine =
                              resultSegmentStartLines[segIdx] ?? 1;
                            if (seg.kind === "normal") {
                              return (
                                <NormalCodeRows
                                  key={`res-${seg.id}`}
                                  segment={seg}
                                  startLine={outStartLine}
                                  isFirst={segIdx === 0}
                                  isLast={
                                    segIdx === currentDraft.segments.length - 1
                                  }
                                  expanded={
                                    showFullContext ||
                                    Boolean(expandedNormalIds[seg.id])
                                  }
                                  onExpand={() =>
                                    setExpandedNormalIds((prev) => ({
                                      ...prev,
                                      [seg.id]: true,
                                    }))
                                  }
                                  wrapLines={wrapLines}
                                />
                              );
                            }

                            if (seg.kind === "change") {
                              const outLines = getSegmentResolvedLines(seg);
                              const isOverridden =
                                seg.choice !== seg.defaultChoice;
                              if (!showNonConflictChanges && !isOverridden) {
                                if (outLines.length === 0) return null;
                                return (
                                  <div
                                    key={`res-${seg.id}`}
                                    className="overflow-x-auto conflict-code-scroll font-mono text-[11.5px] leading-[20px]"
                                  >
                                    <div
                                      className={
                                        wrapLines ? "w-full" : "min-w-max"
                                      }
                                    >
                                      {outLines.map((line, i) => (
                                        <div
                                          key={i}
                                          className="flex hover:bg-[#f8fafc]/80"
                                        >
                                          <span className="w-10 shrink-0 select-none text-right pr-2 text-[#94a3b8] bg-[#fafbfc] border-r border-[#f1f5f9]">
                                            {outStartLine + i}
                                          </span>
                                          <pre
                                            className={`px-2.5 text-[#334155] flex-1 ${
                                              wrapLines
                                                ? "whitespace-pre-wrap break-all"
                                                : "whitespace-pre"
                                            }`}
                                          >
                                            {line || " "}
                                          </pre>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                );
                              }
                              const accentClass =
                                outLines.length === 0
                                  ? "border-l-[#ef4444] bg-[#fef2f2]/35"
                                  : "border-l-[#22c55e] bg-[#f0fdf4]/40";
                              return (
                                <div
                                  key={`res-${seg.id}`}
                                  ref={(el) => {
                                    resultChangeRefs.current[seg.changeIndex] =
                                      el;
                                  }}
                                  className={`border-l-[3px] ${accentClass}`}
                                >
                                  <div className="px-3 py-0.5 flex items-center justify-between gap-2 border-b border-[#f1f5f9]">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        jumpToChange(seg.changeIndex)
                                      }
                                      className="text-[10px] font-medium text-[#475569] hover:text-[#16a34a] cursor-pointer"
                                    >
                                      非冲突修改 #{seg.changeIndex + 1}
                                    </button>
                                    <span className="text-[10px] text-[#64748b]">
                                      {isOverridden ? "已切换" : "自动合并"}
                                    </span>
                                  </div>
                                  {outLines.length === 0 ? (
                                    <div className="px-3 py-1 text-[10.5px] italic text-[#dc2626]">
                                      (已删除 · 0 行)
                                    </div>
                                  ) : (
                                    <div className="overflow-x-auto conflict-code-scroll py-0.5 font-mono text-[11.5px] leading-[20px]">
                                      <div
                                        className={
                                          wrapLines ? "w-full" : "min-w-max"
                                        }
                                      >
                                        {outLines.map((line, i) => (
                                          <div
                                            key={i}
                                            className="flex hover:bg-black/[0.02]"
                                          >
                                            <span className="w-10 shrink-0 select-none text-right pr-2 text-[#16a34a]/80 border-r border-[#e2e8f0]/70">
                                              {outStartLine + i}
                                            </span>
                                            <pre
                                              className={`px-2.5 text-[#0f172a] flex-1 ${
                                                wrapLines
                                                  ? "whitespace-pre-wrap break-all"
                                                  : "whitespace-pre"
                                              }`}
                                            >
                                              {line || " "}
                                            </pre>
                                          </div>
                                        ))}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            }

                            const outLines = getSegmentResolvedLines(seg);
                            const badge = getChoiceBadge(seg);
                            const accentClass =
                              seg.choice === "ours"
                                ? "border-l-[#0284c7] bg-[#f0f9ff]/35"
                                : seg.choice === "theirs"
                                ? "border-l-[#7c3aed] bg-[#faf5ff]/40"
                                : seg.choice === "both_ours_first" ||
                                  seg.choice === "both_theirs_first"
                                ? "border-l-[#0d9488] bg-[#f0fdfa]/50"
                                : seg.choice === "custom"
                                ? "border-l-[#d97706] bg-[#fffbeb]/50"
                                : seg.choice === "neither"
                                ? "border-l-[#94a3b8] bg-[#f8fafc]"
                                : "border-l-[#dc2626] bg-[#fef2f2]/45";

                            const isResFocused =
                              activeConflictIdx === seg.conflictIndex;
                            const isResFlashing =
                              flashConflictIdx === seg.conflictIndex;

                            return (
                              <div
                                key={`res-${seg.id}`}
                                ref={(el) => {
                                  resultBlockRefs.current[seg.conflictIndex] =
                                    el;
                                }}
                                onClick={() => {
                                  setActiveConflictIdx(seg.conflictIndex);
                                  setActiveChangeIdx(-1);
                                }}
                                className={`my-1.5 mx-1.5 rounded-md border-y border-r border-l-[3px] overflow-hidden transition-all duration-200 ${accentClass} ${
                                  isResFlashing
                                    ? "z-20 border-y-[#0284c7] border-r-[#0284c7] ring-2 ring-[#0284c7]/35"
                                    : isResFocused
                                    ? "border-y-[#0284c7]/75 border-r-[#0284c7]/75 ring-1 ring-[#0284c7]/20"
                                    : seg.choice === "unresolved"
                                    ? "border-y-[#fecaca] border-r-[#fecaca]"
                                    : "border-y-[#e2e8f0] border-r-[#e2e8f0]"
                                }`}
                              >
                                <div className="px-2.5 h-[22px] flex items-center justify-between gap-2">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      jumpToConflict(seg.conflictIndex)
                                    }
                                    className="flex items-center gap-1.5 text-[10px] font-medium text-[#334155] hover:text-[#0284c7] cursor-pointer"
                                  >
                                    <span
                                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                        seg.choice === "unresolved"
                                          ? "bg-[#ef4444]"
                                          : "bg-[#16a34a]"
                                      }`}
                                    />
                                    <span className="font-mono font-semibold">
                                      #{seg.conflictIndex + 1}
                                    </span>
                                    <span className="text-[9.5px] text-[#64748b]">
                                      {badge.label.replace(/^已选:\s*/, "")}
                                    </span>
                                  </button>
                                  <div className="flex items-center gap-1">
                                    {seg.choice === "unresolved" ? (
                                      <>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setSegmentChoice(seg.id, "ours")
                                          }
                                          className="px-1.5 h-[18px] rounded hover:bg-[#e0f2fe] text-[#0369a1] text-[10px] font-medium cursor-pointer"
                                        >
                                          Ours
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setSegmentChoice(seg.id, "theirs")
                                          }
                                          className="px-1.5 h-[18px] rounded hover:bg-[#ede9fe] text-[#6d28d9] text-[10px] font-medium cursor-pointer"
                                        >
                                          Theirs
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setSegmentChoice(
                                              seg.id,
                                              "both_ours_first"
                                            )
                                          }
                                          className="px-1.5 h-[18px] rounded hover:bg-[#ccfbf1] text-[#0f766e] text-[10px] font-medium cursor-pointer"
                                        >
                                          都保留
                                        </button>
                                      </>
                                    ) : (
                                      <>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setSegmentChoice(
                                              seg.id,
                                              "unresolved"
                                            )
                                          }
                                          className="px-1.5 h-[18px] rounded hover:bg-white/80 text-[#64748b] hover:text-[#dc2626] text-[10px] cursor-pointer"
                                        >
                                          重置
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setSegmentChoice(seg.id, "custom");
                                            setEditingSplitCustomIds(
                                              (prev) => ({
                                                ...prev,
                                                [seg.id]: true,
                                              })
                                            );
                                          }}
                                          className="px-1.5 h-[18px] rounded hover:bg-white/80 text-[#475569] hover:text-[#0284c7] text-[10px] cursor-pointer"
                                        >
                                          手改
                                        </button>
                                      </>
                                    )}
                                  </div>
                                </div>

                                {seg.choice === "custom" &&
                                editingSplitCustomIds[seg.id] ? (
                                  <div className="p-1.5 flex flex-col gap-1">
                                    <textarea
                                      autoFocus
                                      value={seg.customLines.join("\n")}
                                      onChange={(e) =>
                                        updateCustomLinesForSegment(
                                          seg.id,
                                          e.target.value
                                        )
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === "Escape") {
                                          e.stopPropagation();
                                          setEditingSplitCustomIds((prev) => ({
                                            ...prev,
                                            [seg.id]: false,
                                          }));
                                        }
                                      }}
                                      rows={Math.max(
                                        3,
                                        Math.min(12, seg.customLines.length + 1)
                                      )}
                                      spellCheck={false}
                                      className="w-full p-2 rounded border border-[#f59e0b] bg-white font-mono text-[11.5px] leading-[20px] text-[#0f172a] outline-none resize-y shadow-2xs"
                                    />
                                    <div className="flex items-center justify-end gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditingSplitCustomIds((prev) => ({
                                            ...prev,
                                            [seg.id]: false,
                                          }));
                                          setSegmentChoice(
                                            seg.id,
                                            "unresolved"
                                          );
                                        }}
                                        title="取消编辑并恢复为未合并状态"
                                        className="px-2 py-0.5 rounded bg-white hover:bg-[#fef2f2] border border-[#e2e8f0] hover:border-[#fca5a5] text-[#64748b] hover:text-[#dc2626] text-[10.5px] font-medium cursor-pointer transition-colors"
                                      >
                                        取消
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setEditingSplitCustomIds((prev) => ({
                                            ...prev,
                                            [seg.id]: false,
                                          }))
                                        }
                                        className="px-2.5 py-0.5 rounded bg-[#0284c7] hover:bg-[#0369a1] text-white text-[10.5px] font-medium cursor-pointer flex items-center gap-1 transition-colors"
                                      >
                                        <Check className="w-3 h-3" />
                                        确定
                                      </button>
                                    </div>
                                  </div>
                                ) : seg.choice === "unresolved" ? (
                                  <div
                                    onDoubleClick={() => {
                                      setSegmentChoice(seg.id, "custom");
                                      setEditingSplitCustomIds((prev) => ({
                                        ...prev,
                                        [seg.id]: true,
                                      }));
                                    }}
                                    title="双击可直接编辑合并结果"
                                    className="px-3 py-1.5 text-[11px] text-[#94a3b8] italic cursor-text"
                                  >
                                    待选择方案（双击可手改）
                                  </div>
                                ) : outLines.length === 0 ? (
                                  <div
                                    onDoubleClick={() => {
                                      setSegmentChoice(seg.id, "custom");
                                      setEditingSplitCustomIds((prev) => ({
                                        ...prev,
                                        [seg.id]: true,
                                      }));
                                    }}
                                    title="双击可直接编辑合并结果"
                                    className="px-3 py-1.5 text-[11px] italic text-[#94a3b8] cursor-text"
                                  >
                                    (已清空 · 0 行，双击可手改)
                                  </div>
                                ) : (
                                  <div
                                    onDoubleClick={() => {
                                      setSegmentChoice(seg.id, "custom");
                                      setEditingSplitCustomIds((prev) => ({
                                        ...prev,
                                        [seg.id]: true,
                                      }));
                                    }}
                                    title="双击可直接编辑合并结果"
                                    className="overflow-x-auto conflict-code-scroll py-0.5 font-mono text-[11.5px] leading-[20px] cursor-text"
                                  >
                                    <div
                                      className={
                                        wrapLines ? "w-full" : "min-w-max"
                                      }
                                    >
                                      {outLines.map((line, i) => (
                                        <div
                                          key={i}
                                          className="flex hover:bg-black/[0.03]"
                                        >
                                          <span className="w-10 shrink-0 select-none text-right pr-2 text-[#64748b] bg-black/[0.02] border-r border-black/[0.06]">
                                            {outStartLine + i}
                                          </span>
                                          <pre
                                            className={`px-2.5 text-[#0f172a] flex-1 ${
                                              wrapLines
                                                ? "whitespace-pre-wrap break-all"
                                                : "whitespace-pre"
                                            }`}
                                          >
                                            {line || " "}
                                          </pre>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Right-Edge Conflict Overview Strip (Minimap) */}
                  {conflictSegments.length > 0 && (
                    <div
                      title="冲突分布概览 · 点击跳转"
                      className="w-3 shrink-0 bg-white border border-[#e2e8f0] rounded-lg py-1.5 px-[2px] flex flex-col justify-start gap-1 overflow-hidden"
                    >
                      {conflictSegments.map((c) => {
                        const isResolved = c.choice !== "unresolved";
                        const isFocused = activeConflictIdx === c.conflictIndex;
                        return (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => jumpToConflict(c.conflictIndex)}
                            title={`冲突 #${c.conflictIndex + 1} · ${
                              isResolved ? "已解决" : "待解决"
                            }`}
                            className={`w-full flex-1 max-h-6 min-h-[6px] rounded-[2px] cursor-pointer transition-all ${
                              isResolved
                                ? "bg-[#22c55e] hover:bg-[#16a34a]"
                                : "bg-[#ef4444] hover:bg-[#dc2626]"
                            } ${isFocused ? "ring-2 ring-[#0284c7]" : ""}`}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <ConfirmDangerModal
        open={abortConfirmOpen}
        title={mergeMeta.abortTitle}
        description={mergeMeta.abortDesc}
        confirmLabel={mergeMeta.abortBtn}
        onCancel={() => setAbortConfirmOpen(false)}
        onConfirm={handleAbortMerge}
      />

      <ConfirmDangerModal
        open={rawDiscardConfirmOpen}
        title="放弃源码编辑中的修改？"
        description="你在「源码编辑」中修改了内容且已无冲突标记。直接返回可视化合并视图将会丢失这些源码修改。建议留在源码编辑模式并直接点击「完成并暂存」。"
        confirmLabel="放弃修改并返回"
        onCancel={() => setRawDiscardConfirmOpen(false)}
        onConfirm={() => {
          setRawDiscardConfirmOpen(false);
          updateCurrentDraft((d) => ({
            ...d,
            rawMode: false,
            rawDirty: false,
          }));
        }}
      />
    </div>
  );
};
