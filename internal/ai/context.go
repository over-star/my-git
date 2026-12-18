package ai

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"gitpulse/internal/git"
)

type Request struct {
	Kind        string        `json:"kind"`
	RepoPath    string        `json:"repoPath"`
	Diff        *git.FileDiff `json:"diff,omitempty"`
	Conflict    *Conflict     `json:"conflict,omitempty"`
	From        string        `json:"from,omitempty"`
	To          string        `json:"to,omitempty"`
	Author      string        `json:"author,omitempty"`
	Instruction string        `json:"instruction,omitempty"`
}

type Conflict struct {
	Path   string   `json:"path"`
	Before []string `json:"before"`
	Base   []string `json:"base"`
	Ours   []string `json:"ours"`
	Theirs []string `json:"theirs"`
	After  []string `json:"after"`
}

const maxInput = 48 * 1024

var secretFile = regexp.MustCompile(`(?i)(^|/)(\.env($|\.)|\.npmrc$|\.netrc$|\.pypirc$|id_(rsa|ed25519|dsa|ecdsa)($|\.)|credentials?($|\.)|secrets?($|\.)|.*\.(pem|key|p12|pfx|jks)$)`)
var secretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?is)-----BEGIN [^-\r\n]*PRIVATE KEY-----.*?(-----END [^-\r\n]*PRIVATE KEY-----|$)`),
	regexp.MustCompile(`(?i)(api[_-]?key|access[_-]?key|authorization|password|passwd|token|secret)["']?\s*[:=]+\s*[^ \r\n]*[^\r\n]*`),
	regexp.MustCompile(`(?i)(bearer\s+\S+|https?://[^/\s]+:[^/\s]+@|sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|AKIA[A-Z0-9]{16})`),
}

func limited(text string, n int) string {
	if len(text) <= n {
		return text
	}
	for n > 0 && !utf8.RuneStart(text[n]) {
		n--
	}
	return text[:n]
}

func redactSecrets(text string) (string, bool) {
	out := text
	for _, re := range secretPatterns {
		out = re.ReplaceAllString(out, "[REDACTED]")
	}
	return out, out != text
}

func collect(ctx context.Context, r Request) (Preview, error) {
	if strings.TrimSpace(r.RepoPath) == "" {
		return Preview{}, errors.New("请先打开仓库")
	}
	loc := git.ParseRepoLocation(r.RepoPath)
	var p Preview
	var err error
	switch r.Kind {
	case "commit", "review":
		p, err = staged(ctx, loc)
	case "explain":
		d := r.Diff
		if d == nil || d.IsBinary || len(d.Hunks) == 0 || secretFile.MatchString(d.Path) || secretFile.MatchString(d.OldPath) {
			return p, errors.New("没有可分析的文本差异，或文件包含敏感配置")
		}
		p.Text = "File: " + d.Path + "\n" + formatDiff(*d, maxInput)
		if d.Truncated {
			p.Note = "原始差异已截断。"
		}
	case "conflict":
		if r.Conflict == nil || secretFile.MatchString(r.Conflict.Path) {
			return p, errors.New("此文件不支持 AI 合并")
		}
		data, e := json.MarshalIndent(r.Conflict, "", "  ")
		if e != nil {
			return p, e
		}
		if len(data) > maxInput {
			return p, errors.New("冲突块过大，请手动处理")
		}
		p.Text = string(data)
	case "report":
		p, err = report(ctx, loc, r)
	case "plan":
		p.Text = strings.TrimSpace(r.Instruction)
		if len(p.Text) == 0 || len(p.Text) > 2000 {
			return p, errors.New("请输入简短的 Git 操作要求")
		}
	default:
		return p, errors.New("不支持的 AI 功能")
	}
	if err != nil {
		return p, err
	}
	if len(p.Text) > maxInput {
		p.Text = limited(p.Text, maxInput)
		p.Note += " 已截断超出长度的内容。"
	}
	redactedText, changed := redactSecrets(p.Text)
	p.Text = redactedText
	if changed {
		if r.Kind == "conflict" || r.Kind == "plan" {
			return Preview{}, errors.New("可能包含密钥或凭据，请检查后手动处理")
		}
		if !strings.Contains(p.Note, "已隐藏疑似凭据") {
			p.Note += " 已隐藏疑似凭据，请复核发送内容。"
		}
	}
	return p, ctx.Err()
}

// Preserve actual new-file line numbers for review links, including split diffs.
func formatDiff(d git.FileDiff, limit int) string {
	var b strings.Builder
	for _, h := range d.Hunks {
		fmt.Fprintln(&b, h.Header)
		for _, l := range h.Lines {
			switch l.Type {
			case "del":
				fmt.Fprintf(&b, "-%d %s\n", l.OldLine, l.Content)
			case "add":
				fmt.Fprintf(&b, "+%d %s\n", l.NewLine, l.Content)
			default:
				fmt.Fprintf(&b, " %d %s\n", l.NewLine, l.Content)
			}
			if b.Len() > limit {
				return b.String()
			}
		}
	}
	return b.String()
}

func staged(ctx context.Context, loc git.RepoLocation) (Preview, error) {
	st, err := git.GetRepoStatus(ctx, loc)
	if err != nil {
		return Preview{}, err
	}
	if len(st.Staged) == 0 {
		return Preview{}, errors.New("请先暂存需要分析的文件")
	}
	var b strings.Builder
	var files []PreviewFile
	var skipped, truncated, included int
	var redacted bool
	for i, f := range st.Staged {
		if b.Len() >= maxInput || included >= 40 {
			skipped += len(st.Staged) - i
			break
		}
		if secretFile.MatchString(f.Path) || secretFile.MatchString(f.OrigPath) || f.IsBinary {
			skipped++
			continue
		}
		name := path.Base(f.Path)
		if name == "package-lock.json" || name == "yarn.lock" || name == "pnpm-lock.yaml" || name == "go.sum" || strings.HasSuffix(name, ".min.js") {
			chunk := fmt.Sprintf("\n%s %s (metadata only, +%d -%d)\n", f.Status, f.Path, f.Additions, f.Deletions)
			if b.Len()+len(chunk) > maxInput {
				skipped += len(st.Staged) - i
				break
			}
			b.WriteString(chunk)
			files = append(files, PreviewFile{
				Path:         f.Path,
				OrigPath:     f.OrigPath,
				Status:       f.Status,
				Additions:    f.Additions,
				Deletions:    f.Deletions,
				MetadataOnly: true,
			})
			truncated++
			included++
			continue
		}
		raw, _, e := git.RunGit(ctx, loc, "--literal-pathspecs", "diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-cr-at-eol", "--unified=3", "--", f.Path)
		if e != nil {
			return Preview{}, fmt.Errorf("无法读取暂存差异 %s", f.Path)
		}
		if raw == "" && f.OrigPath == "" {
			skipped++
			continue
		}
		d := git.ParseUnifiedDiff(f.Path, limited(raw, 128*1024))
		if d.IsBinary {
			skipped++
			continue
		}
		var header strings.Builder
		fmt.Fprintf(&header, "\n%s %s", f.Status, f.Path)
		if f.OrigPath != "" {
			fmt.Fprintf(&header, " (from %s)", f.OrigPath)
		}
		if d.ModeChange != "" {
			fmt.Fprintf(&header, " mode %s", d.ModeChange)
		}
		header.WriteByte('\n')
		const perFile = 16000
		content := formatDiff(d, perFile)
		fileTruncated := len(content) > perFile || len(raw) > 128*1024
		body := limited(content, perFile)
		if fileTruncated {
			body += "\n[truncated]\n"
		}
		var changed bool
		body, changed = redactSecrets(body)
		if changed {
			redacted = true
		}
		rem := maxInput - b.Len()
		if rem <= header.Len() {
			skipped += len(st.Staged) - i
			break
		}
		allowedBody := rem - header.Len()
		if len(body) > allowedBody {
			const marker = "\n[truncated]\n"
			if allowedBody > len(marker) {
				body = limited(body, allowedBody-len(marker)) + marker
			} else {
				body = limited(body, allowedBody)
			}
			fileTruncated = true
		}
		b.WriteString(header.String())
		b.WriteString(body)
		if fileTruncated {
			truncated++
		}
		files = append(files, PreviewFile{
			Path:      f.Path,
			OrigPath:  f.OrigPath,
			Status:    f.Status,
			Additions: f.Additions,
			Deletions: f.Deletions,
			Truncated: fileTruncated,
			Content:   body,
		})
		included++
	}
	if included == 0 {
		return Preview{}, errors.New("没有可发送的暂存内容，已跳过敏感文件、二进制和纯行尾差异")
	}
	note := fmt.Sprintf("已暂存 %d 个文件，跳过 %d 个，%d 个仅含部分内容或统计。", len(st.Staged), skipped, truncated)
	if redacted {
		note += " 已隐藏疑似凭据，请复核发送内容。"
	}
	return Preview{Text: b.String(), Note: note, Files: files}, nil
}

func report(ctx context.Context, loc git.RepoLocation, r Request) (Preview, error) {
	from, e1 := time.ParseInLocation(time.DateOnly, r.From, time.Local)
	end, e2 := time.ParseInLocation(time.DateOnly, r.To, time.Local)
	if e1 != nil || e2 != nil || end.Before(from) {
		return Preview{}, errors.New("日期范围无效")
	}
	until := end.AddDate(0, 0, 1).Unix() - 1
	// Use committer time for both git's date filters and the displayed dates.
	args := []string{"log", "--branches", "--no-merges", "--since=@" + strconv.FormatInt(from.Unix(), 10), "--until=@" + strconv.FormatInt(until, 10), "-n501", "-z", "--format=%h%x00%ct%x00%an%x00%ae%x00%s"}
	if _, _, err := git.RunGit(ctx, loc, "rev-parse", "--verify", "HEAD"); err == nil {
		args = append(args, "HEAD")
	}
	raw, _, err := git.RunGit(ctx, loc, append(args, "--")...)
	if err != nil {
		return Preview{}, errors.New("无法读取提交历史")
	}
	fields := strings.Split(raw, "\x00")
	author := strings.TrimSpace(r.Author)
	var b strings.Builder
	fmt.Fprintf(&b, "%s — %s\n", r.From, r.To)
	n := 0
	for i := 0; i+4 < len(fields) && i < 500*5; i += 5 {
		if author != "" && !strings.EqualFold(fields[i+2], author) && !strings.EqualFold(fields[i+3], author) {
			continue
		}
		sec, e := strconv.ParseInt(fields[i+1], 10, 64)
		if e != nil || sec < from.Unix() || sec > until {
			continue
		}
		fmt.Fprintf(&b, "%s %s %s\n", time.Unix(sec, 0).Format(time.DateOnly), fields[i], fields[i+4])
		n++
	}
	note := fmt.Sprintf("本地分支和 HEAD 共匹配 %d 条非合并提交。", n)
	if len(fields)/5 > 500 {
		note += " 仅检查了最近 500 条。"
	}
	if n == 0 {
		return Preview{}, errors.New(note + "请检查日期和作者。")
	}
	return Preview{Text: b.String(), Note: note}, nil
}
