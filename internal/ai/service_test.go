package ai

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"gitpulse/internal/git"
	"gitpulse/internal/store"
)

func isolatedService(t *testing.T) *Service {
	t.Helper()
	dir := t.TempDir()
	for _, name := range []string{"AppData", "XDG_CONFIG_HOME", "HOME"} {
		t.Setenv(name, dir)
	}
	cfg, err := os.UserConfigDir()
	if err != nil || !strings.HasPrefix(cfg, dir) {
		t.Fatal("test needs an isolated config dir")
	}
	st, err := store.NewStore()
	if err != nil {
		t.Fatal(err)
	}
	return NewService(st, nil)
}

func configured(t *testing.T, s *Service, base string) Settings {
	t.Helper()
	cfg, err := s.SaveSettings(Settings{Enabled: true, ActiveID: "a", Channels: []Channel{
		{ID: "a", Name: "First", BaseURL: base + "/a/v1/", Key: "test-credential-a", Models: []string{"m1", "m1", "m2"}, Model: "m2"},
		{ID: "b", Name: "Second", BaseURL: base + "/b/v1/chat/completions", Key: "test-credential-b", Model: "m3"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func reply(w http.ResponseWriter, content string) {
	_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]string{"content": content}}}})
}

func TestChannelIsolationAndDiscovery(t *testing.T) {
	s := isolatedService(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		want := map[string]string{"a": "Bearer test-credential-a", "b": "Bearer test-credential-b"}[strings.Split(r.URL.Path, "/")[1]]
		if r.Header.Get("Authorization") != want {
			t.Errorf("wrong authentication on %s", r.URL.Path)
		}
		if r.Method == "GET" && strings.HasSuffix(r.URL.Path, "/v1/models") {
			fmt.Fprint(w, `{"data":[{"id":"m2"},{"id":"m1"},{"id":"m2"},{"id":""}]}`)
			return
		}
		if r.Method != "POST" || r.URL.Path != "/b/v1/chat/completions" {
			t.Errorf("wrong endpoint %s", r.URL.Path)
		}
		var input struct{ Model string }
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.Model != "m3" {
			t.Error("wrong model")
		}
		reply(w, "OK")
	}))
	defer srv.Close()
	cfg := configured(t, s, srv.URL)
	if len(cfg.Channels) != 2 || !cfg.Channels[0].HasKey || len(cfg.Channels[0].Models) != 2 {
		t.Fatalf("channel metadata incorrect")
	}
	public, _ := json.Marshal(cfg)
	stored, _ := json.Marshal(s.store.AIConfig())
	if strings.Contains(string(public)+string(stored), "test-credential") {
		t.Fatal("plaintext key disclosed")
	}
	if persistentKeys {
		st, err := store.NewStore()
		if err != nil {
			t.Fatal(err)
		}
		s = NewService(st, nil)
		if !reflect.DeepEqual(cfg, s.GetSettings()) {
			t.Fatal("settings not persisted")
		}
	}
	for _, ch := range cfg.Channels {
		ids, err := s.ListModels(t.Context(), ch)
		if err != nil || strings.Join(ids, ",") != "m1,m2" {
			t.Fatalf("list: %v %v", ids, err)
		}
	}
	cfg.ActiveID = "b"
	if _, err := s.SaveSettings(cfg); err != nil {
		t.Fatal(err)
	}
	c, _, err := s.active()
	if err != nil || c.ID != "b" || c.Model != "m3" {
		t.Fatalf("active: %+v %v", c, err)
	}
	if err := s.TestConnection(t.Context(), cfg.Channels[1]); err != nil {
		t.Fatal(err)
	}
	// Editing a URL must not carry the old channel key to a new provider.
	cfg.Channels[1].BaseURL = srv.URL + "/other/v1"
	if _, err := s.ListModels(t.Context(), cfg.Channels[1]); err != nil {
		t.Fatal(err)
	}
	cfg.Channels[0].Forget = true
	saved, err := s.SaveSettings(cfg)
	if err != nil || saved.Channels[0].HasKey || saved.Channels[1].HasKey {
		t.Fatalf("failed to remove credentials: %v", err)
	}
	cfg.Enabled = false
	if _, err = s.SaveSettings(cfg); err != nil {
		t.Fatal(err)
	}
	if _, _, err = s.active(); err == nil {
		t.Fatal("disabled service should not connect")
	}
}

func tempRepository(t *testing.T) (string, func(...string) string, func(string, string)) {
	t.Helper()
	dir := t.TempDir()
	run := func(args ...string) string {
		t.Helper()
		out, stderr, err := git.RunGit(t.Context(), git.ParseRepoLocation(dir), args...)
		if err != nil {
			t.Fatalf("git %v: %s %v", args, stderr, err)
		}
		return strings.TrimSpace(out)
	}
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	run("init", "-b", "main")
	run("config", "user.name", "Tester")
	run("config", "user.email", "test@example.invalid")
	run("config", "commit.gpgsign", "false")
	write("main.txt", "base\n")
	run("add", "main.txt")
	run("commit", "-m", "feat: initial sample")
	return dir, run, write
}

func TestPreviewGenerationAndConfirmation(t *testing.T) {
	s := isolatedService(t)
	dir, run, write := tempRepository(t)
	write(".env.local", "password=mustNotLeave\n")
	write("main.txt", "base\nstaged change\napi_key = mustNotLeave\n")
	run("add", "main.txt", ".env.local")
	write("main.txt", "worktree-only\n")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Model    string
			Messages []struct{ Content string }
		}
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || len(input.Messages) != 2 || input.Model != "m2" {
			t.Error("bad chat request")
			return
		}
		system, content := input.Messages[0].Content, input.Messages[1].Content
		if strings.Contains(content, "mustNotLeave") || strings.Contains(content, "worktree-only") || strings.Contains(content, dir) {
			t.Error("unexpected data sent")
		}
		switch {
		case strings.Contains(system, "Conventional Commit"):
			reply(w, "```json\n{\"summary\":\"feat: update sample\",\"description\":\"staged\"}\n```")
		case strings.Contains(system, "findings"):
			reply(w, `{"text":"review","findings":[{"path":"main.txt","line":2,"severity":"low","issue":"issue","suggestion":"fix"}]}`)
		case strings.Contains(system, "merged"):
			reply(w, `{"text":"combined","merged":"  foo()\n  bar()"}`)
		case strings.Contains(system, "工作报告"):
			reply(w, "work report")
		case strings.Contains(system, "target"):
			reply(w, `{"action":"createSwitch","target":"feat/example"}`)
		default:
			reply(w, "explanation")
		}
	}))
	defer srv.Close()
	configured(t, s, srv.URL)
	today := time.Now().Format(time.DateOnly)
	ctx := t.Context()
	cases := []Request{
		{Kind: "commit"}, {Kind: "review"},
		{Kind: "conflict", Conflict: &Conflict{Path: "main.txt", Base: []string{"old"}, Ours: []string{"foo()"}, Theirs: []string{"bar()"}}},
		{Kind: "explain", Diff: &git.FileDiff{Path: "main.txt", Hunks: []git.DiffHunk{{Header: "@@ -1 +1 @@", Lines: []git.DiffLine{{Type: "add", NewLine: 1, Content: "new"}}}}}},
		{Kind: "report", From: today, To: today, Author: "test@example.invalid"},
		{Kind: "plan", Instruction: "新建并切换到 feat/example"},
	}
	for _, r := range cases {
		r.RepoPath = dir
		p, err := s.Preview(ctx, r)
		if err != nil {
			t.Fatalf("%s preview: %v", r.Kind, err)
		}
		if r.Kind == "commit" {
			if !strings.Contains(p.Text, "staged change") || !strings.Contains(p.Text, "[REDACTED]") {
				t.Fatalf("wrong preview %q", p.Text)
			}
			if len(p.Files) != 1 || p.Files[0].Path != "main.txt" || !strings.Contains(p.Files[0].Content, "staged change") || !strings.Contains(p.Files[0].Content, "[REDACTED]") || strings.Contains(p.Files[0].Content, "mustNotLeave") {
				t.Fatalf("wrong preview files %+v", p.Files)
			}
		}
		if r.Kind == "report" && !strings.Contains(p.Text, "initial sample") {
			t.Fatal("missing report commit")
		}
		res, err := s.Generate(ctx, r, p.Stamp)
		if err != nil {
			t.Fatalf("%s generate: %v", r.Kind, err)
		}
		switch r.Kind {
		case "commit":
			if res.Summary != "feat: update sample" {
				t.Fatal(res)
			}
		case "review":
			if len(res.Findings) != 1 || res.Findings[0].Line != 2 {
				t.Fatal(res)
			}
		case "explain":
			if res.Text != "explanation" {
				t.Fatal(res)
			}
		case "conflict":
			if res.Merged == nil || *res.Merged != "  foo()\n  bar()" {
				t.Fatal(res)
			}
		case "report":
			if res.Text != "work report" {
				t.Fatal(res)
			}
		case "plan":
			if res.Plan == nil || !res.Plan.Writes || run("branch", "--show-current") != "main" {
				t.Fatal("command ran without confirmation")
			}
			if _, err = s.ExecutePlan(ctx, dir+"x", res.Plan.ID); err == nil {
				t.Fatal("cross repo plan")
			}
			if _, err = s.ExecutePlan(ctx, dir, res.Plan.ID); err != nil || run("branch", "--show-current") != "feat/example" {
				t.Fatalf("execute: %v", err)
			}
			if _, err = s.ExecutePlan(ctx, dir, res.Plan.ID); err == nil {
				t.Fatal("replayed plan")
			}
		}
	}
	req := Request{Kind: "commit", RepoPath: dir}
	before, err := s.Preview(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	write("main.txt", "other staged content\n")
	run("add", "main.txt")
	if _, err = s.Generate(ctx, req, before.Stamp); err == nil {
		t.Fatal("sent changed data")
	}
}

func TestPlanConstraints(t *testing.T) {
	s := isolatedService(t)
	configured(t, s, "https://example.invalid")
	dir, run, write := tempRepository(t)
	ctx := t.Context()
	for _, a := range []intent{{"reset", "--hard"}, {"switch", "-f"}, {"log", "--all"}, {"stage", "."}, {"stage", "../outside"}, {"create", "--help"}} {
		if _, err := s.makePlan(ctx, dir, a); err == nil {
			t.Errorf("accepted %+v", a)
		}
	}
	write("main.txt", "first\n")
	p, err := s.makePlan(ctx, dir, intent{"stage", "main.txt"})
	if err != nil {
		t.Fatal(err)
	}
	write("main.txt", "other\n")
	if _, err := s.ExecutePlan(ctx, dir, p.ID); err == nil {
		t.Fatal("stale stage plan accepted")
	}
	for _, a := range []intent{{"stage", "main.txt"}, {"unstage", "main.txt"}, {"create", "test/example"}, {"switch", "test/example"}, {"status", ""}} {
		p, err := s.makePlan(ctx, dir, a)
		if err != nil {
			t.Fatalf("%+v: %v", a, err)
		}
		if _, err = s.ExecutePlan(ctx, dir, p.ID); err != nil {
			t.Fatalf("%+v failed: %v", a, err)
		}
	}
	if run("branch", "--show-current") != "test/example" || run("diff", "--cached", "--name-only") != "" {
		t.Fatal("incorrect repository state")
	}
}

func TestInvalidResponsesAndEndpoints(t *testing.T) {
	for _, url := range []string{"http://example.com/v1", "https://account@example.org", "https://example.org?key=bad", "file:///test", ""} {
		if _, err := normalize(Channel{BaseURL: url}); err == nil {
			t.Errorf("accepted %s", url)
		}
	}
	for _, url := range []string{
		"http://localhost:11434/v1",
		"http://127.0.0.1:11434/v1",
		"http://192.168.1.50:11434/v1",
		"http://10.0.0.8:11434/v1",
		"http://172.16.10.2:11434/v1",
		"http://100.64.1.2:11434/v1",
		"http://ollama:11434/v1",
		"http://ollama.local:11434/v1",
		"http://ollama.corp:11434/v1",
	} {
		if _, err := normalize(Channel{BaseURL: url}); err != nil {
			t.Errorf("rejected local/private %s: %v", url, err)
		}
	}
	if _, err := normalize(Channel{BaseURL: "http://ollama.company.com:11434/v1", AllowHTTP: true}); err != nil {
		t.Errorf("rejected explicit allowHttp endpoint: %v", err)
	}
	for _, item := range [][2]string{
		{"commit", `{"summary":"bad\nsecond"}`}, {"review", "{}"}, {"conflict", `{"text":"bad","merged":"<<<<<<< ours"}`},
		{"plan", `{"action":"status","command":"arbitrary"}`}, {"plan", `{"action":"status"} garbage`},
	} {
		if _, err := parseResult(item[0], item[1]); err == nil {
			t.Fatal("accepted malformed response", item)
		}
	}
	req := Request{RepoPath: ".", Kind: "conflict", Conflict: &Conflict{Path: ".env"}}
	if _, err := collect(context.Background(), req); err == nil {
		t.Fatal("allowed secret file")
	}
	reportRes, err := parseResult("report", "### 2026-12-18 日报\n1. **优化** `AITool.tsx` 预览 (abc1234)\n---\n2. 修复问题 #123")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(reportRes.Text, "###") || strings.Contains(reportRes.Text, "**") || strings.Contains(reportRes.Text, "`") || !strings.Contains(reportRes.Text, "1. 优化 AITool.tsx 预览 (abc1234)") || !strings.Contains(reportRes.Text, "2. 修复问题 #123") {
		t.Fatalf("unexpected cleaned report: %q", reportRes.Text)
	}
}
