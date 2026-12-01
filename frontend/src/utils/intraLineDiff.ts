export interface IntraLineSegment {
  text: string;
  changed: boolean;
}

export interface IntraLineDiffResult {
  oldSegments: IntraLineSegment[];
  newSegments: IntraLineSegment[];
}

const TOKEN_RE = /[A-Za-z0-9_]+|\s+|./g;
const MAX_TOKENS = 280;

function tokenize(text: string): string[] {
  if (!text) return [];
  return text.match(TOKEN_RE) ?? [];
}

function mergeSegments(parts: IntraLineSegment[]): IntraLineSegment[] {
  const out: IntraLineSegment[] = [];
  for (const p of parts) {
    if (!p.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.changed === p.changed) {
      prev.text += p.text;
    } else {
      out.push({ text: p.text, changed: p.changed });
    }
  }
  return out;
}

/**
 * Computes token-level intra-line diff segments between an old (deleted) line and a new (added) line.
 */
export function computeIntraLineDiff(
  oldText: string,
  newText: string
): IntraLineDiffResult {
  if (oldText === newText) {
    return {
      oldSegments: oldText ? [{ text: oldText, changed: false }] : [],
      newSegments: newText ? [{ text: newText, changed: false }] : [],
    };
  }

  const a = tokenize(oldText);
  const b = tokenize(newText);

  if (a.length === 0 || b.length === 0 || a.length > MAX_TOKENS || b.length > MAX_TOKENS) {
    return {
      oldSegments: oldText ? [{ text: oldText, changed: true }] : [],
      newSegments: newText ? [{ text: newText, changed: true }] : [],
    };
  }

  // Trim common prefix and suffix tokens before running DP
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
  const m = aMid.length;
  const n = bMid.length;

  const oldMidSegs: IntraLineSegment[] = [];
  const newMidSegs: IntraLineSegment[] = [];

  if (m === 0 && n > 0) {
    newMidSegs.push({ text: bMid.join(""), changed: true });
  } else if (n === 0 && m > 0) {
    oldMidSegs.push({ text: aMid.join(""), changed: true });
  } else if (m > 0 && n > 0) {
    // Standard LCS DP on trimmed middle slice
    const dp: number[][] = Array.from({ length: m + 1 }, () =>
      new Array<number>(n + 1).fill(0)
    );
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        oldMidSegs.push({ text: aMid[i], changed: false });
        newMidSegs.push({ text: bMid[j], changed: false });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        oldMidSegs.push({ text: aMid[i], changed: true });
        i++;
      } else {
        newMidSegs.push({ text: bMid[j], changed: true });
        j++;
      }
    }
    while (i < m) {
      oldMidSegs.push({ text: aMid[i++], changed: true });
    }
    while (j < n) {
      newMidSegs.push({ text: bMid[j++], changed: true });
    }
  }

  const prefixText = a.slice(0, prefix).join("");
  const suffixText = suffix > 0 ? a.slice(a.length - suffix).join("") : "";

  return {
    oldSegments: mergeSegments([
      ...(prefixText ? [{ text: prefixText, changed: false }] : []),
      ...oldMidSegs,
      ...(suffixText ? [{ text: suffixText, changed: false }] : []),
    ]),
    newSegments: mergeSegments([
      ...(prefixText ? [{ text: prefixText, changed: false }] : []),
      ...newMidSegs,
      ...(suffixText ? [{ text: suffixText, changed: false }] : []),
    ]),
  };
}
