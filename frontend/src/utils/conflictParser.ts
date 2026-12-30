import { computeIntraLineDiff, type IntraLineSegment } from "./intraLineDiff";

export type ConflictChoice =
  | "unresolved"
  | "ours"
  | "theirs"
  | "both_ours_first"
  | "both_theirs_first"
  | "neither"
  | "custom";

export interface NormalSegment {
  kind: "normal";
  id: string;
  startLine: number;
  oursStartLine: number;
  theirsStartLine: number;
  baseStartLine: number;
  lines: string[];
}

export type ChangeOrigin = "ours" | "theirs" | "both_same";

export interface ChangeSegment {
  kind: "change";
  id: string;
  changeIndex: number;
  origin: ChangeOrigin;
  oursStartLine: number;
  theirsStartLine: number;
  baseStartLine: number;
  oursLines: string[];
  baseLines: string[];
  theirsLines: string[];
  choice: ConflictChoice;
  defaultChoice: ConflictChoice;
  customLines: string[];
}

export interface ConflictSegment {
  kind: "conflict";
  id: string;
  conflictIndex: number;
  startLine: number;
  endLine: number;
  oursStartLine: number;
  theirsStartLine: number;
  baseStartLine: number;
  oursLabel: string;
  baseLabel: string;
  theirsLabel: string;
  oursLines: string[];
  baseLines: string[];
  theirsLines: string[];
  choice: ConflictChoice;
  customLines: string[];
}

export type ConflictDocumentSegment =
  | NormalSegment
  | ChangeSegment
  | ConflictSegment;

export interface EditHunk {
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

export interface SideBySideDiffRow {
  kind: "equal" | "modify" | "only-left" | "only-right";
  leftLineNo: number | null;
  rightLineNo: number | null;
  leftText: string | null;
  rightText: string | null;
  leftSegs?: IntraLineSegment[];
  rightSegs?: IntraLineSegment[];
}

export interface ConflictLabels {
  oursLabel: string;
  baseLabel: string;
  theirsLabel: string;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function matchMarkerLine(
  line: string,
  marker: string,
  allowLabel: boolean
): string | null {
  if (!line.startsWith(marker)) return null;
  const ch = marker[0];
  let i = marker.length;
  while (i < line.length && line[i] === ch) i++;
  const rest = line.slice(i);
  if (rest === "") return "";
  if (allowLabel && (rest[0] === " " || rest[0] === "\t")) return rest.trim();
  return null;
}

/**
 * Extracts Ours / Base / Theirs labels from the first conflict marker block in raw text.
 */
export function extractConflictLabels(
  rawText: string,
  fallbackOurs = "HEAD",
  fallbackTheirs = "Incoming"
): ConflictLabels {
  const lines = normalizeNewlines(rawText).split("\n");
  let oursLabel = "";
  let baseLabel = "";
  let theirsLabel = "";
  let inBlock = false;

  for (const line of lines) {
    if (!inBlock) {
      const m = matchMarkerLine(line, "<<<<<<<", true);
      if (m !== null) {
        inBlock = true;
        oursLabel = m;
      }
    } else {
      const mb = matchMarkerLine(line, "|||||||", true);
      if (mb !== null) {
        baseLabel = mb;
        continue;
      }
      const mt = matchMarkerLine(line, ">>>>>>>", true);
      if (mt !== null) {
        theirsLabel = mt;
        break;
      }
    }
  }

  return {
    oursLabel: oursLabel || fallbackOurs,
    baseLabel: baseLabel || "base",
    theirsLabel: theirsLabel || fallbackTheirs,
  };
}

export interface ConflictDocBuildResult {
  segments: ConflictDocumentSegment[];
  usedFallbackDiff: boolean;
}

interface DiffLinesResult {
  hunks: EditHunk[];
  usedFallback: boolean;
}

function diffLinesInternal(a: string[], b: string[]): DiffLinesResult {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const N = aMid.length;
  const M = bMid.length;

  if (N === 0 && M === 0) return { hunks: [], usedFallback: false };
  if (N === 0) {
    return {
      hunks: [{ aStart: prefix, aEnd: prefix, bStart: prefix, bEnd: prefix + M }],
      usedFallback: false,
    };
  }
  if (M === 0) {
    return {
      hunks: [{ aStart: prefix, aEnd: prefix + N, bStart: prefix, bEnd: prefix }],
      usedFallback: false,
    };
  }

  const maxD = Math.min(N + M, 2000);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < N && y < M && aMid[x] === bMid[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= N && y >= M) {
        foundD = d;
        break;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
    if (foundD >= 0) break;
  }

  if (foundD < 0) {
    return {
      hunks: [
        {
          aStart: prefix,
          aEnd: prefix + N,
          bStart: prefix,
          bEnd: prefix + M,
        },
      ],
      usedFallback: true,
    };
  }

  // Backtrack edit operations from (N, M) back to (0, 0)
  // Store equal segments in reverse order: [aStart, bStart, len]
  const matches: { aStart: number; bStart: number; len: number }[] = [];
  let x = N;
  let y = M;

  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d - 1];
    const prevOffset = d - 1;
    const k = x - y;
    let prevK: number;
    if (
      k === -d ||
      (k !== d && prevV[prevOffset + k - 1] < prevV[prevOffset + k + 1])
    ) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[prevOffset + prevK];
    const prevY = prevX - prevK;

    const snakeLen = Math.min(x - prevX, y - prevY);
    if (snakeLen > 0) {
      x -= snakeLen;
      y -= snakeLen;
      matches.push({ aStart: x, bStart: y, len: snakeLen });
    }
    x = prevX;
    y = prevY;
  }
  if (x > 0 && y > 0) {
    const snakeLen = Math.min(x, y);
    matches.push({ aStart: x - snakeLen, bStart: y - snakeLen, len: snakeLen });
  }

  matches.reverse();

  const hunks: EditHunk[] = [];
  let curA = 0;
  let curB = 0;
  for (const m of matches) {
    if (curA < m.aStart || curB < m.bStart) {
      hunks.push({
        aStart: prefix + curA,
        aEnd: prefix + m.aStart,
        bStart: prefix + curB,
        bEnd: prefix + m.bStart,
      });
    }
    curA = m.aStart + m.len;
    curB = m.bStart + m.len;
  }
  if (curA < N || curB < M) {
    hunks.push({
      aStart: prefix + curA,
      aEnd: prefix + N,
      bStart: prefix + curB,
      bEnd: prefix + M,
    });
  }

  return { hunks, usedFallback: false };
}

/**
 * Computes minimal edit hunks transforming array `a` into array `b`
 * using Myers O(ND) diff with common prefix/suffix trimming.
 */
export function diffLines(a: string[], b: string[]): EditHunk[] {
  return diffLinesInternal(a, b).hunks;
}

/**
 * Builds aligned side-by-side diff rows with intra-line token highlights
 * between Left (Ours) and Right (Theirs) line slices.
 */
export function buildSideBySideDiffRows(
  leftLines: string[],
  rightLines: string[],
  leftStartLine: number,
  rightStartLine: number
): SideBySideDiffRow[] {
  const hunks = diffLines(leftLines, rightLines);
  const rows: SideBySideDiffRow[] = [];
  let li = 0;
  let ri = 0;

  for (const h of hunks) {
    while (li < h.aStart && ri < h.bStart) {
      rows.push({
        kind: "equal",
        leftLineNo: leftStartLine + li,
        rightLineNo: rightStartLine + ri,
        leftText: leftLines[li],
        rightText: rightLines[ri],
      });
      li++;
      ri++;
    }

    const delCount = h.aEnd - h.aStart;
    const addCount = h.bEnd - h.bStart;
    const pairCount = Math.min(delCount, addCount);
    const maxCount = Math.max(delCount, addCount);

    for (let k = 0; k < maxCount; k++) {
      const hasLeft = k < delCount;
      const hasRight = k < addCount;
      if (hasLeft && hasRight && k < pairCount) {
        const lText = leftLines[h.aStart + k];
        const rText = rightLines[h.bStart + k];
        const intra = computeIntraLineDiff(lText, rText);
        rows.push({
          kind: "modify",
          leftLineNo: leftStartLine + h.aStart + k,
          rightLineNo: rightStartLine + h.bStart + k,
          leftText: lText,
          rightText: rText,
          leftSegs: intra.oldSegments,
          rightSegs: intra.newSegments,
        });
      } else if (hasLeft) {
        rows.push({
          kind: "only-left",
          leftLineNo: leftStartLine + h.aStart + k,
          rightLineNo: null,
          leftText: leftLines[h.aStart + k],
          rightText: null,
        });
      } else {
        rows.push({
          kind: "only-right",
          leftLineNo: null,
          rightLineNo: rightStartLine + h.bStart + k,
          leftText: null,
          rightText: rightLines[h.bStart + k],
        });
      }
    }

    li = h.aEnd;
    ri = h.bEnd;
  }

  while (li < leftLines.length && ri < rightLines.length) {
    rows.push({
      kind: "equal",
      leftLineNo: leftStartLine + li,
      rightLineNo: rightStartLine + ri,
      leftText: leftLines[li],
      rightText: rightLines[ri],
    });
    li++;
    ri++;
  }

  return rows;
}

/**
 * Builds a true 3-way merge document from Base (:1:), Ours (:2:), and Theirs (:3:),
 * returning fallback-diff metadata when Myers diff hits the safety cap.
 */
export function buildThreeWayConflictDocumentWithMeta(
  baseText: string,
  oursText: string,
  theirsText: string,
  labels: ConflictLabels
): ConflictDocBuildResult {
  const baseLines = normalizeNewlines(baseText).split("\n");
  const oursLines = normalizeNewlines(oursText).split("\n");
  const theirsLines = normalizeNewlines(theirsText).split("\n");

  const oursDiff = diffLinesInternal(baseLines, oursLines);
  const theirsDiff = diffLinesInternal(baseLines, theirsLines);
  const oursEdits = oursDiff.hunks;
  const theirsEdits = theirsDiff.hunks;
  const usedFallbackDiff = oursDiff.usedFallback || theirsDiff.usedFallback;

  const segments: ConflictDocumentSegment[] = [];
  let basePos = 0;
  let oursPos = 0;
  let theirsPos = 0;
  let oi = 0;
  let ti = 0;
  let changeIdx = 0;
  let conflictIdx = 0;

  const pushNormal = (count: number) => {
    if (count <= 0) return;
    segments.push({
      kind: "normal",
      id: `normal-${segments.length}-${oursPos + 1}`,
      startLine: oursPos + 1,
      oursStartLine: oursPos + 1,
      theirsStartLine: theirsPos + 1,
      baseStartLine: basePos + 1,
      lines: baseLines.slice(basePos, basePos + count),
    });
    basePos += count;
    oursPos += count;
    theirsPos += count;
  };

  while (oi < oursEdits.length || ti < theirsEdits.length) {
    const nextO = oi < oursEdits.length ? oursEdits[oi] : null;
    const nextT = ti < theirsEdits.length ? theirsEdits[ti] : null;

    let spanStart: number;
    let spanEnd: number;
    if (nextO && (!nextT || nextO.aStart <= nextT.aStart)) {
      spanStart = nextO.aStart;
      spanEnd = nextO.aEnd;
    } else {
      spanStart = nextT!.aStart;
      spanEnd = nextT!.aEnd;
    }

    // Emit unchanged context before this span
    if (spanStart > basePos) {
      pushNormal(spanStart - basePos);
    }

    // Greedily merge all overlapping or adjacent edits from both sides
    const oiStart = oi;
    const tiStart = ti;
    let expanded = true;
    while (expanded) {
      expanded = false;
      while (oi < oursEdits.length && oursEdits[oi].aStart <= spanEnd) {
        if (oursEdits[oi].aEnd > spanEnd) {
          spanEnd = oursEdits[oi].aEnd;
        }
        oi++;
        expanded = true;
      }
      while (ti < theirsEdits.length && theirsEdits[ti].aStart <= spanEnd) {
        if (theirsEdits[ti].aEnd > spanEnd) {
          spanEnd = theirsEdits[ti].aEnd;
        }
        ti++;
        expanded = true;
      }
    }

    const hasOursEdit = oi > oiStart;
    const hasTheirsEdit = ti > tiStart;

    const oursEnd = hasOursEdit
      ? oursEdits[oi - 1].bEnd + (spanEnd - oursEdits[oi - 1].aEnd)
      : oursPos + (spanEnd - spanStart);
    const theirsEnd = hasTheirsEdit
      ? theirsEdits[ti - 1].bEnd + (spanEnd - theirsEdits[ti - 1].aEnd)
      : theirsPos + (spanEnd - spanStart);

    const bSlice = baseLines.slice(spanStart, spanEnd);
    const oSlice = oursLines.slice(oursPos, oursEnd);
    const tSlice = theirsLines.slice(theirsPos, theirsEnd);

    const segBaseStart = spanStart + 1;
    const segOursStart = oursPos + 1;
    const segTheirsStart = theirsPos + 1;

    if (hasOursEdit && !hasTheirsEdit) {
      segments.push({
        kind: "change",
        id: `change-${changeIdx}`,
        changeIndex: changeIdx,
        origin: "ours",
        oursStartLine: segOursStart,
        theirsStartLine: segTheirsStart,
        baseStartLine: segBaseStart,
        oursLines: oSlice,
        baseLines: bSlice,
        theirsLines: tSlice,
        choice: "ours",
        defaultChoice: "ours",
        customLines: [...oSlice],
      });
      changeIdx++;
    } else if (!hasOursEdit && hasTheirsEdit) {
      segments.push({
        kind: "change",
        id: `change-${changeIdx}`,
        changeIndex: changeIdx,
        origin: "theirs",
        oursStartLine: segOursStart,
        theirsStartLine: segTheirsStart,
        baseStartLine: segBaseStart,
        oursLines: oSlice,
        baseLines: bSlice,
        theirsLines: tSlice,
        choice: "theirs",
        defaultChoice: "theirs",
        customLines: [...tSlice],
      });
      changeIdx++;
    } else if (arraysEqual(oSlice, tSlice)) {
      segments.push({
        kind: "change",
        id: `change-${changeIdx}`,
        changeIndex: changeIdx,
        origin: "both_same",
        oursStartLine: segOursStart,
        theirsStartLine: segTheirsStart,
        baseStartLine: segBaseStart,
        oursLines: oSlice,
        baseLines: bSlice,
        theirsLines: tSlice,
        choice: "ours",
        defaultChoice: "ours",
        customLines: [...oSlice],
      });
      changeIdx++;
    } else {
      segments.push({
        kind: "conflict",
        id: `conflict-${conflictIdx}`,
        conflictIndex: conflictIdx,
        startLine: segOursStart,
        endLine: segOursStart + Math.max(oSlice.length, tSlice.length, 1) - 1,
        oursStartLine: segOursStart,
        theirsStartLine: segTheirsStart,
        baseStartLine: segBaseStart,
        oursLabel: labels.oursLabel,
        baseLabel: labels.baseLabel,
        theirsLabel: labels.theirsLabel,
        oursLines: oSlice,
        baseLines: bSlice,
        theirsLines: tSlice,
        choice: "unresolved",
        customLines: [...oSlice],
      });
      conflictIdx++;
    }

    basePos = spanEnd;
    oursPos = oursEnd;
    theirsPos = theirsEnd;
  }

  if (basePos < baseLines.length) {
    pushNormal(baseLines.length - basePos);
  }

  return { segments, usedFallbackDiff };
}

/**
 * Builds a true 3-way merge document from Base (:1:), Ours (:2:), and Theirs (:3:).
 * Separates unchanged context (`normal`), non-conflicting changes (`change` — 修改点),
 * and true overlapping conflicts (`conflict` — 冲突点).
 */
export function buildThreeWayConflictDocument(
  baseText: string,
  oursText: string,
  theirsText: string,
  labels: ConflictLabels
): ConflictDocumentSegment[] {
  return buildThreeWayConflictDocumentWithMeta(
    baseText,
    oursText,
    theirsText,
    labels
  ).segments;
}

/**
 * Builds a 2-way conflict document for Add/Add conflicts where no Base (:1:) exists,
 * returning fallback-diff metadata when Myers diff hits the safety cap.
 */
export function buildTwoWayConflictDocumentWithMeta(
  oursText: string,
  theirsText: string,
  labels: ConflictLabels
): ConflictDocBuildResult {
  const oursLines = normalizeNewlines(oursText).split("\n");
  const theirsLines = normalizeNewlines(theirsText).split("\n");
  const diffRes = diffLinesInternal(oursLines, theirsLines);
  const hunks = diffRes.hunks;

  const segments: ConflictDocumentSegment[] = [];
  let oi = 0;
  let ti = 0;
  let conflictIdx = 0;

  for (const h of hunks) {
    if (h.aStart > oi) {
      const len = h.aStart - oi;
      segments.push({
        kind: "normal",
        id: `normal-${segments.length}-${oi + 1}`,
        startLine: oi + 1,
        oursStartLine: oi + 1,
        theirsStartLine: ti + 1,
        baseStartLine: oi + 1,
        lines: oursLines.slice(oi, h.aStart),
      });
      oi += len;
      ti += len;
    }

    const oSlice = oursLines.slice(h.aStart, h.aEnd);
    const tSlice = theirsLines.slice(h.bStart, h.bEnd);
    segments.push({
      kind: "conflict",
      id: `conflict-${conflictIdx}`,
      conflictIndex: conflictIdx,
      startLine: h.aStart + 1,
      endLine: h.aStart + Math.max(oSlice.length, tSlice.length, 1),
      oursStartLine: h.aStart + 1,
      theirsStartLine: h.bStart + 1,
      baseStartLine: 1,
      oursLabel: labels.oursLabel,
      baseLabel: "",
      theirsLabel: labels.theirsLabel,
      oursLines: oSlice,
      baseLines: [],
      theirsLines: tSlice,
      choice: "unresolved",
      customLines: [...oSlice],
    });
    conflictIdx++;
    oi = h.aEnd;
    ti = h.bEnd;
  }

  if (oi < oursLines.length) {
    segments.push({
      kind: "normal",
      id: `normal-${segments.length}-${oi + 1}`,
      startLine: oi + 1,
      oursStartLine: oi + 1,
      theirsStartLine: ti + 1,
      baseStartLine: oi + 1,
      lines: oursLines.slice(oi),
    });
  }

  return { segments, usedFallbackDiff: diffRes.usedFallback };
}

/**
 * Builds a 2-way conflict document for Add/Add conflicts where no Base (:1:) exists,
 * directly diffing Ours (:2:) vs Theirs (:3:).
 */
export function buildTwoWayConflictDocument(
  oursText: string,
  theirsText: string,
  labels: ConflictLabels
): ConflictDocumentSegment[] {
  return buildTwoWayConflictDocumentWithMeta(
    oursText,
    theirsText,
    labels
  ).segments;
}

/**
 * Fallback parser for a git conflicted file text with conflict markers
 * (<<<<<<< / ||||||| / ======= / >>>>>>>).
 */
export function parseConflictDocument(rawText: string): ConflictDocumentSegment[] {
  const normalized = normalizeNewlines(rawText);
  const lines = normalized.split("\n");
  const segments: ConflictDocumentSegment[] = [];

  let normalLines: string[] = [];
  let normalStart = 1;
  let oursCursor = 1;
  let theirsCursor = 1;
  let baseCursor = 1;
  let normalOursStart = 1;
  let normalTheirsStart = 1;
  let normalBaseStart = 1;

  let state: "normal" | "ours" | "base" | "theirs" = "normal";
  let conflictIdx = 0;

  let curStart = 1;
  let oursLabel = "";
  let baseLabel = "";
  let theirsLabel = "";
  let oursLines: string[] = [];
  let baseLines: string[] = [];
  let theirsLines: string[] = [];
  let rawBlockLines: string[] = [];

  const flushNormal = () => {
    if (normalLines.length === 0) return;
    segments.push({
      kind: "normal",
      id: `normal-${segments.length}-${normalStart}`,
      startLine: normalStart,
      oursStartLine: normalOursStart,
      theirsStartLine: normalTheirsStart,
      baseStartLine: normalBaseStart,
      lines: normalLines,
    });
    oursCursor += normalLines.length;
    theirsCursor += normalLines.length;
    baseCursor += normalLines.length;
    normalLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    if (state === "normal") {
      const mStart = matchMarkerLine(line, "<<<<<<<", true);
      if (mStart !== null) {
        flushNormal();
        state = "ours";
        curStart = lineNo;
        oursLabel = mStart;
        baseLabel = "";
        theirsLabel = "";
        oursLines = [];
        baseLines = [];
        theirsLines = [];
        rawBlockLines = [line];
      } else {
        if (normalLines.length === 0) {
          normalStart = lineNo;
          normalOursStart = oursCursor;
          normalTheirsStart = theirsCursor;
          normalBaseStart = baseCursor;
        }
        normalLines.push(line);
      }
      continue;
    }

    rawBlockLines.push(line);

    const mBase = state === "ours" ? matchMarkerLine(line, "|||||||", true) : null;
    const mMid =
      state === "ours" || state === "base"
        ? matchMarkerLine(line, "=======", false)
        : null;
    const mEnd = state === "theirs" ? matchMarkerLine(line, ">>>>>>>", true) : null;

    if (mBase !== null) {
      state = "base";
      baseLabel = mBase;
    } else if (mMid !== null) {
      state = "theirs";
    } else if (mEnd !== null) {
      theirsLabel = mEnd;
      segments.push({
        kind: "conflict",
        id: `conflict-${conflictIdx}`,
        conflictIndex: conflictIdx,
        startLine: curStart,
        endLine: lineNo,
        oursStartLine: oursCursor,
        theirsStartLine: theirsCursor,
        baseStartLine: baseCursor,
        oursLabel,
        baseLabel,
        theirsLabel,
        oursLines,
        baseLines,
        theirsLines,
        choice: "unresolved",
        customLines: [...oursLines],
      });
      oursCursor += oursLines.length;
      theirsCursor += theirsLines.length;
      baseCursor += baseLines.length;
      conflictIdx++;
      state = "normal";
      normalStart = lineNo + 1;
    } else if (state === "ours") {
      oursLines.push(line);
    } else if (state === "base") {
      baseLines.push(line);
    } else {
      theirsLines.push(line);
    }
  }

  if (state !== "normal" && rawBlockLines.length > 0) {
    if (normalLines.length === 0) {
      normalStart = curStart;
      normalOursStart = oursCursor;
      normalTheirsStart = theirsCursor;
      normalBaseStart = baseCursor;
    }
    normalLines.push(...rawBlockLines);
  }
  flushNormal();

  return segments;
}

export function isSideSelected(
  choice: ConflictChoice,
  side: "ours" | "theirs"
): boolean {
  if (side === "ours") {
    return (
      choice === "ours" ||
      choice === "both_ours_first" ||
      choice === "both_theirs_first"
    );
  }
  return (
    choice === "theirs" ||
    choice === "both_ours_first" ||
    choice === "both_theirs_first"
  );
}

/**
 * Fork-style side checkbox toggle:
 * - Checking Ours alone => "ours"
 * - Checking Theirs after Ours => "both_ours_first"
 * - Checking Ours after Theirs => "both_theirs_first"
 * - Unchecking the only active side => "unresolved"
 */
export function toggleConflictSide(
  choice: ConflictChoice,
  side: "ours" | "theirs"
): ConflictChoice {
  const hasOurs = isSideSelected(choice, "ours");
  const hasTheirs = isSideSelected(choice, "theirs");

  if (side === "ours") {
    if (hasOurs) {
      return hasTheirs ? "theirs" : "unresolved";
    }
    return hasTheirs ? "both_theirs_first" : "ours";
  }

  if (hasTheirs) {
    return hasOurs ? "ours" : "unresolved";
  }
  return hasOurs ? "both_ours_first" : "theirs";
}

export function getConflictMarkerLines(seg: ConflictSegment): string[] {
  const out = [`<<<<<<< ${seg.oursLabel}`.trimEnd(), ...seg.oursLines];
  if (seg.baseLines.length > 0 || seg.baseLabel) {
    out.push(`||||||| ${seg.baseLabel}`.trimEnd(), ...seg.baseLines);
  }
  out.push(
    "=======",
    ...seg.theirsLines,
    `>>>>>>> ${seg.theirsLabel}`.trimEnd()
  );
  return out;
}

export function getSegmentResolvedLines(seg: ConflictDocumentSegment): string[] {
  if (seg.kind === "normal") return seg.lines;
  switch (seg.choice) {
    case "ours":
      return seg.oursLines;
    case "theirs":
      return seg.theirsLines;
    case "both_ours_first":
      return [...seg.oursLines, ...seg.theirsLines];
    case "both_theirs_first":
      return [...seg.theirsLines, ...seg.oursLines];
    case "neither":
      return [];
    case "custom":
      return seg.customLines;
    case "unresolved":
    default:
      if (seg.kind === "change") {
        return seg.origin === "theirs" ? seg.theirsLines : seg.oursLines;
      }
      return getConflictMarkerLines(seg);
  }
}

export function buildMergedText(segments: ConflictDocumentSegment[]): string {
  const out: string[] = [];
  for (const seg of segments) {
    out.push(...getSegmentResolvedLines(seg));
  }
  return out.join("\n");
}

export function hasConflictMarkers(text: string): boolean {
  const lines = normalizeNewlines(text).split("\n");
  let state: "normal" | "ours" | "base" | "theirs" = "normal";
  for (const line of lines) {
    if (state === "normal") {
      if (matchMarkerLine(line, "<<<<<<<", true) !== null) {
        state = "ours";
      }
    } else if (state === "ours") {
      if (matchMarkerLine(line, "|||||||", true) !== null) {
        state = "base";
      } else if (matchMarkerLine(line, "=======", false) !== null) {
        state = "theirs";
      } else if (matchMarkerLine(line, "<<<<<<<", true) !== null) {
        // Nested or repeated start marker keeps us in conflict state
        state = "ours";
      }
    } else if (state === "base") {
      if (matchMarkerLine(line, "=======", false) !== null) {
        state = "theirs";
      }
    } else {
      if (matchMarkerLine(line, ">>>>>>>", true) !== null) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether the working-tree conflicted file differs materially from the
 * raw conflict structure reconstructed from Git index stages (:1:/:2:/:3:).
 * This avoids silently overwriting external edits (e.g. partial resolutions in VS Code).
 */
export function hasExternalDiskEdits(
  rawText: string,
  indexSegments: ConflictDocumentSegment[]
): boolean {
  const diskSegments = parseConflictDocument(rawText);
  const diskConflicts = diskSegments.filter(
    (s): s is ConflictSegment => s.kind === "conflict"
  );
  const indexConflicts = indexSegments.filter(
    (s): s is ConflictSegment => s.kind === "conflict"
  );
  if (diskConflicts.length !== indexConflicts.length) {
    return true;
  }
  for (let i = 0; i < diskConflicts.length; i++) {
    if (
      !arraysEqual(diskConflicts[i].oursLines, indexConflicts[i].oursLines) ||
      !arraysEqual(diskConflicts[i].theirsLines, indexConflicts[i].theirsLines)
    ) {
      return true;
    }
  }
  const diskNonConflictLines: string[] = [];
  for (const s of diskSegments) {
    if (s.kind === "normal") diskNonConflictLines.push(...s.lines);
  }
  const indexNonConflictLines: string[] = [];
  for (const s of indexSegments) {
    if (s.kind === "normal") indexNonConflictLines.push(...s.lines);
    else if (s.kind === "change") {
      indexNonConflictLines.push(...getSegmentResolvedLines(s));
    }
  }
  return !arraysEqual(diskNonConflictLines, indexNonConflictLines);
}
