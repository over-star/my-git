import type {
  CommitItem,
  RefBadge,
} from "../../bindings/gitpulse/internal/git/models";

export interface GraphEdge {
  fromLane: number;
  toLane: number;
  color: string;
  direction: "in" | "out" | "pass";
  /** Commit hash this edge is heading toward (used for parent/child path highlighting). */
  targetHash: string;
  /** Whether this edge belongs to the HEAD first-parent trunk line. */
  isHeadLine: boolean;
}

export interface GraphRowLayout {
  lane: number;
  color: string;
  edges: GraphEdge[];
  maxLanes: number;
  isHead: boolean;
  isHeadLine: boolean;
  isMerge: boolean;
  isRoot: boolean;
}

export interface ComputeGraphOptions {
  isFiltered?: boolean;
}

export interface GroupedRefBadge {
  kind: "local" | "remote" | "tag" | "head";
  /** Primary display name (branch name, remote/branch, tag name, or "HEAD" when detached). */
  name: string;
  /** Full ref name suitable for filtering (e.g. refs/heads/main, refs/remotes/origin/main, refs/tags/v1). */
  filterRef?: string;
  /** True when HEAD points to this badge. */
  isHead?: boolean;
  /** Remote names synced at the exact same commit (e.g. ["origin"]). */
  syncedRemotes?: string[];
  /** Tooltip summary listing all underlying refs. */
  tooltip: string;
}

export const HEAD_LINE_COLOR = "#0284c7"; // sky blue — reserved for HEAD trunk

const BRANCH_COLORS = [
  "#7c3aed", // violet
  "#16a34a", // green
  "#ea580c", // orange
  "#0891b2", // cyan
  "#db2777", // pink
  "#4f46e5", // indigo
  "#d97706", // amber
  "#0d9488", // teal
  "#e11d48", // rose
  "#65a30d", // lime
];

function stableHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Groups refs on a single commit so that:
 * - HEAD + its local branch merge into one highlighted badge
 * - local branch `foo` + remote branch `origin/foo` merge into one compact synced badge
 */
export function groupCommitRefs(
  refs: RefBadge[] | null | undefined
): GroupedRefBadge[] {
  if (!refs || refs.length === 0) return [];

  const hasHead = refs.some((r) => r.type === "head");
  const locals = refs.filter((r) => r.type === "local");
  const remotes = refs.filter((r) => r.type === "remote");
  const tags = refs.filter((r) => r.type === "tag");

  // Map remote short branch suffix (e.g. "main" from "origin/main") -> remote entries
  const consumedRemotes = new Set<string>();
  const result: GroupedRefBadge[] = [];

  // In git decorate output (`HEAD -> main, ...`), the first local branch right after HEAD is the checked-out branch.
  const headBranchName = hasHead && locals.length > 0 ? locals[0].name : null;

  if (hasHead && !headBranchName) {
    result.push({
      kind: "head",
      name: "HEAD",
      isHead: true,
      tooltip: "HEAD (detached)",
    });
  }

  for (const loc of locals) {
    const isHeadBranch = loc.name === headBranchName;
    const matchedRemotes: string[] = [];
    for (const rem of remotes) {
      const slash = rem.name.indexOf("/");
      if (slash > 0 && rem.name.slice(slash + 1) === loc.name) {
        matchedRemotes.push(rem.name.slice(0, slash));
        consumedRemotes.add(rem.name);
      }
    }
    const tooltipParts = [
      isHeadBranch ? `HEAD -> ${loc.name}` : `Local: ${loc.name}`,
      ...matchedRemotes.map((r) => `Remote: ${r}/${loc.name} (synced)`),
    ];
    result.push({
      kind: "local",
      name: loc.name,
      filterRef: `refs/heads/${loc.name}`,
      isHead: isHeadBranch,
      syncedRemotes: matchedRemotes.length > 0 ? matchedRemotes : undefined,
      tooltip: tooltipParts.join("\n"),
    });
  }

  for (const rem of remotes) {
    if (consumedRemotes.has(rem.name)) continue;
    result.push({
      kind: "remote",
      name: rem.name,
      filterRef: `refs/remotes/${rem.name}`,
      tooltip: `Remote: ${rem.name}`,
    });
  }

  for (const tag of tags) {
    result.push({
      kind: "tag",
      name: tag.name,
      filterRef: `refs/tags/${tag.name}`,
      tooltip: `Tag: ${tag.name}`,
    });
  }

  return result;
}

export function computeCommitGraph(
  commits: CommitItem[],
  options?: ComputeGraphOptions
): GraphRowLayout[] {
  const presentHashes = options?.isFiltered
    ? new Set(commits.map((c) => c.hash))
    : null;

  // Build hash -> commit lookup and identify HEAD's first-parent trunk
  const byHash = new Map<string, CommitItem>();
  let headHash: string | null = null;
  let headIndex = -1;
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i];
    byHash.set(c.hash, c);
    if (!headHash && (c.refs ?? []).some((r) => r.type === "head")) {
      headHash = c.hash;
      headIndex = i;
    }
  }
  const reserveLane0ForHead = headHash !== null && headIndex >= 0 && headIndex < 40;
  let headReached = false;

  const headFirstParentSet = new Set<string>();
  {
    let cur = headHash;
    while (cur && !headFirstParentSet.has(cur)) {
      headFirstParentSet.add(cur);
      const item = byHash.get(cur);
      const p0 = item?.parents?.[0];
      if (!p0 || (presentHashes && !presentHashes.has(p0))) break;
      cur = p0;
    }
  }

  const lanes: (string | null)[] = [];
  const laneColors: string[] = [];
  const laneIsHead: boolean[] = [];

  const allocColor = (laneIdx: number, seed: string, isHeadBranch: boolean) => {
    if (isHeadBranch) {
      return HEAD_LINE_COLOR;
    }
    const leftColor = laneIdx > 0 ? laneColors[laneIdx - 1] : "";
    const rightColor =
      laneIdx + 1 < laneColors.length ? laneColors[laneIdx + 1] : "";
    const startIdx = stableHash(seed) % BRANCH_COLORS.length;
    for (let attempt = 0; attempt < BRANCH_COLORS.length; attempt++) {
      const candidate =
        BRANCH_COLORS[(startIdx + attempt) % BRANCH_COLORS.length];
      if (candidate !== leftColor && candidate !== rightColor) {
        return candidate;
      }
    }
    return BRANCH_COLORS[startIdx];
  };

  const findFreeLane = (minLane = 0) => {
    while (lanes.length < minLane) {
      lanes.push(null);
      laneColors.push("");
      laneIsHead.push(false);
    }
    for (let i = minLane; i < lanes.length; i++) {
      if (lanes[i] === null) return i;
    }
    const idx = lanes.length;
    lanes.push(null);
    laneColors.push("");
    laneIsHead.push(false);
    return idx;
  };

  const colorSeedForCommit = (commit: CommitItem): string => {
    const primaryRef = (commit.refs ?? []).find(
      (r) => r.type === "local" || r.type === "remote"
    );
    return primaryRef ? primaryRef.name : commit.hash;
  };

  const results: GraphRowLayout[] = [];

  for (const commit of commits) {
    const hash = commit.hash;
    const rawParents = commit.parents ?? [];
    const parents = presentHashes
      ? rawParents.filter((p) => presentHashes.has(p))
      : rawParents;

    const isHead = hash === headHash;
    if (isHead) headReached = true;
    const isHeadLine = headFirstParentSet.has(hash);
    const isMerge = rawParents.length >= 2;
    const isRoot = rawParents.length === 0;

    // Find all lanes currently waiting for this commit
    const matchingLanes: number[] = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] === hash) {
        matchingLanes.push(i);
      }
    }

    let nodeLane: number;
    let nodeColor: string;
    const edges: GraphEdge[] = [];

    if (matchingLanes.length > 0) {
      // If one of the matching lanes is already the HEAD trunk lane, prefer it so HEAD stays straight
      const headMatchingLane = matchingLanes.find((ml) => laneIsHead[ml]);
      nodeLane = headMatchingLane ?? matchingLanes[0];
      nodeColor = isHeadLine
        ? HEAD_LINE_COLOR
        : laneColors[nodeLane] ||
          allocColor(nodeLane, colorSeedForCommit(commit), false);
      laneColors[nodeLane] = nodeColor;
      laneIsHead[nodeLane] = isHeadLine;

      // Incoming lines from top into nodeLane
      for (const ml of matchingLanes) {
        edges.push({
          fromLane: ml,
          toLane: nodeLane,
          color: laneColors[ml] || nodeColor,
          direction: "in",
          targetHash: hash,
          isHeadLine: Boolean(laneIsHead[ml]) && isHeadLine,
        });
        if (ml !== nodeLane) {
          lanes[ml] = null;
          laneIsHead[ml] = false;
        }
      }
    } else {
      // Reserve lane 0 for HEAD trunk when HEAD is near the top and not yet reached
      const preferMin =
        reserveLane0ForHead && !headReached && !isHeadLine ? 1 : 0;
      nodeLane = isHeadLine ? findFreeLane(0) : findFreeLane(preferMin);
      nodeColor = allocColor(nodeLane, colorSeedForCommit(commit), isHeadLine);
      laneColors[nodeLane] = nodeColor;
      laneIsHead[nodeLane] = isHeadLine;
    }

    // Pass-through lanes for all OTHER active lanes
    for (let i = 0; i < lanes.length; i++) {
      const target = lanes[i];
      if (i !== nodeLane && target !== null) {
        edges.push({
          fromLane: i,
          toLane: i,
          color: laneColors[i] || BRANCH_COLORS[0],
          direction: "pass",
          targetHash: target,
          isHeadLine: Boolean(laneIsHead[i]),
        });
      }
    }

    // Assign parents outgoing from nodeLane
    if (parents.length === 0) {
      lanes[nodeLane] = null;
      laneIsHead[nodeLane] = false;
    } else {
      // First parent continues on nodeLane unless already tracked elsewhere
      const p0 = parents[0];
      const p0IsHeadLine = isHeadLine && headFirstParentSet.has(p0);
      const existingP0 = lanes.indexOf(p0);
      if (existingP0 >= 0 && existingP0 !== nodeLane) {
        if (p0IsHeadLine) {
          laneIsHead[existingP0] = true;
          laneColors[existingP0] = HEAD_LINE_COLOR;
        }
        edges.push({
          fromLane: nodeLane,
          toLane: existingP0,
          color: p0IsHeadLine ? HEAD_LINE_COLOR : nodeColor,
          direction: "out",
          targetHash: p0,
          isHeadLine: p0IsHeadLine,
        });
        lanes[nodeLane] = null;
        laneIsHead[nodeLane] = false;
      } else {
        lanes[nodeLane] = p0;
        laneColors[nodeLane] = p0IsHeadLine ? HEAD_LINE_COLOR : nodeColor;
        laneIsHead[nodeLane] = p0IsHeadLine;
        edges.push({
          fromLane: nodeLane,
          toLane: nodeLane,
          color: laneColors[nodeLane],
          direction: "out",
          targetHash: p0,
          isHeadLine: p0IsHeadLine,
        });
      }

      // Secondary parents (merges) — prefer lane >= 1 so lane 0 stays stable for primary trunk
      for (let pi = 1; pi < parents.length; pi++) {
        const p = parents[pi];
        const existing = lanes.indexOf(p);
        if (existing >= 0) {
          edges.push({
            fromLane: nodeLane,
            toLane: existing,
            color: laneColors[existing] || allocColor(existing, p, false),
            direction: "out",
            targetHash: p,
            isHeadLine: false,
          });
        } else {
          const targetLane = findFreeLane(1);
          const edgeColor = allocColor(targetLane, p, false);
          lanes[targetLane] = p;
          laneColors[targetLane] = edgeColor;
          laneIsHead[targetLane] = false;
          edges.push({
            fromLane: nodeLane,
            toLane: targetLane,
            color: edgeColor,
            direction: "out",
            targetHash: p,
            isHeadLine: false,
          });
        }
      }
    }

    // Trim trailing null lanes to keep graph width compact
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
      lanes.pop();
      laneColors.pop();
      laneIsHead.pop();
    }

    let maxLanes = nodeLane + 1;
    for (const e of edges) {
      if (e.fromLane + 1 > maxLanes) maxLanes = e.fromLane + 1;
      if (e.toLane + 1 > maxLanes) maxLanes = e.toLane + 1;
    }

    results.push({
      lane: nodeLane,
      color: nodeColor,
      edges,
      maxLanes,
      isHead,
      isHeadLine,
      isMerge,
      isRoot,
    });
  }

  return results;
}
