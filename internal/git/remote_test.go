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
