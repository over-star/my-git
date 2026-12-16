package git

import (
	"context"
	"path/filepath"
	"testing"
)

func TestRemoteProgressAndCancel(t *testing.T) {
	ctx := context.Background()
	bareDir := filepath.Join(t.TempDir(), "remote.git")
	bareLoc := ParseRepoLocation(bareDir)
	if _, stderr, err := RunGitInDir(ctx, bareLoc, "init", "--bare", bareDir); err != nil {
		t.Fatalf("git init --bare failed: %s (%v)", stderr, err)
	}

	_, workLoc := initTempRepo(t)
	writeRepoTestFile(t, workLoc, "hello.txt", "hello world\n")
	if err := StageFile(ctx, workLoc, "hello.txt"); err != nil {
		t.Fatalf("stage failed: %v", err)
	}
	if res, err := Commit(ctx, workLoc, "initial", "", false); err != nil || !res.Success {
		t.Fatalf("commit failed: %v %+v", err, res)
	}
	if res, err := SetRemoteURL(ctx, workLoc, "origin", bareDir); err != nil || !res.Success {
		t.Fatalf("SetRemoteURL failed: %v %+v", err, res)
	}

	var pushEvents []RemoteProgressEvent
	pushRes, err := PushWithOptionsProgress(ctx, workLoc, "op-push-1", false, true, func(ev RemoteProgressEvent) {
		pushEvents = append(pushEvents, ev)
	})
	if err != nil || !pushRes.Success {
		t.Fatalf("PushWithOptionsProgress failed: err=%v res=%+v", err, pushRes)
	}
	if len(pushEvents) < 2 || !pushEvents[len(pushEvents)-1].Done || pushEvents[len(pushEvents)-1].Percent != 100 {
		t.Fatalf("expected initial and final completed progress events, got: %+v", pushEvents)
	}

	var fetchEvents []RemoteProgressEvent
	fetchRes, err := FetchWithProgress(ctx, workLoc, "op-fetch-1", func(ev RemoteProgressEvent) {
		fetchEvents = append(fetchEvents, ev)
	})
	if err != nil || !fetchRes.Success {
		t.Fatalf("FetchWithProgress failed: err=%v res=%+v", err, fetchRes)
	}
	if len(fetchEvents) < 2 || !fetchEvents[len(fetchEvents)-1].Done {
		t.Fatalf("expected fetch progress completion event, got: %+v", fetchEvents)
	}

	// Verify cancelled context cleanly reports ErrorCode=CANCELLED and Done=true
	cancelCtx, cancel := context.WithCancel(ctx)
	cancel()
	var cancelEvents []RemoteProgressEvent
	cancelRes, err := FetchWithProgress(cancelCtx, workLoc, "op-cancel-1", func(ev RemoteProgressEvent) {
		cancelEvents = append(cancelEvents, ev)
	})
	if err != nil {
		t.Fatalf("expected nil error on cancelled remote op, got %v", err)
	}
	if cancelRes.Success || cancelRes.ErrorCode != "CANCELLED" {
		t.Fatalf("expected CANCELLED result, got %+v", cancelRes)
	}
	if len(cancelEvents) == 0 || !cancelEvents[len(cancelEvents)-1].Done || cancelEvents[len(cancelEvents)-1].Error != "CANCELLED" {
		t.Fatalf("expected final CANCELLED progress event, got %+v", cancelEvents)
	}
}

func TestGetConflictFileThreeWayStages(t *testing.T) {
	ctx := context.Background()
	_, workLoc := initTempRepo(t)

	baseText := "line1\nline2\nline3\nline4\nline5\nline6\nline7\n"
	writeRepoTestFile(t, workLoc, "app.txt", baseText)
	if err := StageFile(ctx, workLoc, "app.txt"); err != nil {
		t.Fatalf("stage base failed: %v", err)
	}
	if res, err := Commit(ctx, workLoc, "base", "", false); err != nil || !res.Success {
		t.Fatalf("commit base failed: %v %+v", err, res)
	}

	// Create feature branch with a non-conflicting change on line 6 AND a conflicting change on line 3
	if _, stderr, err := RunGit(ctx, workLoc, "checkout", "-b", "feature"); err != nil {
		t.Fatalf("checkout -b feature failed: %s (%v)", stderr, err)
	}
	theirsText := "line1\nline2\nline3-theirs\nline4\nline5\nline6-theirs\nline7\n"
	writeRepoTestFile(t, workLoc, "app.txt", theirsText)
	if err := StageFile(ctx, workLoc, "app.txt"); err != nil {
		t.Fatalf("stage theirs failed: %v", err)
	}
	if res, err := Commit(ctx, workLoc, "theirs changes", "", false); err != nil || !res.Success {
		t.Fatalf("commit theirs failed: %v %+v", err, res)
	}

	// Switch back to initial branch and make a non-conflicting change on line 1 AND a conflicting change on line 3
	if _, stderr, err := RunGit(ctx, workLoc, "checkout", "-"); err != nil {
		t.Fatalf("checkout - failed: %s (%v)", stderr, err)
	}
	oursText := "line1-ours\nline2\nline3-ours\nline4\nline5\nline6\nline7\n"
	writeRepoTestFile(t, workLoc, "app.txt", oursText)
	if err := StageFile(ctx, workLoc, "app.txt"); err != nil {
		t.Fatalf("stage ours failed: %v", err)
	}
	if res, err := Commit(ctx, workLoc, "ours changes", "", false); err != nil || !res.Success {
		t.Fatalf("commit ours failed: %v %+v", err, res)
	}

	// Merge feature -> produces conflict on line 3, while lines 1 and 6 are auto-merged non-conflicting changes
	mergeRes, err := MergeBranch(ctx, workLoc, "feature")
	if err != nil {
		t.Fatalf("MergeBranch returned unexpected error: %v", err)
	}
	if mergeRes.Success || mergeRes.ErrorCode != "CONFLICT" {
		t.Fatalf("expected CONFLICT merge result, got %+v", mergeRes)
	}

	cf, err := GetConflictFile(ctx, workLoc, "app.txt")
	if err != nil {
		t.Fatalf("GetConflictFile failed: %v", err)
	}
	if !cf.HasBase || !cf.HasOurs || !cf.HasTheirs {
		t.Fatalf("expected all 3 stages to be present, got hasBase=%v hasOurs=%v hasTheirs=%v", cf.HasBase, cf.HasOurs, cf.HasTheirs)
	}
	if cf.BaseContent != baseText {
		t.Fatalf("BaseContent mismatch:\ngot:  %q\nwant: %q", cf.BaseContent, baseText)
	}
	if cf.OursContent != oursText {
		t.Fatalf("OursContent mismatch:\ngot:  %q\nwant: %q", cf.OursContent, oursText)
	}
	if cf.TheirsContent != theirsText {
		t.Fatalf("TheirsContent mismatch:\ngot:  %q\nwant: %q", cf.TheirsContent, theirsText)
	}
	if !cf.HasConflicts || len(cf.Blocks) != 1 {
		t.Fatalf("expected 1 conflict block, got hasConflicts=%v len=%d", cf.HasConflicts, len(cf.Blocks))
	}
}
