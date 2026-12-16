import React, { useEffect, useMemo, useRef, useState } from "react";
import { FileArchive, AlertCircle, ShieldAlert, Image as ImageIcon } from "lucide-react";
import type {
  DiffLine,
  FileDiff,
  ImageDiffData,
} from "../../bindings/gitpulse/internal/git/models";
import { GitService } from "../../bindings/gitpulse";
import { formatBytes } from "./StatusBadge";
import { computeIntraLineDiff, type IntraLineSegment } from "../utils/intraLineDiff";

interface DiffViewerProps {
  diff: FileDiff | null;
  reviewFocus?: {path: string; line: number};
  loading?: boolean;
  mode: "unified" | "split";
  emptyMessage?: string;
  repoPath?: string;
  staged?: boolean;
  isUntracked?: boolean;
  commitHash?: string;
  onDisableFileMode?: () => void;
  onDisableAutoCRLF?: () => void;
  onRestoreFile?: () => void;
  canPartialOperate?: boolean;
  partialDisabledReason?: string;
  partialBusy?: boolean;
  onApplyHunkAction?: (
    action: "stage" | "unstage" | "discard",
    hunkIndex: number,
    lineIndices: number[]
  ) => void;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);

function isImagePath(p: string): boolean {
  const dot = p.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTS.has(p.slice(dot).toLowerCase());
}

interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
  leftLineIdx?: number;
  rightLineIdx?: number;
  leftSegs?: IntraLineSegment[];
  rightSegs?: IntraLineSegment[];
}

function buildSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i];
    if (cur.type === "context") {
      rows.push({ left: cur, right: cur, leftLineIdx: i, rightLineIdx: i });
      i++;
      continue;
    }
    if (cur.type === "del") {
      const dels: { line: DiffLine; idx: number }[] = [];
      const adds: { line: DiffLine; idx: number }[] = [];
      while (i < lines.length && lines[i].type === "del") {
        dels.push({ line: lines[i], idx: i });
        i++;
      }
      while (i < lines.length && lines[i].type === "add") {
        adds.push({ line: lines[i], idx: i });
        i++;
      }
      const max = Math.max(dels.length, adds.length);
      const pairCount = Math.min(dels.length, adds.length);
      for (let k = 0; k < max; k++) {
        const leftItem = k < dels.length ? dels[k] : null;
        const rightItem = k < adds.length ? adds[k] : null;
        let leftSegs: IntraLineSegment[] | undefined;
        let rightSegs: IntraLineSegment[] | undefined;
        if (k < pairCount && leftItem && rightItem) {
          const intra = computeIntraLineDiff(leftItem.line.content, rightItem.line.content);
          leftSegs = intra.oldSegments;
          rightSegs = intra.newSegments;
        }
        rows.push({
          left: leftItem?.line ?? null,
          right: rightItem?.line ?? null,
          leftLineIdx: leftItem?.idx,
          rightLineIdx: rightItem?.idx,
          leftSegs,
          rightSegs,
        });
      }
      continue;
    }
    if (cur.type === "add") {
      rows.push({ left: null, right: cur, rightLineIdx: i });
      i++;
    }
  }
  return rows;
}

function buildUnifiedLineSegs(lines: DiffLine[]): (IntraLineSegment[] | undefined)[] {
  const segs: (IntraLineSegment[] | undefined)[] = new Array(lines.length).fill(undefined);
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type !== "del") {
      i++;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i].type === "del") i++;
    const delEnd = i;
    const addStart = i;
    while (i < lines.length && lines[i].type === "add") i++;
    const addEnd = i;
    const pairCount = Math.min(delEnd - delStart, addEnd - addStart);
    for (let k = 0; k < pairCount; k++) {
      const intra = computeIntraLineDiff(
        lines[delStart + k].content,
        lines[addStart + k].content
      );
      segs[delStart + k] = intra.oldSegments;
      segs[addStart + k] = intra.newSegments;
    }
  }
  return segs;
}

function renderLineContent(
  content: string,
  segs: IntraLineSegment[] | undefined,
  kind: "add" | "del" | "context"
) {
  if (!segs || segs.length === 0) return content;
  const highlightCls =
    kind === "del"
      ? "bg-[#fca5a5]/70 text-[#450a0a] rounded-[2px]"
      : "bg-[#86efac]/70 text-[#052e16] rounded-[2px]";
  return segs.map((s, idx) =>
    s.changed ? (
      <span key={idx} className={highlightCls}>
        {s.text}
      </span>
    ) : (
      <React.Fragment key={idx}>{s.text}</React.Fragment>
    )
  );
}

export const DiffViewer: React.FC<DiffViewerProps> = ({
  diff,
  reviewFocus,
  loading,
  mode,
  emptyMessage = "Select a file to inspect its diff",
  repoPath,
  staged,
  isUntracked,
  commitHash,
  onDisableFileMode,
  onDisableAutoCRLF,
  onRestoreFile,
  canPartialOperate = true,
  partialDisabledReason,
  partialBusy = false,
  onApplyHunkAction,
}) => {
  const hunks = diff?.hunks ?? [];
  const reviewLine = reviewFocus?.path === diff?.path ? reviewFocus?.line : undefined;
  const reviewRow = useRef<HTMLDivElement | HTMLTableRowElement | null>(null);
  useEffect(() => {
    if (!loading && reviewLine) {
      reviewRow.current?.scrollIntoView({block:"center"});
    }
  }, [reviewFocus, reviewLine, diff, mode, loading]);
  const [imageDiff, setImageDiff] = useState<ImageDiffData | null>(null);
  const [imageLoading, setImageLoading] = useState(false);
  const [selectedByHunk, setSelectedByHunk] = useState<Record<number, number[]>>({});
  const anchorLineRef = useRef<{ hunkIndex: number; lineIdx: number } | null>(null);

  useEffect(() => {
    setSelectedByHunk({});
    anchorLineRef.current = null;
  }, [diff]);

  const partialEnabled = Boolean(onApplyHunkAction && canPartialOperate && !partialBusy);

  const toggleLineSelection = (
    hunkIndex: number,
    lineIdx: number | undefined,
    shiftKey: boolean
  ) => {
    if (!partialEnabled || lineIdx === undefined) return;
    const lines = hunks[hunkIndex]?.lines ?? [];
    const targetLine = lines[lineIdx];
    if (!targetLine || (targetLine.type !== "add" && targetLine.type !== "del")) {
      return;
    }

    setSelectedByHunk((prev) => {
      const curSet = new Set(prev[hunkIndex] ?? []);
      const anchor = anchorLineRef.current;
      if (shiftKey && anchor && anchor.hunkIndex === hunkIndex) {
        const lo = Math.min(anchor.lineIdx, lineIdx);
        const hi = Math.max(anchor.lineIdx, lineIdx);
        for (let idx = lo; idx <= hi; idx++) {
          const ln = lines[idx];
          if (ln && (ln.type === "add" || ln.type === "del")) {
            curSet.add(idx);
          }
        }
      } else {
        if (curSet.has(lineIdx)) {
          curSet.delete(lineIdx);
        } else {
          curSet.add(lineIdx);
        }
        anchorLineRef.current = { hunkIndex, lineIdx };
      }
      const nextArr = Array.from(curSet).sort((a, b) => a - b);
      if (nextArr.length === 0) {
        const copy = { ...prev };
        delete copy[hunkIndex];
        return copy;
      }
      return { ...prev, [hunkIndex]: nextArr };
    });
  };

  const clearHunkSelection = (hunkIndex: number) => {
    setSelectedByHunk((prev) => {
      if (!prev[hunkIndex]) return prev;
      const copy = { ...prev };
      delete copy[hunkIndex];
      return copy;
    });
    if (anchorLineRef.current?.hunkIndex === hunkIndex) {
      anchorLineRef.current = null;
    }
  };

  const renderHunkActions = (hunkIndex: number) => {
    if (!onApplyHunkAction) return null;
    const selLines = selectedByHunk[hunkIndex] ?? [];
    const selCount = selLines.length;
    const disabled = !canPartialOperate || partialBusy;
    const reason = partialDisabledReason;

    return (
      <div className="flex items-center gap-1.5 shrink-0 ml-2 select-none">
        {selCount > 0 && (
          <>
            {staged ? (
              <button
                type="button"
                disabled={disabled}
                title={reason || `Unstage ${selCount} selected line(s)`}
                onClick={() => onApplyHunkAction("unstage", hunkIndex, selLines)}
                className="px-2 py-0.5 rounded bg-[#0284c7] hover:bg-[#0369a1] text-white text-[10px] font-sans font-medium disabled:opacity-45 cursor-pointer"
              >
                Unstage Selected ({selCount})
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={disabled}
                  title={reason || `Stage ${selCount} selected line(s)`}
                  onClick={() => onApplyHunkAction("stage", hunkIndex, selLines)}
                  className="px-2 py-0.5 rounded bg-[#0284c7] hover:bg-[#0369a1] text-white text-[10px] font-sans font-medium disabled:opacity-45 cursor-pointer"
                >
                  Stage Selected ({selCount})
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  title={reason || `Discard ${selCount} selected line(s)`}
                  onClick={() => onApplyHunkAction("discard", hunkIndex, selLines)}
                  className="px-2 py-0.5 rounded bg-[#fef2f2] hover:bg-[#fee2e2] border border-[#fecaca] text-[#dc2626] text-[10px] font-sans font-medium disabled:opacity-45 cursor-pointer"
                >
                  Discard Selected ({selCount})
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => clearHunkSelection(hunkIndex)}
              title="Clear line selection"
              className="px-1.5 py-0.5 rounded bg-white hover:bg-[#f1f5f9] border border-[#cbd5e1] text-[#64748b] text-[10px] font-sans cursor-pointer"
            >
              Clear
            </button>
          </>
        )}
        {staged ? (
          <button
            type="button"
            disabled={disabled}
            title={reason || "Unstage entire hunk"}
            onClick={() => onApplyHunkAction("unstage", hunkIndex, [])}
            className="px-2 py-0.5 rounded bg-white hover:bg-[#f1f5f9] border border-[#cbd5e1] text-[#334155] text-[10px] font-sans font-medium disabled:opacity-45 cursor-pointer"
          >
            Unstage Hunk
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={disabled}
              title={reason || "Stage entire hunk"}
              onClick={() => onApplyHunkAction("stage", hunkIndex, [])}
              className="px-2 py-0.5 rounded bg-[#e0f2fe] hover:bg-[#bae6fd] border border-[#bae6fd] text-[#0369a1] text-[10px] font-sans font-medium disabled:opacity-45 cursor-pointer"
            >
              Stage Hunk
            </button>
            <button
              type="button"
              disabled={disabled}
              title={reason || "Discard entire hunk"}
              onClick={() => onApplyHunkAction("discard", hunkIndex, [])}
              className="px-2 py-0.5 rounded bg-white hover:bg-[#fef2f2] border border-[#fecaca] text-[#dc2626] text-[10px] font-sans font-medium disabled:opacity-45 cursor-pointer"
            >
              Discard Hunk
            </button>
          </>
        )}
      </div>
    );
  };

  const isImg = Boolean(diff?.isBinary && diff?.path && isImagePath(diff.path) && repoPath);

  useEffect(() => {
    if (!isImg || !diff || !repoPath) {
      setImageDiff(null);
      setImageLoading(false);
      return;
    }
    let cancelled = false;
    setImageLoading(true);
    GitService.GetImageDiffData(
      repoPath,
      diff.path,
      Boolean(staged),
      Boolean(isUntracked),
      commitHash ?? ""
    )
      .then((res) => {
        if (!cancelled) setImageDiff(res);
      })
      .catch(() => {
        if (!cancelled) setImageDiff(null);
      })
      .finally(() => {
        if (!cancelled) setImageLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isImg, diff?.path, diff?.oldSize, diff?.newSize, repoPath, staged, isUntracked, commitHash]);

  const splitHunks = useMemo(() => {
    if (mode !== "split") return [];
    return hunks.map((h) => ({
      header: h.header,
      rows: buildSplitRows(h.lines ?? []),
    }));
  }, [hunks, mode]);

  const unifiedSegsByHunk = useMemo(() => {
    if (mode !== "unified") return [];
    return hunks.map((h) => buildUnifiedLineSegs(h.lines ?? []));
  }, [hunks, mode]);

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center text-[#64748b] bg-white">
        <div className="flex items-center gap-2 text-xs">
          <div className="w-4 h-4 border-2 border-[#0284c7] border-t-transparent rounded-full animate-spin" />
          <span>Loading diff...</span>
        </div>
      </div>
    );
  }

  if (!diff) {
    return (
      <div className="flex-1 flex items-center justify-center text-[#94a3b8] bg-white text-xs">
        {emptyMessage}
      </div>
    );
  }

  if (diff.rawError) {
    return (
      <div className="flex-1 flex items-center justify-center bg-white p-6">
        <div className="flex items-center gap-2 text-xs text-[#dc2626] bg-[#fef2f2] border border-[#fecaca] px-3 py-2 rounded">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{diff.rawError}</span>
        </div>
      </div>
    );
  }

  if (diff.isBinary) {
    const delta = diff.newSize - diff.oldSize;
    if (
      isImg &&
      (imageLoading ||
        (imageDiff &&
          (imageDiff.error || imageDiff.oldDataUrl || imageDiff.newDataUrl)))
    ) {
      return (
        <div className="flex-1 min-h-0 overflow-auto bg-white p-5">
          <div className="max-w-4xl mx-auto">
            <div className="flex items-center justify-between gap-3 mb-3 pb-2 border-b border-[#e2e8f0]">
              <div className="flex items-center gap-2 min-w-0">
                <ImageIcon className="w-4 h-4 text-[#0284c7] shrink-0" />
                <span className="text-xs font-mono font-semibold text-[#0b1c30] truncate">
                  {diff.path}
                </span>
              </div>
              <div className="text-[11px] font-mono text-[#64748b] shrink-0">
                {formatBytes(diff.oldSize)} → {formatBytes(diff.newSize)}
              </div>
            </div>
            {imageLoading ? (
              <div className="flex items-center justify-center py-12 text-xs text-[#64748b]">
                Loading image preview...
              </div>
            ) : imageDiff?.error ? (
              <div className="text-xs text-[#d97706] bg-[#fffbeb] border border-[#fde68a] rounded px-3 py-2">
                {imageDiff.error}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="rounded-lg border border-[#fecaca] bg-[#fef2f2]/40 overflow-hidden">
                  <div className="px-3 py-1.5 bg-[#fef2f2] border-b border-[#fecaca] flex items-center justify-between text-[11px] font-medium text-[#b91c1c]">
                    <span>Before</span>
                    <span className="font-mono">{formatBytes(imageDiff?.oldSize ?? diff.oldSize)}</span>
                  </div>
                  <div
                    className="p-4 flex items-center justify-center min-h-[180px]"
                    style={{
                      backgroundImage:
                        "linear-gradient(45deg, #f1f5f9 25%, transparent 25%), linear-gradient(-45deg, #f1f5f9 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #f1f5f9 75%), linear-gradient(-45deg, transparent 75%, #f1f5f9 75%)",
                      backgroundSize: "16px 16px",
                      backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
                    }}
                  >
                    {imageDiff?.oldDataUrl ? (
                      <img
                        src={imageDiff.oldDataUrl}
                        alt={`Before ${diff.path}`}
                        className="max-w-full max-h-[360px] object-contain shadow-sm"
                      />
                    ) : (
                      <span className="text-xs text-[#94a3b8] italic">No previous image</span>
                    )}
                  </div>
                </div>
                <div className="rounded-lg border border-[#bbf7d0] bg-[#f0fdf4]/40 overflow-hidden">
                  <div className="px-3 py-1.5 bg-[#f0fdf4] border-b border-[#bbf7d0] flex items-center justify-between text-[11px] font-medium text-[#15803d]">
                    <span>After</span>
                    <span className="font-mono">{formatBytes(imageDiff?.newSize ?? diff.newSize)}</span>
                  </div>
                  <div
                    className="p-4 flex items-center justify-center min-h-[180px]"
                    style={{
                      backgroundImage:
                        "linear-gradient(45deg, #f1f5f9 25%, transparent 25%), linear-gradient(-45deg, #f1f5f9 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #f1f5f9 75%), linear-gradient(-45deg, transparent 75%, #f1f5f9 75%)",
                      backgroundSize: "16px 16px",
                      backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
                    }}
                  >
                    {imageDiff?.newDataUrl ? (
                      <img
                        src={imageDiff.newDataUrl}
                        alt={`After ${diff.path}`}
                        className="max-w-full max-h-[360px] object-contain shadow-sm"
                      />
                    ) : (
                      <span className="text-xs text-[#94a3b8] italic">Deleted</span>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      );
    }
    return (
      <div className="flex-1 flex items-center justify-center bg-white p-6">
        <div className="max-w-md w-full rounded-lg border border-[#e2e8f0] bg-[#f8fafc] p-5 text-center">
          <div className="w-10 h-10 rounded-full bg-[#e0f2fe] text-[#0284c7] flex items-center justify-center mx-auto mb-3">
            <FileArchive className="w-5 h-5" />
          </div>
          <div className="text-[13px] font-semibold text-[#0b1c30] mb-1">
            Binary File
          </div>
          <div className="text-xs text-[#64748b] mb-3 font-mono truncate">
            {diff.path}
          </div>
          <div className="inline-flex items-center gap-3 px-3 py-1.5 rounded bg-white border border-[#e2e8f0] text-xs font-mono">
            <span className="text-[#64748b]">
              Before: <strong className="text-[#0b1c30]">{formatBytes(diff.oldSize)}</strong>
            </span>
            <span className="text-[#94a3b8]">→</span>
            <span className="text-[#64748b]">
              After: <strong className="text-[#0b1c30]">{formatBytes(diff.newSize)}</strong>
            </span>
            {delta !== 0 && (
              <span
                className={
                  delta > 0 ? "text-[#16a34a] font-semibold" : "text-[#dc2626] font-semibold"
                }
              >
                ({delta > 0 ? "+" : ""}
                {formatBytes(Math.abs(delta))})
              </span>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (hunks.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center bg-white p-6">
        <div className="max-w-md w-full rounded-lg border border-[#e2e8f0] bg-[#f8fafc] p-5 text-center flex flex-col items-center gap-2">
          <ShieldAlert className="w-7 h-7 text-[#d97706]" />
          <div className="text-[13px] font-semibold text-[#0b1c30]">
            {diff.modeChange
              ? `File Mode Changed (${diff.modeChange})`
              : "No Textual Content Differences"}
          </div>
          <p className="text-xs text-[#64748b] leading-relaxed">
            {diff.modeChange
              ? "Git detected an executable permission change without content edits. This commonly happens across Windows / WSL2 filesystems."
              : "File content matches HEAD, or only line endings (CRLF/LF) / file permissions differ (common between Windows and WSL2)."}
          </p>
          {(onDisableFileMode || onDisableAutoCRLF || onRestoreFile) && (
            <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
              {onDisableFileMode && (
                <button
                  onClick={onDisableFileMode}
                  className="px-2.5 py-1 rounded bg-[#0284c7] hover:bg-[#0369a1] text-white text-[11px] font-medium cursor-pointer"
                >
                  Ignore Permissions (filemode=false)
                </button>
              )}
              {onDisableAutoCRLF && (
                <button
                  onClick={onDisableAutoCRLF}
                  className="px-2.5 py-1 rounded bg-white border border-[#cbd5e1] hover:bg-[#f1f5f9] text-[#0b1c30] text-[11px] font-medium cursor-pointer"
                >
                  No CRLF Conversion (autocrlf=false)
                </button>
              )}
              {onRestoreFile && (
                <button
                  onClick={onRestoreFile}
                  className="px-2.5 py-1 rounded bg-white border border-[#fca5a5] hover:bg-[#fef2f2] text-[#dc2626] text-[11px] font-medium cursor-pointer"
                >
                  Restore to HEAD...
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (mode === "split") {
    return (
      <div className="flex-1 min-w-0 min-h-0 overflow-auto bg-white font-mono diff-code-font">
        <div className="min-w-full w-max">
          {splitHunks.map((hunk, hi) => {
            const selSet = new Set(selectedByHunk[hi] ?? []);
            return (
              <div key={hi}>
                <div className="sticky top-0 z-10 grid grid-cols-2 divide-x divide-[#cbd5e1] bg-[#f8fafc] border-y border-[#e2e8f0] text-[11px] text-[#64748b] min-h-[28px]">
                  <div className="px-3 py-0.5 flex items-center select-text whitespace-pre min-w-0">
                    {hunk.header}
                  </div>
                  <div className="px-3 py-0.5 flex items-center justify-between gap-2 select-text whitespace-pre min-w-0">
                    <span className="truncate">{hunk.header}</span>
                    {renderHunkActions(hi)}
                  </div>
                </div>
                {hunk.rows.map((row, ri) => {
                  const leftSel = row.leftLineIdx !== undefined && selSet.has(row.leftLineIdx);
                  const leftSelectable = partialEnabled && row.left?.type === "del";
                  const rightSel = row.rightLineIdx !== undefined && selSet.has(row.rightLineIdx);
                  const rightSelectable = partialEnabled && row.right?.type === "add";
                  return (
                    <div
                      key={ri}
                      ref={reviewLine && row.right?.newLine === reviewLine ? el => {reviewRow.current=el;} : undefined}
                      style={{
                        minHeight: "calc(var(--diff-font-size, 12px) + 8px)",
                        outline: reviewLine && row.right?.newLine === reviewLine ? "2px solid #0284c7" : undefined,
                        outlineOffset: "-2px",
                      }}
                      className="grid grid-cols-2 divide-x divide-[#cbd5e1]"
                    >
                      {/* Left (Old) */}
                      <div
                        className={`flex items-stretch min-w-0 ${
                          leftSel
                            ? "bg-[#fee2e2] text-[#7f1d1d]"
                            : row.left?.type === "del"
                            ? "bg-[#fef2f2] text-[#7f1d1d]"
                            : row.left
                            ? "bg-white text-[#0b1c30]"
                            : "bg-[#f8fafc]"
                        }`}
                      >
                        <span
                          onClick={(e) => {
                            if (leftSelectable) {
                              toggleLineSelection(hi, row.leftLineIdx, e.shiftKey);
                            }
                          }}
                          title={leftSelectable ? "点击选择行（Shift+点击范围选择）" : undefined}
                          className={`w-10 min-w-[40px] shrink-0 px-1.5 text-right select-none text-[11px] border-r border-[#e2e8f0] flex items-center justify-end ${
                            leftSel
                              ? "bg-[#fecaca] text-[#991b1b] font-bold border-l-2 border-l-[#0284c7]"
                              : row.left?.type === "del"
                              ? "bg-[#fee2e2] text-[#dc2626]"
                              : row.left
                              ? "bg-[#f8fafc] text-[#94a3b8]"
                              : "bg-[#f1f5f9]"
                          } ${leftSelectable ? "cursor-pointer hover:brightness-95" : ""}`}
                        >
                          {row.left ? row.left.oldLine || "" : ""}
                        </span>
                        <span className="px-2 pr-6 whitespace-pre select-text flex-1 min-w-0 flex items-center">
                          {row.left ? (
                            <>
                              <span className="inline-block w-3 select-none opacity-70">
                                {row.left.type === "del" ? "-" : " "}
                              </span>
                              {renderLineContent(
                                row.left.content,
                                row.leftSegs,
                                row.left.type === "del" ? "del" : "context"
                              )}
                            </>
                          ) : (
                            ""
                          )}
                        </span>
                      </div>

                      {/* Right (New) */}
                      <div
                        className={`flex items-stretch min-w-0 ${
                          rightSel
                            ? "bg-[#dcfce7] text-[#14532d]"
                            : row.right?.type === "add"
                            ? "bg-[#f0fdf4] text-[#14532d]"
                            : row.right
                            ? "bg-white text-[#0b1c30]"
                            : "bg-[#f8fafc]"
                        }`}
                      >
                        <span
                          onClick={(e) => {
                            if (rightSelectable) {
                              toggleLineSelection(hi, row.rightLineIdx, e.shiftKey);
                            }
                          }}
                          title={rightSelectable ? "点击选择行（Shift+点击范围选择）" : undefined}
                          className={`w-10 min-w-[40px] shrink-0 px-1.5 text-right select-none text-[11px] border-r border-[#e2e8f0] flex items-center justify-end ${
                            rightSel
                              ? "bg-[#bbf7d0] text-[#15803d] font-bold border-l-2 border-l-[#0284c7]"
                              : row.right?.type === "add"
                              ? "bg-[#dcfce7] text-[#16a34a]"
                              : row.right
                              ? "bg-[#f8fafc] text-[#94a3b8]"
                              : "bg-[#f1f5f9]"
                          } ${rightSelectable ? "cursor-pointer hover:brightness-95" : ""}`}
                        >
                          {row.right ? row.right.newLine || "" : ""}
                        </span>
                        <span className="px-2 pr-6 whitespace-pre select-text flex-1 min-w-0 flex items-center">
                          {row.right ? (
                            <>
                              <span className="inline-block w-3 select-none opacity-70">
                                {row.right.type === "add" ? "+" : " "}
                              </span>
                              {renderLineContent(
                                row.right.content,
                                row.rightSegs,
                                row.right.type === "add" ? "add" : "context"
                              )}
                            </>
                          ) : (
                            ""
                          )}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-w-0 min-h-0 overflow-auto bg-white font-mono diff-code-font">
      <div className="w-max min-w-full">
        {hunks.map((hunk, hi) => {
          const selSet = new Set(selectedByHunk[hi] ?? []);
          return (
          <div key={hi}>
            <div className="sticky top-0 z-10 min-h-[28px] px-3 py-1 bg-[#f8fafc] border-y border-[#e2e8f0] text-[11px] text-[#64748b] flex items-center justify-between gap-2">
              <span className="select-text whitespace-pre">{hunk.header}</span>
              {renderHunkActions(hi)}
            </div>
            <table className="w-full border-collapse">
              <tbody>
                {(hunk.lines ?? []).map((line, li) => {
                  const isAdd = line.type === "add";
                  const isDel = line.type === "del";
                  const isChanged = isAdd || isDel;
                  const isSelected = selSet.has(li);
                  const selectable = partialEnabled && isChanged;
                  const handleGutterClick = (e: React.MouseEvent) => {
                    if (selectable) {
                      toggleLineSelection(hi, li, e.shiftKey);
                    }
                  };
                  return (
                    <tr
                      key={li}
                      ref={reviewLine && line.newLine === reviewLine ? el => {reviewRow.current=el;} : undefined}
                      style={reviewLine && line.newLine === reviewLine ? {outline:"2px solid #0284c7", outlineOffset:"-2px"} : undefined}
                      className={
                        isSelected
                          ? isAdd
                            ? "bg-[#dcfce7] text-[#14532d]"
                            : "bg-[#fee2e2] text-[#7f1d1d]"
                          : isAdd
                          ? "bg-[#f0fdf4] text-[#14532d]"
                          : isDel
                          ? "bg-[#fef2f2] text-[#7f1d1d]"
                          : "bg-white text-[#0b1c30] hover:bg-[#f8fafc]"
                      }
                    >
                      <td
                        onClick={handleGutterClick}
                        title={selectable ? "点击选择行（Shift+点击范围选择）" : undefined}
                        className={`w-10 min-w-[40px] px-1.5 text-right select-none text-[11px] border-r border-[#e2e8f0] ${
                          isSelected
                            ? isAdd
                              ? "bg-[#bbf7d0] text-[#15803d] font-bold border-l-2 border-l-[#0284c7]"
                              : "bg-[#fecaca] text-[#991b1b] font-bold border-l-2 border-l-[#0284c7]"
                            : isAdd
                            ? "bg-[#dcfce7] text-[#16a34a]"
                            : isDel
                            ? "bg-[#fee2e2] text-[#dc2626]"
                            : "bg-[#f8fafc] text-[#94a3b8]"
                        } ${selectable ? "cursor-pointer hover:brightness-95" : ""}`}
                      >
                        {line.oldLine > 0 ? line.oldLine : ""}
                      </td>
                      <td
                        onClick={handleGutterClick}
                        title={selectable ? "点击选择行（Shift+点击范围选择）" : undefined}
                        className={`w-10 min-w-[40px] px-1.5 text-right select-none text-[11px] border-r border-[#e2e8f0] ${
                          isSelected
                            ? isAdd
                              ? "bg-[#bbf7d0] text-[#15803d] font-bold"
                              : "bg-[#fecaca] text-[#991b1b] font-bold"
                            : isAdd
                            ? "bg-[#dcfce7] text-[#16a34a]"
                            : isDel
                            ? "bg-[#fee2e2] text-[#dc2626]"
                            : "bg-[#f8fafc] text-[#94a3b8]"
                        } ${selectable ? "cursor-pointer hover:brightness-95" : ""}`}
                      >
                        {line.newLine > 0 ? line.newLine : ""}
                      </td>
                      <td
                        onClick={handleGutterClick}
                        title={selectable ? "点击选择行（Shift+点击范围选择）" : undefined}
                        className={`w-5 min-w-[20px] text-center select-none font-bold ${
                          isSelected
                            ? "bg-[#e0f2fe] text-[#0284c7]"
                            : isAdd
                            ? "text-[#16a34a]"
                            : isDel
                            ? "text-[#dc2626]"
                            : "text-[#cbd5e1]"
                        } ${selectable ? "cursor-pointer" : ""}`}
                      >
                        {isSelected ? "✓" : isAdd ? "+" : isDel ? "-" : " "}
                      </td>
                      <td className="pr-6 whitespace-pre select-text">
                        {renderLineContent(
                          line.content,
                          unifiedSegsByHunk[hi]?.[li],
                          isAdd ? "add" : isDel ? "del" : "context"
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          );
        })}
      </div>
    </div>
  );
};
