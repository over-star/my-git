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
	rw.Stop()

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

func (rw *RepoWatcher) addRepoPaths(w *fsnotify.Watcher, root string) {
	// Watch .git metadata directories
	gitDir := filepath.Join(root, ".git")
	if info, err := os.Stat(gitDir); err == nil && info.IsDir() {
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

	// Watch working tree directories up to maxWatchedDirs
	count := 0
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return nil
		}
		if p != root && ignoredDirs[d.Name()] {
			return filepath.SkipDir
		}
		if count >= maxWatchedDirs {
			return filepath.SkipAll
		}
		if addErr := w.Add(p); addErr == nil {
			count++
		}
		return nil
	})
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
