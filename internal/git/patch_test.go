package git

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func initTempRepo(t *testing.T) (context.Context, RepoLocation) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	loc := ParseRepoLocation(dir)

	if _, stderr, err := RunGit(ctx, loc, "init"); err != nil {
		t.Fatalf("git init failed: %s (%v)", stderr, err)
	}
	if _, stderr, err := RunGit(ctx, loc, "config", "user.name", "Test User"); err != nil {
		t.Fatalf("git config user.name failed: %s (%v)", stderr, err)
	}
	if _, stderr, err := RunGit(ctx, loc, "config", "user.email", "test@example.com"); err != nil {
		t.Fatalf("git config user.email failed: %s (%v)", stderr, err)
	}
	if _, stderr, err := RunGit(ctx, loc, "config", "core.autocrlf", "false"); err != nil {
		t.Fatalf("git config core.autocrlf failed: %s (%v)", stderr, err)
	}
	return ctx, loc
}

func writeRepoTestFile(t *testing.T, loc RepoLocation, relPath, content string) {
	t.Helper()
	full := filepath.Join(loc.Path, filepath.FromSlash(relPath))
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("write file %s failed: %v", full, err)
	}
}

func readRepoTestFile(t *testing.T, loc RepoLocation, relPath string) string {
	t.Helper()
	full := filepath.Join(loc.Path, filepath.FromSlash(relPath))
	b, err := os.ReadFile(full)
	if err != nil {
		t.Fatalf("read file %s failed: %v", full, err)
	}
	return string(b)
}

func TestApplyHunkPatch_StageUnstageDiscardHunk(t *testing.T) {
	ctx, loc := initTempRepo(t)

	var base []string
	for i := 1; i <= 20; i++ {
		base = append(base, "line "+string(rune('A'+i-1)))
	}
	initial := strings.Join(base, "\n") + "\n"
	writeRepoTestFile(t, loc, "a.txt", initial)
	if err := StageFile(ctx, loc, "a.txt"); err != nil {
		t.Fatalf("initial stage failed: %v", err)
	}
	if res, err := Commit(ctx, loc, "init", "", false); err != nil || !res.Success {
		t.Fatalf("initial commit failed: %v %+v", err, res)
	}

	// Modify two separated regions -> 2 hunks
	modified := append([]string{}, base...)
	modified[1] = "line B modified"
	modified[18] = "line S modified"
	writeRepoTestFile(t, loc, "a.txt", strings.Join(modified, "\n")+"\n")

	fd, err := GetWorkingDiff(ctx, loc, "a.txt", false, false, false)
	if err != nil {
		t.Fatalf("GetWorkingDiff failed: %v", err)
	}
	if len(fd.Hunks) != 2 {
		t.Fatalf("expected 2 hunks, got %d", len(fd.Hunks))
	}

	// Stage only hunk 0
	if err := ApplyHunkPatch(ctx, loc, "a.txt", false, false, "stage", 0, nil); err != nil {
		t.Fatalf("stage hunk 0 failed: %v", err)
	}

	stagedDiff, err := GetWorkingDiff(ctx, loc, "a.txt", true, false, false)
	if err != nil {
		t.Fatalf("GetWorkingDiff staged failed: %v", err)
	}
	if len(stagedDiff.Hunks) != 1 || !strings.Contains(stagedDiff.Hunks[0].Lines[2].Content, "line B modified") {
		t.Fatalf("unexpected staged diff after staging hunk 0: %+v", stagedDiff.Hunks)
	}

	unstagedDiff, err := GetWorkingDiff(ctx, loc, "a.txt", false, false, false)
	if err != nil {
		t.Fatalf("GetWorkingDiff unstaged failed: %v", err)
	}
	if len(unstagedDiff.Hunks) != 1 {
		t.Fatalf("expected 1 unstaged hunk remaining, got %d", len(unstagedDiff.Hunks))
	}

	// Unstage hunk 0
	if err := ApplyHunkPatch(ctx, loc, "a.txt", true, false, "unstage", 0, nil); err != nil {
		t.Fatalf("unstage hunk 0 failed: %v", err)
	}
	stagedAfterUnstage, err := GetWorkingDiff(ctx, loc, "a.txt", true, false, false)
	if err != nil {
		t.Fatalf("GetWorkingDiff staged after unstage failed: %v", err)
	}
	if len(stagedAfterUnstage.Hunks) != 0 {
		t.Fatalf("expected 0 staged hunks after unstage, got %d", len(stagedAfterUnstage.Hunks))
	}

	// Discard hunk 1
	if err := ApplyHunkPatch(ctx, loc, "a.txt", false, false, "discard", 1, nil); err != nil {
		t.Fatalf("discard hunk 1 failed: %v", err)
	}
	afterDiscard := readRepoTestFile(t, loc, "a.txt")
	if strings.Contains(afterDiscard, "line S modified") {
		t.Fatalf("expected line S modified to be discarded, got:\n%s", afterDiscard)
	}
	if !strings.Contains(afterDiscard, "line B modified") {
		t.Fatalf("expected line B modified to remain, got:\n%s", afterDiscard)
	}
}

func TestApplyHunkPatch_LineLevelStageUnstageDiscard(t *testing.T) {
	ctx, loc := initTempRepo(t)

	initial := "one\ntwo\nthree\nfour\n"
	writeRepoTestFile(t, loc, "b.txt", initial)
	if err := StageFile(ctx, loc, "b.txt"); err != nil {
		t.Fatalf("stage failed: %v", err)
	}
	if res, err := Commit(ctx, loc, "init", "", false); err != nil || !res.Success {
		t.Fatalf("commit failed: %v %+v", err, res)
	}

	// Change two lines inside a single hunk
	writeRepoTestFile(t, loc, "b.txt", "one\ntwo-edited\nthree-edited\nfour\n")
	fd, err := GetWorkingDiff(ctx, loc, "b.txt", false, false, false)
	if err != nil || len(fd.Hunks) != 1 {
		t.Fatalf("unexpected diff: err=%v hunks=%d", err, len(fd.Hunks))
	}

	// Find indices for deleting "two" and adding "two-edited" only
	var sel []int
	for idx, l := range fd.Hunks[0].Lines {
		if (l.Type == "del" && l.Content == "two") || (l.Type == "add" && l.Content == "two-edited") {
			sel = append(sel, idx)
		}
	}
	if len(sel) != 2 {
		t.Fatalf("expected 2 selected lines, got %v (lines=%+v)", sel, fd.Hunks[0].Lines)
	}

	if err := ApplyHunkPatch(ctx, loc, "b.txt", false, false, "stage", 0, sel); err != nil {
		t.Fatalf("stage lines failed: %v", err)
	}

	// Staged blob should have "two-edited" and original "three"
	stagedBlob, _, err := RunGit(ctx, loc, "show", ":b.txt")
	if err != nil {
		t.Fatalf("git show :b.txt failed: %v", err)
	}
	if stagedBlob != "one\ntwo-edited\nthree\nfour\n" {
		t.Fatalf("unexpected staged blob: %q", stagedBlob)
	}

	// Unstage just the addition of "two-edited" (leave deletion of "two" staged? or unstage both)
	stagedFD, err := GetWorkingDiff(ctx, loc, "b.txt", true, false, false)
	if err != nil || len(stagedFD.Hunks) != 1 {
		t.Fatalf("unexpected staged diff: err=%v hunks=%d", err, len(stagedFD.Hunks))
	}
	if err := ApplyHunkPatch(ctx, loc, "b.txt", true, false, "unstage", 0, []int{1, 2}); err != nil {
		t.Fatalf("unstage lines failed: %v", err)
	}
	stagedAfter, _, _ := RunGit(ctx, loc, "show", ":b.txt")
	if stagedAfter != initial {
		t.Fatalf("expected index restored to initial %q, got %q", initial, stagedAfter)
	}

	// Discard only "three" -> "three-edited" change on working tree
	fd2, _ := GetWorkingDiff(ctx, loc, "b.txt", false, false, false)
	var selThree []int
	for idx, l := range fd2.Hunks[0].Lines {
		if (l.Type == "del" && l.Content == "three") || (l.Type == "add" && l.Content == "three-edited") {
			selThree = append(selThree, idx)
		}
	}
	if err := ApplyHunkPatch(ctx, loc, "b.txt", false, false, "discard", 0, selThree); err != nil {
		t.Fatalf("discard lines failed: %v", err)
	}
	gotWork := readRepoTestFile(t, loc, "b.txt")
	if gotWork != "one\ntwo-edited\nthree\nfour\n" {
		t.Fatalf("unexpected working file after line discard: %q", gotWork)
	}
}

func TestApplyHunkPatch_UntrackedAndPartialNewFileUnstage(t *testing.T) {
	ctx, loc := initTempRepo(t)

	// Commit initial seed so HEAD exists
	writeRepoTestFile(t, loc, "seed.txt", "seed\n")
	_ = StageFile(ctx, loc, "seed.txt")
	_, _ = Commit(ctx, loc, "seed", "", false)

	// Untracked file with 4 lines
	writeRepoTestFile(t, loc, "new.txt", "alpha\nbeta\ngamma\ndelta\n")

	// Stage lines 0 and 2 ("alpha", "gamma")
	if err := ApplyHunkPatch(ctx, loc, "new.txt", false, true, "stage", 0, []int{0, 2}); err != nil {
		t.Fatalf("stage untracked lines failed: %v", err)
	}
	stagedBlob, _, err := RunGit(ctx, loc, "show", ":new.txt")
	if err != nil {
		t.Fatalf("git show :new.txt failed: %v", err)
	}
	if stagedBlob != "alpha\ngamma\n" {
		t.Fatalf("expected staged blob alpha\\ngamma\\n, got %q", stagedBlob)
	}

	// Unstage just line 0 ("alpha") from the newly staged file
	if err := ApplyHunkPatch(ctx, loc, "new.txt", true, false, "unstage", 0, []int{0}); err != nil {
		t.Fatalf("unstage partial new file failed: %v", err)
	}
	stagedAfter, _, _ := RunGit(ctx, loc, "show", ":new.txt")
	if stagedAfter != "gamma\n" {
		t.Fatalf("expected staged blob gamma\\n after partial unstage, got %q", stagedAfter)
	}

	// Discard line 1 ("beta") from untracked file via another fresh untracked file
	writeRepoTestFile(t, loc, "scratch.txt", "l1\nl2\nl3\n")
	if err := ApplyHunkPatch(ctx, loc, "scratch.txt", false, true, "discard", 0, []int{1}); err != nil {
		t.Fatalf("discard untracked line failed: %v", err)
	}
	if got := readRepoTestFile(t, loc, "scratch.txt"); got != "l1\nl3\n" {
		t.Fatalf("expected l1\\nl3\\n after untracked discard, got %q", got)
	}
}

func TestApplyHunkPatch_CRLFAndNoNewline(t *testing.T) {
	ctx, loc := initTempRepo(t)

	writeRepoTestFile(t, loc, "crlf.txt", "first\r\nsecond\r\nthird")
	if err := StageFile(ctx, loc, "crlf.txt"); err != nil {
		t.Fatalf("stage failed: %v", err)
	}
	if res, err := Commit(ctx, loc, "init", "", false); err != nil || !res.Success {
		t.Fatalf("commit failed: %v %+v", err, res)
	}

	writeRepoTestFile(t, loc, "crlf.txt", "first\r\nsecond-new\r\nthird-new")
	fd, err := GetWorkingDiff(ctx, loc, "crlf.txt", false, false, false)
	if err != nil || len(fd.Hunks) != 1 {
		t.Fatalf("diff failed: %v", err)
	}
	if err := ApplyHunkPatch(ctx, loc, "crlf.txt", false, false, "stage", 0, nil); err != nil {
		t.Fatalf("stage CRLF no-newline hunk failed: %v", err)
	}
	stagedBlob, _, _ := RunGit(ctx, loc, "show", ":crlf.txt")
	if stagedBlob != "first\r\nsecond-new\r\nthird-new" {
		t.Fatalf("expected exact CRLF no-newline blob, got %q", stagedBlob)
	}
}
