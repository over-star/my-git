import React, { useRef, useState } from "react";
import {
  ArrowLeftRight,
  Check,
  ChevronsLeft,
  ChevronsRight,
  Edit3,
  RotateCcw,
  UnfoldVertical,
} from "lucide-react";
import { AITool } from "./ai/AITool";
import { SplitHandle } from "./SplitHandle";
import {
  type ChangeSegment,
  type ConflictChoice,
  type ConflictDocumentSegment,
  type ConflictSegment,
  getSegmentResolvedLines,
  isSideSelected,
  type NormalSegment,
  type SideBySideDiffRow,
} from "../utils/conflictParser";
import type { IntraLineSegment } from "../utils/intraLineDiff";

interface ConflictThreePaneViewProps {
  repoPath: string;
  selectedPath: string | null;
  segments: ConflictDocumentSegment[];
  diffRowsBySegmentId: Record<string, SideBySideDiffRow[]>;
  resultSegmentStartLines: number[];
  primaryLabels: { ours: string; theirs: string };
  isRebase: boolean;
  activeConflictIdx: number;
  activeChangeIdx: number;
  showNonConflictChanges: boolean;
  showFullContext: boolean;
  wrapLines: boolean;
  expandedNormalIds: Record<string, boolean>;
  expandedBaseIds: Record<string, boolean>;
  leftRatio: number;
  rightRatio: number;
  onChangeRatios: (
    patch: {
      conflictThreePaneLeftRatio?: number;
      conflictThreePaneRightRatio?: number;
    },
    persist: boolean
  ) => void;
  onResetRatios: () => void;
  onExpandNormal: (id: string) => void;
  onToggleBase: (id: string) => void;
  onFocusConflict: (idx: number) => void;
  onFocusChange: (idx: number) => void;
  onToggleSide: (segId: string, side: "ours" | "theirs") => void;
  onSetChoice: (segId: string, choice: ConflictChoice) => void;
  onSwapBothOrder: (segId: string) => void;
  onUpdateCustomLines: (segId: string, text: string) => void;
  onApplyAll: (choice: ConflictChoice) => void;
  getChoiceBadge: (seg: ConflictSegment) => { label: string; className: string };
  blockRefs: React.MutableRefObject<Record<number, HTMLDivElement | null>>;
  changeRefs: React.MutableRefObject<Record<number, HTMLDivElement | null>>;
  scrollContainerRef?: React.MutableRefObject<HTMLDivElement | null>;
  flashConflictIdx?: number | null;
}

function renderIntra(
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

function computeFolded(
  lines: string[],
  isFirst: boolean,
  isLast: boolean,
  expanded: boolean
) {
  if (expanded || lines.length <= 10) {
    return { startCount: lines.length, foldedCount: 0, endStart: lines.length };
  }
  if (isFirst && !isLast) {
    return {
      startCount: 0,
      foldedCount: lines.length - 4,
      endStart: lines.length - 4,
    };
  }
  if (!isFirst && isLast) {
    return {
      startCount: 4,
      foldedCount: lines.length - 4,
      endStart: lines.length,
    };
  }
  return {
    startCount: 3,
    foldedCount: lines.length - 6,
    endStart: lines.length - 3,
  };
}

/**
 * IDEA-style top-aligned trapezoid/wedge connector inside the left/right gutter.
 * Pure flat translucent fill (no border strokes) so it melts straight out of the code block.
 */
const GutterConnector: React.FC<{
  side: "left" | "right";
  taperToLine: boolean;
  fill: string;
}> = ({ side, taperToLine, fill }) => {
  const d = taperToLine
    ? side === "left"
      ? "M 0 0 L 100 0 L 100 1.5 L 0 100 Z"
      : "M 0 0 L 100 0 L 100 100 L 0 1.5 Z"
    : "M 0 0 L 100 0 L 100 100 L 0 100 Z";

  return (
    <svg
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      aria-hidden="true"
      className="absolute inset-0 w-full h-full pointer-events-none"
    >
      <path d={d} fill={fill} className="transition-all duration-150" />
    </svg>
  );
};

/**
 * IntelliJ IDEA-style 3-pane merge editor:
 * Flush continuous code canvas (OURS | gutter | RESULT | gutter | THEIRS)
 * with directional gutter actions (» / «), calm semantic tints,
 * connector shading, optional inline Base view, and direct center editing.
 */
export const ConflictThreePaneView: React.FC<ConflictThreePaneViewProps> = ({
  repoPath,
  selectedPath,
  segments,
  diffRowsBySegmentId,
  resultSegmentStartLines,
  primaryLabels,
  isRebase,
  activeConflictIdx,
  activeChangeIdx,
  showNonConflictChanges,
  showFullContext,
  wrapLines,
  expandedNormalIds,
  expandedBaseIds,
  leftRatio,
  rightRatio,
  onChangeRatios,
  onResetRatios,
  onExpandNormal,
  onToggleBase,
  onFocusConflict,
  onFocusChange,
  onToggleSide,
  onSetChoice,
  onSwapBothOrder,
  onUpdateCustomLines,
  onApplyAll,
  getChoiceBadge,
  blockRefs,
  changeRefs,
  scrollContainerRef,
  flashConflictIdx = null,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [editingCustomIds, setEditingCustomIds] = useState<
    Record<string, boolean>
  >({});
  const dragStartRef = useRef<{ left: number; right: number; width: number }>({
    left: leftRatio,
    right: rightRatio,
    width: 1,
  });

  const GUTTER_PX = 30;
  const isDefaultEqual =
    Math.abs(leftRatio - 1 / 3) < 0.006 && Math.abs(rightRatio - 1 / 3) < 0.006;
  const centerRatio = Math.max(0.22, 1 - leftRatio - rightRatio);
  const gridCols = isDefaultEqual
    ? `minmax(0, 1fr) ${GUTTER_PX}px minmax(0, 1fr) ${GUTTER_PX}px minmax(0, 1fr)`
    : `minmax(0, ${leftRatio}fr) ${GUTTER_PX}px minmax(0, ${centerRatio}fr) ${GUTTER_PX}px minmax(0, ${rightRatio}fr)`;

  const startDrag = () => {
    const w = containerRef.current?.getBoundingClientRect().width ?? 1;
    dragStartRef.current = {
      left: leftRatio,
      right: rightRatio,
      width: Math.max(w - GUTTER_PX * 2, 1),
    };
  };

  const preCls = wrapLines
    ? "whitespace-pre-wrap break-all"
    : "whitespace-pre";

  type RenderUnit =
    | { kind: "segment"; seg: ConflictDocumentSegment; segIdx: number }
    | {
        kind: "folded-run";
        id: string;
        segments: (NormalSegment | ChangeSegment)[];
        changeCount: number;
        lineCount: number;
        isFirst: boolean;
        isLast: boolean;
      };

  const units: RenderUnit[] = [];
  if (showNonConflictChanges || showFullContext) {
    segments.forEach((seg, segIdx) => {
      units.push({ kind: "segment", seg, segIdx });
    });
  } else {
    let idx = 0;
    while (idx < segments.length) {
      const seg = segments[idx];
      if (
        seg.kind === "conflict" ||
        (seg.kind === "change" && seg.choice !== seg.defaultChoice)
      ) {
        units.push({ kind: "segment", seg, segIdx: idx });
        idx++;
        continue;
      }
      const runStart = idx;
      const run: (NormalSegment | ChangeSegment)[] = [];
      let changeCount = 0;
      let lineCount = 0;
      while (
        idx < segments.length &&
        segments[idx].kind !== "conflict" &&
        !(
          segments[idx].kind === "change" &&
          (segments[idx] as ChangeSegment).choice !==
            (segments[idx] as ChangeSegment).defaultChoice
        )
      ) {
        const s = segments[idx] as NormalSegment | ChangeSegment;
        run.push(s);
        if (s.kind === "change") {
          changeCount++;
          lineCount += Math.max(s.oursLines.length, s.theirsLines.length);
        } else {
          lineCount += s.lines.length;
        }
        idx++;
      }
      if (changeCount === 0 && run.length === 1) {
        units.push({ kind: "segment", seg: run[0], segIdx: runStart });
      } else {
        units.push({
          kind: "folded-run",
          id: `3p-folded-${runStart}-${idx}`,
          segments: run,
          changeCount,
          lineCount,
          isFirst: runStart === 0,
          isLast: idx === segments.length,
        });
      }
    }
  }

  const renderNormalLineRow = (
    key: string,
    line: string,
    lNo: number,
    rNo: number,
    tNo: number
  ) => (
    <div
      key={key}
      style={{ gridTemplateColumns: gridCols }}
      className="grid font-mono text-[11.5px] leading-[20px] hover:bg-[#f8fafc]/80"
    >
      {/* Ours */}
      <div className="flex min-w-0 overflow-x-auto conflict-code-scroll">
        <span className="w-9 shrink-0 select-none text-right pr-2 text-[#94a3b8] bg-[#fafbfc] border-r border-[#f1f5f9]">
          {lNo}
        </span>
        <pre className={`px-2 text-[#334155] flex-1 ${preCls}`}>
          {line || " "}
        </pre>
      </div>
      {/* Left Gutter */}
      <div className="bg-white border-x border-[#f1f5f9]/80" />
      {/* Result */}
      <div className="flex min-w-0 overflow-x-auto conflict-code-scroll bg-white">
        <span className="w-9 shrink-0 select-none text-right pr-2 text-[#94a3b8] bg-[#fafbfc] border-r border-[#f1f5f9]">
          {rNo}
        </span>
        <pre className={`px-2 text-[#334155] flex-1 ${preCls}`}>
          {line || " "}
        </pre>
      </div>
      {/* Right Gutter */}
      <div className="bg-white border-x border-[#f1f5f9]/80" />
      {/* Theirs */}
      <div className="flex min-w-0 overflow-x-auto conflict-code-scroll">
        <span className="w-9 shrink-0 select-none text-right pr-2 text-[#94a3b8] bg-[#fafbfc] border-r border-[#f1f5f9]">
          {tNo}
        </span>
        <pre className={`px-2 text-[#334155] flex-1 ${preCls}`}>
          {line || " "}
        </pre>
      </div>
    </div>
  );

  const renderFoldStrip = (key: string, label: string, onClick: () => void) => (
    <button
      key={key}
      type="button"
      onClick={onClick}
      style={{ gridTemplateColumns: gridCols }}
      className="grid w-full h-[22px] items-center bg-white hover:bg-[#f8fafc] text-[10.5px] text-[#94a3b8] hover:text-[#0284c7] cursor-pointer transition-colors group"
    >
      <div className="flex items-center px-3">
        <div className="w-full idea-fold-hatch opacity-70 group-hover:opacity-100" />
      </div>
      <div className="h-full border-x border-[#f1f5f9]" />
      <div className="flex items-center gap-2 px-3 min-w-0">
        <span className="shrink-0 flex items-center gap-1 whitespace-nowrap">
          <UnfoldVertical className="w-3 h-3" />
          {label}
        </span>
        <div className="flex-1 idea-fold-hatch opacity-70 group-hover:opacity-100" />
      </div>
      <div className="h-full border-x border-[#f1f5f9]" />
      <div className="flex items-center px-3">
        <div className="w-full idea-fold-hatch opacity-70 group-hover:opacity-100" />
      </div>
    </button>
  );

  const renderSideDiffLines = (
    rows: SideBySideDiffRow[],
    side: "ours" | "theirs",
    opts: {
      dimmed?: boolean;
      strike?: boolean;
      isConflict?: boolean;
      unresolved?: boolean;
      changeOrigin?: "ours" | "theirs" | "both_same";
    }
  ) => {
    const {
      dimmed = false,
      strike = false,
      isConflict = false,
      unresolved = false,
      changeOrigin,
    } = opts;
    if (rows.length === 0) {
      return (
        <div className="px-3 py-1.5 font-mono text-[11px] italic text-[#94a3b8]">
          (空)
        </div>
      );
    }

    return (
      <div
        className={`overflow-x-auto conflict-code-scroll font-mono text-[11.5px] leading-[20px] ${
          dimmed ? "opacity-45" : ""
        }`}
      >
        <div className={wrapLines ? "w-full" : "min-w-max"}>
          {rows.map((row, i) => {
            const text = side === "ours" ? row.leftText : row.rightText;
            const lineNo = side === "ours" ? row.leftLineNo : row.rightLineNo;
            const segs = side === "ours" ? row.leftSegs : row.rightSegs;
            const isModify = row.kind === "modify";
            const isOnlySide =
              side === "ours"
                ? row.kind === "only-left"
                : row.kind === "only-right";

            let bg = "";
            let intraCls = "";
            let lineNoCls = "text-[#64748b]/80 bg-black/[0.02]";

            if (text === null) {
              bg = "bg-[#f1f5f9]/70";
            } else if (changeOrigin !== undefined) {
              // IDEA calm non-conflict colors: blue/green for changed, soft gray for removed/base
              const isNew =
                changeOrigin === "both_same" ||
                (changeOrigin === "ours" && side === "ours") ||
                (changeOrigin === "theirs" && side === "theirs");
              if (isModify || isOnlySide || changeOrigin === "both_same") {
                if (isNew) {
                  bg = isOnlySide ? "bg-[#dcfce7]/55" : "bg-[#dbeafe]/55";
                  intraCls = isOnlySide
                    ? "bg-[#86efac]/75 text-[#052e16] rounded-[2px]"
                    : "bg-[#93c5fd]/75 text-[#172554] rounded-[2px]";
                } else {
                  bg = "bg-[#f1f5f9]/90";
                  intraCls = "bg-[#cbd5e1]/80 text-[#334155] rounded-[2px]";
                }
              }
            } else if (isConflict) {
              if (unresolved) {
                bg =
                  isModify || isOnlySide
                    ? "bg-[#fee2e2]/55"
                    : "bg-[#fef2f2]/55";
                intraCls = "bg-[#fecaca]/85 text-[#7f1d1d] rounded-[2px]";
                lineNoCls = "text-[#b91c1c]/65 bg-[#fee2e2]/35";
              } else if (side === "ours") {
                bg = isOnlySide ? "bg-[#dbeafe]/65" : "bg-[#e0f2fe]/50";
                intraCls = "bg-[#bae6fd]/85 text-[#0c4a6e] rounded-[2px]";
                lineNoCls = "text-[#0369a1]/70 bg-[#e0f2fe]/35";
              } else {
                bg = isOnlySide ? "bg-[#e9d5ff]/55" : "bg-[#ede9fe]/50";
                intraCls = "bg-[#ddd6fe]/85 text-[#4c1d95] rounded-[2px]";
                lineNoCls = "text-[#6d28d9]/70 bg-[#ede9fe]/35";
              }
            }

            return (
              <div key={i} className={`flex ${bg}`}>
                <span
                  className={`w-9 shrink-0 select-none text-right pr-2 border-r border-black/[0.06] ${lineNoCls}`}
                >
                  {lineNo ?? ""}
                </span>
                <pre
                  className={`px-2 flex-1 ${preCls} ${
                    text === null
                      ? "select-none text-transparent"
                      : strike
                      ? "line-through text-[#94a3b8]"
                      : "text-[#0f172a]"
                  }`}
                >
                  {text === null ? " " : renderIntra(text, segs, intraCls)}
                </pre>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const renderSingleSegment = (seg: ConflictDocumentSegment, segIdx: number) => {
    const outStartLine = resultSegmentStartLines[segIdx] ?? 1;

    if (seg.kind === "normal") {
      const expanded = showFullContext || Boolean(expandedNormalIds[seg.id]);
      const fold = computeFolded(
        seg.lines,
        segIdx === 0,
        segIdx === segments.length - 1,
        expanded
      );
      return (
        <React.Fragment key={seg.id}>
          {seg.lines
            .slice(0, fold.startCount)
            .map((line, i) =>
              renderNormalLineRow(
                `${seg.id}-t-${i}`,
                line,
                seg.oursStartLine + i,
                outStartLine + i,
                seg.theirsStartLine + i
              )
            )}
          {fold.foldedCount > 0 &&
            renderFoldStrip(
              `${seg.id}-fold`,
              `展开 ${fold.foldedCount} 行未修改代码`,
              () => onExpandNormal(seg.id)
            )}
          {seg.lines.slice(fold.endStart).map((line, i) => {
            const origIdx = fold.endStart + i;
            return renderNormalLineRow(
              `${seg.id}-b-${origIdx}`,
              line,
              seg.oursStartLine + origIdx,
              outStartLine + origIdx,
              seg.theirsStartLine + origIdx
            );
          })}
        </React.Fragment>
      );
    }

    // Non-conflict Change: IDEA-style seamless band with minimal gutter controls (no heavy card header!)
    if (seg.kind === "change") {
      const rows = diffRowsBySegmentId[seg.id] ?? [];
      const outLines = getSegmentResolvedLines(seg);
      const isFocused = activeChangeIdx === seg.changeIndex;
      const isOverridden = seg.choice !== seg.defaultChoice;
      const showBase = Boolean(expandedBaseIds[seg.id]);
      const oursSelected = isSideSelected(seg.choice, "ours");
      const theirsSelected = isSideSelected(seg.choice, "theirs");
      const leftTint =
        seg.origin === "ours"
          ? "bg-[#dbeafe]/45"
          : seg.origin === "both_same"
          ? "bg-[#dcfce7]/40"
          : "bg-[#f4f6f9]";
      const rightTint =
        seg.origin === "theirs"
          ? "bg-[#ede9fe]/45"
          : seg.origin === "both_same"
          ? "bg-[#dcfce7]/40"
          : "bg-[#f4f6f9]";

      return (
        <div
          key={seg.id}
          ref={(el) => {
            changeRefs.current[seg.changeIndex] = el;
          }}
          onClick={() => onFocusChange(seg.changeIndex)}
          className={`group border-y transition-colors ${
            isFocused
              ? "border-[#60a5fa] bg-[#f8fafc]"
              : "border-[#e2e8f0]/80"
          }`}
        >
          {showBase && seg.baseLines.length > 0 && (
            <div className="px-3 py-1 bg-[#fffbeb] border-b border-[#fde68a] font-mono text-[11px] leading-[18px] text-[#78350f] overflow-x-auto conflict-code-scroll flex items-start justify-between gap-2">
              <pre className={preCls}>
                <span className="font-sans text-[10px] font-semibold text-[#92400e] mr-2">
                  BASE:
                </span>
                {seg.baseLines.join("\n")}
              </pre>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleBase(seg.id);
                }}
                className="text-[10px] text-[#92400e] underline cursor-pointer shrink-0"
              >
                收起
              </button>
            </div>
          )}

          <div style={{ gridTemplateColumns: gridCols }} className="grid">
            {/* Left: Ours */}
            <div className="min-w-0">
              {renderSideDiffLines(rows, "ours", {
                dimmed: !oursSelected,
                strike: !oursSelected && seg.origin === "ours",
                changeOrigin: seg.origin,
              })}
            </div>

            {/* Left Gutter */}
            <div
              className={`border-x border-[#e2e8f0] flex flex-col items-center justify-center gap-0.5 py-0.5 ${leftTint}`}
            >
              <button
                type="button"
                title={
                  seg.choice === "ours"
                    ? "当前已采用 Ours"
                    : "切换为此处的 Ours 版本"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  onSetChoice(seg.id, "ours");
                }}
                className={`w-6 h-5 rounded flex items-center justify-center cursor-pointer transition-colors ${
                  seg.choice === "ours"
                    ? "text-[#0284c7] bg-white/80 shadow-2xs"
                    : "text-[#64748b] hover:text-[#0284c7] hover:bg-white/90 opacity-40 group-hover:opacity-100"
                }`}
              >
                <ChevronsRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Center: Result (calm auto-merged band) */}
            <div
              className={`min-w-0 relative overflow-x-auto conflict-code-scroll ${
                outLines.length === 0 ? "bg-[#fef2f2]/25" : "bg-[#f0fdf4]/35"
              }`}
            >
              {/* Tiny hover-only tag / reset / base pill */}
              <div className="absolute right-1.5 top-0.5 z-10 flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                <span className="px-1 py-[1px] rounded bg-white/90 border border-[#e2e8f0] text-[9.5px] text-[#64748b] shadow-2xs">
                  {isOverridden
                    ? "已切换"
                    : seg.origin === "both_same"
                    ? "双方相同"
                    : seg.origin === "ours"
                    ? "自动合并 (左)"
                    : "自动合并 (右)"}
                </span>
                {seg.baseLines.length > 0 && !showBase && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleBase(seg.id);
                    }}
                    className="px-1 py-[1px] rounded bg-[#fffbeb] border border-[#fde68a] text-[9.5px] text-[#92400e] cursor-pointer"
                  >
                    Base
                  </button>
                )}
                {isOverridden && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSetChoice(seg.id, seg.defaultChoice);
                    }}
                    className="px-1 py-[1px] rounded bg-white border border-[#cbd5e1] text-[9.5px] text-[#475569] cursor-pointer"
                  >
                    恢复
                  </button>
                )}
              </div>

              {outLines.length === 0 ? (
                <div className="px-2.5 py-1 font-mono text-[10.5px] italic text-[#94a3b8]">
                  (已删除)
                </div>
              ) : (
                <div
                  className={`font-mono text-[11.5px] leading-[20px] ${
                    wrapLines ? "w-full" : "min-w-max"
                  }`}
                >
                  {outLines.map((line, i) => (
                    <div key={i} className="flex">
                      <span className="w-9 shrink-0 select-none text-right pr-2 text-[#16a34a]/75 bg-[#dcfce7]/25 border-r border-black/[0.06]">
                        {outStartLine + i}
                      </span>
                      <pre className={`px-2 text-[#0f172a] flex-1 ${preCls}`}>
                        {line || " "}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Right Gutter */}
            <div
              className={`border-x border-[#e2e8f0] flex flex-col items-center justify-center gap-0.5 py-0.5 ${rightTint}`}
            >
              <button
                type="button"
                title={
                  seg.choice === "theirs"
                    ? "当前已采用 Theirs"
                    : "切换为此处的 Theirs 版本"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  onSetChoice(seg.id, "theirs");
                }}
                className={`w-6 h-5 rounded flex items-center justify-center cursor-pointer transition-colors ${
                  seg.choice === "theirs"
                    ? "text-[#7c3aed] bg-white/80 shadow-2xs"
                    : "text-[#64748b] hover:text-[#7c3aed] hover:bg-white/90 opacity-40 group-hover:opacity-100"
                }`}
              >
                <ChevronsLeft className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Right: Theirs */}
            <div className="min-w-0">
              {renderSideDiffLines(rows, "theirs", {
                dimmed: !theirsSelected,
                strike: !theirsSelected && seg.origin === "theirs",
                changeOrigin: seg.origin,
              })}
            </div>
          </div>
        </div>
      );
    }

    // TRUE CONFLICT: IntelliJ IDEA flush continuous band with » / « / × gutter connectors
    const rows = diffRowsBySegmentId[seg.id] ?? [];
    const oursChecked = isSideSelected(seg.choice, "ours");
    const theirsChecked = isSideSelected(seg.choice, "theirs");
    const isBoth = oursChecked && theirsChecked;
    const isUnresolved = seg.choice === "unresolved";
    const isFocused = activeConflictIdx === seg.conflictIndex;
    const isFlashing = flashConflictIdx === seg.conflictIndex;
    const showBase = Boolean(expandedBaseIds[seg.id]);
    const badge = getChoiceBadge(seg);
    const outLines = getSegmentResolvedLines(seg);

    const ribbonAccent = isUnresolved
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

    const leftTaper =
      isUnresolved ||
      seg.choice === "neither" ||
      (!oursChecked && seg.choice !== "custom");
    const rightTaper =
      isUnresolved ||
      seg.choice === "neither" ||
      (!theirsChecked && seg.choice !== "custom");

    const leftConnectorFill = isUnresolved
      ? "rgba(254, 226, 226, 0.7)"
      : seg.choice === "custom"
      ? "rgba(254, 243, 199, 0.72)"
      : oursChecked
      ? "rgba(186, 230, 253, 0.58)"
      : "rgba(226, 232, 240, 0.6)";

    const rightConnectorFill = isUnresolved
      ? "rgba(254, 226, 226, 0.7)"
      : seg.choice === "custom"
      ? "rgba(254, 243, 199, 0.72)"
      : theirsChecked
      ? "rgba(221, 214, 254, 0.62)"
      : "rgba(226, 232, 240, 0.6)";

    const centerBodyBg = isUnresolved
      ? "bg-white"
      : seg.choice === "ours"
      ? "bg-[#e0f2fe]/35"
      : seg.choice === "theirs"
      ? "bg-[#ede9fe]/35"
      : isBoth
      ? "bg-[#f0fdfa]/65"
      : seg.choice === "custom"
      ? "bg-[#fffbeb]/55"
      : "bg-[#f8fafc]";

    return (
      <div
        key={seg.id}
        ref={(el) => {
          blockRefs.current[seg.conflictIndex] = el;
        }}
        onClick={() => onFocusConflict(seg.conflictIndex)}
        className={`group/conflict relative my-[1px] transition-shadow duration-300 ${
          isFlashing
            ? "z-20 ring-2 ring-[#0284c7] ring-inset"
            : isFocused
            ? "z-10 shadow-[inset_3px_0_0_#0284c7]"
            : ""
        }`}
      >
        {/* Ultra-light inline conflict ribbon (no heavy card border) */}
        <div
          className={`px-2.5 h-[22px] flex items-center justify-between gap-2 overflow-x-auto conflict-code-scroll ${ribbonAccent}`}
        >
          <div className="flex items-center gap-1.5 shrink-0">
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                isUnresolved ? "bg-[#ef4444]" : "bg-[#16a34a]"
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
                  onSetChoice(seg.id, "unresolved");
                }}
                title="重置此冲突块"
                className="px-1 h-[18px] rounded hover:bg-white/80 text-[#64748b] hover:text-[#dc2626] flex items-center gap-0.5 text-[10px] cursor-pointer transition-colors"
              >
                <RotateCcw className="w-2.5 h-2.5" />
                重置
              </button>
            )}
            {(seg.baseLines.length > 0 || seg.baseLabel) && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleBase(seg.id);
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
              repoPath={repoPath}
              input={() => {
                const prev = segments[segIdx - 1];
                const next = segments[segIdx + 1];
                return {
                  conflict: {
                    path: selectedPath ?? "",
                    base: seg.baseLines,
                    ours: seg.oursLines,
                    theirs: seg.theirsLines,
                    before: prev?.kind === "normal" ? prev.lines.slice(-8) : [],
                    after: next?.kind === "normal" ? next.lines.slice(0, 8) : [],
                  },
                };
              }}
              onApply={(result) => {
                if (result.merged === null) return;
                onUpdateCustomLines(seg.id, result.merged);
                onFocusConflict(seg.conflictIndex);
              }}
            />
            {isBoth && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onSwapBothOrder(seg.id);
                }}
                title="切换 Ours 与 Theirs 的拼接先后顺序"
                className="px-1.5 h-[18px] rounded hover:bg-white/80 text-[#0f766e] text-[10px] font-medium flex items-center gap-0.5 cursor-pointer"
              >
                <ArrowLeftRight className="w-2.5 h-2.5" />
                {seg.choice === "both_ours_first" ? "左→右" : "右→左"}
              </button>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSetChoice(seg.id, "neither");
              }}
              title="双方均不保留（清空此冲突块为 0 行）"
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
                onSetChoice(seg.id, "custom");
                setEditingCustomIds((prev) => ({ ...prev, [seg.id]: true }));
              }}
              title="在中间栏直接编辑合并结果"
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

        {/* Optional collapsible Base ancestor strip */}
        {showBase && (
          <div className="bg-[#fffbeb] border-b border-[#fde68a] px-3 py-1.5 font-mono text-[11px] leading-[18px] text-[#78350f] overflow-x-auto conflict-code-scroll">
            <div className="font-sans text-[10px] font-semibold text-[#92400e] mb-0.5">
              共同祖先 BASE ({seg.baseLabel || "ancestor"} ·{" "}
              {seg.baseLines.length} 行)
            </div>
            <pre className={preCls}>{seg.baseLines.join("\n") || "(空)"}</pre>
          </div>
        )}

        {/* Flush 3-Column Conflict Body with IDEA Directional Gutters */}
        <div style={{ gridTemplateColumns: gridCols }} className="grid">
          {/* LEFT: OURS */}
          <div className="min-w-0">
            {renderSideDiffLines(rows, "ours", {
              isConflict: true,
              unresolved: isUnresolved,
              dimmed: !isUnresolved && !oursChecked && seg.choice !== "custom",
              strike: !isUnresolved && !oursChecked && seg.choice !== "custom",
            })}
          </div>

          {/* LEFT GUTTER (IDEA top-aligned wedge + minimal ») */}
          <div className="relative bg-white flex items-start justify-center pt-[2px] overflow-hidden">
            <GutterConnector
              side="left"
              taperToLine={leftTaper}
              fill={leftConnectorFill}
            />
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleSide(seg.id, "ours");
              }}
              title={
                oursChecked
                  ? "取消保留 Ours"
                  : theirsChecked
                  ? "追加合并 Ours（保留双方）"
                  : "采纳左侧 Ours → 写入中间结果 (O)"
              }
              className={`relative z-10 w-5 h-5 rounded flex items-center justify-center cursor-pointer transition-colors ${
                oursChecked
                  ? "bg-[#0284c7] text-white shadow-2xs"
                  : "text-[#475569] hover:text-[#0284c7] hover:bg-white/85"
              }`}
            >
              {oursChecked ? (
                <Check className="w-3 h-3" />
              ) : (
                <ChevronsRight className="w-3.5 h-3.5" />
              )}
            </button>
          </div>

          {/* CENTER: RESULT (directly editable on double-click, confirm closes textarea) */}
          <div className={`min-w-0 flex flex-col ${centerBodyBg}`}>
            {seg.choice === "custom" && editingCustomIds[seg.id] ? (
              <div className="p-1.5 flex-1 flex flex-col gap-1">
                <textarea
                  autoFocus
                  value={seg.customLines.join("\n")}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => onUpdateCustomLines(seg.id, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      setEditingCustomIds((prev) => ({
                        ...prev,
                        [seg.id]: false,
                      }));
                    }
                  }}
                  rows={Math.max(3, Math.min(16, seg.customLines.length + 1))}
                  spellCheck={false}
                  placeholder="在此直接编辑此冲突块的合并结果..."
                  className="w-full p-2 rounded border border-[#f59e0b] bg-white font-mono text-[11.5px] leading-[20px] text-[#0f172a] outline-none resize-y shadow-2xs"
                />
                <div className="flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditingCustomIds((prev) => ({
                        ...prev,
                        [seg.id]: false,
                      }));
                      onSetChoice(seg.id, "unresolved");
                    }}
                    title="取消编辑并恢复为未合并状态"
                    className="px-2 py-0.5 rounded bg-white hover:bg-[#fef2f2] border border-[#e2e8f0] hover:border-[#fca5a5] text-[#64748b] hover:text-[#dc2626] text-[10.5px] font-medium cursor-pointer transition-colors"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditingCustomIds((prev) => ({
                        ...prev,
                        [seg.id]: false,
                      }));
                    }}
                    className="px-2.5 py-0.5 rounded bg-[#0284c7] hover:bg-[#0369a1] text-white text-[10.5px] font-medium cursor-pointer flex items-center gap-1 transition-colors"
                  >
                    <Check className="w-3 h-3" />
                    确定
                  </button>
                </div>
              </div>
            ) : isUnresolved ? (
              <div
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onSetChoice(seg.id, "custom");
                  setEditingCustomIds((prev) => ({ ...prev, [seg.id]: true }));
                }}
                title="尚未选择：点击左侧 » 或右侧 « 采纳，或双击直接编辑"
                className="group/line flex-1 flex items-start justify-center cursor-text pt-1"
              >
                <span className="opacity-0 group-hover/line:opacity-100 transition-opacity px-1.5 py-[1px] rounded bg-[#fef2f2] text-[#dc2626] text-[9.5px] font-medium pointer-events-none select-none whitespace-nowrap">
                  点击 » / « 采纳 · 双击编辑
                </span>
              </div>
            ) : outLines.length === 0 ? (
              <div
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onSetChoice(seg.id, "custom");
                  setEditingCustomIds((prev) => ({ ...prev, [seg.id]: true }));
                }}
                title="已清空 (0 行) · 双击可手动输入内容"
                className="group/line flex-1 flex items-start justify-center cursor-text pt-1"
              >
                <span className="opacity-0 group-hover/line:opacity-100 transition-opacity px-1.5 py-[1px] rounded bg-[#f1f5f9] text-[#64748b] text-[9.5px] font-medium pointer-events-none select-none whitespace-nowrap">
                  已清空 (0 行) · 双击编辑
                </span>
              </div>
            ) : (
              <div
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onSetChoice(seg.id, "custom");
                  setEditingCustomIds((prev) => ({ ...prev, [seg.id]: true }));
                }}
                title="双击此处直接编辑合并结果"
                className="overflow-x-auto conflict-code-scroll flex-1 font-mono text-[11.5px] leading-[20px] cursor-text"
              >
                <div className={wrapLines ? "w-full" : "min-w-max"}>
                  {outLines.map((line, i) => (
                    <div key={i} className="flex hover:bg-black/[0.03]">
                      <span className="w-9 shrink-0 select-none text-right pr-2 text-[#64748b] bg-black/[0.02] border-r border-black/[0.06]">
                        {outStartLine + i}
                      </span>
                      <pre className={`px-2 text-[#0f172a] flex-1 ${preCls}`}>
                        {line || " "}
                      </pre>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* RIGHT GUTTER (IDEA top-aligned wedge + minimal «) */}
          <div className="relative bg-white flex items-start justify-center pt-[2px] overflow-hidden">
            <GutterConnector
              side="right"
              taperToLine={rightTaper}
              fill={rightConnectorFill}
            />
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleSide(seg.id, "theirs");
              }}
              title={
                theirsChecked
                  ? "取消保留 Theirs"
                  : oursChecked
                  ? "追加合并 Theirs（保留双方）"
                  : "采纳右侧 Theirs ← 写入中间结果 (T)"
              }
              className={`relative z-10 w-5 h-5 rounded flex items-center justify-center cursor-pointer transition-colors ${
                theirsChecked
                  ? "bg-[#7c3aed] text-white shadow-2xs"
                  : "text-[#475569] hover:text-[#7c3aed] hover:bg-white/85"
              }`}
            >
              {theirsChecked ? (
                <Check className="w-3 h-3" />
              ) : (
                <ChevronsLeft className="w-3.5 h-3.5" />
              )}
            </button>
          </div>

          {/* RIGHT: THEIRS */}
          <div className="min-w-0">
            {renderSideDiffLines(rows, "theirs", {
              isConflict: true,
              unresolved: isUnresolved,
              dimmed:
                !isUnresolved && !theirsChecked && seg.choice !== "custom",
              strike:
                !isUnresolved && !theirsChecked && seg.choice !== "custom",
            })}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      ref={containerRef}
      className="flex-1 flex flex-col min-w-0 min-h-0 bg-white border border-[#e2e8f0] rounded-lg overflow-hidden relative"
    >
      {/* Sticky IDEA-Style 3-Column Header (equal 1:1:1 styling) */}
      <div
        style={{ gridTemplateColumns: gridCols }}
        className="grid bg-[#f8fafc] border-b border-[#e2e8f0] shrink-0 relative h-8 items-center"
      >
        {/* Left Header: OURS */}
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
            onClick={() => onApplyAll("ours")}
            title="全部冲突采纳左侧 Ours"
            className="px-1.5 py-0.5 rounded bg-white hover:bg-[#e0f2fe] border border-[#e2e8f0] hover:border-[#bae6fd] text-[#0369a1] text-[10px] font-medium cursor-pointer shrink-0 flex items-center gap-0.5 transition-colors"
          >
            全采
            <ChevronsRight className="w-3 h-3" />
          </button>
        </div>

        {/* Left Gutter Header */}
        <div className="h-full bg-[#f8fafc] border-x border-[#e2e8f0]/80 flex items-stretch justify-center relative">
          <SplitHandle
            direction="horizontal"
            variant="edge"
            title="拖拽调整左栏宽度 · 双击重置为等宽"
            onDragStart={startDrag}
            onDragMove={(dx) => {
              const delta = dx / dragStartRef.current.width;
              const nextLeft = Math.max(
                0.18,
                Math.min(0.42, dragStartRef.current.left + delta)
              );
              const clampedLeft = Math.min(
                nextLeft,
                0.78 - dragStartRef.current.right
              );
              onChangeRatios(
                { conflictThreePaneLeftRatio: Number(clampedLeft.toFixed(4)) },
                false
              );
            }}
            onDragEnd={() => onChangeRatios({}, true)}
            onReset={onResetRatios}
          />
        </div>

        {/* Center Header: RESULT */}
        <div className="px-2.5 flex items-center justify-between gap-2 min-w-0 h-full">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="w-2 h-2 rounded-full bg-[#16a34a] shrink-0" />
            <span className="text-[11px] font-semibold text-[#0f172a] truncate">
              RESULT
              <span className="font-normal text-[#64748b] ml-1">
                合并结果
              </span>
            </span>
          </div>
          <span className="text-[10px] text-[#94a3b8] shrink-0 hidden sm:inline">
            双击可手改
          </span>
        </div>

        {/* Right Gutter Header */}
        <div className="h-full bg-[#f8fafc] border-x border-[#e2e8f0]/80 flex items-stretch justify-center relative">
          <SplitHandle
            direction="horizontal"
            variant="edge"
            title="拖拽调整右栏宽度 · 双击重置为等宽"
            onDragStart={startDrag}
            onDragMove={(dx) => {
              const delta = dx / dragStartRef.current.width;
              const nextRight = Math.max(
                0.18,
                Math.min(0.42, dragStartRef.current.right - delta)
              );
              const clampedRight = Math.min(
                nextRight,
                0.78 - dragStartRef.current.left
              );
              onChangeRatios(
                {
                  conflictThreePaneRightRatio: Number(clampedRight.toFixed(4)),
                },
                false
              );
            }}
            onDragEnd={() => onChangeRatios({}, true)}
            onReset={onResetRatios}
          />
        </div>

        {/* Right Header: THEIRS */}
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
            onClick={() => onApplyAll("theirs")}
            title="全部冲突采纳右侧 Theirs"
            className="px-1.5 py-0.5 rounded bg-white hover:bg-[#ede9fe] border border-[#e2e8f0] hover:border-[#ddd6fe] text-[#6d28d9] text-[10px] font-medium cursor-pointer shrink-0 flex items-center gap-0.5 transition-colors"
          >
            <ChevronsLeft className="w-3 h-3" />
            全采
          </button>
        </div>
      </div>

      {/* Seamless Flush 3-Column Scroll Canvas */}
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto">
        {units.map((unit) => {
          if (unit.kind === "segment") {
            return renderSingleSegment(unit.seg, unit.segIdx);
          }

          if (expandedNormalIds[unit.id]) {
            return (
              <React.Fragment key={unit.id}>
                {unit.segments.map((s) =>
                  renderSingleSegment(s, segments.indexOf(s))
                )}
              </React.Fragment>
            );
          }

          const firstSeg = unit.segments[0];
          const lastSeg = unit.segments[unit.segments.length - 1];
          const topCtx =
            !unit.isFirst && firstSeg.kind === "normal"
              ? firstSeg.lines.slice(0, 3).map((line, i) => ({
                  line,
                  lNo: firstSeg.oursStartLine + i,
                  rNo:
                    (resultSegmentStartLines[segments.indexOf(firstSeg)] ?? 1) +
                    i,
                  tNo: firstSeg.theirsStartLine + i,
                }))
              : [];
          const botCtx =
            !unit.isLast && lastSeg.kind === "normal"
              ? lastSeg.lines.slice(-3).map((line, i, arr) => {
                  const offset = lastSeg.lines.length - arr.length + i;
                  return {
                    line,
                    lNo: lastSeg.oursStartLine + offset,
                    rNo:
                      (resultSegmentStartLines[segments.indexOf(lastSeg)] ??
                        1) + offset,
                    tNo: lastSeg.theirsStartLine + offset,
                  };
                })
              : [];
          const hiddenLines = Math.max(
            0,
            unit.lineCount - topCtx.length - botCtx.length
          );

          return (
            <React.Fragment key={unit.id}>
              {topCtx.map((c, idx) =>
                renderNormalLineRow(
                  `${unit.id}-t-${idx}`,
                  c.line,
                  c.lNo,
                  c.rNo,
                  c.tNo
                )
              )}
              {renderFoldStrip(
                `${unit.id}-fold`,
                `展开 ${hiddenLines} 行未冲突代码（含 ${unit.changeCount} 处已自动合并的非冲突修改）`,
                () => onExpandNormal(unit.id)
              )}
              {botCtx.map((c, idx) =>
                renderNormalLineRow(
                  `${unit.id}-b-${idx}`,
                  c.line,
                  c.lNo,
                  c.rNo,
                  c.tNo
                )
              )}
            </React.Fragment>
          );
        })}
      </div>
    </div>
  );
};
