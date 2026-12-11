import React, { useEffect, useMemo, useState } from "react";
import {
  Settings,
  User,
  Globe,
  FolderGit2,
  TerminalSquare,
  X,
  Save,
  RotateCcw,
  KeyRound,
  Link2,
  ChevronDown,
  ChevronRight,
  Info,
  Plus,
  Trash2,
  ExternalLink,
  AlertTriangle,
} from "lucide-react";
import type {
  GitConfigBundle,
  RemoteInfo,
  RepoLocation,
  SSHKeyInfo,
  WSLDistro,
} from "../../bindings/gitpulse/internal/git/models";
import { GitService } from "../../bindings/gitpulse";

export function httpsToSshUrl(url: string): string | null {
  const m = url.trim().match(/^https?:\/\/([^/]+)\/(.+?)(?:\.git)?\/?$/i);
  if (!m) return null;
  return `git@${m[1]}:${m[2]}.git`;
}

interface GitConfigModalProps {
  open: boolean;
  repo: RepoLocation | null;
  initialScope?: "local" | "global";
  initialExpandAdvanced?: boolean;
  onClose: () => void;
  onSaved: (msg: string) => void;
  onNotify: (type: "success" | "error" | "info", msg: string) => void;
}

const SourceBadge: React.FC<{
  scope: "local" | "global";
  localVal: string;
  onResetLocal?: () => void;
}> = ({ scope, localVal, onResetLocal }) => {
  if (scope !== "local") return null;
  const hasLocal = localVal.trim() !== "";
  if (hasLocal) {
    return (
      <span className="inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap">
        <span className="px-1.5 py-[1px] rounded bg-[#e0f2fe] text-[#0369a1] text-[10px] font-medium whitespace-nowrap">
          仓库覆盖
        </span>
        {onResetLocal && (
          <button
            type="button"
            onClick={onResetLocal}
            title="清除当前仓库覆盖，恢复继承全局配置"
            className="text-[11px] text-[#64748b] hover:text-[#0284c7] underline whitespace-nowrap cursor-pointer"
          >
            恢复
          </button>
        )}
      </span>
    );
  }
  return (
    <span className="px-1.5 py-[1px] rounded bg-[#f1f5f9] text-[#64748b] text-[10px] font-medium shrink-0 whitespace-nowrap">
      继承全局
    </span>
  );
};

export const GitConfigModal: React.FC<GitConfigModalProps> = ({
  open,
  repo,
  initialScope,
  initialExpandAdvanced,
  onClose,
  onSaved,
  onNotify,
}) => {
  const [scope, setScope] = useState<"local" | "global">("local");
  const [distros, setDistros] = useState<WSLDistro[]>([]);
  const [globalDistro, setGlobalDistro] = useState<string>(""); // "" = Windows Local
  const [bundle, setBundle] = useState<GitConfigBundle | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<{
    nextScope: "local" | "global";
    nextDistro: string;
  } | null>(null);

  // Form fields
  const [userName, setUserName] = useState("");
  const [userEmail, setUserEmail] = useState("");
  const [defaultBranch, setDefaultBranch] = useState("");
  const [autoCrlf, setAutoCrlf] = useState("");
  const [pullRebase, setPullRebase] = useState("");
  const [fileMode, setFileMode] = useState("");
  const [ignoreCase, setIgnoreCase] = useState("");
  const [pushAutoSetupRemote, setPushAutoSetupRemote] = useState("");
  const [fetchPrune, setFetchPrune] = useState("");
  const [gpgSign, setGpgSign] = useState("");
  const [signingKey, setSigningKey] = useState("");
  const [sshCommand, setSshCommand] = useState("");
  const [sshKeys, setSshKeys] = useState<SSHKeyInfo[]>([]);

  // Remotes state
  const [remotes, setRemotes] = useState<RemoteInfo[]>([]);
  const [remoteDrafts, setRemoteDrafts] = useState<Record<string, string>>({});
  const [addingRemote, setAddingRemote] = useState(false);
  const [newRemoteName, setNewRemoteName] = useState("");
  const [newRemoteUrl, setNewRemoteUrl] = useState("");
  const [confirmRemoveRemote, setConfirmRemoveRemote] = useState<string | null>(
    null
  );
  const [remoteBusyName, setRemoteBusyName] = useState<string | null>(null);

  const [sshTestResult, setSshTestResult] = useState<{
    ok: boolean;
    msg: string;
  } | null>(null);
  const [testingSsh, setTestingSsh] = useState(false);
  const loadSeqRef = React.useRef(0);

  const loadConfig = async (
    targetScope: "local" | "global",
    distroForGlobal: string
  ) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setPendingSwitch(null);
    setConfirmRemoveRemote(null);
    try {
      const effectiveDistro =
        targetScope === "global"
          ? distroForGlobal
          : repo?.isWsl
          ? repo.distro
          : "";
      const [b, keys, rem] = await Promise.all([
        GitService.GetGitConfig(repo?.path ?? "", effectiveDistro),
        GitService.ListSSHKeys(repo?.path ?? "", effectiveDistro),
        repo?.path ? GitService.ListRemotes(repo.path) : Promise.resolve([]),
      ]);
      if (seq !== loadSeqRef.current) return;
      setBundle(b);
      setSshKeys(keys ?? []);
      const rList = rem ?? [];
      setRemotes(rList);
      const drafts: Record<string, string> = {};
      for (const r of rList) {
        drafts[r.name] = r.pushUrl || r.fetchUrl;
      }
      setRemoteDrafts(drafts);
      const src = targetScope === "local" ? b.local : b.global;
      setUserName(src.userName ?? "");
      setUserEmail(src.userEmail ?? "");
      setDefaultBranch(src.defaultBranch ?? "");
      setAutoCrlf(src.autoCrlf ?? "");
      setPullRebase(src.pullRebase ?? "");
      setFileMode(src.fileMode ?? "");
      setIgnoreCase(src.ignoreCase ?? "");
      setPushAutoSetupRemote(src.pushAutoSetupRemote ?? "");
      setFetchPrune(src.fetchPrune ?? "");
      setGpgSign(src.gpgSign ?? "");
      setSigningKey(src.signingKey ?? "");
      setSshCommand(src.sshCommand ?? "");
    } catch (err) {
      if (seq === loadSeqRef.current) {
        onNotify("error", `加载 Git 配置失败: ${err}`);
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!open) return;
    const defaultScope = repo ? initialScope ?? "local" : "global";
    const defaultDistro = repo?.isWsl ? repo.distro : "";
    setScope(defaultScope);
    setGlobalDistro(defaultDistro);
    setShowAdvanced(Boolean(initialExpandAdvanced));
    setSshTestResult(null);
    setPendingSwitch(null);
    setAddingRemote(false);
    setNewRemoteName("");
    setNewRemoteUrl("");
    setConfirmRemoveRemote(null);

    GitService.ListWSLDistros()
      .then((list) => setDistros(list ?? []))
      .catch(() => setDistros([]));
    void loadConfig(defaultScope, defaultDistro);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, repo?.path, initialScope]);

  const dirtyRemotes = useMemo(() => {
    if (scope !== "local" || !repo) return [] as { name: string; url: string }[];
    const dirty: { name: string; url: string }[] = [];
    for (const r of remotes) {
      const orig = (r.pushUrl || r.fetchUrl || "").trim();
      const draft = (remoteDrafts[r.name] ?? "").trim();
      if (draft && draft !== orig) {
        dirty.push({ name: r.name, url: draft });
      }
    }
    return dirty;
  }, [scope, repo, remotes, remoteDrafts]);

  const hasUnsavedChanges = useMemo(() => {
    if (!bundle) return false;
    const src = scope === "local" ? bundle.local : bundle.global;
    const norm = (v?: string | null) => (v ?? "").trim();
    const fieldsDirty =
      norm(userName) !== norm(src.userName) ||
      norm(userEmail) !== norm(src.userEmail) ||
      (scope === "global" && norm(defaultBranch) !== norm(src.defaultBranch)) ||
      norm(autoCrlf) !== norm(src.autoCrlf) ||
      norm(pullRebase) !== norm(src.pullRebase) ||
      norm(fileMode) !== norm(src.fileMode) ||
      norm(ignoreCase) !== norm(src.ignoreCase) ||
      norm(pushAutoSetupRemote) !== norm(src.pushAutoSetupRemote) ||
      norm(fetchPrune) !== norm(src.fetchPrune) ||
      norm(gpgSign) !== norm(src.gpgSign) ||
      norm(signingKey) !== norm(src.signingKey) ||
      norm(sshCommand) !== norm(src.sshCommand);
    return fieldsDirty || dirtyRemotes.length > 0;
  }, [
    bundle,
    scope,
    userName,
    userEmail,
    defaultBranch,
    autoCrlf,
    pullRebase,
    fileMode,
    ignoreCase,
    pushAutoSetupRemote,
    fetchPrune,
    gpgSign,
    signingKey,
    sshCommand,
    dirtyRemotes,
  ]);

  if (!open) return null;

  const isWSLActive =
    (scope === "local" && Boolean(repo?.isWsl)) ||
    (scope === "global" && globalDistro !== "");
  const activeDistroName = scope === "local" ? repo?.distro : globalDistro;

  const saveCurrentForm = async (closeAfter: boolean) => {
    setSaving(true);
    try {
      const res = await GitService.SaveGitConfig({
        repoPath: repo?.path ?? "",
        scope,
        distro: scope === "global" ? globalDistro : "",
        userName,
        userEmail,
        defaultBranch,
        autoCrlf,
        pullRebase,
        fileMode,
        ignoreCase,
        pushAutoSetupRemote,
        fetchPrune,
        gpgSign,
        signingKey,
        sshCommand,
      });
      if (!res.success) {
        onNotify("error", res.message || "保存 Git 配置失败");
        return false;
      }

      // Also persist any modified remote URL drafts in local scope so edits are never silently lost
      if (scope === "local" && repo && dirtyRemotes.length > 0) {
        for (const dr of dirtyRemotes) {
          const rRes = await GitService.SetRemoteURL(repo.path, dr.name, dr.url);
          if (!rRes.success) {
            onNotify(
              "error",
              `Git 配置已保存，但更新远程 ${dr.name} 失败: ${rRes.message}`
            );
            return false;
          }
        }
      }

      onSaved(res.message);
      if (closeAfter) {
        onClose();
      }
      return true;
    } catch (err) {
      onNotify("error", String(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSave = () => {
    void saveCurrentForm(true);
  };

  const requestScopeOrDistroSwitch = (
    nextScope: "local" | "global",
    nextDistro: string
  ) => {
    if (nextScope === scope && nextDistro === globalDistro) return;
    if (hasUnsavedChanges) {
      setPendingSwitch({ nextScope, nextDistro });
      return;
    }
    setScope(nextScope);
    setGlobalDistro(nextDistro);
    void loadConfig(nextScope, nextDistro);
  };

  const handleClearAllLocal = () => {
    setUserName("");
    setUserEmail("");
    setAutoCrlf("");
    setPullRebase("");
    setFileMode("");
    setIgnoreCase("");
    setPushAutoSetupRemote("");
    setFetchPrune("");
    setGpgSign("");
    setSigningKey("");
    setSshCommand("");
  };

  const buildSshCmdForKey = (k: SSHKeyInfo) => {
    const slashPath = k.path.replace(/\\/g, "/");
    if (isWSLActive && k.source === "windows") {
      return `/mnt/c/Windows/System32/OpenSSH/ssh.exe -i "${k.path}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
    }
    if (!isWSLActive) {
      return `ssh -i "${slashPath}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
    }
    return `ssh -i "${k.path}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
  };

  const handleSaveRemote = async (name: string, url: string) => {
    if (!repo) return;
    const cleanName = name.trim();
    const cleanUrl = url.trim();
    if (!cleanName || !cleanUrl) return;
    setRemoteBusyName(cleanName);
    try {
      const res = await GitService.SetRemoteURL(repo.path, cleanName, cleanUrl);
      if (res.success) {
        onNotify("success", res.message);
        const rem = await GitService.ListRemotes(repo.path);
        const rList = rem ?? [];
        setRemotes(rList);
        setRemoteDrafts((prev) => {
          const next = { ...prev };
          for (const r of rList) {
            if (r.name === cleanName || !(r.name in next)) {
              next[r.name] = r.pushUrl || r.fetchUrl;
            }
          }
          return next;
        });
        setAddingRemote(false);
        setNewRemoteName("");
        setNewRemoteUrl("");
      } else {
        onNotify("error", res.message || "更新远程地址失败");
      }
    } catch (err) {
      onNotify("error", String(err));
    } finally {
      setRemoteBusyName(null);
    }
  };

  const handleRemoveRemote = async (name: string) => {
    if (!repo) return;
    setRemoteBusyName(name);
    try {
      const res = await GitService.RemoveRemote(repo.path, name);
      if (res.success) {
        onNotify("success", res.message);
        setConfirmRemoveRemote(null);
        const rem = await GitService.ListRemotes(repo.path);
        const rList = rem ?? [];
        setRemotes(rList);
        setRemoteDrafts((prev) => {
          const next = { ...prev };
          delete next[name];
          return next;
        });
      } else {
        onNotify("error", res.message || "删除远程仓库失败");
      }
    } catch (err) {
      onNotify("error", String(err));
    } finally {
      setRemoteBusyName(null);
    }
  };

  const handleTestSSH = async () => {
    setTestingSsh(true);
    setSshTestResult(null);
    try {
      const res = await GitService.TestSSHConnection(
        scope === "local" ? repo?.path ?? "" : "",
        sshCommand,
        scope === "global" ? globalDistro : repo?.isWsl ? repo.distro : ""
      );
      setSshTestResult({ ok: res.success, msg: res.message });
    } catch (err) {
      setSshTestResult({ ok: false, msg: String(err) });
    } finally {
      setTestingSsh(false);
    }
  };

  const handleOpenConfigFile = async () => {
    try {
      await GitService.OpenGitConfigFile(
        repo?.path ?? "",
        scope,
        scope === "global" ? globalDistro : ""
      );
    } catch (err) {
      onNotify("error", `打开配置文件失败: ${err}`);
    }
  };

  // Accurate effective identity preview (handles includeIf / system overrides via bundle.effective)
  const effectiveFallbackName =
    bundle?.effective.userName || bundle?.global.userName || "";
  const effectiveFallbackEmail =
    bundle?.effective.userEmail || bundle?.global.userEmail || "";
  const hasIncludeIfIdentity =
    scope === "local" &&
    !userName.trim() &&
    !userEmail.trim() &&
    Boolean(bundle?.effective.userName || bundle?.effective.userEmail) &&
    ((bundle?.effective.userName ?? "") !== (bundle?.global.userName ?? "") ||
      (bundle?.effective.userEmail ?? "") !== (bundle?.global.userEmail ?? ""));

  const previewName =
    scope === "local"
      ? userName.trim() || effectiveFallbackName
      : userName.trim();
  const previewEmail =
    scope === "local"
      ? userEmail.trim() || effectiveFallbackEmail
      : userEmail.trim();
  const previewNameSource =
    scope === "local"
      ? userName.trim() || userEmail.trim()
        ? "当前仓库"
        : hasIncludeIfIdentity
        ? "条件/系统配置 (includeIf)"
        : bundle?.global.userName || bundle?.global.userEmail
        ? "全局配置"
        : "未设置"
      : "全局配置";

  const hasAdvancedOverrides =
    Boolean(sshCommand.trim()) ||
    Boolean(gpgSign.trim()) ||
    Boolean(signingKey.trim());

  const globalPullLabel =
    bundle?.global.pullRebase === "true"
      ? "true (Rebase)"
      : bundle?.global.pullRebase === "false"
      ? "false (Merge)"
      : "Git 默认";

  const globalCrlfLabel =
    bundle?.global.autoCrlf === "true"
      ? "true"
      : bundle?.global.autoCrlf === "input"
      ? "input"
      : bundle?.global.autoCrlf === "false"
      ? "false"
      : "Git 默认";

  const globalBoolLabel = (val?: string | null) =>
    val === "true" ? "true" : val === "false" ? "false" : "Git 默认";

  return (
    <div
      className="fixed inset-0 z-50 bg-[#0f172a]/35 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl bg-white border border-[#cbd5e1] rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[88vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3.5 bg-[#f8fafc] border-b border-[#e2e8f0] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-[#0284c7] text-white flex items-center justify-center shrink-0">
              <Settings className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[14px] font-semibold text-[#0b1c30]">
                Git 配置
              </h2>
              <p className="text-[11px] text-[#64748b] truncate">
                当前仓库配置 (.git/config) 优先于全局配置 (~/.gitconfig)，留空即继承全局
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded hover:bg-[#e2e8f0] text-[#64748b] cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scope Tabs */}
        <div className="px-5 pt-2.5 bg-[#f8fafc] border-b border-[#e2e8f0] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-1">
            {repo && (
              <button
                onClick={() => requestScopeOrDistroSwitch("local", globalDistro)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-t-md text-[12px] font-medium border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                  scope === "local"
                    ? "bg-white border-[#0284c7] text-[#0284c7]"
                    : "border-transparent text-[#64748b] hover:text-[#0b1c30]"
                }`}
              >
                <FolderGit2 className="w-3.5 h-3.5" />
                <span>当前仓库 ({repo.name})</span>
              </button>
            )}
            <button
              onClick={() => requestScopeOrDistroSwitch("global", globalDistro)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-t-md text-[12px] font-medium border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                scope === "global"
                  ? "bg-white border-[#0284c7] text-[#0284c7]"
                  : "border-transparent text-[#64748b] hover:text-[#0b1c30]"
              }`}
            >
              <Globe className="w-3.5 h-3.5" />
              <span>全局默认 (--global)</span>
            </button>
          </div>

          {scope === "global" && (
            <div className="flex items-center gap-1.5 pb-1.5 shrink-0">
              <TerminalSquare className="w-3.5 h-3.5 text-[#64748b]" />
              <select
                value={globalDistro}
                onChange={(e) =>
                  requestScopeOrDistroSwitch("global", e.target.value)
                }
                className="px-2 py-1 rounded bg-white border border-[#cbd5e1] text-[11px] font-medium text-[#0b1c30] outline-none focus:border-[#0284c7]"
              >
                <option value="">Windows 本机 Git</option>
                {distros.map((d) => (
                  <option key={d.name} value={d.name}>
                    WSL2 · {d.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* Unsaved Switch Guard Banner */}
        {pendingSwitch && (
          <div className="px-5 py-2.5 bg-[#fffbeb] border-b border-[#fde68a] flex items-center justify-between gap-3 text-[12px] text-[#92400e] shrink-0">
            <span className="flex items-center gap-1.5 min-w-0">
              <AlertTriangle className="w-4 h-4 text-[#d97706] shrink-0" />
              <span className="truncate">
                当前有未保存的更改，切换后会丢失。是否先保存？
              </span>
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={saving}
                onClick={async () => {
                  const target = pendingSwitch;
                  const ok = await saveCurrentForm(false);
                  if (ok) {
                    setPendingSwitch(null);
                    setScope(target.nextScope);
                    setGlobalDistro(target.nextDistro);
                    void loadConfig(target.nextScope, target.nextDistro);
                  }
                }}
                className="px-2.5 py-1 rounded bg-[#0284c7] hover:bg-[#0369a1] text-white text-[11px] font-medium cursor-pointer"
              >
                保存并切换
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = pendingSwitch;
                  setPendingSwitch(null);
                  setScope(target.nextScope);
                  setGlobalDistro(target.nextDistro);
                  void loadConfig(target.nextScope, target.nextDistro);
                }}
                className="px-2.5 py-1 rounded bg-white border border-[#fcd34d] hover:bg-[#fef3c7] text-[#92400e] text-[11px] font-medium cursor-pointer"
              >
                放弃并切换
              </button>
              <button
                type="button"
                onClick={() => setPendingSwitch(null)}
                className="px-2 py-1 rounded text-[11px] text-[#64748b] hover:text-[#0b1c30] cursor-pointer"
              >
                取消
              </button>
            </div>
          </div>
        )}

        {/* Body */}
        <div className="p-5 overflow-y-auto flex flex-col gap-4">
          {/* Context Banner */}
          <div
            className={`px-3.5 py-2.5 rounded-lg border text-[12px] flex items-center justify-between gap-3 ${
              isWSLActive
                ? "bg-[#faf5ff] border-[#ddd6fe] text-[#5b21b6]"
                : "bg-[#f0f9ff] border-[#bae6fd] text-[#0369a1]"
            }`}
          >
            <span className="flex items-center gap-2 min-w-0">
              <Info className="w-4 h-4 shrink-0" />
              {scope === "local" ? (
                <span className="truncate">
                  编辑 <strong>{repo?.name}</strong> 独立配置（留空项自动继承{" "}
                  {repo?.isWsl ? `WSL2 · ${repo.distro}` : "Windows"} 全局）
                </span>
              ) : isWSLActive ? (
                <span className="truncate">
                  编辑 WSL2 <strong>{activeDistroName}</strong> 全局配置（~/.gitconfig）
                </span>
              ) : (
                <span className="truncate">
                  编辑 <strong>Windows 本机</strong>全局配置（~/.gitconfig）
                </span>
              )}
            </span>
            {scope === "local" && (
              <button
                type="button"
                onClick={handleClearAllLocal}
                className="flex items-center gap-1 text-[11px] font-medium underline hover:opacity-80 shrink-0 whitespace-nowrap cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                全部恢复全局
              </button>
            )}
          </div>

          {loading ? (
            <div className="py-12 text-center text-xs text-[#64748b]">
              正在读取 Git 配置...
            </div>
          ) : (
            <>
              {/* Group 1: 提交作者身份 */}
              <div className="rounded-lg border border-[#e2e8f0] bg-[#f8fafc]/60 p-3.5 flex flex-col gap-3">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[#0b1c30]">
                  <User className="w-3.5 h-3.5 text-[#0284c7]" />
                  <span>提交作者身份</span>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="flex flex-col gap-1">
                    <div className="h-5 flex items-center justify-between gap-2">
                      <label className="text-[11px] font-medium text-[#475569] whitespace-nowrap">
                        作者名称
                        <span className="ml-1 font-mono text-[10px] text-[#94a3b8]">
                          user.name
                        </span>
                      </label>
                      <SourceBadge
                        scope={scope}
                        localVal={userName}
                        onResetLocal={() => setUserName("")}
                      />
                    </div>
                    <input
                      type="text"
                      value={userName}
                      onChange={(e) => setUserName(e.target.value)}
                      placeholder={
                        scope === "local" && effectiveFallbackName
                          ? `继承 (${effectiveFallbackName})`
                          : "输入作者名称"
                      }
                      className="w-full px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[12px] outline-none"
                    />
                    {scope === "local" && (
                      <div className="text-[10px] text-[#64748b] truncate">
                        全局默认：{bundle?.global.userName || "未设置"}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="h-5 flex items-center justify-between gap-2">
                      <label className="text-[11px] font-medium text-[#475569] whitespace-nowrap">
                        作者邮箱
                        <span className="ml-1 font-mono text-[10px] text-[#94a3b8]">
                          user.email
                        </span>
                      </label>
                      <SourceBadge
                        scope={scope}
                        localVal={userEmail}
                        onResetLocal={() => setUserEmail("")}
                      />
                    </div>
                    <input
                      type="email"
                      value={userEmail}
                      onChange={(e) => setUserEmail(e.target.value)}
                      placeholder={
                        scope === "local" && effectiveFallbackEmail
                          ? `继承 (${effectiveFallbackEmail})`
                          : "you@example.com"
                      }
                      className="w-full px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[12px] outline-none"
                    />
                    {scope === "local" && (
                      <div className="text-[10px] text-[#64748b] truncate">
                        全局默认：{bundle?.global.userEmail || "未设置"}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Group 2: 远程仓库地址 (Local Repo Only — promoted to top-level) */}
              {scope === "local" && repo && (
                <div className="rounded-lg border border-[#e2e8f0] bg-[#f8fafc]/60 p-3.5 flex flex-col gap-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[#0b1c30]">
                      <Link2 className="w-3.5 h-3.5 text-[#0284c7]" />
                      <span>远程仓库 (Remotes)</span>
                      <span className="font-mono text-[11px] font-normal text-[#94a3b8]">
                        ({remotes.length})
                      </span>
                    </div>
                    {!addingRemote && (
                      <button
                        type="button"
                        onClick={() => {
                          setAddingRemote(true);
                          setNewRemoteName(
                            remotes.length === 0 ? "origin" : "upstream"
                          );
                          setNewRemoteUrl("");
                        }}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-[#cbd5e1] hover:border-[#0284c7] hover:text-[#0284c7] text-[11px] font-medium text-[#334155] cursor-pointer transition-colors"
                      >
                        <Plus className="w-3 h-3" />
                        <span>添加远程</span>
                      </button>
                    )}
                  </div>

                  {remotes.length === 0 && !addingRemote ? (
                    <div className="text-[11px] text-[#94a3b8]">
                      当前未配置远程仓库，可点击右上角「添加远程」添加{" "}
                      <code className="font-mono text-[#0b1c30]">origin</code>。
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {remotes.map((r) => {
                        const orig = (r.pushUrl || r.fetchUrl || "").trim();
                        const val = remoteDrafts[r.name] ?? "";
                        const isRemoteDirty = val.trim() !== orig && val.trim() !== "";
                        const sshSuggestion = httpsToSshUrl(val);
                        const isSsh =
                          val.toLowerCase().startsWith("git@") ||
                          val.toLowerCase().startsWith("ssh://");
                        const busyThis = remoteBusyName === r.name;
                        const confirmingDelete = confirmRemoveRemote === r.name;

                        return (
                          <div
                            key={r.name}
                            className="flex flex-col gap-1"
                          >
                            <div className="flex items-center gap-1.5">
                              <span className="px-2 py-1 rounded bg-white border border-[#e2e8f0] font-mono text-[11px] font-semibold text-[#0b1c30] shrink-0">
                                {r.name}
                              </span>
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold shrink-0 ${
                                  isSsh
                                    ? "bg-[#dcfce7] text-[#15803d]"
                                    : "bg-[#fef3c7] text-[#b45309]"
                                }`}
                              >
                                {isSsh ? "SSH" : "HTTPS"}
                              </span>
                              <input
                                type="text"
                                value={val}
                                onChange={(e) =>
                                  setRemoteDrafts((d) => ({
                                    ...d,
                                    [r.name]: e.target.value,
                                  }))
                                }
                                className={`flex-1 px-2.5 py-1 rounded bg-white border text-[11px] font-mono outline-none ${
                                  isRemoteDirty
                                    ? "border-[#0284c7] ring-1 ring-[#bae6fd]"
                                    : "border-[#cbd5e1] focus:border-[#0284c7]"
                                }`}
                              />
                              {sshSuggestion && (
                                <button
                                  type="button"
                                  disabled={busyThis}
                                  onClick={() => {
                                    setRemoteDrafts((d) => ({
                                      ...d,
                                      [r.name]: sshSuggestion,
                                    }));
                                    void handleSaveRemote(r.name, sshSuggestion);
                                  }}
                                  className="px-2 py-1 rounded bg-[#f0f9ff] border border-[#bae6fd] hover:bg-[#e0f2fe] text-[#0369a1] text-[11px] font-medium shrink-0 whitespace-nowrap cursor-pointer"
                                >
                                  转为 SSH
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={busyThis || !val.trim() || !isRemoteDirty}
                                onClick={() => void handleSaveRemote(r.name, val)}
                                className={`px-2 py-1 rounded border text-[11px] font-medium shrink-0 whitespace-nowrap cursor-pointer disabled:opacity-45 ${
                                  isRemoteDirty
                                    ? "bg-[#0284c7] border-[#0284c7] text-white hover:bg-[#0369a1]"
                                    : "bg-white border-[#cbd5e1] text-[#334155] hover:bg-[#f8fafc]"
                                }`}
                              >
                                更新
                              </button>
                              {confirmingDelete ? (
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    disabled={busyThis}
                                    onClick={() => void handleRemoveRemote(r.name)}
                                    className="px-2 py-1 rounded bg-[#dc2626] hover:bg-[#b91c1c] text-white text-[11px] font-medium cursor-pointer"
                                  >
                                    确认删除
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmRemoveRemote(null)}
                                    className="px-1.5 py-1 rounded bg-white border border-[#cbd5e1] text-[11px] text-[#64748b] hover:text-[#0b1c30] cursor-pointer"
                                  >
                                    取消
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  disabled={busyThis}
                                  title={`删除远程 ${r.name}`}
                                  onClick={() => setConfirmRemoveRemote(r.name)}
                                  className="p-1 rounded text-[#94a3b8] hover:text-[#dc2626] hover:bg-[#fef2f2] cursor-pointer shrink-0 transition-colors"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {addingRemote && (
                    <div className="pt-1.5 border-t border-[#e2e8f0] flex items-center gap-1.5">
                      <input
                        type="text"
                        value={newRemoteName}
                        onChange={(e) => setNewRemoteName(e.target.value)}
                        placeholder="名称 (如 upstream)"
                        className="w-28 px-2 py-1 rounded bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[11px] font-mono outline-none shrink-0"
                      />
                      <input
                        type="text"
                        value={newRemoteUrl}
                        onChange={(e) => setNewRemoteUrl(e.target.value)}
                        placeholder="git@github.com:user/repo.git 或 https://..."
                        className="flex-1 px-2.5 py-1 rounded bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[11px] font-mono outline-none"
                      />
                      <button
                        type="button"
                        disabled={
                          !newRemoteName.trim() ||
                          !newRemoteUrl.trim() ||
                          remoteBusyName !== null
                        }
                        onClick={() =>
                          void handleSaveRemote(newRemoteName, newRemoteUrl)
                        }
                        className="px-2.5 py-1 rounded bg-[#0284c7] hover:bg-[#0369a1] disabled:opacity-40 text-white text-[11px] font-medium shrink-0 cursor-pointer"
                      >
                        添加
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setAddingRemote(false);
                          setNewRemoteName("");
                          setNewRemoteUrl("");
                        }}
                        className="px-2 py-1 rounded bg-white border border-[#cbd5e1] text-[11px] text-[#64748b] hover:text-[#0b1c30] shrink-0 cursor-pointer"
                      >
                        取消
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Group 3: 拉取、推送与文件行为 */}
              <div className="rounded-lg border border-[#e2e8f0] bg-[#f8fafc]/60 p-3.5 flex flex-col gap-3">
                <div className="text-[12px] font-semibold text-[#0b1c30]">
                  拉取、推送与文件行为
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="flex flex-col gap-1">
                    <div className="h-5 flex items-center justify-between gap-2">
                      <label className="text-[11px] font-medium text-[#475569] whitespace-nowrap">
                        Pull 策略
                        <span className="ml-1 font-mono text-[10px] text-[#94a3b8]">
                          pull.rebase
                        </span>
                      </label>
                      <SourceBadge
                        scope={scope}
                        localVal={pullRebase}
                        onResetLocal={() => setPullRebase("")}
                      />
                    </div>
                    <select
                      value={pullRebase}
                      onChange={(e) => setPullRebase(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[12px] outline-none"
                    >
                      <option value="">
                        {scope === "local"
                          ? `继承全局 (${globalPullLabel})`
                          : "未设置 (Git 默认)"}
                      </option>
                      <option value="false">false (Merge 合并)</option>
                      <option value="true">true (Rebase 变基)</option>
                    </select>
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="h-5 flex items-center justify-between gap-2">
                      <label className="text-[11px] font-medium text-[#475569] whitespace-nowrap">
                        换行符转换
                        <span className="ml-1 font-mono text-[10px] text-[#94a3b8]">
                          core.autocrlf
                        </span>
                      </label>
                      <SourceBadge
                        scope={scope}
                        localVal={autoCrlf}
                        onResetLocal={() => setAutoCrlf("")}
                      />
                    </div>
                    <select
                      value={autoCrlf}
                      onChange={(e) => setAutoCrlf(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[12px] outline-none"
                    >
                      <option value="">
                        {scope === "local"
                          ? `继承全局 (${globalCrlfLabel})`
                          : "未设置 (Git 默认)"}
                      </option>
                      <option value="true">true (Windows 检出转 CRLF)</option>
                      <option value="input">input (提交转 LF，WSL2 推荐)</option>
                      <option value="false">false (不自动转换)</option>
                    </select>
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="h-5 flex items-center justify-between gap-2">
                      <label className="text-[11px] font-medium text-[#475569] whitespace-nowrap">
                        文件权限跟踪
                        <span className="ml-1 font-mono text-[10px] text-[#94a3b8]">
                          core.filemode
                        </span>
                      </label>
                      <SourceBadge
                        scope={scope}
                        localVal={fileMode}
                        onResetLocal={() => setFileMode("")}
                      />
                    </div>
                    <select
                      value={fileMode}
                      onChange={(e) => setFileMode(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[12px] outline-none"
                    >
                      <option value="">
                        {scope === "local"
                          ? `继承全局 (${globalBoolLabel(bundle?.global.fileMode)})`
                          : "未设置 (Git 默认)"}
                      </option>
                      <option value="false">false (忽略 chmod 变更，跨平台推荐)</option>
                      <option value="true">true (跟踪可执行权限位)</option>
                    </select>
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="h-5 flex items-center justify-between gap-2">
                      <label className="text-[11px] font-medium text-[#475569] whitespace-nowrap">
                        忽略文件名大小写
                        <span className="ml-1 font-mono text-[10px] text-[#94a3b8]">
                          core.ignorecase
                        </span>
                      </label>
                      <SourceBadge
                        scope={scope}
                        localVal={ignoreCase}
                        onResetLocal={() => setIgnoreCase("")}
                      />
                    </div>
                    <select
                      value={ignoreCase}
                      onChange={(e) => setIgnoreCase(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[12px] outline-none"
                    >
                      <option value="">
                        {scope === "local"
                          ? `继承全局 (${globalBoolLabel(bundle?.global.ignoreCase)})`
                          : "未设置 (Git 默认)"}
                      </option>
                      <option value="false">false (区分大小写，重命名更准)</option>
                      <option value="true">true (忽略大小写，Windows 默认)</option>
                    </select>
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="h-5 flex items-center justify-between gap-2">
                      <label className="text-[11px] font-medium text-[#475569] whitespace-nowrap">
                        自动关联上游分支
                        <span className="ml-1 font-mono text-[10px] text-[#94a3b8]">
                          push.autoSetupRemote
                        </span>
                      </label>
                      <SourceBadge
                        scope={scope}
                        localVal={pushAutoSetupRemote}
                        onResetLocal={() => setPushAutoSetupRemote("")}
                      />
                    </div>
                    <select
                      value={pushAutoSetupRemote}
                      onChange={(e) => setPushAutoSetupRemote(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[12px] outline-none"
                    >
                      <option value="">
                        {scope === "local"
                          ? `继承全局 (${globalBoolLabel(
                              bundle?.global.pushAutoSetupRemote
                            )})`
                          : "未设置 (Git 默认)"}
                      </option>
                      <option value="true">true (新分支首次 Push 自动建上游，推荐)</option>
                      <option value="false">false (手动指定 -u)</option>
                    </select>
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="h-5 flex items-center justify-between gap-2">
                      <label className="text-[11px] font-medium text-[#475569] whitespace-nowrap">
                        Fetch 自动清理远端
                        <span className="ml-1 font-mono text-[10px] text-[#94a3b8]">
                          fetch.prune
                        </span>
                      </label>
                      <SourceBadge
                        scope={scope}
                        localVal={fetchPrune}
                        onResetLocal={() => setFetchPrune("")}
                      />
                    </div>
                    <select
                      value={fetchPrune}
                      onChange={(e) => setFetchPrune(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[12px] outline-none"
                    >
                      <option value="">
                        {scope === "local"
                          ? `继承全局 (${globalBoolLabel(bundle?.global.fetchPrune)})`
                          : "未设置 (Git 默认)"}
                      </option>
                      <option value="true">true (自动移除远端已删分支，推荐)</option>
                      <option value="false">false (保留旧远程引用)</option>
                    </select>
                  </div>
                </div>

                {scope === "global" && (
                  <div className="flex flex-col gap-1 pt-1">
                    <label className="text-[11px] font-medium text-[#475569]">
                      新建仓库默认分支名
                      <span className="ml-1 font-mono text-[10px] text-[#94a3b8]">
                        init.defaultBranch
                      </span>
                    </label>
                    <input
                      type="text"
                      value={defaultBranch}
                      onChange={(e) => setDefaultBranch(e.target.value)}
                      placeholder="main"
                      className="w-full px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[12px] font-mono outline-none"
                    />
                  </div>
                )}
              </div>

              {/* Group 4: Collapsible Advanced Section */}
              <div className="rounded-lg border border-[#e2e8f0] overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="w-full px-3.5 py-2.5 bg-[#f8fafc] hover:bg-[#f1f5f9] flex items-center justify-between text-[12px] font-medium text-[#334155] cursor-pointer"
                >
                  <span className="flex items-center gap-1.5">
                    {showAdvanced ? (
                      <ChevronDown className="w-3.5 h-3.5 text-[#64748b]" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 text-[#64748b]" />
                    )}
                    <span>高级设置（SSH 密钥 / 提交签名）</span>
                  </span>
                  {!showAdvanced && hasAdvancedOverrides && (
                    <span className="px-1.5 py-0.5 rounded bg-[#e0f2fe] text-[#0369a1] text-[10px] whitespace-nowrap">
                      已自定义
                    </span>
                  )}
                </button>

                {showAdvanced && (
                  <div className="p-3.5 flex flex-col gap-3.5 border-t border-[#e2e8f0] bg-white">
                    {/* GPG Signing */}
                    <div className="grid grid-cols-2 gap-4">
                      <div className="flex flex-col gap-1">
                        <div className="h-5 flex items-center justify-between gap-2">
                          <label className="text-[11px] font-medium text-[#475569] whitespace-nowrap">
                            提交签名
                            <span className="ml-1 font-mono text-[10px] text-[#94a3b8]">
                              commit.gpgsign
                            </span>
                          </label>
                          <SourceBadge
                            scope={scope}
                            localVal={gpgSign}
                            onResetLocal={() => setGpgSign("")}
                          />
                        </div>
                        <select
                          value={gpgSign}
                          onChange={(e) => setGpgSign(e.target.value)}
                          className="w-full px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[12px] outline-none"
                        >
                          <option value="">
                            {scope === "local"
                              ? `继承全局 (${bundle?.global.gpgSign || "false"})`
                              : "未设置 (false)"}
                          </option>
                          <option value="true">true (开启签名)</option>
                          <option value="false">false</option>
                        </select>
                      </div>
                      <div className="flex flex-col gap-1">
                        <div className="h-5 flex items-center justify-between gap-2">
                          <label className="text-[11px] font-medium text-[#475569] whitespace-nowrap">
                            签名密钥
                            <span className="ml-1 font-mono text-[10px] text-[#94a3b8]">
                              user.signingkey
                            </span>
                          </label>
                          <SourceBadge
                            scope={scope}
                            localVal={signingKey}
                            onResetLocal={() => setSigningKey("")}
                          />
                        </div>
                        <input
                          type="text"
                          value={signingKey}
                          onChange={(e) => setSigningKey(e.target.value)}
                          placeholder="可选 GPG/SSH 密钥 ID"
                          className="w-full px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[12px] font-mono outline-none"
                        />
                      </div>
                    </div>

                    {/* SSH Key / core.sshCommand */}
                    <div className="pt-3 border-t border-[#f1f5f9] flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <label className="flex items-center gap-1 text-[11px] font-medium text-[#475569] whitespace-nowrap">
                            <KeyRound className="w-3.5 h-3.5 text-[#0284c7]" />
                            SSH 认证命令
                            <span className="font-mono text-[10px] text-[#94a3b8]">
                              core.sshCommand
                            </span>
                          </label>
                          <SourceBadge
                            scope={scope}
                            localVal={sshCommand}
                            onResetLocal={() => setSshCommand("")}
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => setSshCommand("")}
                          className="text-[11px] text-[#0284c7] hover:underline whitespace-nowrap cursor-pointer"
                        >
                          使用默认 SSH
                        </button>
                      </div>
                      {sshKeys.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {sshKeys.map((k) => {
                            const cmdStr = buildSshCmdForKey(k);
                            const active = sshCommand === cmdStr;
                            return (
                              <button
                                key={`${k.source}:${k.path}`}
                                type="button"
                                onClick={() => setSshCommand(cmdStr)}
                                title={k.path}
                                className={`px-2 py-0.5 rounded text-[11px] font-mono border cursor-pointer transition-colors ${
                                  active
                                    ? "bg-[#e0f2fe] border-[#0284c7] text-[#0369a1] font-semibold"
                                    : "bg-[#f8fafc] border-[#e2e8f0] text-[#334155] hover:border-[#0284c7]"
                                }`}
                              >
                                {k.source === "wsl" ? "WSL: " : "Win: "}
                                {k.name}
                              </button>
                            );
                          })}
                        </div>
                      )}
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={sshCommand}
                          onChange={(e) => {
                            setSshCommand(e.target.value);
                            setSshTestResult(null);
                          }}
                          placeholder="默认（自动使用 ~/.ssh/id_*；WSL2 无密钥时自动回退 Windows OpenSSH）"
                          className="flex-1 px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] focus:border-[#0284c7] text-[11px] font-mono outline-none"
                        />
                        <button
                          type="button"
                          disabled={testingSsh}
                          onClick={handleTestSSH}
                          className="px-3 py-1.5 rounded-md bg-white border border-[#cbd5e1] hover:border-[#0284c7] text-[11px] font-medium text-[#0284c7] disabled:opacity-50 shrink-0 whitespace-nowrap cursor-pointer"
                        >
                          {testingSsh ? "测试中..." : "测试 SSH"}
                        </button>
                      </div>
                      {sshTestResult && (
                        <div
                          className={`px-2.5 py-1.5 rounded text-[11px] font-mono border ${
                            sshTestResult.ok
                              ? "bg-[#f0fdf4] border-[#bbf7d0] text-[#15803d]"
                              : "bg-[#fef2f2] border-[#fecaca] text-[#dc2626]"
                          }`}
                        >
                          {sshTestResult.msg}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Effective Summary */}
              {bundle && (
                <div className="px-3.5 py-2.5 rounded-lg bg-[#f8fafc] border border-[#e2e8f0] text-[12px] text-[#64748b] flex items-center justify-between gap-3">
                  <span className="truncate">
                    当前最终生效身份：
                    <strong className="text-[#0b1c30] ml-1">
                      {previewName || "(未设置)"}{" "}
                      {previewEmail ? `<${previewEmail}>` : ""}
                    </strong>
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded text-[11px] font-medium shrink-0 whitespace-nowrap ${
                      previewNameSource === "当前仓库"
                        ? "bg-[#e0f2fe] text-[#0369a1]"
                        : previewNameSource.startsWith("条件")
                        ? "bg-[#ede9fe] text-[#6d28d9]"
                        : previewNameSource === "全局配置"
                        ? "bg-[#e2e8f0] text-[#475569]"
                        : "bg-[#fef2f2] text-[#dc2626]"
                    }`}
                  >
                    来源：{previewNameSource}
                  </span>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 bg-[#f8fafc] border-t border-[#e2e8f0] flex items-center justify-between gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleOpenConfigFile()}
            title={
              scope === "local"
                ? "在外部编辑器中打开 .git/config"
                : "在外部编辑器中打开 ~/.gitconfig"
            }
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] hover:border-[#0284c7] hover:text-[#0284c7] text-[12px] font-medium text-[#475569] cursor-pointer transition-colors"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>
              {scope === "local" ? "打开 .git/config" : "打开 ~/.gitconfig"}
            </span>
          </button>

          <div className="flex items-center gap-2">
            {hasUnsavedChanges && (
              <span className="px-2 py-0.5 rounded bg-[#fef3c7] text-[#b45309] text-[11px] font-medium">
                有未保存更改
              </span>
            )}
            <button
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-md bg-white border border-[#cbd5e1] hover:bg-[#f1f5f9] text-[12px] font-medium text-[#334155] cursor-pointer"
            >
              取消
            </button>
            <button
              onClick={handleSave}
              disabled={saving || loading}
              className="flex items-center gap-1.5 px-4 py-1.5 rounded-md bg-[#0284c7] hover:bg-[#0369a1] text-white text-[12px] font-medium disabled:opacity-45 cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              {saving
                ? "保存中..."
                : scope === "local"
                ? "保存到当前仓库"
                : "保存到全局配置"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
