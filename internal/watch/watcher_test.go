package watch

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRepoWatcherTriggersOnFileChange(t *testing.T) {
	dir := t.TempDir()
	ch := make(chan string, 4)

	rw := NewRepoWatcher(func(repoPath string) {
		ch <- repoPath
	})
	defer rw.Stop()

	rw.Watch(dir)
	time.Sleep(50 * time.Millisecond)

	if err := os.WriteFile(filepath.Join(dir, "hello.txt"), []byte("world"), 0o644); err != nil {
		t.Fatal(err)
	}

	select {
	case got := <-ch:
		if got != dir {
			t.Fatalf("expected %q, got %q", dir, got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for RepoWatcher callback")
	}
}
