import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Search,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Cloud,
  Crosshair,
  Clock,
  Copy,
  Columns2,
  AlignJustify,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  Tag as TagIcon,
  ExternalLink,
  RotateCcw,
  History,
  Folder,
  FolderTree,
  FileCode2,
  FileArchive,
} from "lucide-react";
import type {
  BranchInfo,
  CommitDetail,
  CommitFileContent,
  CommitItem,
  CommitTreeEntry,
  FileDiff,
  RepoLocation,
  StashItem,
  TagInfo,
} from "../../bindings/gitpulse/internal/git/models";
import { GitService } from "../../bindings/gitpulse";
import { computeCommitGraph, groupCommitRefs } from "../utils/dag";
import { DiffViewer } from "./DiffViewer";
import { AITool } from "./ai/AITool";
import { StatusBadge, formatBytes } from "./StatusBadge";
import { SplitHandle } from "./SplitHandle";
import { DEFAULT_LAYOUT, clamp } from "../utils/layout";

interface HistoryViewProps {
  repo: RepoLocation;
  branches: BranchInfo[];
  tags?: TagInfo[];
  stashes?: StashItem[];
  selectedBranch: string;
  onSelectBranch: (branch: string) => void;
  focusCommitSignal?: { sha: string; refName?: string; nonce: number } | null;
  refreshKey: number;
  externalSearch?: string;
  defaultIgnoreWhitespace?: boolean;
  bottomRatio: number;
  detailLeftRatio: number;
  onChangeRatios: (
    patch: { historyBottomRatio?: number; historyDetailLeftRatio?: number },
    persist: boolean
  ) => void;
  onCreateBranchFromCommit: (sha: string) => void;
  onCreateTagFromCommit: (sha: string) => void;
  onCreateWorktreeFromCommit: (sha: string) => void;
  onCherryPickCommit?: (commit: CommitItem) => void;
  onRequestRevertCommit: (commit: CommitItem) => void;
  onRequestResetCommit: (commit: CommitItem) => void;
  onNotify: (type: "success" | "error" | "info", msg: string) => void;
}

interface TreeNode<T> {
  name: string;
  path: string;
  children: TreeNode<T>[];
  file?: T;
  fileCount: number;
}

function buildFileTree<T extends { path: string }>(items: T[]): TreeNode<T>[] {
  const root: TreeNode<T> = { name: "", path: "", children: [], fileCount: 0 };

  for (const item of items) {
    const parts = item.path.split("/").filter(Boolean);
    let cur = root;
    cur.fileCount++;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      const nodePath = parts.slice(0, i + 1).join("/");
      let next = cur.children.find(
        (c) => c.name === part && (isLast ? !!c.file : !c.file)
      );
      if (!next) {
        next = {
          name: part,
          path: nodePath,
          children: [],
          file: isLast ? item : undefined,
          fileCount: isLast ? 1 : 0,
        };
        cur.children.push(next);
      } else if (!isLast) {
        next.fileCount++;
      }
      cur = next;
    }
  }

  const sortNodes = (nodes: TreeNode<T>[]) => {
    nodes.sort((a, b) => {
      const aDir = !a.file;
      const bDir = !b.file;
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) {
      if (n.children.length > 0) sortNodes(n.children);
    }
  };
  sortNodes(root.children);
  return root.children;
}

const ROW_HEIGHT = 28;
const LANE_SPACING = 14;
const GRAPH_PAD_LEFT = 12;
const GRAPH_COL_MIN = 68;
const GRAPH_COL_AUTO_MAX = 220;
const GRAPH_COL_DRAG_MAX = 320;
const HISTORY_PAGE_SIZE = 500;
const AUTO_LOCATE_CHUNK = 2000;
const AUTO_LOCATE_MAX = 10000;

export const HistoryView: React.FC<HistoryViewProps> = ({
  repo,
  branches,
  tags = [],
  stashes = [],
  selectedBranch,
  onSelectBranch,
  focusCommitSignal,
  refreshKey,
  externalSearch,
  defaultIgnoreWhitespace = false,
  bottomRatio,
  detailLeftRatio,
  onChangeRatios,
  onCreateBranchFromCommit,
  onCreateTagFromCommit,
  onCreateWorktreeFromCommit,
  onCherryPickCommit,
  onRequestRevertCommit,
  onRequestResetCommit,
  onNotify,
}) => {
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [topoOrder, setTopoOrder] = useState(false);
  const [firstParent, setFirstParent] = useState(false);
  const [customGraphColWidth, setCustomGraphColWidth] = useState<number | null>(
    null
  );
  const graphDragRef = useRef<{ startX: number; startWidth: number } | null>(
    null
  );

  const [commits, setCommits] = useState<CommitItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [locatingCommit, setLocatingCommit] = useState(false);
  const [manualRefreshTick, setManualRefreshTick] = useState(0);
  const locateRunIdRef = useRef(0);

  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileDiff, setFileDiff] = useState<FileDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffMode, setDiffMode] = useState<"unified" | "split">("unified");
  const [ignoreWs, setIgnoreWs] = useState(defaultIgnoreWhitespace);

  useEffect(() => {
    setIgnoreWs(defaultIgnoreWhitespace);
  }, [defaultIgnoreWhitespace]);

  // Commit inspector tab ("commit" | "changes" | "all") & right-pane scope ("changed" | "all")
  const [inspectTab, setInspectTab] = useState<"commit" | "changes" | "all">(
    "changes"
  );
  const [fileScope, setFileScope] = useState<"changed" | "all">("changed");
  const [fileFilter, setFileFilter] = useState("");
  const [treeEntries, setTreeEntries] = useState<CommitTreeEntry[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [snapshotContent, setSnapshotContent] = useState<CommitFileContent | null>(
    null
  );
  const [snapshotLoading, setSnapshotLoading] = useState(false);

  // Virtual scroll state for commit list
  const listRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(400);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    commit: CommitItem;
  } | null>(null);

  const topPaneRef = useRef<HTMLDivElement>(null);
  const bottomPaneRef = useRef<HTMLDivElement>(null);
  const detailLeftRef = useRef<HTMLDivElement>(null);
  const detailRightRef = useRef<HTMLDivElement>(null);
  const prevQueryKeyRef = useRef("");
  const loadedQueryKeyRef = useRef("");
  const lastHandledFocusNonceRef = useRef<number | null>(null);
  const vDragRef = useRef<{ startPx: number; totalPx: number }>({
    startPx: 0,
    totalPx: 1,
  });
  const hDragRef = useRef<{ startPx: number; totalPx: number }>({
    startPx: 0,
    totalPx: 1,
  });

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [ctxMenu]);

  useEffect(() => {
    if (externalSearch !== undefined && externalSearch !== searchInput) {
      setSearchInput(externalSearch);
    }
  }, [externalSearch]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchInput), 220);
    return () => clearTimeout(t);
  }, [searchInput]);

  const effectiveFirstParent =
    firstParent && selectedBranch !== "" && selectedBranch !== "__ALL__";

  // Load commits (paginated) when repo, branch, search, order, firstParent, or refreshKey changes;
  // preserve selected commit across background refreshes.
  useEffect(() => {
    let cancelled = false;
    const queryKey = `${repo.path}\0${selectedBranch}\0${debouncedSearch}\0${topoOrder ? "topo" : "date"}\0${effectiveFirstParent ? "fp" : "all"}`;
    const isQueryChanged = prevQueryKeyRef.current !== queryKey;
    prevQueryKeyRef.current = queryKey;

    setLoading(true);
    GitService.GetCommitHistoryWithOptions(
      repo.path,
      selectedBranch,
      debouncedSearch,
      0,
      HISTORY_PAGE_SIZE,
      topoOrder,
      effectiveFirstParent
    )
      .then((page) => {
        if (cancelled) return;
        const list = page.commits ?? [];
        loadedQueryKeyRef.current = queryKey;
        setCommits(list);
        setHasMore(Boolean(page.hasMore));
        if (isQueryChanged && listRef.current) {
          listRef.current.scrollTop = 0;
          setScrollTop(0);
        }
        if (list.length > 0) {
          setSelectedHash((prev) =>
            !isQueryChanged && prev && list.some((c) => c.hash === prev)
              ? prev
              : list[0].hash
          );
        } else {
          setSelectedHash(null);
          setDetail(null);
        }
      })
      .catch((err) => {
        if (!cancelled) onNotify("error", `Failed to load history: ${err}`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    repo.path,
    selectedBranch,
    debouncedSearch,
    topoOrder,
    effectiveFirstParent,
    refreshKey,
    manualRefreshTick,
  ]);

  const loadMoreCommits = async (limit = HISTORY_PAGE_SIZE) => {
    if (loading || loadingMore || !hasMore) return;
    const expectedQueryKey = `${repo.path}\0${selectedBranch}\0${debouncedSearch}\0${topoOrder ? "topo" : "date"}\0${effectiveFirstParent ? "fp" : "all"}`;
    setLoadingMore(true);
    try {
      const page = await GitService.GetCommitHistoryWithOptions(
        repo.path,
        selectedBranch,
        debouncedSearch,
        commits.length,
        limit,
        topoOrder,
        effectiveFirstParent
      );
      if (loadedQueryKeyRef.current !== expectedQueryKey) return;
      const next = page.commits ?? [];
      setHasMore(Boolean(page.hasMore));
      if (next.length > 0) {
        setCommits((prev) => {
          const seen = new Set(prev.map((c) => c.hash));
          const merged = [...prev];
          for (const item of next) {
            if (!seen.has(item.hash)) {
              seen.add(item.hash);
              merged.push(item);
            }
          }
          return merged;
        });
      }
    } catch (err) {
      onNotify("error", `Failed to load more commits: ${err}`);
    } finally {
      setLoadingMore(false);
    }
  };

  const scrollRowIntoView = (idx: number, hash: string) => {
    setSelectedHash(hash);
    const applyScroll = () => {
      if (!listRef.current) return;
      const targetTop = Math.max(0, idx * ROW_HEIGHT - viewportHeight / 3);
      listRef.current.scrollTo({ top: targetTop, behavior: "smooth" });
    };
    requestAnimationFrame(applyScroll);
  };

  const scrollToCommit = async (
    sha: string,
    opts?: { refName?: string; notFoundMsg?: string }
  ) => {
    const matchesSha = (c: CommitItem) =>
      c.hash === sha || c.hash.startsWith(sha) || c.shortHash === sha;

    const existingIdx = commits.findIndex(matchesSha);
    if (existingIdx >= 0) {
      scrollRowIntoView(existingIdx, commits[existingIdx].hash);
      return true;
    }

    // If more commits exist on the backend, auto-load pages until the target commit is found (capped for huge repos)
    if (hasMore) {
      const runId = ++locateRunIdRef.current;
      const expectedQueryKey = `${repo.path}\0${selectedBranch}\0${debouncedSearch}\0${topoOrder ? "topo" : "date"}\0${effectiveFirstParent ? "fp" : "all"}`;
      setLocatingCommit(true);
      setLoadingMore(true);
      try {
        const merged = [...commits];
        const seen = new Set(merged.map((c) => c.hash));
        let more: boolean = hasMore;
        let foundIdx = -1;

        while (more && merged.length < AUTO_LOCATE_MAX) {
          if (
            locateRunIdRef.current !== runId ||
            loadedQueryKeyRef.current !== expectedQueryKey
          ) {
            return false;
          }
          const remainingBudget = AUTO_LOCATE_MAX - merged.length;
          const batchSize = Math.min(AUTO_LOCATE_CHUNK, remainingBudget);
          const page = await GitService.GetCommitHistoryWithOptions(
            repo.path,
            selectedBranch,
            debouncedSearch,
            merged.length,
            batchSize,
            topoOrder,
            effectiveFirstParent
          );
          if (
            locateRunIdRef.current !== runId ||
            loadedQueryKeyRef.current !== expectedQueryKey
          ) {
            return false;
          }
          const next = page.commits ?? [];
          more = Boolean(page.hasMore);
          if (next.length === 0) {
            more = false;
            break;
          }
          for (const item of next) {
            if (!seen.has(item.hash)) {
              seen.add(item.hash);
              merged.push(item);
              if (foundIdx < 0 && matchesSha(item)) {
                foundIdx = merged.length - 1;
              }
            }
          }
          if (foundIdx >= 0) {
            break;
          }
        }

        setCommits(merged);
        setHasMore(more);

        if (foundIdx >= 0) {
          scrollRowIntoView(foundIdx, merged[foundIdx].hash);
          return true;
        }
      } catch (err) {
        onNotify("error", `Failed to locate commit: ${err}`);
        return false;
      } finally {
        if (locateRunIdRef.current === runId) {
          setLocatingCommit(false);
          setLoadingMore(false);
        }
      }
    }

    // Fallback: if user clicked a branch in All Branches mode and it's beyond AUTO_LOCATE_MAX, switch to that branch directly
    if (opts?.refName && selectedBranch === "__ALL__") {
      const shortRef = opts.refName
        .replace(/^refs\/heads\//, "")
        .replace(/^refs\/remotes\//, "")
        .replace(/^refs\/tags\//, "");
      onSelectBranch(opts.refName);
      onNotify(
        "info",
        `已自动切换到 ${shortRef} 分支视图（该提交超出前 ${AUTO_LOCATE_MAX} 条全局历史）`
      );
      return true;
    }

    if (opts?.notFoundMsg) {
      onNotify("info", opts.notFoundMsg);
    }
    return false;
  };

  // Focus and scroll to a specific commit once per signal (e.g. clicking a branch in All Commits mode)
  useEffect(() => {
    const queryKey = `${repo.path}\0${selectedBranch}\0${debouncedSearch}\0${topoOrder ? "topo" : "date"}\0${effectiveFirstParent ? "fp" : "all"}`;
    if (
      !focusCommitSignal?.sha ||
      loading ||
      loadedQueryKeyRef.current !== queryKey ||
      commits.length === 0
    ) {
      return;
    }
    if (focusCommitSignal.nonce === lastHandledFocusNonceRef.current) {
      return;
    }
    lastHandledFocusNonceRef.current = focusCommitSignal.nonce;
    const focusSha = focusCommitSignal.sha;
    void scrollToCommit(focusSha, {
      refName: focusCommitSignal.refName,
      notFoundMsg: `未在当前历史中找到提交 ${focusSha.slice(0, 7)}`,
    });
  }, [
    focusCommitSignal,
    commits,
    loading,
    repo.path,
    selectedBranch,
    debouncedSearch,
    topoOrder,
    effectiveFirstParent,
    viewportHeight,
  ]);

  // Load commit detail + full file tree when selectedHash changes
  useEffect(() => {
    if (!selectedHash) {
      setDetail(null);
      setTreeEntries([]);
      setSelectedFile(null);
      setFileDiff(null);
      setSnapshotContent(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setTreeLoading(true);
    setExpandedDirs({});

    Promise.all([
      GitService.GetCommitDetail(repo.path, selectedHash),
      GitService.GetCommitTree(repo.path, selectedHash).catch(
        () => [] as CommitTreeEntry[]
      ),
    ])
      .then(([d, tree]) => {
        if (cancelled) return;
        setDetail(d);
        const tList = tree ?? [];
        setTreeEntries(tList);
        const changed = d.files ?? [];
        if (fileScope === "changed") {
          setSelectedFile(changed.length > 0 ? changed[0].path : null);
        } else {
          setSelectedFile(tList.length > 0 ? tList[0].path : null);
        }
      })
      .catch((err) => {
        if (!cancelled) onNotify("error", `Failed to load commit: ${err}`);
      })
      .finally(() => {
        if (!cancelled) {
          setDetailLoading(false);
          setTreeLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [repo.path, selectedHash]);

  // Load commit file diff OR snapshot content
  useEffect(() => {
    if (!selectedHash || !selectedFile) {
      setFileDiff(null);
      setSnapshotContent(null);
      return;
    }
    let cancelled = false;
    if (fileScope === "changed") {
      setDiffLoading(true);
      GitService.GetCommitFileDiff(repo.path, selectedHash, selectedFile, ignoreWs)
        .then((fd) => {
          if (!cancelled) setFileDiff(fd);
        })
        .catch((err) => {
          if (!cancelled)
            setFileDiff({
              path: selectedFile,
              oldPath: "",
              modeChange: "",
              isBinary: false,
              oldSize: 0,
              newSize: 0,
              additions: 0,
              deletions: 0,
              hunks: [],
              truncated: false,
              rawError: String(err),
            });
        })
        .finally(() => {
          if (!cancelled) setDiffLoading(false);
        });
    } else {
      setSnapshotLoading(true);
      GitService.GetCommitFileContent(repo.path, selectedHash, selectedFile)
        .then((fc) => {
          if (!cancelled) setSnapshotContent(fc);
        })
        .catch((err) => {
          if (!cancelled)
            setSnapshotContent({
              path: selectedFile,
              size: 0,
              isBinary: false,
              truncated: false,
              content: "",
              rawError: String(err),
            });
        })
        .finally(() => {
          if (!cancelled) setSnapshotLoading(false);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [repo.path, selectedHash, selectedFile, ignoreWs, fileScope]);

  // Measure viewport for virtual window
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewportHeight(el.clientHeight));
    ro.observe(el);
    setViewportHeight(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  const isSearchFiltered = debouncedSearch.trim().length > 0;
  const graphRows = useMemo(
    () => computeCommitGraph(commits, { isFiltered: isSearchFiltered }),
    [commits, isSearchFiltered]
  );

  const headCommitHash = useMemo(() => {
    const found = commits.find((c) =>
      (c.refs ?? []).some((r) => r.type === "head")
    );
    return found?.hash ?? null;
  }, [commits]);

  const childrenByHash = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const c of commits) {
      for (const p of c.parents ?? []) {
        const arr = map.get(p);
        if (arr) {
          arr.push(c.hash);
        } else {
          map.set(p, [c.hash]);
        }
      }
    }
    return map;
  }, [commits]);

  const selectedRelation = useMemo(() => {
    const parentMap = new Map<string, number>();
    const childSet = new Set<string>();
    if (!selectedHash) {
      return { parentMap, childSet, isSelectedMerge: false };
    }
    const sel = commits.find((c) => c.hash === selectedHash);
    const parents = sel?.parents ?? [];
    parents.forEach((p, i) => parentMap.set(p, i));
    for (const ch of childrenByHash.get(selectedHash) ?? []) {
      childSet.add(ch);
    }
    return {
      parentMap,
      childSet,
      isSelectedMerge: parents.length >= 2,
    };
  }, [commits, selectedHash, childrenByHash]);

  const overscan = 12;
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - overscan);
  const endIdx = Math.min(
    commits.length,
    Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + overscan
  );

  // Compute smart auto Graph column width from the visible window (+/- 40 rows)
  // so an ancient deep-history merge doesn't leave huge blank space at the top.
  const autoGraphColWidth = useMemo(() => {
    const winStart = Math.max(0, startIdx - 40);
    const winEnd = Math.min(graphRows.length, Math.max(endIdx + 40, 100));
    let m = 2;
    for (let i = winStart; i < winEnd; i++) {
      if (graphRows[i].maxLanes > m) m = graphRows[i].maxLanes;
    }
    const raw = GRAPH_PAD_LEFT + m * LANE_SPACING + 12;
    return clamp(raw, GRAPH_COL_MIN, GRAPH_COL_AUTO_MAX);
  }, [graphRows, startIdx, endIdx]);

  const graphColWidth = customGraphColWidth ?? autoGraphColWidth;

  const startGraphResize = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    graphDragRef.current = { startX: e.clientX, startWidth: graphColWidth };
    const onMove = (ev: MouseEvent) => {
      if (!graphDragRef.current) return;
      const dx = ev.clientX - graphDragRef.current.startX;
      setCustomGraphColWidth(
        clamp(
          graphDragRef.current.startWidth + dx,
          GRAPH_COL_MIN,
          GRAPH_COL_DRAG_MAX
        )
      );
    };
    const onUp = () => {
      graphDragRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleListScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    setScrollTop(el.scrollTop);
    if (
      hasMore &&
      !loading &&
      !loadingMore &&
      el.scrollTop + el.clientHeight >= el.scrollHeight - ROW_HEIGHT * 16
    ) {
      void loadMoreCommits();
    }
  };

  const filteredChangedFiles = useMemo(() => {
    const list = detail?.files ?? [];
    if (!fileFilter.trim()) return list;
    const q = fileFilter.trim().toLowerCase();
    return list.filter((f) => f.path.toLowerCase().includes(q));
  }, [detail?.files, fileFilter]);

  const filteredTreeEntries = useMemo(() => {
    if (!fileFilter.trim()) return treeEntries;
    const q = fileFilter.trim().toLowerCase();
    return treeEntries.filter((f) => f.path.toLowerCase().includes(q));
  }, [treeEntries, fileFilter]);

  const allTree = useMemo(
    () => buildFileTree<CommitTreeEntry>(filteredTreeEntries),
    [filteredTreeEntries]
  );

  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  };

  const renderTreeNodes = (
    nodes: TreeNode<CommitTreeEntry>[],
    depth: number
  ): React.ReactNode => {
    return nodes.map((node) => {
      if (!node.file) {
        // Default collapsed unless explicitly expanded or filtering
        const isExpanded =
          Boolean(expandedDirs[node.path]) || Boolean(fileFilter.trim());
        return (
          <div key={`dir:${node.path}`}>
            <div
              onClick={() => toggleDir(node.path)}
              style={{ paddingLeft: 6 + depth * 12 }}
              className="flex items-center justify-between pr-2 py-1 rounded hover:bg-[#f8fafc] text-[#334155] cursor-pointer select-none"
            >
              <div className="flex items-center gap-1 min-w-0">
                {isExpanded ? (
                  <ChevronDown className="w-3.5 h-3.5 text-[#94a3b8] shrink-0" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-[#94a3b8] shrink-0" />
                )}
                <Folder className="w-3.5 h-3.5 text-[#0284c7] shrink-0" />
                <span className="font-mono text-[12px] truncate">{node.name}</span>
              </div>
              <span className="font-mono text-[11px] text-[#94a3b8] shrink-0">
                {node.fileCount}
              </span>
            </div>
            {isExpanded && renderTreeNodes(node.children, depth + 1)}
          </div>
        );
      }

      const item = node.file;
      const active = item.path === selectedFile;
      return (
        <div
          key={`file:${item.path}`}
          onClick={() => setSelectedFile(item.path)}
          style={{ paddingLeft: 20 + depth * 12 }}
          title={item.path}
          className={`flex items-center justify-between pr-2 py-1 rounded cursor-pointer transition-colors ${
            active
              ? "bg-[#bae6fd]/75 text-[#0b1c30] font-medium shadow-[inset_2px_0_0_#0284c7]"
              : "hover:bg-[#f1f5f9] text-[#334155]"
          }`}
        >
          <div className="flex items-center gap-1.5 min-w-0 pr-2">
            <FileCode2 className="w-3.5 h-3.5 text-[#64748b] shrink-0" />
            <span className="font-mono text-[12px] truncate">{node.name}</span>
          </div>
          <span className="font-mono text-[11px] text-[#94a3b8] shrink-0">
            {formatBytes(item.size)}
          </span>
        </div>
      );
    });
  };

  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 p-2 bg-[#f8fafc]">
      {/* TOP HALF: Filter Toolbar + Commit DAG List */}
      <div
        ref={topPaneRef}
        className="flex-1 flex flex-col min-h-[160px] bg-white border border-[#e2e8f0] rounded-lg overflow-hidden"
      >
        {/* Filter bar */}
        <div className="h-9 px-3 bg-[#f8fafc] border-b border-[#e2e8f0] flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 flex-1 min-w-0">
            <div className="relative flex items-center">
              <GitBranch className="w-3.5 h-3.5 text-[#0284c7] absolute left-2 pointer-events-none" />
              <select
                value={selectedBranch}
                onChange={(e) => onSelectBranch(e.target.value)}
                className="h-7 pl-7 pr-6 rounded bg-white border border-[#e2e8f0] text-[12px] font-medium text-[#0b1c30] outline-none focus:border-[#0284c7] appearance-none cursor-pointer max-w-[240px]"
              >
                <option value="__ALL__">All Branches ({branches.length})</option>
                {branches.map((b) => (
                  <option key={b.fullName} value={b.fullName}>
                    {b.isCurrent ? `● ${b.name}` : b.name}
                  </option>
                ))}
                {tags.length > 0 && (
                  <optgroup label={`Tags (${tags.length})`}>
                    {tags.map((t) => (
                      <option key={`tag:${t.name}`} value={`refs/tags/${t.name}`}>
                        Tag: {t.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                {stashes.length > 0 && (
                  <optgroup label={`Stashes (${stashes.length})`}>
                    {stashes.map((s) => (
                      <option key={`stash:${s.ref}`} value={s.ref}>
                        Stash: {s.ref} — {s.message}
                      </option>
                    ))}
                  </optgroup>
                )}
                {selectedBranch !== "__ALL__" &&
                  !branches.some((b) => b.fullName === selectedBranch) &&
                  !tags.some((t) => `refs/tags/${t.name}` === selectedBranch) &&
                  !stashes.some((s) => s.ref === selectedBranch) && (
                    <option value={selectedBranch}>{selectedBranch}</option>
                  )}
              </select>
              <ChevronDown className="w-3 h-3 text-[#64748b] absolute right-1.5 pointer-events-none" />
            </div>

            <div className="flex items-center flex-1 max-w-md h-7 bg-white border border-[#e2e8f0] focus-within:border-[#0284c7] rounded px-2">
              <Search className="w-3.5 h-3.5 text-[#94a3b8] mr-1.5 shrink-0" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search commit message, author, or hash..."
                className="w-full bg-transparent text-[12px] text-[#0b1c30] placeholder:text-[#94a3b8] outline-none"
              />
              {searchInput && (
                <button
                  onClick={() => setSearchInput("")}
                  className="text-[11px] text-[#64748b] hover:text-[#0b1c30] cursor-pointer ml-1"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {/* Jump to HEAD */}
            <button
              type="button"
              disabled={!headCommitHash}
              title={
                headCommitHash
                  ? "Jump to HEAD commit"
                  : "HEAD is not in the currently loaded commits"
              }
              onClick={() => {
                if (headCommitHash) {
                  scrollToCommit(headCommitHash);
                }
              }}
              className="h-7 px-2 rounded bg-white border border-[#e2e8f0] hover:border-[#0284c7] hover:text-[#0284c7] disabled:opacity-40 disabled:cursor-not-allowed text-[11px] font-medium text-[#334155] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <Crosshair className="w-3.5 h-3.5 text-[#0284c7]" />
              <span>HEAD</span>
            </button>

            {/* Date vs Topo order toggle */}
            <div
              className="h-7 flex items-center bg-white border border-[#e2e8f0] rounded p-0.5"
              title="Commit ordering: Date (--date-order) or Topo (--topo-order, groups branches together)"
            >
              <button
                type="button"
                onClick={() => setTopoOrder(false)}
                className={`h-full px-1.5 rounded text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors ${
                  !topoOrder
                    ? "bg-[#e0f2fe] text-[#0369a1] font-semibold"
                    : "text-[#64748b] hover:text-[#0b1c30]"
                }`}
              >
                <Clock className="w-3 h-3" />
                <span>Date</span>
              </button>
              <button
                type="button"
                onClick={() => setTopoOrder(true)}
                className={`h-full px-1.5 rounded text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors ${
                  topoOrder
                    ? "bg-[#e0f2fe] text-[#0369a1] font-semibold"
                    : "text-[#64748b] hover:text-[#0b1c30]"
                }`}
              >
                <GitMerge className="w-3 h-3" />
                <span>Topo</span>
              </button>
            </div>

            {/* First-parent toggle (single branch only) */}
            {selectedBranch !== "" && selectedBranch !== "__ALL__" && (
              <button
                type="button"
                title="First-parent only (--first-parent): hide merged side-branch commits to view clean mainline history"
                onClick={() => setFirstParent((v) => !v)}
                className={`h-7 px-2 rounded border text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer transition-colors ${
                  firstParent
                    ? "bg-[#e0f2fe] border-[#7dd3fc] text-[#0369a1] font-semibold"
                    : "bg-white border-[#e2e8f0] text-[#475569] hover:border-[#cbd5e1] hover:text-[#0b1c30]"
                }`}
              >
                <span>1st Parent</span>
              </button>
            )}

            <span className="font-mono text-[12px] text-[#64748b] ml-1">
              {locatingCommit
                ? "Locating..."
                : `${commits.length}${hasMore ? "+" : ""} commits`}
            </span>
            <button
              title="Refresh history"
              onClick={() => setManualRefreshTick((t) => t + 1)}
              className="p-1 rounded hover:bg-[#e2e8f0] text-[#64748b] cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {/* Table Header */}
        <div className="h-7 px-3 bg-[#f1f5f9] border-b border-[#e2e8f0] flex items-center text-[11px] font-semibold uppercase tracking-wider text-[#64748b] shrink-0 select-none">
          <div
            style={{ width: graphColWidth }}
            className="shrink-0 h-full flex items-center justify-between relative pr-2"
          >
            <span>Graph</span>
            <div
              onMouseDown={startGraphResize}
              onDoubleClick={() => setCustomGraphColWidth(null)}
              title="Drag to resize Graph column · Double-click to auto-fit"
              className="absolute right-0 top-0 bottom-0 w-2 cursor-col-resize flex items-center justify-center group"
            >
              <span className="w-[2px] h-3.5 rounded-full bg-[#cbd5e1] group-hover:bg-[#0284c7] transition-colors" />
            </div>
          </div>
          <div className="flex-1 min-w-0 pl-2">Description & Refs</div>
          <div className="w-40 shrink-0">Author</div>
          <div
            style={{ width: "calc(228px + var(--ui-font-delta, 0px) * 12)" }}
            className="shrink-0"
          >
            Date
          </div>
          <div className="w-20 shrink-0 text-right">Commit</div>
        </div>

        {/* Virtualized Commit Rows */}
        <div
          ref={listRef}
          onScroll={handleListScroll}
          className="flex-1 overflow-y-auto relative"
        >
          {loading && commits.length === 0 ? (
            <div className="h-full flex items-center justify-center text-xs text-[#64748b]">
              Loading commit graph...
            </div>
          ) : commits.length === 0 ? (
            <div className="h-full flex items-center justify-center text-xs text-[#94a3b8]">
              No commits found
            </div>
          ) : (
            <div
              style={{
                height: commits.length * ROW_HEIGHT + (hasMore ? 36 : 0),
                position: "relative",
              }}
            >
              {commits.slice(startIdx, endIdx).map((commit, offset) => {
                const idx = startIdx + offset;
                const layout = graphRows[idx];
                const isSelected = commit.hash === selectedHash;
                const parentIdx = selectedRelation.parentMap.get(commit.hash);
                const isDirectParent = parentIdx !== undefined;
                const isDirectChild = selectedRelation.childSet.has(commit.hash);
                const laneX = (l: number) => GRAPH_PAD_LEFT + l * LANE_SPACING;
                const midY = ROW_HEIGHT / 2;
                const groupedRefs = groupCommitRefs(commit.refs);

                const isEdgeRelated = (edge: {
                  direction: "in" | "out" | "pass";
                  targetHash: string;
                }) => {
                  if (!selectedHash) return true;
                  if (isSelected && (edge.direction === "in" || edge.direction === "out")) {
                    return true;
                  }
                  if (edge.targetHash === selectedHash) return true;
                  return false;
                };

                const edgeStrokeWidth = (edge: {
                  isHeadLine: boolean;
                  direction: "in" | "out" | "pass";
                  targetHash: string;
                }) => {
                  if (selectedHash && isEdgeRelated(edge)) {
                    return edge.isHeadLine ? 2.4 : 2.2;
                  }
                  return edge.isHeadLine ? 2.1 : 1.7;
                };

                const edgeOpacity = (edge: {
                  isHeadLine: boolean;
                  direction: "in" | "out" | "pass";
                  targetHash: string;
                }) => {
                  if (!selectedHash) return 1;
                  if (isEdgeRelated(edge)) return 1;
                  return edge.isHeadLine ? 0.72 : 0.45;
                };

                const buildEdgePath = (edge: {
                  fromLane: number;
                  toLane: number;
                  direction: "in" | "out" | "pass";
                }) => {
                  const x1 = laneX(edge.fromLane);
                  const x2 = laneX(edge.toLane);
                  if (edge.direction === "pass") {
                    return `M ${x1} 0 L ${x1} ${ROW_HEIGHT}`;
                  }
                  if (edge.direction === "in") {
                    if (x1 === x2) return `M ${x1} 0 L ${x2} ${midY}`;
                    return `M ${x1} 0 C ${x1} ${midY * 0.55}, ${x2} ${midY * 0.45}, ${x2} ${midY}`;
                  }
                  if (x1 === x2) return `M ${x1} ${midY} L ${x2} ${ROW_HEIGHT}`;
                  return `M ${x1} ${midY} C ${x1} ${midY + (ROW_HEIGHT - midY) * 0.55}, ${x2} ${midY + (ROW_HEIGHT - midY) * 0.45}, ${x2} ${ROW_HEIGHT}`;
                };

                const passEdges = layout?.edges.filter((e) => e.direction === "pass") ?? [];
                const curvedEdges =
                  layout?.edges.filter(
                    (e) => e.direction !== "pass" && e.fromLane !== e.toLane
                  ) ?? [];
                const straightEdges =
                  layout?.edges.filter(
                    (e) => e.direction !== "pass" && e.fromLane === e.toLane
                  ) ?? [];

                const rowBgClass = isSelected
                  ? "bg-[#bae6fd]/75 shadow-[inset_3px_0_0_#0284c7]"
                  : isDirectParent
                  ? "bg-[#f0f9ff]/70 hover:bg-[#e0f2fe]/70"
                  : isDirectChild
                  ? "bg-[#f5f3ff]/60 hover:bg-[#ede9fe]/70"
                  : "hover:bg-[#f1f5f9]";

                return (
                  <div
                    key={commit.hash}
                    onClick={() => setSelectedHash(commit.hash)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setSelectedHash(commit.hash);
                      const menuW = 220;
                      const menuH = 220;
                      setCtxMenu({
                        x: Math.min(e.clientX, window.innerWidth - menuW - 8),
                        y: Math.min(e.clientY, window.innerHeight - menuH - 8),
                        commit,
                      });
                    }}
                    style={{
                      position: "absolute",
                      top: idx * ROW_HEIGHT,
                      left: 0,
                      right: 0,
                      height: ROW_HEIGHT,
                    }}
                    className={`px-3 flex items-center cursor-pointer transition-colors ${rowBgClass}`}
                  >
                    {/* SVG DAG Cell */}
                    <div
                      style={{ width: graphColWidth }}
                      className="h-full shrink-0 flex items-center overflow-hidden"
                    >
                      {layout && (
                        <svg
                          width={graphColWidth}
                          height={ROW_HEIGHT}
                          className="block overflow-hidden"
                        >
                          {/* Layer 1: Pass-through vertical lines */}
                          {passEdges.map((edge, ei) => (
                            <path
                              key={`p-${ei}`}
                              d={buildEdgePath(edge)}
                              fill="none"
                              stroke={edge.color}
                              strokeWidth={edgeStrokeWidth(edge)}
                              strokeOpacity={edgeOpacity(edge)}
                              strokeLinecap="round"
                            />
                          ))}
                          {/* Layer 2: Subtle white halo under curved crossings for readability */}
                          {curvedEdges.map((edge, ei) => (
                            <path
                              key={`ch-${ei}`}
                              d={buildEdgePath(edge)}
                              fill="none"
                              stroke={isSelected ? "#e0f2fe" : "#ffffff"}
                              strokeWidth={edgeStrokeWidth(edge) + 2.2}
                              strokeOpacity={0.78}
                              strokeLinecap="round"
                            />
                          ))}
                          {/* Layer 3: Curved branch/merge edges */}
                          {curvedEdges.map((edge, ei) => (
                            <path
                              key={`c-${ei}`}
                              d={buildEdgePath(edge)}
                              fill="none"
                              stroke={edge.color}
                              strokeWidth={edgeStrokeWidth(edge)}
                              strokeOpacity={edgeOpacity(edge)}
                              strokeLinecap="round"
                            />
                          ))}
                          {/* Layer 4: Straight incoming/outgoing edges */}
                          {straightEdges.map((edge, ei) => (
                            <path
                              key={`s-${ei}`}
                              d={buildEdgePath(edge)}
                              fill="none"
                              stroke={edge.color}
                              strokeWidth={edgeStrokeWidth(edge)}
                              strokeOpacity={edgeOpacity(edge)}
                              strokeLinecap="round"
                            />
                          ))}
                          {/* Layer 5: Commit node */}
                          {(() => {
                            const cx = laneX(layout.lane);
                            const cy = midY;
                            const isNodeEmphasized =
                              !selectedHash ||
                              isSelected ||
                              isDirectParent ||
                              isDirectChild ||
                              layout.isHead;
                            const nodeOpacity = isNodeEmphasized
                              ? 1
                              : layout.isHeadLine
                              ? 0.85
                              : 0.65;
                            return (
                              <g opacity={nodeOpacity}>
                                {layout.isHead && (
                                  <circle
                                    cx={cx}
                                    cy={cy}
                                    r={6.5}
                                    fill={layout.color}
                                    fillOpacity={0.14}
                                    stroke={layout.color}
                                    strokeWidth={1.3}
                                    strokeOpacity={0.65}
                                  />
                                )}
                                {isSelected && !layout.isHead && (
                                  <circle
                                    cx={cx}
                                    cy={cy}
                                    r={6.2}
                                    fill="none"
                                    stroke={layout.color}
                                    strokeWidth={1.2}
                                    strokeOpacity={0.45}
                                  />
                                )}
                                {layout.isRoot ? (
                                  <rect
                                    x={cx - 3.6}
                                    y={cy - 3.6}
                                    width={7.2}
                                    height={7.2}
                                    rx={1.5}
                                    fill={layout.color}
                                    stroke="#ffffff"
                                    strokeWidth={1.25}
                                  />
                                ) : layout.isMerge ? (
                                  <>
                                    <circle
                                      cx={cx}
                                      cy={cy}
                                      r={4.3}
                                      fill="#ffffff"
                                      stroke={layout.color}
                                      strokeWidth={2}
                                    />
                                    <circle
                                      cx={cx}
                                      cy={cy}
                                      r={1.4}
                                      fill={layout.color}
                                    />
                                  </>
                                ) : (
                                  <circle
                                    cx={cx}
                                    cy={cy}
                                    r={3.8}
                                    fill={layout.color}
                                    stroke="#ffffff"
                                    strokeWidth={1.3}
                                  />
                                )}
                              </g>
                            );
                          })()}
                        </svg>
                      )}
                    </div>

                    {/* Subject & Color-Linked Grouped Ref Badges */}
                    <div className="flex-1 min-w-0 overflow-hidden pl-2 pr-3 flex items-center gap-1.5">
                      {groupedRefs.map((ref, ri) => {
                        const laneColor = layout?.color || "#0284c7";
                        if (ref.kind === "head") {
                          return (
                            <span
                              key={ri}
                              title={ref.tooltip}
                              className="px-1.5 py-0.5 rounded text-[11px] font-mono font-semibold shrink-0 inline-flex items-center gap-1 bg-[#0284c7] text-white shadow-2xs"
                            >
                              HEAD
                            </span>
                          );
                        }
                        if (ref.kind === "local" && ref.isHead) {
                          return (
                            <button
                              key={ri}
                              type="button"
                              title={`${ref.tooltip}\nClick to filter by ${ref.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (ref.filterRef) onSelectBranch(ref.filterRef);
                              }}
                              style={{ backgroundColor: laneColor }}
                              className="px-1.5 py-0.5 rounded text-[11px] font-mono font-semibold text-white shrink-0 inline-flex items-center gap-1 cursor-pointer hover:brightness-110 transition-all shadow-2xs"
                            >
                              <span className="w-1.5 h-1.5 rounded-full bg-white/95 shrink-0" />
                              <span>{ref.name}</span>
                              {ref.syncedRemotes && ref.syncedRemotes.length > 0 && (
                                <span className="ml-0.5 pl-1 border-l border-white/35 inline-flex items-center gap-0.5 text-[10px] text-white/90 font-normal">
                                  <Cloud className="w-2.5 h-2.5" />
                                  {ref.syncedRemotes.join(",")}
                                </span>
                              )}
                            </button>
                          );
                        }
                        if (ref.kind === "local") {
                          return (
                            <button
                              key={ri}
                              type="button"
                              title={`${ref.tooltip}\nClick to filter by ${ref.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (ref.filterRef) onSelectBranch(ref.filterRef);
                              }}
                              style={{ borderLeftColor: laneColor }}
                              className="px-1.5 py-0.5 rounded text-[11px] font-mono font-medium shrink-0 inline-flex items-center gap-1 bg-[#f8fafc] text-[#0f172a] border border-[#cbd5e1] border-l-[3px] hover:bg-[#e0f2fe] cursor-pointer transition-colors"
                            >
                              <span>{ref.name}</span>
                              {ref.syncedRemotes && ref.syncedRemotes.length > 0 && (
                                <span className="ml-0.5 pl-1 border-l border-[#cbd5e1] inline-flex items-center gap-0.5 text-[10px] text-[#c2410c]">
                                  <Cloud className="w-2.5 h-2.5" />
                                  {ref.syncedRemotes.join(",")}
                                </span>
                              )}
                            </button>
                          );
                        }
                        if (ref.kind === "remote") {
                          return (
                            <button
                              key={ri}
                              type="button"
                              title={`${ref.tooltip}\nClick to filter by ${ref.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (ref.filterRef) onSelectBranch(ref.filterRef);
                              }}
                              style={{ borderLeftColor: laneColor }}
                              className="px-1.5 py-0.5 rounded text-[11px] font-mono font-medium shrink-0 inline-flex items-center gap-1 bg-[#fff7ed] text-[#c2410c] border border-[#fed7aa] border-l-[3px] hover:bg-[#ffedd5] cursor-pointer transition-colors"
                            >
                              <Cloud className="w-2.5 h-2.5 shrink-0" />
                              <span>{ref.name}</span>
                            </button>
                          );
                        }
                        return (
                          <button
                            key={ri}
                            type="button"
                            title={`${ref.tooltip}\nClick to filter by tag ${ref.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (ref.filterRef) onSelectBranch(ref.filterRef);
                            }}
                            className="px-1.5 py-0.5 rounded text-[11px] font-mono font-medium shrink-0 inline-flex items-center gap-1 bg-[#f0fdf4] text-[#15803d] border border-[#bbf7d0] hover:bg-[#dcfce7] cursor-pointer transition-colors"
                          >
                            <TagIcon className="w-3 h-3" />
                            <span>{ref.name}</span>
                          </button>
                        );
                      })}
                      <span
                        className={`text-[13px] truncate ${
                          isSelected
                            ? "font-semibold text-[#0b1c30]"
                            : "text-[#1e293b]"
                        }`}
                      >
                        {commit.subject}
                      </span>
                      {isDirectParent && (
                        <span
                          title={
                            selectedRelation.isSelectedMerge
                              ? parentIdx === 0
                                ? "First parent (mainline) of selected merge commit"
                                : `Parent #${parentIdx + 1} (merged branch) of selected merge commit`
                              : "Parent of selected commit"
                          }
                          className="ml-auto px-1.5 py-0.2 rounded text-[10px] font-mono font-semibold shrink-0 bg-[#e0f2fe] text-[#0369a1] border border-[#bae6fd]"
                        >
                          {selectedRelation.isSelectedMerge
                            ? parentIdx === 0
                              ? "P1 主线"
                              : `P${parentIdx + 1} 合入`
                            : "Parent"}
                        </span>
                      )}
                      {isDirectChild && !isDirectParent && (
                        <span
                          title="Child of selected commit"
                          className="ml-auto px-1.5 py-0.2 rounded text-[10px] font-mono font-semibold shrink-0 bg-[#f3e8ff] text-[#7c3aed] border border-[#ddd6fe]"
                        >
                          Child
                        </span>
                      )}
                    </div>

                    {/* Author */}
                    <div className="w-40 shrink-0 flex items-center min-w-0 pr-2">
                      <span className="text-[12px] text-[#334155] truncate">
                        {commit.author}
                      </span>
                    </div>

                    {/* Full Date (YYYY-MM-DD HH:mm:ss) + Relative Time */}
                    <div
                      title={`${commit.dateFormatted} (${commit.relativeTime})`}
                      style={{ width: "calc(228px + var(--ui-font-delta, 0px) * 12)" }}
                      className="shrink-0 flex items-center gap-2 font-mono text-[12px] text-[#475569] pr-2 whitespace-nowrap"
                    >
                      <span className="shrink-0 whitespace-nowrap">
                        {commit.dateFormatted}
                      </span>
                      <span className="text-[11px] text-[#94a3b8] font-sans shrink-0 whitespace-nowrap">
                        {commit.relativeTime}
                      </span>
                    </div>

                    {/* Short SHA */}
                    <div className="w-20 shrink-0 text-right font-mono text-[12px] text-[#0284c7] font-medium">
                      {commit.shortHash}
                    </div>
                  </div>
                );
              })}
              {hasMore && (
                <div
                  style={{
                    position: "absolute",
                    top: commits.length * ROW_HEIGHT,
                    left: 0,
                    right: 0,
                    height: 36,
                  }}
                  className="flex items-center justify-center gap-2 border-t border-[#f1f5f9] bg-[#f8fafc]/70"
                >
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void loadMoreCommits(HISTORY_PAGE_SIZE)}
                    className="px-3 py-1 rounded text-[11px] font-medium text-[#0284c7] hover:bg-[#e0f2fe] disabled:opacity-50 cursor-pointer"
                  >
                    {loadingMore
                      ? "Loading more commits..."
                      : `Load more commits (${HISTORY_PAGE_SIZE})`}
                  </button>
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void loadMoreCommits(0)}
                    className="px-3 py-1 rounded text-[11px] font-medium text-[#475569] hover:bg-[#e2e8f0] hover:text-[#0b1c30] disabled:opacity-50 cursor-pointer"
                  >
                    Load all
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <SplitHandle
        direction="vertical"
        variant="gap"
        title="Drag to resize Commit Graph / Detail · Double-click to reset"
        onDragStart={() => {
          const top = topPaneRef.current?.getBoundingClientRect().height ?? 0;
          const bot = bottomPaneRef.current?.getBoundingClientRect().height ?? 0;
          vDragRef.current = { startPx: bot, totalPx: Math.max(1, top + bot) };
        }}
        onDragMove={(_, dy) => {
          const { startPx, totalPx } = vDragRef.current;
          const minTop = 160;
          const minBottom = 200;
          const nextBot = clamp(
            startPx - dy,
            minBottom,
            Math.max(minBottom, totalPx - minTop)
          );
          const nextRatio = clamp(nextBot / totalPx, 0.2, 0.75);
          onChangeRatios({ historyBottomRatio: nextRatio }, false);
        }}
        onDragEnd={() => onChangeRatios({}, true)}
        onReset={() =>
          onChangeRatios(
            { historyBottomRatio: DEFAULT_LAYOUT.historyBottomRatio },
            true
          )
        }
      />

      {/* BOTTOM HALF: Commit Metadata + Changed/All Files + Diff/Snapshot */}
      <div
        ref={bottomPaneRef}
        style={{ height: `calc((100% - 8px) * ${bottomRatio})` }}
        className="min-h-[200px] min-w-0 flex shrink-0"
      >
        {/* Left: Metadata & Files */}
        <div
          ref={detailLeftRef}
          style={{ width: `calc((100% - 8px) * ${detailLeftRatio})` }}
          className="min-w-[240px] shrink-0 flex flex-col bg-white border border-[#e2e8f0] rounded-lg overflow-hidden"
        >
          {detailLoading ? (
            <div className="flex-1 flex items-center justify-center text-xs text-[#64748b]">
              Loading commit details...
            </div>
          ) : detail ? (
            <>
              {/* Commit / Changes / File Tree Tabs */}
              <div className="px-2 py-1.5 bg-[#f1f5f9] border-b border-[#e2e8f0] flex flex-col gap-1.5 shrink-0">
                <div className="flex items-center justify-between gap-1">
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => setInspectTab("commit")}
                      className={`px-2.5 py-1 rounded text-[12px] font-medium cursor-pointer transition-colors ${
                        inspectTab === "commit"
                          ? "bg-white text-[#0284c7] shadow-sm font-semibold"
                          : "text-[#64748b] hover:text-[#0b1c30]"
                      }`}
                    >
                      Commit
                    </button>
                    <button
                      onClick={() => {
                        setInspectTab("changes");
                        setFileScope("changed");
                        const files = detail.files ?? [];
                        if (!selectedFile || !files.some((f) => f.path === selectedFile)) {
                          setSelectedFile(files.length > 0 ? files[0].path : null);
                        }
                      }}
                      className={`px-2.5 py-1 rounded text-[12px] font-medium cursor-pointer transition-colors ${
                        inspectTab === "changes"
                          ? "bg-white text-[#0284c7] shadow-sm font-semibold"
                          : "text-[#64748b] hover:text-[#0b1c30]"
                      }`}
                    >
                      Changes ({(detail.files ?? []).length})
                    </button>
                    <button
                      onClick={() => {
                        setInspectTab("all");
                        setFileScope("all");
                        if (
                          !selectedFile ||
                          !treeEntries.some((t) => t.path === selectedFile)
                        ) {
                          setSelectedFile(
                            treeEntries.length > 0 ? treeEntries[0].path : null
                          );
                        }
                      }}
                      className={`px-2.5 py-1 rounded text-[12px] font-medium cursor-pointer transition-colors ${
                        inspectTab === "all"
                          ? "bg-white text-[#0284c7] shadow-sm font-semibold"
                          : "text-[#64748b] hover:text-[#0b1c30]"
                      }`}
                    >
                      File Tree ({treeLoading ? "..." : treeEntries.length})
                    </button>
                  </div>
                </div>

                {inspectTab !== "commit" && (
                  <div className="flex items-center bg-white border border-[#e2e8f0] focus-within:border-[#0284c7] rounded px-2 py-0.5">
                    <Search className="w-3.5 h-3.5 text-[#94a3b8] mr-1.5 shrink-0" />
                    <input
                      type="text"
                      value={fileFilter}
                      onChange={(e) => setFileFilter(e.target.value)}
                      placeholder={
                        inspectTab === "changes"
                          ? "Filter changed files..."
                          : "Filter files in tree..."
                      }
                      className="w-full bg-transparent text-[12px] outline-none placeholder:text-[#94a3b8]"
                    />
                  </div>
                )}
              </div>

              {inspectTab === "commit" ? (
                <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-3 bg-white">
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-[14px] font-semibold text-[#0b1c30] leading-snug select-text">
                      {detail.subject}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        onClick={() => onCreateBranchFromCommit(detail.hash)}
                        className="flex items-center gap-1 px-2 py-1 rounded bg-[#f8fafc] border border-[#e2e8f0] hover:border-[#0284c7] text-[12px] font-medium text-[#0284c7] cursor-pointer"
                      >
                        <GitBranch className="w-3.5 h-3.5" />
                        Branch
                      </button>
                      <button
                        onClick={() => onCreateTagFromCommit(detail.hash)}
                        className="flex items-center gap-1 px-2 py-1 rounded bg-[#f8fafc] border border-[#e2e8f0] hover:border-[#16a34a] text-[12px] font-medium text-[#15803d] cursor-pointer"
                      >
                        <TagIcon className="w-3.5 h-3.5" />
                        Tag
                      </button>
                      <button
                        onClick={() => onCreateWorktreeFromCommit(detail.hash)}
                        className="flex items-center gap-1 px-2 py-1 rounded bg-[#f8fafc] border border-[#e2e8f0] hover:border-[#0f766e] text-[12px] font-medium text-[#0f766e] cursor-pointer"
                      >
                        <FolderTree className="w-3.5 h-3.5" />
                        Worktree
                      </button>
                    </div>
                  </div>

                  {detail.body && (
                    <pre className="text-[12px] font-mono text-[#334155] whitespace-pre-wrap bg-[#f8fafc] border border-[#e2e8f0] rounded-md p-2.5 leading-relaxed select-text">
                      {detail.body}
                    </pre>
                  )}

                  <div className="rounded-lg border border-[#e2e8f0] bg-[#f8fafc] p-2.5 flex flex-col gap-2 text-[12px]">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-semibold text-[#0b1c30] truncate">
                          {detail.author}
                        </div>
                        <div className="text-[11px] text-[#64748b] truncate">
                          {detail.email}
                        </div>
                      </div>
                      <span className="text-[#475569] font-mono text-[11px] shrink-0">
                        {detail.dateFormatted}
                      </span>
                    </div>

                    <div className="h-px bg-[#e2e8f0]" />

                    <div className="flex flex-col gap-1.5 font-mono text-[12px] text-[#475569]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[#64748b]">Commit</span>
                        <span className="inline-flex items-center gap-1.5 text-[#0b1c30] truncate">
                          <span className="truncate">{detail.hash}</span>
                          <button
                            title="Copy full SHA"
                            onClick={() => {
                              navigator.clipboard.writeText(detail.hash);
                              onNotify("info", `Copied ${detail.shortHash}`);
                            }}
                            className="p-0.5 rounded hover:bg-[#e2e8f0] text-[#64748b] hover:text-[#0284c7] cursor-pointer shrink-0"
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                        </span>
                      </div>
                      {(detail.parents ?? []).length > 0 && (
                        <div className="flex items-start justify-between gap-2">
                          <span className="text-[#64748b] pt-0.5 shrink-0">
                            {(detail.parents ?? []).length >= 2 ? "Parents" : "Parent"}
                          </span>
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            {(detail.parents ?? []).map((p, pi) => {
                              const isMergeDetail = (detail.parents ?? []).length >= 2;
                              return (
                                <button
                                  key={p}
                                  type="button"
                                  title={`Jump to parent commit ${p}`}
                                  onClick={() =>
                                    void scrollToCommit(p, {
                                      notFoundMsg: `未在当前历史中找到父提交 ${p.slice(0, 7)}`,
                                    })
                                  }
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white border border-[#cbd5e1] hover:border-[#0284c7] hover:bg-[#f0f9ff] text-[#0284c7] font-mono text-[11px] cursor-pointer transition-colors"
                                >
                                  {isMergeDetail && (
                                    <span className="text-[10px] text-[#64748b] font-sans">
                                      {pi === 0 ? "P1 主线" : `P${pi + 1} 合入`}
                                    </span>
                                  )}
                                  <span>{p.slice(0, 7)}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  <button
                    onClick={() => {
                      setInspectTab("changes");
                      setFileScope("changed");
                    }}
                    className="self-start flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#f0f9ff] border border-[#bae6fd] text-[12px] font-medium text-[#0284c7] hover:bg-[#e0f2fe] cursor-pointer transition-colors"
                  >
                    <GitCommitHorizontal className="w-3.5 h-3.5" />
                    <span>
                      View {(detail.files ?? []).length} changed file(s)
                    </span>
                  </button>
                </div>
              ) : (
                <div className="flex-1 overflow-y-auto p-1 flex flex-col gap-0.5">
                  {inspectTab === "changes" ? (
                    filteredChangedFiles.length === 0 ? (
                      <div className="py-6 text-center text-[12px] text-[#94a3b8]">
                        No matching changed files
                      </div>
                    ) : (
                      filteredChangedFiles.map((f) => {
                        const active = f.path === selectedFile;
                        return (
                          <div
                            key={f.path}
                            onClick={() => setSelectedFile(f.path)}
                            className={`flex items-center justify-between px-2 py-1 rounded cursor-pointer transition-colors ${
                              active
                                ? "bg-[#bae6fd]/75 text-[#0b1c30] font-medium shadow-[inset_2px_0_0_#0284c7]"
                                : "hover:bg-[#f1f5f9] text-[#334155]"
                            }`}
                          >
                            <div className="flex items-center gap-1.5 min-w-0 pr-2">
                              <StatusBadge status={f.status} />
                              <span className="font-mono text-[12px] truncate">
                                {f.origPath ? `${f.origPath} → ${f.path}` : f.path}
                              </span>
                            </div>
                            <span className="font-mono text-[11px] shrink-0">
                              {f.isBinary ? (
                                <span className="text-[#64748b]">BIN</span>
                              ) : (
                                <>
                                  {f.additions > 0 && (
                                    <span className="text-[#16a34a] mr-1">
                                      +{f.additions}
                                    </span>
                                  )}
                                  {f.deletions > 0 && (
                                    <span className="text-[#dc2626]">
                                      -{f.deletions}
                                    </span>
                                  )}
                                </>
                              )}
                            </span>
                          </div>
                        );
                      })
                    )
                  ) : treeLoading ? (
                    <div className="py-6 text-center text-[12px] text-[#64748b]">
                      Loading file tree...
                    </div>
                  ) : filteredTreeEntries.length === 0 ? (
                    <div className="py-6 text-center text-[12px] text-[#94a3b8]">
                      No files at this commit
                    </div>
                  ) : (
                    renderTreeNodes(allTree, 0)
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-xs text-[#94a3b8]">
              Select a commit to view details
            </div>
          )}
        </div>

        <SplitHandle
          direction="horizontal"
          variant="gap"
          title="Drag to resize File List / File Detail · Double-click to reset"
          onDragStart={() => {
            const l = detailLeftRef.current?.getBoundingClientRect().width ?? 0;
            const r = detailRightRef.current?.getBoundingClientRect().width ?? 0;
            hDragRef.current = { startPx: l, totalPx: Math.max(1, l + r) };
          }}
          onDragMove={(dx) => {
            const { startPx, totalPx } = hDragRef.current;
            const minLeft = 240;
            const minRight = 280;
            const nextLeft = clamp(
              startPx + dx,
              minLeft,
              Math.max(minLeft, totalPx - minRight)
            );
            const nextRatio = clamp(nextLeft / totalPx, 0.2, 0.75);
            onChangeRatios({ historyDetailLeftRatio: nextRatio }, false);
          }}
          onDragEnd={() => onChangeRatios({}, true)}
          onReset={() =>
            onChangeRatios(
              { historyDetailLeftRatio: DEFAULT_LAYOUT.historyDetailLeftRatio },
              true
            )
          }
        />

        {/* Right: Commit File Diff OR Snapshot File Viewer */}
        <div
          ref={detailRightRef}
          className="flex-1 flex flex-col min-w-0 min-h-0 bg-white border border-[#e2e8f0] rounded-lg overflow-hidden"
        >
          <div className="h-9 px-3 bg-[#f8fafc] border-b border-[#e2e8f0] flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-mono text-[12px] font-semibold text-[#0b1c30] truncate">
                {selectedFile ||
                  (fileScope === "changed" ? "File Diff" : "File Snapshot")}
              </span>
              {fileScope === "all" && snapshotContent && (
                <span className="px-1.5 py-0.5 rounded bg-[#f1f5f9] font-mono text-[11px] text-[#475569] shrink-0">
                  {formatBytes(snapshotContent.size)}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {selectedFile && (
                <button
                  onClick={() => GitService.OpenInEditor(repo.path, selectedFile)}
                  className="flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-[#e2e8f0] text-[11px] text-[#334155] hover:border-[#cbd5e1] cursor-pointer"
                >
                  <ExternalLink className="w-3 h-3" />
                  Open
                </button>
              )}
              {fileScope === "changed" ? (
                <>
                  <AITool kind="explain" label="解释变更" repoPath={repo.path}
                    disabled={diffLoading || !fileDiff?.hunks?.length}
                    input={() => ({diff:fileDiff})} />
                  <label className="flex items-center gap-1 text-[11px] text-[#475569] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={ignoreWs}
                      onChange={(e) => setIgnoreWs(e.target.checked)}
                      className="w-3 h-3 accent-[#0284c7]"
                    />
                    No WS
                  </label>
                  <div className="flex items-center bg-white border border-[#e2e8f0] rounded p-0.5">
                    <button
                      onClick={() => setDiffMode("unified")}
                      className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] cursor-pointer ${
                        diffMode === "unified"
                          ? "bg-[#e0f2fe] text-[#0369a1] font-medium"
                          : "text-[#64748b]"
                      }`}
                    >
                      <AlignJustify className="w-3 h-3" />
                      Unified
                    </button>
                    <button
                      onClick={() => setDiffMode("split")}
                      className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] cursor-pointer ${
                        diffMode === "split"
                          ? "bg-[#e0f2fe] text-[#0369a1] font-medium"
                          : "text-[#64748b]"
                      }`}
                    >
                      <Columns2 className="w-3 h-3" />
                      Split
                    </button>
                  </div>
                </>
              ) : (
                snapshotContent &&
                !snapshotContent.isBinary &&
                snapshotContent.content && (
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(snapshotContent.content);
                      onNotify("info", `Copied ${snapshotContent.path}`);
                    }}
                    className="flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-[#e2e8f0] text-[11px] text-[#334155] hover:border-[#cbd5e1] cursor-pointer"
                  >
                    <Copy className="w-3 h-3" />
                    Copy File
                  </button>
                )
              )}
            </div>
          </div>

          {fileScope === "changed" ? (
            <DiffViewer
              diff={fileDiff}
              loading={diffLoading}
              mode={diffMode}
              repoPath={repo.path}
              commitHash={selectedHash ?? ""}
              emptyMessage="Select a changed file to inspect its commit diff"
            />
          ) : snapshotLoading ? (
            <div className="flex-1 flex items-center justify-center text-xs text-[#64748b]">
              Loading file snapshot...
            </div>
          ) : !snapshotContent ? (
            <div className="flex-1 flex items-center justify-center text-xs text-[#94a3b8]">
              Select a file from the commit tree to inspect its contents
            </div>
          ) : snapshotContent.rawError ? (
            <div className="flex-1 flex items-center justify-center text-xs text-[#dc2626] p-4">
              {snapshotContent.rawError}
            </div>
          ) : snapshotContent.isBinary ? (
            <div className="flex-1 flex items-center justify-center p-6">
              <div className="rounded-lg border border-[#e2e8f0] bg-[#f8fafc] p-5 text-center">
                <FileArchive className="w-8 h-8 text-[#0284c7] mx-auto mb-2" />
                <div className="text-xs font-semibold text-[#0b1c30]">
                  Binary File ({formatBytes(snapshotContent.size)})
                </div>
                <div className="font-mono text-[11px] text-[#64748b] mt-1">
                  {snapshotContent.path}
                </div>
              </div>
            </div>
          ) : (
            <div className="flex-1 min-w-0 min-h-0 overflow-auto bg-white font-mono text-[12px] leading-[20px]">
              {snapshotContent.truncated && (
                <div className="px-3 py-1 bg-[#fffbeb] border-b border-[#fde68a] text-[11px] text-[#b45309]">
                  Preview truncated to 512 KB (total size:{" "}
                  {formatBytes(snapshotContent.size)}).
                </div>
              )}
              <div className="w-max min-w-full">
                <table className="w-full border-collapse">
                  <tbody>
                    {snapshotContent.content.split("\n").map((line, i) => (
                      <tr key={i} className="hover:bg-[#f8fafc]">
                        <td className="w-12 min-w-[48px] px-2 text-right select-none text-[11px] text-[#94a3b8] bg-[#f8fafc] border-r border-[#e2e8f0]">
                          {i + 1}
                        </td>
                        <td className="px-3 pr-6 whitespace-pre select-text text-[#0b1c30]">
                          {line}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* COMMIT CONTEXT MENU */}
      {ctxMenu && (
        <div
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-60 bg-white border border-[#cbd5e1] rounded-lg shadow-xl py-1 text-[13px] text-[#0b1c30] select-none"
        >
          <div className="px-3 py-1 border-b border-[#f1f5f9] flex items-center justify-between text-[11px] font-mono text-[#64748b]">
            <span className="text-[#0284c7] font-semibold">
              {ctxMenu.commit.shortHash}
            </span>
            <span className="truncate ml-2">{ctxMenu.commit.dateFormatted}</span>
          </div>

          <button
            onClick={() => {
              const sha = ctxMenu.commit.hash;
              setCtxMenu(null);
              onCreateBranchFromCommit(sha);
            }}
            className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-[#f0f9ff] hover:text-[#0284c7] cursor-pointer"
          >
            <GitBranch className="w-3.5 h-3.5 text-[#0284c7]" />
            <span>New Branch Here...</span>
          </button>

          <button
            onClick={() => {
              const sha = ctxMenu.commit.hash;
              setCtxMenu(null);
              onCreateTagFromCommit(sha);
            }}
            className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-[#f0f9ff] hover:text-[#0284c7] cursor-pointer"
          >
            <TagIcon className="w-3.5 h-3.5 text-[#16a34a]" />
            <span>New Tag Here...</span>
          </button>

          <button
            onClick={() => {
              const sha = ctxMenu.commit.hash;
              setCtxMenu(null);
              onCreateWorktreeFromCommit(sha);
            }}
            className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-[#f0fdfa] hover:text-[#0f766e] cursor-pointer"
          >
            <FolderTree className="w-3.5 h-3.5 text-[#0f766e]" />
            <span>New Worktree Here...</span>
          </button>

          <div className="my-1 border-t border-[#f1f5f9]" />

          {onCherryPickCommit && (
            <button
              onClick={() => {
                const c = ctxMenu.commit;
                setCtxMenu(null);
                onCherryPickCommit(c);
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-[#f0f9ff] hover:text-[#0284c7] cursor-pointer"
            >
              <GitCommitHorizontal className="w-3.5 h-3.5 text-[#7c3aed]" />
              <span>Cherry-pick Commit</span>
            </button>
          )}

          <button
            onClick={() => {
              const c = ctxMenu.commit;
              setCtxMenu(null);
              onRequestRevertCommit(c);
            }}
            className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-[#f0f9ff] hover:text-[#0284c7] cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5 text-[#0284c7]" />
            <span>Revert Commit...</span>
          </button>

          <button
            onClick={() => {
              const c = ctxMenu.commit;
              setCtxMenu(null);
              onRequestResetCommit(c);
            }}
            className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-[#d97706] hover:bg-[#fffbeb] cursor-pointer"
          >
            <History className="w-3.5 h-3.5" />
            <span>Reset Branch to Here...</span>
          </button>

          <div className="my-1 border-t border-[#f1f5f9]" />

          <button
            onClick={() => {
              const c = ctxMenu.commit;
              setCtxMenu(null);
              navigator.clipboard.writeText(c.hash);
              onNotify("info", `Copied ${c.shortHash}`);
            }}
            className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-[#f8fafc] text-[#475569] cursor-pointer"
          >
            <Copy className="w-3.5 h-3.5" />
            <span>Copy Full SHA</span>
          </button>
        </div>
      )}
    </div>
  );
};
