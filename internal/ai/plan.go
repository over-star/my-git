package ai

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"

	"gitpulse/internal/git"
)

type intent struct {
	Action string `json:"action"`
	Target string `json:"target"`
}

type Plan struct {
	ID      string `json:"id"`
	Command string `json:"command"`
	Writes  bool   `json:"writes"`
	Branch  string `json:"branch"`
}

type pendingPlan struct {
	path    string
	id      string
	action  intent
	state   [32]byte
	expires time.Time
}

var queries = map[string][]string{
	"status":     {"status", "--short", "--branch"},
	"log":        {"log", "-20", "--oneline", "--no-color"},
	"branches":   {"branch", "--all", "--no-color"},
	"tags":       {"tag", "--list", "--sort=-creatordate"},
	"stashes":    {"stash", "list", "--oneline"},
	"diffStat":   {"diff", "--no-ext-diff", "--no-textconv", "--stat"},
	"stagedStat": {"diff", "--cached", "--no-ext-diff", "--no-textconv", "--stat"},
}

// The model can select an operation, never an executable, flags or a shell.
func command(ctx context.Context, loc git.RepoLocation, a intent) (args []string, branch string, state [32]byte, err error) {
	if q, ok := queries[a.Action]; ok && a.Target == "" {
		return q, "", state, nil
	}
	t := a.Target
	invalid := errors.New("不支持此操作或目标不明确，请指定一个本地分支或一个文件")
	if t == "" || len(t) > 1024 || strings.TrimSpace(t) != t || strings.IndexFunc(t, func(r rune) bool { return unicode.IsControl(r) || unicode.In(r, unicode.Cf) }) >= 0 {
		return nil, "", state, invalid
	}
	st, e := git.GetRepoStatus(ctx, loc)
	if e != nil {
		return nil, "", state, e
	}
	if st.MergeState != "" || len(st.Conflicted) > 0 {
		return nil, "", state, errors.New("请先完成当前合并、变基或冲突处理")
	}
	branch = st.Branch
	snapshot := fmt.Sprintf("%s\n%s\n%#v\n%#v", branch, st.HeadSHA, st.Staged, st.Unstaged)
	switch a.Action {
	case "create", "createSwitch", "switch":
		if strings.HasPrefix(t, "-") || t == "HEAD" || t == "@" {
			return nil, "", state, invalid
		}
		ref := "refs/heads/" + t
		if _, _, e = git.RunGit(ctx, loc, "check-ref-format", ref); e != nil {
			return nil, "", state, invalid
		}
		sha, _, existsErr := git.RunGit(ctx, loc, "show-ref", "--verify", "--hash", ref)
		snapshot += sha
		if a.Action == "switch" {
			if existsErr != nil {
				return nil, "", state, errors.New("目标本地分支不存在")
			}
			args = []string{"switch", "--no-guess", "--", t}
		} else {
			if existsErr == nil {
				return nil, "", state, errors.New("该分支已经存在")
			}
			if a.Action == "create" {
				args = []string{"branch", "--", t}
			} else {
				args = []string{"switch", "-c", t}
			}
		}
	case "stage", "unstage":
		files := st.Unstaged
		if a.Action == "unstage" {
			files = st.Staged
		}
		found := false
		deleted := false
		for _, f := range files {
			if f.Path == t && !f.Conflicted && f.OrigPath == "" {
				found = true
				deleted = f.Status == "D"
				break
			}
		}
		if !found || secretFile.MatchString(t) {
			return nil, "", state, errors.New("目标不是可操作的单个变更文件，或属于敏感文件")
		}
		if a.Action == "stage" {
			if !deleted {
				// Porcelain and numstat cannot distinguish same-sized edits.
				digest, _, hashErr := git.RunGit(ctx, loc, "hash-object", "--no-filters", "--", t)
				if hashErr != nil {
					return nil, "", state, errors.New("无法校验目标文件，请在变更视图中手动暂存")
				}
				snapshot += digest
			}
			args = []string{"--literal-pathspecs", "add", "--", t}
		} else {
			args = []string{"--literal-pathspecs", "restore", "--staged", "--", t}
		}
		raw, _, e := git.RunGit(ctx, loc, "--literal-pathspecs", "status", "--porcelain=v2", "-z", "--", t)
		if e != nil {
			return nil, "", state, e
		}
		snapshot += raw
	default:
		return nil, "", state, invalid
	}
	return args, branch, sha256.Sum256([]byte(snapshot)), nil
}

func (s *Service) makePlan(ctx context.Context, repo string, a intent) (*Plan, error) {
	args, branch, state, err := command(ctx, git.ParseRepoLocation(repo), a)
	if err != nil {
		return nil, err
	}
	id := rand.Text()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pending = &pendingPlan{path: repo, id: id, action: a, state: state, expires: time.Now().Add(5 * time.Minute)}
	_, readOnly := queries[a.Action]
	return &Plan{ID: id, Command: git.FormatGitCommand(args), Writes: !readOnly, Branch: branch}, nil
}

// Only a one-use identifier is accepted from the confirmation dialog.
func (s *Service) ExecutePlan(ctx context.Context, repo, id string) (string, error) {
	s.mu.Lock()
	p := s.pending
	if p == nil || p.id != id || p.path != repo || time.Now().After(p.expires) || !s.settings().Enabled {
		s.mu.Unlock()
		return "", errors.New("计划已失效，请重新生成")
	}
	s.pending = nil
	s.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	loc := git.ParseRepoLocation(repo)
	args, _, state, err := command(ctx, loc, p.action)
	if err != nil {
		return "", err
	}
	if p.state != state {
		return "", errors.New("仓库状态已变化，请重新生成计划")
	}
	if s.withEcho != nil {
		ctx = s.withEcho(ctx)
	}
	out, stderr, err := git.RunGitOp(ctx, loc, args...)
	text := strings.TrimSpace(out + "\n" + stderr)
	if len(text) > 64000 {
		text = limited(text, 64000) + "\n…输出已截断"
	}
	if err != nil {
		if text == "" {
			text = err.Error()
		}
		return "", errors.New(text)
	}
	if text == "" {
		text = "执行成功，无输出。"
	}
	return text, nil
}
