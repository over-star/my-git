package watch

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"gitpulse/internal/git"
)

const (
	maxWatchedDirs  = 250
	debounceWindow  = 450 * time.Millisecond
)

var ignoredDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	"dist":         true,
	"build":        true,
	"target":       true,
	".next":        true,
	".nuxt":        true,
	"vendor":       true,
	"__pycache__":  true,
	".venv":        true,
	"venv":         true,
	".idea":        true,
	".vscode":      true,
}

// RepoWatcher watches a single active local repository for working-tree and .git metadata changes.
type RepoWatcher struct {
	opMu     sync.Mutex // serializes Watch/Stop lifecycle transitions
	mu       sync.Mutex
	watcher  *fsnotify.Watcher
	stopCh   chan struct{}
	repoPath string
	onChange func(repoPath string)
}

// NewRepoWatcher creates a RepoWatcher that invokes onChange (debounced) when the watched repo changes.
func NewRepoWatcher(onChange func(repoPath string)) *RepoWatcher {
	return &RepoWatcher{
		onChange: onChange,
	}
}

// Watch switches the watcher to targetPath. Empty or WSL2 paths stop watching.
func (rw *RepoWatcher) Watch(targetPath string) {
	rw.opMu.Lock()
	defer rw.opMu.Unlock()

	rw.stopLocked()

	trimmed := strings.TrimSpace(targetPath)
	if trimmed == "" {
		return
	}
	loc := git.ParseRepoLocation(trimmed)
	if loc.IsWSL || loc.Path == "" {
		return
	}

	w, err := fsnotify.NewWatcher()
	if err != nil {
		return
	}

	rw.addRepoPaths(w, loc.Path)

	stopCh := make(chan struct{})
	rw.mu.Lock()
	rw.watcher = w
	rw.stopCh = stopCh
	rw.repoPath = loc.Path
	rw.mu.Unlock()

	go rw.loop(w, stopCh, loc.Path)
}

// Stop stops any active file system watcher.
func (rw *RepoWatcher) Stop() {
	rw.opMu.Lock()
	defer rw.opMu.Unlock()
	rw.stopLocked()
}

func (rw *RepoWatcher) stopLocked() {
	rw.mu.Lock()
	w := rw.watcher
	stopCh := rw.stopCh
	rw.watcher = nil
	rw.stopCh = nil
	rw.repoPath = ""
	rw.mu.Unlock()

	if stopCh != nil {
		close(stopCh)
	}
	if w != nil {
		_ = w.Close()
	}
}

func resolveGitDirs(root string) []string {
	dotGit := filepath.Join(root, ".git")
	info, err := os.Stat(dotGit)
	if err != nil {
		return nil
	}
	if info.IsDir() {
		return []string{dotGit}
	}
	// Linked worktree: .git is a file containing "gitdir: <path>"
	data, err := os.ReadFile(dotGit)
	if err != nil {
		return nil
	}
	line := strings.TrimSpace(string(data))
	if !strings.HasPrefix(strings.ToLower(line), "gitdir:") {
		return nil
	}
	gitDir := strings.TrimSpace(line[len("gitdir:"):])
	if gitDir == "" {
		return nil
	}
	gitDir = filepath.FromSlash(gitDir)
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Clean(filepath.Join(root, gitDir))
	}
	dirs := []string{gitDir}
	if commonData, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		rel := strings.TrimSpace(string(commonData))
		if rel != "" {
			commonDir := filepath.FromSlash(rel)
			if !filepath.IsAbs(commonDir) {
				commonDir = filepath.Clean(filepath.Join(gitDir, commonDir))
			}
			if commonDir != gitDir {
				dirs = append(dirs, commonDir)
			}
		}
	}
	return dirs
}

func (rw *RepoWatcher) addRepoPaths(w *fsnotify.Watcher, root string) {
	// Watch .git metadata directories (supports both standard repos and linked worktrees)
	for _, gitDir := range resolveGitDirs(root) {
		for _, sub := range []string{
			gitDir,
			filepath.Join(gitDir, "refs"),
			filepath.Join(gitDir, "refs", "heads"),
			filepath.Join(gitDir, "refs", "remotes"),
			filepath.Join(gitDir, "refs", "tags"),
		} {
			if st, err := os.Stat(sub); err == nil && st.IsDir() {
				_ = w.Add(sub)
			}
		}
	}

	// Breadth-first (BFS) walk so shallow/top-level directories are prioritized within maxWatchedDirs
	count := 0
	queue := []string{root}
	for len(queue) > 0 && count < maxWatchedDirs {
		dir := queue[0]
		queue = queue[1:]

		if addErr := w.Add(dir); addErr == nil {
			count++
		}
		if count >= maxWatchedDirs {
			break
		}

		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, d := range entries {
			if !d.IsDir() {
				continue
			}
			if ignoredDirs[d.Name()] {
				continue
			}
			queue = append(queue, filepath.Join(dir, d.Name()))
		}
	}
}

func (rw *RepoWatcher) loop(w *fsnotify.Watcher, stopCh chan struct{}, repoPath string) {
	var timer *time.Timer
	var timerCh <-chan time.Time

	resetTimer := func() {
		if timer == nil {
			timer = time.NewTimer(debounceWindow)
			timerCh = timer.C
		} else {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(debounceWindow)
		}
	}

	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()

	for {
		select {
		case <-stopCh:
			return
		case ev, ok := <-w.Events:
			if !ok {
				return
			}
			if shouldIgnoreEvent(ev) {
				continue
			}
			if ev.Has(fsnotify.Create) {
				if info, err := os.Stat(ev.Name); err == nil && info.IsDir() && !ignoredDirs[filepath.Base(ev.Name)] {
					_ = w.Add(ev.Name)
				}
			}
			resetTimer()
		case _, ok := <-w.Errors:
			if !ok {
				return
			}
		case <-timerCh:
			timerCh = nil
			if rw.onChange != nil {
				rw.onChange(repoPath)
			}
		}
	}
}

func shouldIgnoreEvent(ev fsnotify.Event) bool {
	if ev.Op == fsnotify.Chmod {
		return true
	}
	base := filepath.Base(ev.Name)
	if strings.HasSuffix(base, ".lock") || strings.HasSuffix(base, "~") || strings.HasSuffix(base, ".tmp") {
		return true
	}
	return false
}
