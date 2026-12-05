package git

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf16"
)

// ParseRepoLocation parses a Windows path, UNC WSL path (\\wsl$\... or \\wsl.localhost\...),
// or wsl:// URI into a normalized RepoLocation.
func ParseRepoLocation(rawPath string) RepoLocation {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return RepoLocation{}
	}

	// Handle wsl://distro/path
	if strings.HasPrefix(strings.ToLower(trimmed), "wsl://") {
		rest := trimmed[6:]
		parts := strings.SplitN(rest, "/", 2)
		distro := parts[0]
		linuxPath := "/"
		if len(parts) > 1 && parts[1] != "" {
			linuxPath = "/" + strings.TrimLeft(parts[1], "/")
		}
		linuxPath = path.Clean(linuxPath)
		name := path.Base(linuxPath)
		if name == "/" || name == "." || name == "" {
			name = distro
		}
		return RepoLocation{
			Path:      fmt.Sprintf("wsl://%s%s", distro, linuxPath),
			Name:      name,
			IsWSL:     true,
			Distro:    distro,
			LinuxPath: linuxPath,
		}
	}

	// Handle \\wsl$\Distro\... or \\wsl.localhost\Distro\...
	normalized := strings.ReplaceAll(trimmed, "/", `\`)
	lower := strings.ToLower(normalized)
	for _, prefix := range []string{`\\wsl.localhost\`, `\\wsl$\`} {
		if strings.HasPrefix(lower, prefix) {
			rest := normalized[len(prefix):]
			parts := strings.SplitN(rest, `\`, 2)
			distro := parts[0]
			linuxPath := "/"
			if len(parts) > 1 && parts[1] != "" {
				linuxPath = "/" + strings.ReplaceAll(strings.TrimLeft(parts[1], `\`), `\`, "/")
			}
			linuxPath = path.Clean(linuxPath)
			name := path.Base(linuxPath)
			if name == "/" || name == "." || name == "" {
				name = distro
			}
			return RepoLocation{
				Path:      fmt.Sprintf("wsl://%s%s", distro, linuxPath),
				Name:      name,
				IsWSL:     true,
				Distro:    distro,
				LinuxPath: linuxPath,
			}
		}
	}

	// Standard local path
	clean := filepath.Clean(trimmed)
	name := filepath.Base(clean)
	if name == "" || name == "." {
		name = clean
	}
	return RepoLocation{
		Path:  clean,
		Name:  name,
		IsWSL: false,
	}
}

type commandObserverKey struct{}

// CommandObserver receives lifecycle updates for executed git operation commands.
type CommandObserver func(CommandEvent)

var commandSeq atomic.Uint64

// WithCommandObserver attaches a CommandObserver to ctx for RunGitOp / RunGitInDirOp calls.
func WithCommandObserver(ctx context.Context, obs CommandObserver) context.Context {
	if obs == nil {
		return ctx
	}
	return context.WithValue(ctx, commandObserverKey{}, obs)
}

func commandObserverFromContext(ctx context.Context) CommandObserver {
	if ctx == nil {
		return nil
	}
	obs, _ := ctx.Value(commandObserverKey{}).(CommandObserver)
	return obs
}

// FormatGitCommand formats a git invocation into a readable shell-style command string.
func FormatGitCommand(args []string) string {
	parts := make([]string, 0, len(args)+1)
	parts = append(parts, "git")
	for _, a := range args {
		parts = append(parts, quoteCommandArg(a))
	}
	return strings.Join(parts, " ")
}

func quoteCommandArg(arg string) string {
	if arg == "" {
		return `""`
	}
	clean := strings.ReplaceAll(arg, "\r\n", "\n")
	clean = strings.ReplaceAll(clean, "\r", "\n")
	if !strings.ContainsAny(clean, " \t\n\"'\\$`&|;<>()*?[]{}") {
		return clean
	}
	escaped := strings.ReplaceAll(clean, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `"`, `\"`)
	escaped = strings.ReplaceAll(escaped, "\n", `\n`)
	return `"` + escaped + `"`
}

func emitCommandStart(ctx context.Context, repoPath string, args []string) (CommandObserver, string, string, time.Time) {
	obs := commandObserverFromContext(ctx)
	if obs == nil {
		return nil, "", "", time.Time{}
	}
	cmdID := fmt.Sprintf("git-%d", commandSeq.Add(1))
	cmdStr := FormatGitCommand(args)
	startedAt := time.Now()
	obs(CommandEvent{
		ID:        cmdID,
		RepoPath:  repoPath,
		Command:   cmdStr,
		Status:    "running",
		Timestamp: startedAt.UnixMilli(),
	})
	return obs, cmdID, cmdStr, startedAt
}

func emitCommandEnd(obs CommandObserver, cmdID, repoPath, cmdStr string, startedAt time.Time, stdout, stderr string, err error) {
	if obs == nil {
		return
	}
	durMs := time.Since(startedAt).Milliseconds()
	ev := CommandEvent{
		ID:         cmdID,
		RepoPath:   repoPath,
		Command:    cmdStr,
		Status:     "success",
		DurationMs: durMs,
		Timestamp:  time.Now().UnixMilli(),
	}
	if err != nil {
		ev.Status = "error"
		ev.Error = firstNonEmpty(strings.TrimSpace(stderr), strings.TrimSpace(stdout), err.Error())
	}
	obs(ev)
}

// RunGit executes a git command inside the repository (local or WSL2).
func RunGit(ctx context.Context, loc RepoLocation, args ...string) (string, string, error) {
	return runGitWithDir(ctx, loc, false, "", false, args...)
}

// RunGitOp executes a mutating git operation inside the repository and notifies any CommandObserver.
func RunGitOp(ctx context.Context, loc RepoLocation, args ...string) (string, string, error) {
	return runGitWithDir(ctx, loc, false, "", true, args...)
}

// RunGitWithStdin executes a git command with the provided stdin content.
func RunGitWithStdin(ctx context.Context, loc RepoLocation, stdinData string, args ...string) (string, string, error) {
	return runGitWithDir(ctx, loc, false, stdinData, false, args...)
}

// RunGitWithStdinOp executes a mutating git command with stdin content and notifies any CommandObserver.
func RunGitWithStdinOp(ctx context.Context, loc RepoLocation, stdinData string, args ...string) (string, string, error) {
	return runGitWithDir(ctx, loc, false, stdinData, true, args...)
}

// RunGitOpWithProgress executes a mutating git command and streams stderr progress lines as they arrive.
func RunGitOpWithProgress(ctx context.Context, loc RepoLocation, onLine func(string), args ...string) (string, string, error) {
	obs, cmdID, cmdStr, startedAt := emitCommandStart(ctx, loc.Path, args)
	cmd := buildGitCmd(ctx, loc, false, "", args...)
	cmd.WaitDelay = 2 * time.Second
	attachKillTree(cmd)

	var stdoutBuf, stderrBuf bytes.Buffer
	cmd.Stdout = &stdoutBuf
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		emitCommandEnd(obs, cmdID, loc.Path, cmdStr, startedAt, "", err.Error(), err)
		return "", "", err
	}

	if err := cmd.Start(); err != nil {
		emitCommandEnd(obs, cmdID, loc.Path, cmdStr, startedAt, "", err.Error(), err)
		return "", "", err
	}

	readProgressStream(stderrPipe, &stderrBuf, onLine)

	err = cmd.Wait()
	emitCommandEnd(obs, cmdID, loc.Path, cmdStr, startedAt, stdoutBuf.String(), stderrBuf.String(), err)
	return stdoutBuf.String(), stderrBuf.String(), err
}

func readProgressStream(r io.Reader, rawBuf *bytes.Buffer, onLine func(string)) {
	reader := bufio.NewReader(r)
	var tokenBuf strings.Builder
	flush := func() {
		line := strings.TrimSpace(tokenBuf.String())
		tokenBuf.Reset()
		if line != "" && onLine != nil {
			onLine(line)
		}
	}
	buf := make([]byte, 1024)
	for {
		n, rerr := reader.Read(buf)
		if n > 0 {
			if rawBuf != nil {
				rawBuf.Write(buf[:n])
			}
			for _, b := range buf[:n] {
				if b == '\r' || b == '\n' {
					flush()
				} else {
					tokenBuf.WriteByte(b)
				}
			}
		}
		if rerr != nil {
			if tokenBuf.Len() > 0 {
				flush()
			}
			break
		}
	}
}

// RunGitInDir executes git without requiring the repo directory to exist yet (used for clone).
func RunGitInDir(ctx context.Context, loc RepoLocation, args ...string) (string, string, error) {
	return runGitWithDir(ctx, loc, true, "", false, args...)
}

// RunGitInDirOp executes a mutating git command without requiring the repo directory to exist yet and notifies any CommandObserver.
func RunGitInDirOp(ctx context.Context, loc RepoLocation, args ...string) (string, string, error) {
	return runGitWithDir(ctx, loc, true, "", true, args...)
}

func buildGitCmd(ctx context.Context, loc RepoLocation, skipCD bool, stdinData string, args ...string) *exec.Cmd {
	fullArgs := append([]string{"-c", "core.quotepath=false"}, args...)
	sshCmd := ""
	if isRemoteGitOp(args) {
		sshCmd = resolveDefaultSSHCommand(ctx, loc, skipCD)
	}

	var cmd *exec.Cmd
	if loc.IsWSL {
		wslArgs := []string{"-d", loc.Distro}
		if !skipCD && loc.LinuxPath != "" {
			wslArgs = append(wslArgs, "--cd", loc.LinuxPath)
		}
		wslArgs = append(wslArgs, "-e", "git")
		wslArgs = append(wslArgs, fullArgs...)
		cmd = exec.CommandContext(ctx, "wsl.exe", wslArgs...)
		env := append(os.Environ(),
			"LC_ALL=C.UTF-8",
			"GIT_TERMINAL_PROMPT=0",
		)
		wslEnv := mergeWSLEnv(os.Getenv("WSLENV"), "LC_ALL/u", "GIT_TERMINAL_PROMPT/u")
		if sshCmd != "" {
			env = append(env, "GIT_SSH_COMMAND="+sshCmd)
			wslEnv = mergeWSLEnv(wslEnv, "GIT_SSH_COMMAND/u")
		}
		env = append(env, "WSLENV="+wslEnv)
		cmd.Env = env
	} else {
		cmd = exec.CommandContext(ctx, "git", fullArgs...)
		if !skipCD && loc.Path != "" {
			cmd.Dir = loc.Path
		}
		env := append(os.Environ(),
			"LC_ALL=C.UTF-8",
			"GIT_TERMINAL_PROMPT=0",
		)
		if sshCmd != "" {
			env = append(env, "GIT_SSH_COMMAND="+sshCmd)
		}
		cmd.Env = env
	}
	hideWindow(cmd)
	if stdinData != "" {
		cmd.Stdin = strings.NewReader(stdinData)
	}
	return cmd
}

func runGitWithDir(ctx context.Context, loc RepoLocation, skipCD bool, stdinData string, emit bool, args ...string) (string, string, error) {
	var obs CommandObserver
	var cmdID, cmdStr string
	var startedAt time.Time
	if emit {
		obs, cmdID, cmdStr, startedAt = emitCommandStart(ctx, loc.Path, args)
	}

	cmd := buildGitCmd(ctx, loc, skipCD, stdinData, args...)

	var stdoutBuf, stderrBuf bytes.Buffer
	cmd.Stdout = &stdoutBuf
	cmd.Stderr = &stderrBuf

	err := cmd.Run()
	if emit {
		emitCommandEnd(obs, cmdID, loc.Path, cmdStr, startedAt, stdoutBuf.String(), stderrBuf.String(), err)
	}
	return stdoutBuf.String(), stderrBuf.String(), err
}

func isRemoteGitOp(args []string) bool {
	for _, a := range args {
		if strings.HasPrefix(a, "-") {
			continue
		}
		switch a {
		case "fetch", "pull", "push", "clone", "ls-remote", "submodule":
			return true
		default:
			return false
		}
	}
	return false
}

const defaultSSHOptions = "-o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15"

var (
	winSSHOnce sync.Once
	winSSHPath string
)

func resolveWinSSHExe() string {
	winSSHOnce.Do(func() {
		if p, err := exec.LookPath("ssh.exe"); err == nil {
			winSSHPath = `"` + strings.ReplaceAll(p, `\`, `/`) + `" ` + defaultSSHOptions
		}
	})
	return winSSHPath
}

func mergeWSLEnv(existing string, entries ...string) string {
	seen := make(map[string]bool)
	var parts []string
	for _, item := range strings.Split(existing, ":") {
		t := strings.TrimSpace(item)
		if t != "" && !seen[t] {
			seen[t] = true
			parts = append(parts, t)
		}
	}
	for _, item := range entries {
		t := strings.TrimSpace(item)
		if t != "" && !seen[t] {
			seen[t] = true
			parts = append(parts, t)
		}
	}
	return strings.Join(parts, ":")
}

// resolveDefaultSSHCommand returns a non-interactive SSH command using default SSH keys
// if the user hasn't explicitly configured GIT_SSH_COMMAND or core.sshCommand.
func resolveDefaultSSHCommand(ctx context.Context, loc RepoLocation, skipCD bool) string {
	if strings.TrimSpace(os.Getenv("GIT_SSH_COMMAND")) != "" {
		return ""
	}

	if loc.IsWSL {
		// Probe core.sshCommand, WSL ~/.ssh keys / ssh-agent, and Windows OpenSSH in a single wsl.exe call.
		winSSH := "/mnt/c/Windows/System32/OpenSSH/ssh.exe"
		script := `if git config --get core.sshCommand >/dev/null 2>&1; then
  printf 'CONFIGURED'
  exit 0
fi
if [ -n "$SSH_AUTH_SOCK" ] && ssh-add -l >/dev/null 2>&1; then
  printf 'WSL_SSH'
  exit 0
fi
for f in "$HOME/.ssh/"*; do
  [ -f "$f" ] || continue
  b=$(basename "$f")
  case "$b" in *.pub|known_hosts*|config|authorized_keys|environment) continue ;; esac
  printf 'WSL_SSH'
  exit 0
done
if [ -f "$HOME/.ssh/config" ]; then
  printf 'WSL_SSH'
  exit 0
fi
if [ -x "` + winSSH + `" ]; then
  printf 'WIN_SSH'
  exit 0
fi
printf 'WSL_SSH'
`
		args := []string{"-d", loc.Distro}
		if !skipCD && loc.LinuxPath != "" {
			args = append(args, "--cd", loc.LinuxPath)
		}
		args = append(args, "-e", "sh", "-s")
		cmd := exec.CommandContext(ctx, "wsl.exe", args...)
		cmd.Stdin = strings.NewReader(script)
		hideWindow(cmd)
		out, err := cmd.Output()
		if err != nil {
			return "ssh " + defaultSSHOptions
		}
		switch strings.TrimSpace(string(out)) {
		case "CONFIGURED":
			return ""
		case "WIN_SSH":
			return winSSH + " " + defaultSSHOptions
		default:
			return "ssh " + defaultSSHOptions
		}
	}

	// Check if core.sshCommand is already configured in local/global git config
	if hasConfiguredSSHCommand(ctx, loc, skipCD) {
		return ""
	}

	if runtime.GOOS == "windows" {
		if p := resolveWinSSHExe(); p != "" {
			return p
		}
	}
	return "ssh " + defaultSSHOptions
}

func hasConfiguredSSHCommand(ctx context.Context, loc RepoLocation, skipCD bool) bool {
	cmd := exec.CommandContext(ctx, "git", "config", "--get", "core.sshCommand")
	if !skipCD && loc.Path != "" {
		cmd.Dir = loc.Path
	}
	hideWindow(cmd)
	out, err := cmd.Output()
	return err == nil && strings.TrimSpace(string(out)) != ""
}

// ValidateGitRepo checks if the given path is a valid Git repository and returns enriched RepoLocation.
func ValidateGitRepo(ctx context.Context, rawPath string) (RepoLocation, error) {
	loc := ParseRepoLocation(rawPath)
	if loc.Path == "" {
		return loc, errors.New("repository path is empty")
	}

	if !loc.IsWSL {
		info, err := os.Stat(loc.Path)
		if err != nil || !info.IsDir() {
			return loc, fmt.Errorf("directory does not exist: %s", loc.Path)
		}
		dotGit := filepath.Join(loc.Path, ".git")
		if _, err := os.Stat(dotGit); err != nil {
			// Also allow worktrees/subdirectories via git rev-parse
			out, _, gerr := RunGit(ctx, loc, "rev-parse", "--show-toplevel")
			if gerr != nil || strings.TrimSpace(out) == "" {
				return loc, errors.New("NOT_GIT_REPO: selected folder is not a Git repository (.git not found)")
			}
			loc = ParseRepoLocation(strings.TrimSpace(out))
		}
	} else {
		out, errOut, gerr := RunGit(ctx, loc, "rev-parse", "--show-toplevel")
		if gerr != nil || strings.TrimSpace(out) == "" {
			msg := strings.TrimSpace(errOut)
			if strings.Contains(msg, "not a git repository") || msg == "" {
				return loc, errors.New("NOT_GIT_REPO: selected WSL2 folder is not a Git repository (.git not found)")
			}
			return loc, fmt.Errorf("WSL2 git error: %s", msg)
		}
		top := strings.TrimSpace(out)
		loc = ParseRepoLocation(fmt.Sprintf("wsl://%s%s", loc.Distro, top))
	}

	verOut, _, _ := RunGit(ctx, loc, "--version")
	loc.GitVersion = strings.TrimPrefix(strings.TrimSpace(verOut), "git version ")

	resolveRepoCommonDir(ctx, &loc)

	status, _ := GetRepoStatus(ctx, loc)
	loc.CurrentBranch = status.Branch
	loc.HeadSHA = status.HeadSHA
	loc.IsDetached = status.IsDetached
	loc.MergeState = status.MergeState
	loc.Upstream = status.Upstream
	loc.Ahead = status.Ahead
	loc.Behind = status.Behind

	return loc, nil
}

func resolveRepoCommonDir(ctx context.Context, loc *RepoLocation) {
	out, _, err := RunGit(ctx, *loc, "rev-parse", "--git-dir", "--git-common-dir")
	if err != nil {
		return
	}
	lines := strings.Split(strings.ReplaceAll(strings.TrimSpace(out), "\r\n", "\n"), "\n")
	if len(lines) < 2 {
		return
	}
	gitDir := strings.TrimSpace(lines[0])
	commonDir := strings.TrimSpace(lines[1])
	if gitDir == "" || commonDir == "" {
		return
	}
	if loc.IsWSL {
		if !strings.HasPrefix(gitDir, "/") {
			gitDir = path.Join(loc.LinuxPath, gitDir)
		}
		if !strings.HasPrefix(commonDir, "/") {
			commonDir = path.Join(loc.LinuxPath, commonDir)
		}
		gitDir = path.Clean(gitDir)
		commonDir = path.Clean(commonDir)
		loc.IsWorktree = gitDir != commonDir
		loc.CommonDir = fmt.Sprintf("wsl://%s%s", loc.Distro, commonDir)
		return
	}

	gitDir = filepath.FromSlash(gitDir)
	commonDir = filepath.FromSlash(commonDir)
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(loc.Path, gitDir)
	}
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(loc.Path, commonDir)
	}
	gitDir = normalizeLocalPathKey(gitDir)
	commonDir = normalizeLocalPathKey(commonDir)
	loc.IsWorktree = gitDir != commonDir
	loc.CommonDir = commonDir
}

func normalizeLocalPathKey(p string) string {
	clean := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil && resolved != "" {
		clean = resolved
	}
	return strings.ToLower(clean)
}

// InitRepo initializes a new Git repository in the target path.
func InitRepo(ctx context.Context, rawPath string) (RepoLocation, error) {
	loc := ParseRepoLocation(rawPath)
	if loc.Path == "" {
		return loc, errors.New("directory path is required")
	}
	if !loc.IsWSL {
		if err := os.MkdirAll(loc.Path, 0o755); err != nil {
			return loc, fmt.Errorf("failed to create directory: %w", err)
		}
	} else {
		cmd := exec.CommandContext(ctx, "wsl.exe", "-d", loc.Distro, "-e", "mkdir", "-p", loc.LinuxPath)
		hideWindow(cmd)
		if out, err := cmd.CombinedOutput(); err != nil {
			return loc, fmt.Errorf("failed to create WSL directory: %s (%w)", strings.TrimSpace(string(out)), err)
		}
	}

	_, stderr, err := RunGitOp(ctx, loc, "init")
	if err != nil {
		return loc, fmt.Errorf("git init failed: %s (%w)", strings.TrimSpace(stderr), err)
	}
	return ValidateGitRepo(ctx, loc.Path)
}

// ListWSLDistros returns installed WSL2 distributions on Windows.
func ListWSLDistros(ctx context.Context) ([]WSLDistro, error) {
	if runtime.GOOS != "windows" {
		return nil, nil
	}
	cmd := exec.CommandContext(ctx, "wsl.exe", "-l", "-q")
	hideWindow(cmd)
	raw, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("failed to list WSL distros: %w", err)
	}
	text := decodeWSLOutput(raw)
	lines := strings.Split(text, "\n")
	var distros []WSLDistro
	for _, line := range lines {
		name := strings.TrimSpace(strings.Trim(line, "\r\x00\ufeff"))
		if name == "" {
			continue
		}
		home := getWSLHome(ctx, name)
		distros = append(distros, WSLDistro{
			Name:        name,
			DefaultHome: home,
		})
	}
	return distros, nil
}

func getWSLHome(ctx context.Context, distro string) string {
	cmd := exec.CommandContext(ctx, "wsl.exe", "-d", distro, "-e", "sh", "-s")
	cmd.Stdin = strings.NewReader(`printf '%s' "$HOME"`)
	hideWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return "/"
	}
	h := strings.TrimSpace(string(out))
	if h == "" {
		return "/"
	}
	return h
}

// BrowseWSLDir lists subdirectories inside a WSL2 directory and checks whether each is a Git repo.
func BrowseWSLDir(ctx context.Context, distro, linuxPath string) ([]WSLEntry, string, error) {
	if distro == "" {
		return nil, "", errors.New("WSL distro name is required")
	}
	target := strings.TrimSpace(linuxPath)
	if target == "" {
		target = "/"
	}
	target = path.Clean(target)
	if !strings.HasPrefix(target, "/") {
		target = "/" + target
	}

	script := `pwd
for d in * .[!.]*; do
  [ -d "$d" ] 2>/dev/null || continue
  [ "$d" = ".git" ] && continue
  if [ -e "$d/.git" ]; then
    printf 'GIT|%s\n' "$d"
  else
    printf 'DIR|%s\n' "$d"
  fi
done
`

	cmd := exec.CommandContext(ctx, "wsl.exe", "-d", distro, "--cd", target, "-e", "sh", "-s")
	cmd.Stdin = strings.NewReader(script)
	hideWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return nil, target, fmt.Errorf("cannot open WSL path %s: %w", target, err)
	}

	lines := strings.Split(strings.ReplaceAll(string(out), "\r\n", "\n"), "\n")
	resolved := target
	var entries []WSLEntry
	for i, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if i == 0 && strings.HasPrefix(line, "/") {
			resolved = line
			continue
		}
		parts := strings.SplitN(line, "|", 2)
		if len(parts) != 2 {
			continue
		}
		kind, name := parts[0], parts[1]
		if name == "." || name == ".." {
			continue
		}
		full := path.Join(resolved, name)
		entries = append(entries, WSLEntry{
			Name:  name,
			Path:  full,
			IsDir: true,
			IsGit: kind == "GIT",
		})
	}

	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsGit != entries[j].IsGit {
			return entries[i].IsGit
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
	return entries, resolved, nil
}

func decodeWSLOutput(raw []byte) string {
	// wsl.exe -l -q outputs UTF-16LE on Windows.
	if len(raw) >= 2 && (raw[1] == 0x00 || (raw[0] == 0xff && raw[1] == 0xfe)) {
		start := 0
		if raw[0] == 0xff && raw[1] == 0xfe {
			start = 2
		}
		u16 := make([]uint16, 0, (len(raw)-start)/2)
		for i := start; i+1 < len(raw); i += 2 {
			u16 = append(u16, uint16(raw[i])|uint16(raw[i+1])<<8)
		}
		return string(utf16.Decode(u16))
	}
	return string(raw)
}

// OpenInExplorer opens the repository or selected file in Windows Explorer.
func OpenInExplorer(loc RepoLocation, relPath string) error {
	target := loc.Path
	if loc.IsWSL {
		target = `\\wsl.localhost\` + loc.Distro
		if loc.LinuxPath != "" && loc.LinuxPath != "/" {
			target += strings.ReplaceAll(loc.LinuxPath, "/", `\`)
		}
	}
	if relPath != "" {
		cleanRel := strings.ReplaceAll(relPath, "/", `\`)
		target = filepath.Join(target, cleanRel)
	}
	var cmd *exec.Cmd
	if relPath != "" {
		cmd = exec.Command("explorer.exe", "/select,"+target)
	} else {
		cmd = exec.Command("explorer.exe", target)
	}
	return cmd.Start()
}

// OpenInTerminal opens a terminal inside the repository (WSL2 shell or PowerShell).
func OpenInTerminal(loc RepoLocation) error {
	if loc.IsWSL {
		if _, err := exec.LookPath("wt.exe"); err == nil {
			return exec.Command("wt.exe", "wsl.exe", "-d", loc.Distro, "--cd", loc.LinuxPath).Start()
		}
		return exec.Command("cmd.exe", "/c", "start", "wsl.exe", "-d", loc.Distro, "--cd", loc.LinuxPath).Start()
	}
	if _, err := exec.LookPath("wt.exe"); err == nil {
		return exec.Command("wt.exe", "-d", loc.Path).Start()
	}
	return exec.Command("cmd.exe", "/c", "start", "powershell.exe", "-NoExit", "-Command", fmt.Sprintf("Set-Location -LiteralPath '%s'", strings.ReplaceAll(loc.Path, "'", "''"))).Start()
}

// OpenInEditor opens a file or repository in VS Code if available, otherwise Windows default handler.
func OpenInEditor(loc RepoLocation, relPath string) error {
	if loc.IsWSL {
		target := loc.LinuxPath
		if relPath != "" {
			target = path.Join(loc.LinuxPath, relPath)
		}
		// Try WSL code CLI first, then Windows VS Code / Explorer fallback
		cmd := exec.Command("wsl.exe", "-d", loc.Distro, "-e", "sh", "-c", `command -v code >/dev/null 2>&1 && code "$1"`, "sh", target)
		hideWindow(cmd)
		if err := cmd.Start(); err == nil {
			return nil
		}
		winTarget := `\\wsl.localhost\` + loc.Distro
		if loc.LinuxPath != "" && loc.LinuxPath != "/" {
			winTarget += strings.ReplaceAll(loc.LinuxPath, "/", `\`)
		}
		if relPath != "" {
			winTarget = filepath.Join(winTarget, strings.ReplaceAll(relPath, "/", `\`))
		}
		return exec.Command("cmd.exe", "/c", "start", "", winTarget).Start()
	}

	target := loc.Path
	if relPath != "" {
		target = filepath.Join(loc.Path, strings.ReplaceAll(relPath, "/", `\`))
	}
	for _, editor := range []string{"code.cmd", "code", "cursor.cmd", "cursor"} {
		if p, err := exec.LookPath(editor); err == nil {
			c := exec.Command(p, target)
			hideWindow(c)
			return c.Start()
		}
	}
	return exec.Command("cmd.exe", "/c", "start", "", target).Start()
}
