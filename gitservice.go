package main

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"gitpulse/internal/git"
	"gitpulse/internal/store"
	"gitpulse/internal/watch"
)

type GitService struct {
	app        *application.App
	store      *store.Store
	watcher    *watch.RepoWatcher
	remoteOpMu sync.Mutex
	remoteOps  map[string]context.CancelFunc
}

func NewGitService(st *store.Store) *GitService {
	s := &GitService{
		store:     st,
		remoteOps: make(map[string]context.CancelFunc),
	}
	s.watcher = watch.NewRepoWatcher(func(repoPath string) {
		if s.app != nil {
			s.app.Event.Emit("repo:changed", repoPath)
		}
	})
	return s
}

func (s *GitService) WatchRepo(repoPath string) {
	if s.watcher != nil {
		s.watcher.Watch(repoPath)
	}
}

func (s *GitService) StopWatcher() {
	if s.watcher != nil {
		s.watcher.Stop()
	}
}

func (s *GitService) SetApp(app *application.App) {
	s.app = app
}

func (s *GitService) ctx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 30*time.Second)
}

func (s *GitService) longCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 10*time.Minute)
}

func (s *GitService) withCmdEcho(ctx context.Context) context.Context {
	return git.WithCommandObserver(ctx, func(ev git.CommandEvent) {
		if s.app != nil {
			s.app.Event.Emit("git:command", ev)
		}
	})
}

func (s *GitService) opCtx() (context.Context, context.CancelFunc) {
	ctx, cancel := s.ctx()
	return s.withCmdEcho(ctx), cancel
}

func (s *GitService) longOpCtx() (context.Context, context.CancelFunc) {
	ctx, cancel := s.longCtx()
	return s.withCmdEcho(ctx), cancel
}

// --- Dialogs & App State ---

func (s *GitService) PickFolder(title string) (string, error) {
	if s.app == nil {
		return "", nil
	}
	if title == "" {
		title = "Select Folder"
	}
	d := s.app.Dialog.OpenFile().
		SetTitle(title).
		CanChooseDirectories(true).
		CanChooseFiles(false).
		CanCreateDirectories(true)
	if win := s.app.Window.Current(); win != nil {
		d.AttachToWindow(win)
	}
	return d.PromptForSingleSelection()
}

func (s *GitService) GetRecentRepos() []git.RecentRepo {
	return s.store.GetRecentRepos()
}

func (s *GitService) TogglePinRepo(repoPath string) []git.RecentRepo {
	return s.store.TogglePinRepo(repoPath)
}

func (s *GitService) RemoveRecentRepo(repoPath string) []git.RecentRepo {
	return s.store.RemoveRecentRepo(repoPath)
}

func (s *GitService) SaveOpenTabs(tabs []string, active string) {
	s.store.SaveOpenTabs(tabs, active)
}

type SavedTabsState struct {
	Tabs      []string `json:"tabs"`
	ActiveTab string   `json:"activeTab"`
}

func (s *GitService) GetSavedTabs() SavedTabsState {
	tabs, active := s.store.GetOpenTabs()
	return SavedTabsState{Tabs: tabs, ActiveTab: active}
}

func (s *GitService) GetPinnedBranches(repoPath string) []string {
	return s.store.GetPinnedBranches(repoPath)
}

func (s *GitService) TogglePinBranch(repoPath, fullName string) []string {
	return s.store.TogglePinBranch(repoPath, fullName)
}

func (s *GitService) GetLayoutState() store.LayoutState {
	return s.store.GetLayoutState()
}

func (s *GitService) SaveLayoutState(layout store.LayoutState) {
	s.store.SaveLayoutState(layout)
}

func (s *GitService) GetAppSettings() store.AppSettings {
	return s.store.GetAppSettings()
}

func (s *GitService) SaveAppSettings(settings store.AppSettings) store.AppSettings {
	return s.store.SaveAppSettings(settings)
}

// --- WSL2 Discovery & Browsing ---

func (s *GitService) ListWSLDistros() ([]git.WSLDistro, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.ListWSLDistros(ctx)
}

type WSLBrowseResult struct {
	Path    string         `json:"path"`
	Entries []git.WSLEntry `json:"entries"`
}

func (s *GitService) BrowseWSLDir(distro, linuxPath string) (WSLBrowseResult, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	entries, resolved, err := git.BrowseWSLDir(ctx, distro, linuxPath)
	return WSLBrowseResult{Path: resolved, Entries: entries}, err
}

// --- Repository Lifecycle ---

func (s *GitService) OpenRepo(rawPath string) (git.RepoLocation, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	loc, err := git.ValidateGitRepo(ctx, rawPath)
	if err != nil {
		return loc, err
	}
	s.store.RecordOpenRepo(loc)
	return loc, nil
}

func (s *GitService) InitRepo(rawPath string) (git.RepoLocation, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	loc, err := git.InitRepo(ctx, rawPath)
	if err != nil {
		return loc, err
	}
	s.store.RecordOpenRepo(loc)
	return loc, nil
}

func (s *GitService) CloneRepo(cloneID, repoURL, targetParent, folderName string) (git.RepoLocation, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	loc, err := git.CloneRepo(ctx, cloneID, repoURL, targetParent, folderName, func(ev git.CloneProgressEvent) {
		if s.app != nil {
			s.app.Event.Emit("clone:progress", ev)
		}
	})
	if err != nil {
		return loc, err
	}
	s.store.RecordOpenRepo(loc)
	return loc, nil
}

// --- Status, Staging & Diff ---

func (s *GitService) GetStatus(repoPath string, ignoreWhitespace bool) (git.RepoStatus, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	loc := git.ParseRepoLocation(repoPath)
	return git.GetRepoStatusWithOptions(ctx, loc, ignoreWhitespace)
}

func (s *GitService) StageFile(repoPath, relPath string) error {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.StageFile(ctx, git.ParseRepoLocation(repoPath), relPath)
}

func (s *GitService) StageFiles(repoPath string, relPaths []string) error {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.StageFiles(ctx, git.ParseRepoLocation(repoPath), relPaths)
}

func (s *GitService) UnstageFile(repoPath, relPath string) error {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.UnstageFile(ctx, git.ParseRepoLocation(repoPath), relPath)
}

func (s *GitService) UnstageFiles(repoPath string, relPaths []string) error {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.UnstageFiles(ctx, git.ParseRepoLocation(repoPath), relPaths)
}

func (s *GitService) StageAll(repoPath string) error {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.StageAll(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) UnstageAll(repoPath string) error {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.UnstageAll(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) DiscardFile(repoPath, relPath string, isUntracked bool) error {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.DiscardFile(ctx, git.ParseRepoLocation(repoPath), relPath, isUntracked)
}

func (s *GitService) DiscardFiles(repoPath string, tracked, untracked []string) error {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.DiscardFiles(ctx, git.ParseRepoLocation(repoPath), tracked, untracked)
}

func (s *GitService) ApplyHunkPatch(repoPath, relPath string, staged, isUntracked bool, action string, hunkIndex int, lineIndices []int) error {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.ApplyHunkPatch(ctx, git.ParseRepoLocation(repoPath), relPath, staged, isUntracked, action, hunkIndex, lineIndices)
}

func (s *GitService) GetWorkingDiff(repoPath, relPath string, staged, isUntracked, ignoreWhitespace bool) (git.FileDiff, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.GetWorkingDiff(ctx, git.ParseRepoLocation(repoPath), relPath, staged, isUntracked, ignoreWhitespace)
}

func (s *GitService) GetImageDiffData(repoPath, relPath string, staged, isUntracked bool, commitHash string) (git.ImageDiffData, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.GetImageDiffData(ctx, git.ParseRepoLocation(repoPath), relPath, staged, isUntracked, commitHash)
}

// --- Commits & History ---

func (s *GitService) Commit(repoPath, summary, description string, amend bool) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.Commit(ctx, git.ParseRepoLocation(repoPath), summary, description, amend)
}

type LastCommitMessage struct {
	Summary     string `json:"summary"`
	Description string `json:"description"`
}

func (s *GitService) GetLastCommitMessage(repoPath string) (LastCommitMessage, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	sum, desc, err := git.GetLastCommitMessage(ctx, git.ParseRepoLocation(repoPath))
	return LastCommitMessage{Summary: sum, Description: desc}, err
}

func (s *GitService) GetRecentCommitMessages(repoPath string, limit int) ([]git.RecentCommitMessage, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.GetRecentCommitMessages(ctx, git.ParseRepoLocation(repoPath), limit)
}

func (s *GitService) GetMergeCommitMessage(repoPath string) (LastCommitMessage, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	sum, desc, err := git.GetMergeCommitMessage(ctx, git.ParseRepoLocation(repoPath))
	return LastCommitMessage{Summary: sum, Description: desc}, err
}

func (s *GitService) GetCommitHistory(repoPath, branch, search string, skip, limit int) (git.CommitPage, error) {
	ctx, cancel := s.longCtx()
	defer cancel()
	return git.GetCommitHistory(ctx, git.ParseRepoLocation(repoPath), branch, search, skip, limit)
}

func (s *GitService) GetCommitHistoryWithOptions(repoPath, branch, search string, skip, limit int, topoOrder, firstParent bool) (git.CommitPage, error) {
	ctx, cancel := s.longCtx()
	defer cancel()
	return git.GetCommitHistoryWithOptions(
		ctx,
		git.ParseRepoLocation(repoPath),
		branch,
		search,
		skip,
		limit,
		git.CommitHistoryOptions{
			TopoOrder:   topoOrder,
			FirstParent: firstParent,
		},
	)
}

func (s *GitService) GetCommitDetail(repoPath, hash string) (git.CommitDetail, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.GetCommitDetail(ctx, git.ParseRepoLocation(repoPath), hash)
}

func (s *GitService) GetCommitFileDiff(repoPath, hash, relPath string, ignoreWhitespace bool) (git.FileDiff, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.GetCommitFileDiff(ctx, git.ParseRepoLocation(repoPath), hash, relPath, ignoreWhitespace)
}

func (s *GitService) RevertCommit(repoPath, hash string, isMerge bool) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.RevertCommit(ctx, git.ParseRepoLocation(repoPath), hash, isMerge)
}

func (s *GitService) CherryPickCommit(repoPath, hash string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.CherryPickCommit(ctx, git.ParseRepoLocation(repoPath), hash)
}

func (s *GitService) ResetToCommit(repoPath, hash, mode string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.ResetToCommit(ctx, git.ParseRepoLocation(repoPath), hash, mode)
}

func (s *GitService) GetCommitTree(repoPath, hash string) ([]git.CommitTreeEntry, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.GetCommitTree(ctx, git.ParseRepoLocation(repoPath), hash)
}

func (s *GitService) GetCommitFileContent(repoPath, hash, relPath string) (git.CommitFileContent, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.GetCommitFileContent(ctx, git.ParseRepoLocation(repoPath), hash, relPath)
}

// --- Branches, Tags & Stashes ---

func (s *GitService) ListBranches(repoPath string) ([]git.BranchInfo, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.ListBranches(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) CheckoutBranch(repoPath, branchName string, isRemote bool) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.CheckoutBranch(ctx, git.ParseRepoLocation(repoPath), branchName, isRemote)
}

func (s *GitService) CreateBranch(repoPath, name, startPoint string, checkout bool) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.CreateBranch(ctx, git.ParseRepoLocation(repoPath), name, startPoint, checkout)
}

func (s *GitService) MergeBranch(repoPath, branchName string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.MergeBranch(ctx, git.ParseRepoLocation(repoPath), branchName)
}

func (s *GitService) RebaseBranch(repoPath, ontoBranch string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.RebaseBranch(ctx, git.ParseRepoLocation(repoPath), ontoBranch)
}

func (s *GitService) DeleteBranch(repoPath, name string, force bool) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	res, err := git.DeleteBranch(ctx, git.ParseRepoLocation(repoPath), name, force)
	if err == nil && res.Success {
		s.store.RemovePinnedBranch(repoPath, "refs/heads/"+strings.TrimSpace(name))
	}
	return res, err
}

func (s *GitService) RenameBranch(repoPath, oldName, newName string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	res, err := git.RenameBranch(ctx, git.ParseRepoLocation(repoPath), oldName, newName)
	if err == nil && res.Success {
		s.store.RenamePinnedBranch(
			repoPath,
			"refs/heads/"+strings.TrimSpace(oldName),
			"refs/heads/"+strings.TrimSpace(newName),
		)
	}
	return res, err
}

func (s *GitService) DeleteRemoteBranch(repoPath, remoteBranch string) (git.OpResult, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	res, err := git.DeleteRemoteBranch(ctx, git.ParseRepoLocation(repoPath), remoteBranch)
	if err == nil && res.Success {
		s.store.RemovePinnedBranch(repoPath, "refs/remotes/"+strings.TrimSpace(remoteBranch))
	}
	return res, err
}

func (s *GitService) ListTags(repoPath string) ([]git.TagInfo, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.ListTags(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) CreateTag(repoPath, name, target, message string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.CreateTag(ctx, git.ParseRepoLocation(repoPath), name, target, message)
}

func (s *GitService) CheckoutTag(repoPath, tagName string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.CheckoutTag(ctx, git.ParseRepoLocation(repoPath), tagName)
}

func (s *GitService) DeleteTag(repoPath, name string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.DeleteTag(ctx, git.ParseRepoLocation(repoPath), name)
}

func (s *GitService) PushTag(repoPath, remoteName, tagName string) (git.OpResult, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	return git.PushTag(ctx, git.ParseRepoLocation(repoPath), remoteName, tagName)
}

func (s *GitService) DeleteRemoteTag(repoPath, remoteName, tagName string) (git.OpResult, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	return git.DeleteRemoteTag(ctx, git.ParseRepoLocation(repoPath), remoteName, tagName)
}

func (s *GitService) ListStashes(repoPath string) ([]git.StashItem, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.ListStashes(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) StashPush(repoPath, message string, includeUntracked bool) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.StashPush(ctx, git.ParseRepoLocation(repoPath), message, includeUntracked)
}

func (s *GitService) StashApply(repoPath, ref string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.StashApply(ctx, git.ParseRepoLocation(repoPath), ref)
}

func (s *GitService) StashPop(repoPath, ref string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.StashPop(ctx, git.ParseRepoLocation(repoPath), ref)
}

func (s *GitService) StashDrop(repoPath, ref string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.StashDrop(ctx, git.ParseRepoLocation(repoPath), ref)
}

// --- Worktrees ---

func (s *GitService) ListWorktrees(repoPath string) ([]git.WorktreeInfo, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.ListWorktrees(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) AddWorktree(repoPath, targetPath, branch, baseRef string, createBranch, detach, force bool) (git.AddWorktreeResult, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	return git.AddWorktree(ctx, git.ParseRepoLocation(repoPath), targetPath, branch, baseRef, createBranch, detach, force)
}

func (s *GitService) RemoveWorktree(repoPath, worktreePath string, force bool) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.RemoveWorktree(ctx, git.ParseRepoLocation(repoPath), worktreePath, force)
}

func (s *GitService) LockWorktree(repoPath, worktreePath, reason string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.LockWorktree(ctx, git.ParseRepoLocation(repoPath), worktreePath, reason)
}

func (s *GitService) UnlockWorktree(repoPath, worktreePath string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.UnlockWorktree(ctx, git.ParseRepoLocation(repoPath), worktreePath)
}

func (s *GitService) PruneWorktrees(repoPath string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.PruneWorktrees(ctx, git.ParseRepoLocation(repoPath))
}

// --- Remote Sync & Conflict Resolution ---

func (s *GitService) registerRemoteOp(opID string, cancel context.CancelFunc) func() {
	id := strings.TrimSpace(opID)
	if id == "" || cancel == nil {
		return func() {}
	}
	s.remoteOpMu.Lock()
	if s.remoteOps == nil {
		s.remoteOps = make(map[string]context.CancelFunc)
	}
	s.remoteOps[id] = cancel
	s.remoteOpMu.Unlock()
	return func() {
		s.remoteOpMu.Lock()
		delete(s.remoteOps, id)
		s.remoteOpMu.Unlock()
	}
}

func (s *GitService) emitRemoteProgress(ev git.RemoteProgressEvent) {
	if s.app != nil {
		s.app.Event.Emit("remote:progress", ev)
	}
}

func (s *GitService) CancelRemoteOp(opID string) bool {
	id := strings.TrimSpace(opID)
	s.remoteOpMu.Lock()
	defer s.remoteOpMu.Unlock()
	if id == "" {
		cancelled := false
		for k, fn := range s.remoteOps {
			fn()
			delete(s.remoteOps, k)
			cancelled = true
		}
		return cancelled
	}
	if fn, ok := s.remoteOps[id]; ok {
		fn()
		delete(s.remoteOps, id)
		return true
	}
	return false
}

func (s *GitService) Fetch(repoPath string) (git.OpResult, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	return git.Fetch(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) FetchWithProgress(opID, repoPath string) (git.OpResult, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	cleanup := s.registerRemoteOp(opID, cancel)
	defer cleanup()
	return git.FetchWithProgress(ctx, git.ParseRepoLocation(repoPath), opID, s.emitRemoteProgress)
}

func (s *GitService) Pull(repoPath string) (git.OpResult, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	return git.Pull(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) PullWithProgress(opID, repoPath string) (git.OpResult, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	cleanup := s.registerRemoteOp(opID, cancel)
	defer cleanup()
	return git.PullWithProgress(ctx, git.ParseRepoLocation(repoPath), opID, s.emitRemoteProgress)
}

func (s *GitService) Push(repoPath string) (git.OpResult, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	return git.Push(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) PushWithOptions(repoPath string, forceWithLease, setUpstream bool) (git.OpResult, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	return git.PushWithOptions(ctx, git.ParseRepoLocation(repoPath), forceWithLease, setUpstream)
}

func (s *GitService) PushWithProgress(opID, repoPath string, forceWithLease, setUpstream bool) (git.OpResult, error) {
	ctx, cancel := s.longOpCtx()
	defer cancel()
	cleanup := s.registerRemoteOp(opID, cancel)
	defer cleanup()
	return git.PushWithOptionsProgress(ctx, git.ParseRepoLocation(repoPath), opID, forceWithLease, setUpstream, s.emitRemoteProgress)
}

func (s *GitService) ListRemotes(repoPath string) ([]git.RemoteInfo, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.ListRemotes(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) SetRemoteURL(repoPath, name, newURL string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.SetRemoteURL(ctx, git.ParseRepoLocation(repoPath), name, newURL)
}

func (s *GitService) RemoveRemote(repoPath, name string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.RemoveRemote(ctx, git.ParseRepoLocation(repoPath), name)
}

func (s *GitService) OpenGitConfigFile(repoPath, scope, distro string) error {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.OpenGitConfigFile(ctx, repoPath, scope, distro)
}

func (s *GitService) SetBranchUpstream(repoPath, localBranch, remoteName, remoteBranch string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.SetBranchUpstream(ctx, git.ParseRepoLocation(repoPath), localBranch, remoteName, remoteBranch)
}

func (s *GitService) GetConflictFile(repoPath, relPath string) (git.ConflictFileContent, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.GetConflictFile(ctx, git.ParseRepoLocation(repoPath), relPath)
}

func (s *GitService) SaveResolvedConflict(repoPath, relPath, content string, markResolved bool) error {
	ctx, cancel := s.opCtx()
	defer cancel()
	loc := git.ParseRepoLocation(repoPath)
	if err := git.WriteRepoFile(ctx, loc, relPath, content); err != nil {
		return err
	}
	if markResolved {
		return git.StageFile(ctx, loc, relPath)
	}
	return nil
}

func (s *GitService) ResolveConflictSide(repoPath, relPath, side string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.ResolveConflictSide(ctx, git.ParseRepoLocation(repoPath), relPath, side)
}

func (s *GitService) AbortMerge(repoPath string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.AbortMerge(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) ContinueInProgressOp(repoPath string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.ContinueInProgressOp(ctx, git.ParseRepoLocation(repoPath))
}

func (s *GitService) SkipRebase(repoPath string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.SkipRebase(ctx, git.ParseRepoLocation(repoPath))
}

// --- OS Integration ---

func (s *GitService) OpenInExplorer(repoPath, relPath string) error {
	return git.OpenInExplorer(git.ParseRepoLocation(repoPath), relPath)
}

func (s *GitService) OpenInTerminal(repoPath string) error {
	return git.OpenInTerminal(git.ParseRepoLocation(repoPath))
}

func (s *GitService) OpenInEditor(repoPath, relPath string) error {
	return git.OpenInEditor(git.ParseRepoLocation(repoPath), relPath)
}

// --- Window Controls ---

func (s *GitService) MinimizeWindow() {
	if s.app != nil {
		if w := s.app.Window.Current(); w != nil {
			w.Minimise()
		}
	}
}

func (s *GitService) ToggleMaximizeWindow() {
	if s.app != nil {
		if w := s.app.Window.Current(); w != nil {
			w.ToggleMaximise()
		}
	}
}

func (s *GitService) CloseWindow() {
	if s.app != nil {
		if w := s.app.Window.Current(); w != nil {
			w.Close()
		}
	}
}

func (s *GitService) GetGitGlobalVersion() string {
	ctx, cancel := s.ctx()
	defer cancel()
	out, _, err := git.RunGitInDir(ctx, git.RepoLocation{}, "--version")
	if err != nil {
		return "git unavailable"
	}
	return strings.TrimPrefix(strings.TrimSpace(out), "git version ")
}

func (s *GitService) GetGitConfig(repoPath, distroOverride string) (git.GitConfigBundle, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	return git.GetGitConfig(ctx, repoPath, distroOverride)
}

func (s *GitService) SaveGitConfig(upd git.GitConfigUpdate) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.SaveGitConfig(ctx, upd)
}

func (s *GitService) SetRepoConfigKey(repoPath, key, value string) (git.OpResult, error) {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.SetRepoConfigKey(ctx, repoPath, key, value)
}

func (s *GitService) ListSSHKeys(repoPath, distroOverride string) []git.SSHKeyInfo {
	ctx, cancel := s.ctx()
	defer cancel()
	distro := strings.TrimSpace(distroOverride)
	if distro == "" && strings.TrimSpace(repoPath) != "" {
		loc := git.ParseRepoLocation(repoPath)
		if loc.IsWSL {
			distro = loc.Distro
		}
	}
	return git.ListSSHKeys(ctx, distro)
}

func (s *GitService) TestSSHConnection(repoPath, sshCommand, distroOverride string) git.OpResult {
	ctx, cancel := s.opCtx()
	defer cancel()
	return git.TestSSHConnection(ctx, repoPath, sshCommand, distroOverride)
}
