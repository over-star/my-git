import React, { useMemo, useRef, useState } from "react";
import type { Preview, PreviewFile } from "../../../bindings/gitpulse/internal/ai";
import { StatusBadge } from "../StatusBadge";
import { computeIntraLineDiff, type IntraLineSegment } from "../../utils/intraLineDiff";

type ParsedLine =
  | { kind: "hunk"; text: string }
  | { kind: "truncated"; text: string }
  | { kind: "add" | "del" | "context"; lineNo: string; code: string; segs?: IntraLineSegment[] }
  | { kind: "other"; text: string };

const DEL_RE = /^-(\d+) (.*)$/;
const ADD_RE = /^\+(\d+) (.*)$/;
const CTX_RE = /^ (\d+) (.*)$/;

function parseDiffLines(content: string): ParsedLine[] {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\n$/, "");
  if (!normalized) return [];
  const rawLines = normalized.split("\n");
  const lines: ParsedLine[] = rawLines.map((raw) => {
    if (raw.startsWith("@@")) {
      return { kind: "hunk", text: raw };
    }
    if (raw === "[truncated]") {
      return { kind: "truncated", text: raw };
    }
    let m = DEL_RE.exec(raw);
    if (m) {
      return { kind: "del", lineNo: m[1], code: m[2] };
    }
    m = ADD_RE.exec(raw);
    if (m) {
      return { kind: "add", lineNo: m[1], code: m[2] };
    }
    m = CTX_RE.exec(raw);
    if (m) {
      return { kind: "context", lineNo: m[1], code: m[2] };
    }
    return { kind: "other", text: raw };
  });

  // Compute intra-line diffs for adjacent del/add blocks.
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== "del") {
      i++;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i].kind === "del") i++;
    const delEnd = i;
    const addStart = i;
    while (i < lines.length && lines[i].kind === "add") i++;
    const addEnd = i;
    const pairCount = Math.min(delEnd - delStart, addEnd - addStart);
    for (let k = 0; k < pairCount; k++) {
      const delLine = lines[delStart + k];
      const addLine = lines[addStart + k];
      if (delLine.kind === "del" && addLine.kind === "add") {
        const intra = computeIntraLineDiff(delLine.code, addLine.code);
        delLine.segs = intra.oldSegments;
        addLine.segs = intra.newSegments;
      }
    }
  }
  return lines;
}

function renderWithRedacted(text: string): React.ReactNode {
  if (!text.includes("[REDACTED]")) return text;
  const parts = text.split("[REDACTED]");
  return parts.map((part, idx) => (
    <React.Fragment key={idx}>
      {part}
      {idx < parts.length - 1 && (
        <span className="px-1 rounded bg-amber-100 text-amber-900 border border-amber-300 font-semibold">
          [REDACTED]
        </span>
      )}
    </React.Fragment>
  ));
}

function renderCodeSegments(
  code: string,
  segs: IntraLineSegment[] | undefined,
  kind: "add" | "del" | "context",
): React.ReactNode {
  if (!segs || segs.length === 0) {
    return renderWithRedacted(code);
  }
  const highlightCls =
    kind === "del"
      ? "bg-[#fca5a5]/70 text-[#450a0a] rounded-[2px]"
      : "bg-[#86efac]/70 text-[#052e16] rounded-[2px]";
  return segs.map((s, idx) =>
    s.changed ? (
      <span key={idx} className={highlightCls}>
        {renderWithRedacted(s.text)}
      </span>
    ) : (
      <React.Fragment key={idx}>{renderWithRedacted(s.text)}</React.Fragment>
    ),
  );
}

function DiffLinesTable({ content }: { content: string }) {
  const lines = useMemo(() => parseDiffLines(content), [content]);
  if (lines.length === 0) return null;

  return (
    <table className="w-max min-w-full border-collapse font-mono text-[11px] leading-[1.45]">
      <tbody>
        {lines.map((line, idx) => {
          if (line.kind === "hunk") {
            return (
              <tr key={idx} className="bg-[#f8fafc] border-y border-slate-200/80 text-[#64748b]">
                <td colSpan={3} className="px-3 py-1 whitespace-pre select-text">
                  {line.text}
                </td>
              </tr>
            );
          }
          if (line.kind === "truncated") {
            return (
              <tr key={idx} className="bg-amber-50/80 border-y border-amber-200/80 text-amber-800">
                <td colSpan={3} className="px-3 py-1 text-[10px]">
                  已截断：超出单文件或总预览长度限制，仅发送以上内容
                </td>
              </tr>
            );
          }
          if (line.kind === "other") {
            if (!line.text) return null;
            return (
              <tr key={idx} className="bg-white text-slate-700">
                <td colSpan={3} className="px-3 py-0.5 whitespace-pre select-text">
                  {renderWithRedacted(line.text)}
                </td>
              </tr>
            );
          }
          const isAdd = line.kind === "add";
          const isDel = line.kind === "del";
          const rowCls = isAdd
            ? "bg-[#f0fdf4] text-[#14532d]"
            : isDel
              ? "bg-[#fef2f2] text-[#7f1d1d]"
              : "bg-white text-slate-700";
          const gutterCls = isAdd
            ? "bg-[#dcfce7] text-[#16a34a]"
            : isDel
              ? "bg-[#fee2e2] text-[#dc2626]"
              : "bg-[#f8fafc] text-[#94a3b8]";
          const sign = isAdd ? "+" : isDel ? "-" : " ";

          return (
            <tr key={idx} className={rowCls}>
              <td
                className={`w-10 min-w-10 px-1.5 text-right select-none border-r border-slate-200/80 align-top ${gutterCls}`}
              >
                {line.lineNo}
              </td>
              <td
                className={`w-5 min-w-5 text-center select-none font-semibold align-top ${
                  isAdd ? "text-[#16a34a]" : isDel ? "text-[#dc2626]" : "text-slate-400"
                }`}
              >
                {sign}
              </td>
              <td className="px-2 pr-4 whitespace-pre select-text align-top">
                {renderCodeSegments(line.code, line.segs, line.kind)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function FileBadges({ file }: { file: PreviewFile }) {
  const hasRedacted = !!file.content?.includes("[REDACTED]");
  return (
    <span className="inline-flex items-center gap-1 shrink-0">
      {file.metadataOnly && (
        <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 text-[10px]">
          仅统计
        </span>
      )}
      {file.truncated && !file.metadataOnly && (
        <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[10px]">
          已截断
        </span>
      )}
      {hasRedacted && (
        <span className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 text-[10px]">
          已脱敏
        </span>
      )}
    </span>
  );
}

function FileStats({ additions, deletions }: { additions: number; deletions: number }) {
  if (additions <= 0 && deletions <= 0) return null;
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] shrink-0">
      {additions > 0 && <span className="text-[#16a34a]">+{additions}</span>}
      {deletions > 0 && <span className="text-[#dc2626]">-{deletions}</span>}
    </span>
  );
}

function explainDiffBody(text: string): { path: string; body: string } {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("File: ")) {
    return { path: "", body: normalized };
  }
  const nl = normalized.indexOf("\n");
  if (nl < 0) {
    return { path: normalized.slice(6).trim(), body: "" };
  }
  return {
    path: normalized.slice(6, nl).trim(),
    body: normalized.slice(nl + 1),
  };
}

export function PreviewPanel({
  kind,
  preview,
  open,
}: {
  kind: string;
  preview: Preview;
  open: boolean;
}) {
  const [rawMode, setRawMode] = useState(false);
  const [activePath, setActivePath] = useState<string>("");
  const fileSectionRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const files = preview.files ?? [];
  const hasFiles = (kind === "commit" || kind === "review") && files.length > 0;
  const isExplain = kind === "explain";
  const supportsHighlight = hasFiles || isExplain;

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of files) {
      additions += f.additions;
      deletions += f.deletions;
    }
    return { additions, deletions };
  }, [files]);

  const explainParsed = useMemo(
    () => (isExplain ? explainDiffBody(preview.text) : null),
    [isExplain, preview.text],
  );

  function scrollToFile(filePath: string) {
    setActivePath(filePath);
    fileSectionRefs.current[filePath]?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  return (
    <details open={open} className="border border-slate-200 rounded-lg overflow-hidden">
      <summary className="cursor-pointer bg-slate-50 py-2.5 px-3 break-all text-slate-600">
        <strong className="text-slate-800">发送预览</strong>
        {hasFiles && <> · {files.length} 个文件</>} · {preview.model} · {preview.endpoint}
      </summary>

      {!supportsHighlight || rawMode ? (
        <div>
          {supportsHighlight && (
            <div className="flex items-center justify-between px-3 py-1.5 bg-slate-50/70 border-t border-slate-200 text-[11px] text-slate-500">
              <span>原始发送内容</span>
              <button
                type="button"
                onClick={() => setRawMode(false)}
                className="px-2 py-0.5 rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                返回高亮视图
              </button>
            </div>
          )}
          <pre className="p-3 max-h-[32vh] overflow-auto whitespace-pre-wrap break-all text-[11px] select-text border-t border-slate-200">
            {preview.text}
          </pre>
        </div>
      ) : hasFiles ? (
        <div className="border-t border-slate-200">
          {/* File list header */}
          <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-slate-50/80 border-b border-slate-200 text-[11px]">
            <span className="font-medium text-slate-700">
              要发送的文件列表（{files.length}）
            </span>
            <div className="flex items-center gap-3">
              <FileStats additions={totals.additions} deletions={totals.deletions} />
              <button
                type="button"
                onClick={() => setRawMode(true)}
                className="px-2 py-0.5 rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 cursor-pointer"
              >
                原始文本
              </button>
            </div>
          </div>

          {/* Interactive file list */}
          <div className="max-h-[136px] overflow-y-auto divide-y divide-slate-100 border-b border-slate-200 bg-white">
            {files.map((f) => {
              const displayPath = f.origPath ? `${f.origPath} → ${f.path}` : f.path;
              const isActive = activePath === f.path;
              return (
                <button
                  key={f.path}
                  type="button"
                  title={displayPath}
                  onClick={() => scrollToFile(f.path)}
                  className={`w-full flex items-center gap-2 px-3 py-1.5 text-left transition-colors cursor-pointer ${
                    isActive ? "bg-sky-50/80" : "hover:bg-slate-50"
                  }`}
                >
                  <StatusBadge status={f.status} />
                  <span className="font-mono text-[11px] text-slate-800 truncate flex-1 min-w-0">
                    {displayPath}
                  </span>
                  <FileBadges file={f} />
                  <FileStats additions={f.additions} deletions={f.deletions} />
                </button>
              );
            })}
          </div>

          {/* Highlighted diffs per file */}
          <div className="max-h-[34vh] overflow-auto bg-white">
            {files.map((f, idx) => {
              const displayPath = f.origPath ? `${f.origPath} → ${f.path}` : f.path;
              const isActive = activePath === f.path;
              return (
                <div
                  key={f.path}
                  ref={(el) => {
                    fileSectionRefs.current[f.path] = el;
                  }}
                >
                  <div
                    className={`sticky top-0 z-10 flex items-center justify-between gap-2 px-3 py-1.5 border-y ${
                      idx === 0 ? "border-t-0" : ""
                    } border-slate-200 text-[11px] ${
                      isActive ? "bg-sky-50/95" : "bg-slate-100/95"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <StatusBadge status={f.status} />
                      <span
                        title={displayPath}
                        className="font-mono font-semibold text-slate-800 truncate"
                      >
                        {displayPath}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <FileBadges file={f} />
                      <FileStats additions={f.additions} deletions={f.deletions} />
                    </div>
                  </div>
                  {f.metadataOnly ? (
                    <p className="px-3 py-2 text-[11px] text-slate-500 bg-slate-50/50">
                      仅发送变更统计（+{f.additions} / -{f.deletions}），未包含具体文本差异。
                    </p>
                  ) : !f.content?.trim() ? (
                    <p className="px-3 py-2 text-[11px] text-slate-500 bg-slate-50/50">
                      （无文本差异内容，仅文件状态或权限变更）
                    </p>
                  ) : (
                    <DiffLinesTable content={f.content} />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="border-t border-slate-200">
          {explainParsed?.path && (
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-slate-50/80 border-b border-slate-200 text-[11px]">
              <span className="font-mono font-medium text-slate-700 truncate">
                {explainParsed.path}
              </span>
              <button
                type="button"
                onClick={() => setRawMode(true)}
                className="px-2 py-0.5 rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 cursor-pointer shrink-0"
              >
                原始文本
              </button>
            </div>
          )}
          <div className="max-h-[34vh] overflow-auto bg-white">
            <DiffLinesTable content={explainParsed?.body || preview.text} />
          </div>
        </div>
      )}
    </details>
  );
}
