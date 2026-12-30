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
	"regexp"
	"strconv"
	"strings"
)

var percentRe = regexp.MustCompile(`(\d{1,3})%`)

func parseProgressLine(line, defaultStage string) (string, int) {
	pct := 0
	if m := percentRe.FindStringSubmatch(line); len(m) == 2 {
		pct, _ = strconv.Atoi(m[1])
		if pct > 100 {
			pct = 100
		}
	}
	stage := defaultStage
	switch {
	case strings.Contains(line, "Enumerating objects"):
		stage = "Enumerating objects"
	case strings.Contains(line, "Counting objects"):
		stage = "Counting objects"
	case strings.Contains(line, "Compressing objects"):
		stage = "Compressing objects"
	case strings.Contains(line, "Receiving objects"):
		stage = "Receiving objects"
	case strings.Contains(line, "Resolving deltas"):
		stage = "Resolving deltas"
	case strings.Contains(line, "Writing objects"):
		stage = "Writing objects"
	case strings.Contains(line, "Unpacking objects"):
		stage = "Unpacking objects"
	case strings.Contains(line, "Updating files"):
		stage = "Updating files"
	}
	return stage, pct
}

func isContextCancelled(ctx context.Context, err error) bool {
	return (ctx != nil && errors.Is(ctx.Err(), context.Canceled)) || errors.Is(err, context.Canceled)
}

func emitRemoteFinalProgress(onProgress func(RemoteProgressEvent), opID, repoPath, op string, res OpResult) {
	if onProgress == nil {
		return
	}
	if res.Success {
		onProgress(RemoteProgressEvent{
			OpID:     opID,
			RepoPath: repoPath,
			Op:       op,
			Stage:    "Completed",
			Percent:  100,
			Message:  res.Message,
			Done:     true,
		})
		return
	}
	stage := "Failed"
	errVal := firstNonEmpty(res.Message, res.ErrorCode, "Failed")
	if res.ErrorCode == "CANCELLED" {
		stage = "Cancelled"
		errVal = "CANCELLED"
	}
	onProgress(RemoteProgressEvent{
		OpID:     opID,
		RepoPath: repoPath,
		Op:       op,
		Stage:    stage,
		Percent:  0,
		Message:  res.Message,
		Done:     true,
		Error:    errVal,
	})
}

func makeProgressLineHandler(onProgress func(RemoteProgressEvent), opID, repoPath, op, defaultStage string) func(string) {
	if onProgress == nil {
		return nil
	}
	return func(line string) {
		stage, pct := parseProgressLine(line, defaultStage)
		onProgress(RemoteProgressEvent{
			OpID:     opID,
			RepoPath: repoPath,
			Op:       op,
			Stage:    stage,
			Percent:  pct,
			Message:  line,
		})
	}
}

// Fetch runs git fetch --all --prune.
func Fetch(ctx context.Context, loc RepoLocation) (OpResult, error) {
	return FetchWithProgress(ctx, loc, "", nil)
}

// FetchWithProgress runs git fetch --all --prune --progress and streams progress events.
func FetchWithProgress(ctx context.Context, loc RepoLocation, opID string, onProgress func(RemoteProgressEvent)) (OpResult, error) {
	remotes, listErr := ListRemotes(ctx, loc)
	if isContextCancelled(ctx, listErr) {
		res := OpResult{Success: false, Message: "Fetch cancelled", ErrorCode: "CANCELLED"}
		emitRemoteFinalProgress(onProgress, opID, loc.Path, "fetch", res)
		return res, nil
	}
	if len(remotes) == 0 {
		res := OpResult{
			Success:   false,
			Message:   "No remote configured for this repository",
			ErrorCode: "NO_REMOTE",
			Output:    "fatal: No remote repository configured.",
		}
		emitRemoteFinalProgress(onProgress, opID, loc.Path, "fetch", res)
		return res, nil
	}
	if onProgress != nil {
		onProgress(RemoteProgressEvent{
			OpID:     opID,
			RepoPath: loc.Path,
			Op:       "fetch",
			Stage:    "Connecting",
			Percent:  0,
			Message:  "Fetching from remote...",
		})
	}
	stdout, stderr, err := RunGitOpWithProgress(
		ctx,
		loc,
		makeProgressLineHandler(onProgress, opID, loc.Path, "fetch", "Fetching"),
		"fetch", "--all", "--prune", "--progress",
	)
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	if err != nil {
		if isContextCancelled(ctx, err) {
			res := OpResult{Success: false, Message: "Fetch cancelled", ErrorCode: "CANCELLED", Output: combined}
			emitRemoteFinalProgress(onProgress, opID, loc.Path, "fetch", res)
			return res, nil
		}
		res := classifyRemoteError(ctx, loc, "", false, stdout, stderr, err, "")
		emitRemoteFinalProgress(onProgress, opID, loc.Path, "fetch", res)
		return res, nil
	}
	res := OpResult{Success: true, Message: "Fetch completed", Output: combined}
	emitRemoteFinalProgress(onProgress, opID, loc.Path, "fetch", res)
	return res, nil
}

// Pull runs git pull and reports merge conflicts clearly.
func Pull(ctx context.Context, loc RepoLocation) (OpResult, error) {
	return PullWithProgress(ctx, loc, "", nil)
}

// PullWithProgress runs git pull --progress and streams progress events.
func PullWithProgress(ctx context.Context, loc RepoLocation, opID string, onProgress func(RemoteProgressEvent)) (OpResult, error) {
	if onProgress != nil {
		onProgress(RemoteProgressEvent{
			OpID:     opID,
			RepoPath: loc.Path,
			Op:       "pull",
			Stage:    "Connecting",
			Percent:  0,
			Message:  "Pulling from remote...",
		})
	}
	stdout, stderr, err := RunGitOpWithProgress(
		ctx,
		loc,
		makeProgressLineHandler(onProgress, opID, loc.Path, "pull", "Pulling"),
		"pull", "--progress",
	)
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	if err != nil {
		if isContextCancelled(ctx, err) {
			res := OpResult{Success: false, Message: "Pull cancelled", ErrorCode: "CANCELLED", Output: combined}
			emitRemoteFinalProgress(onProgress, opID, loc.Path, "pull", res)
			return res, nil
		}
		low := strings.ToLower(combined)
		if strings.Contains(low, "conflict") || strings.Contains(low, "automatic merge failed") {
			res := OpResult{
				Success:   false,
				Message:   firstNonEmpty(strings.TrimSpace(stderr), strings.TrimSpace(stdout), err.Error()),
				ErrorCode: "CONFLICT",
				Output:    combined,
			}
			emitRemoteFinalProgress(onProgress, opID, loc.Path, "pull", res)
			return res, nil
		}
		fallbackCode := ""
		if strings.Contains(low, "no tracking information") {
			fallbackCode = "NO_UPSTREAM"
		}
		res := classifyRemoteError(ctx, loc, "", false, stdout, stderr, err, fallbackCode)
		emitRemoteFinalProgress(onProgress, opID, loc.Path, "pull", res)
		return res, nil
	}
	res := OpResult{Success: true, Message: "Pull completed", Output: combined}
	emitRemoteFinalProgress(onProgress, opID, loc.Path, "pull", res)
	return res, nil
}

// resolveDefaultRemote picks preferred if non-empty, otherwise "origin" when present or the first configured remote.
func resolveDefaultRemote(ctx context.Context, loc RepoLocation, preferred string) string {
	if p := strings.TrimSpace(preferred); p != "" {
		return p
	}
	if rOut, _, rerr := RunGit(ctx, loc, "remote"); rerr == nil {
		remotes := strings.Fields(rOut)
		if len(remotes) > 0 {
			for _, r := range remotes {
				if r == "origin" {
					return "origin"
				}
			}
			return remotes[0]
		}
	}
	return "origin"
}

func classifyPushError(ctx context.Context, loc RepoLocation, remoteName, stdout, stderr string, err error) OpResult {
	return classifyRemoteError(ctx, loc, remoteName, true, stdout, stderr, err, "")
}

func classifyRemoteError(ctx context.Context, loc RepoLocation, remoteName string, isPush bool, stdout, stderr string, err error, fallbackCode string) OpResult {
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	low := strings.ToLower(combined)
	code := fallbackCode

	remotes, _ := ListRemotes(ctx, loc)
	hasMatchingRemote := false
	isHTTP := false
	for _, r := range remotes {
		if remoteName != "" && r.Name != remoteName {
			continue
		}
		hasMatchingRemote = true
		u := r.PushURL
		if !isPush || u == "" {
			u = r.FetchURL
		}
		lu := strings.ToLower(strings.TrimSpace(u))
		if strings.HasPrefix(lu, "http://") || strings.HasPrefix(lu, "https://") {
			isHTTP = true
			break
		}
	}

	isHTTPAuthError := strings.Contains(low, "could not read username") ||
		strings.Contains(low, "could not read password") ||
		strings.Contains(low, "terminal prompts disabled") ||
		strings.Contains(low, "authentication failed") ||
		strings.Contains(low, "invalid username or password") ||
		strings.Contains(low, "http basic: access denied")

	if isHTTP && isHTTPAuthError {
		code = "HTTPS_REMOTE"
	} else if len(remotes) == 0 ||
		strings.Contains(low, "no configured push destination") ||
		strings.Contains(low, "no such remote") ||
		(!hasMatchingRemote && (strings.Contains(low, "does not appear to be a git repository") || strings.Contains(low, "could not read from remote repository"))) {
		code = "NO_REMOTE"
	} else if strings.Contains(low, "does not appear to be a git repository") ||
		strings.Contains(low, "could not read from remote repository") ||
		strings.Contains(low, "correct access rights") ||
		strings.Contains(low, "permission denied") ||
		strings.Contains(low, "repository not found") ||
		strings.Contains(low, "host key verification failed") {
		code = "REMOTE_ACCESS_ERROR"
	}

	return OpResult{
		Success:   false,
		Message:   firstNonEmpty(strings.TrimSpace(stderr), strings.TrimSpace(stdout), err.Error()),
		ErrorCode: code,
		Output:    combined,
	}
}

// SetBranchUpstream fetches the target remote and sets upstream tracking for localBranch (or current HEAD).
func SetBranchUpstream(ctx context.Context, loc RepoLocation, localBranch, remoteName, remoteBranch string) (OpResult, error) {
	remoteName = strings.TrimSpace(remoteName)
	if remoteName == "" {
		remoteName = resolveDefaultRemote(ctx, loc, "")
	}
	remoteBranch = strings.TrimSpace(remoteBranch)
	remoteBranch = strings.TrimPrefix(remoteBranch, remoteName+"/")
	if remoteBranch == "" {
		return OpResult{Success: false, Message: "Remote branch name is required"}, nil
	}

	localBranch = strings.TrimSpace(localBranch)
	if localBranch == "" {
		bOut, _, bErr := RunGit(ctx, loc, "rev-parse", "--abbrev-ref", "HEAD")
		cur := strings.TrimSpace(bOut)
		if bErr != nil || cur == "" || cur == "HEAD" {
			return OpResult{Success: false, Message: "Cannot set upstream on detached HEAD"}, nil
		}
		localBranch = cur
	}

	// Fetch first so refs/remotes/<remote>/<branch> exists locally before --set-upstream-to.
	fOut, fErrText, fErr := RunGitOp(ctx, loc, "fetch", remoteName)
	if fErr != nil {
		return classifyRemoteError(ctx, loc, remoteName, false, fOut, fErrText, fErr, ""), nil
	}

	upstreamRef := remoteName + "/" + remoteBranch
	stdout, stderr, err := RunGitOp(ctx, loc, "branch", "--set-upstream-to="+upstreamRef, localBranch)
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	if err != nil {
		return OpResult{
			Success: false,
			Message: firstNonEmpty(strings.TrimSpace(stderr), strings.TrimSpace(stdout), err.Error()),
			Output:  combined,
		}, nil
	}
	return OpResult{
		Success: true,
		Message: fmt.Sprintf("Set upstream of %s to %s", localBranch, upstreamRef),
		Output:  combined,
	}, nil
}

// Push runs git push, automatically adding --set-upstream origin <branch> when no upstream is set.
func Push(ctx context.Context, loc RepoLocation) (OpResult, error) {
	return PushWithOptionsProgress(ctx, loc, "", false, false, nil)
}

// PushWithOptions runs git push with optional --force-with-lease and --set-upstream flags.
func PushWithOptions(ctx context.Context, loc RepoLocation, forceWithLease bool, setUpstream bool) (OpResult, error) {
	return PushWithOptionsProgress(ctx, loc, "", forceWithLease, setUpstream, nil)
}

// PushWithOptionsProgress runs git push --progress with optional flags and streams progress events.
func PushWithOptionsProgress(ctx context.Context, loc RepoLocation, opID string, forceWithLease bool, setUpstream bool, onProgress func(RemoteProgressEvent)) (OpResult, error) {
	branchOut, _, berr := RunGit(ctx, loc, "rev-parse", "--abbrev-ref", "HEAD")
	currentBranch := strings.TrimSpace(branchOut)
	if berr != nil || currentBranch == "" || currentBranch == "HEAD" {
		res := OpResult{Success: false, Message: "Cannot push from detached HEAD"}
		emitRemoteFinalProgress(onProgress, opID, loc.Path, "push", res)
		return res, nil
	}

	// Check if upstream exists
	uOut, _, uerr := RunGit(ctx, loc, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
	needsUpstream := uerr != nil || setUpstream
	args := []string{"push", "--progress"}
	if forceWithLease {
		args = append(args, "--force-with-lease")
	}
	remoteName := ""
	if needsUpstream {
		remoteName = resolveDefaultRemote(ctx, loc, "")
		args = append(args, "--set-upstream", remoteName, currentBranch)
	} else if parts := strings.SplitN(strings.TrimSpace(uOut), "/", 2); len(parts) == 2 {
		remoteName = parts[0]
	}

	if onProgress != nil {
		onProgress(RemoteProgressEvent{
			OpID:     opID,
			RepoPath: loc.Path,
			Op:       "push",
			Stage:    "Connecting",
			Percent:  0,
			Message:  "Pushing to remote...",
		})
	}

	stdout, stderr, err := RunGitOpWithProgress(
		ctx,
		loc,
		makeProgressLineHandler(onProgress, opID, loc.Path, "push", "Pushing"),
		args...,
	)
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	if err != nil {
		if isContextCancelled(ctx, err) {
			res := OpResult{Success: false, Message: "Push cancelled", ErrorCode: "CANCELLED", Output: combined}
			emitRemoteFinalProgress(onProgress, opID, loc.Path, "push", res)
			return res, nil
		}
		res := classifyPushError(ctx, loc, remoteName, stdout, stderr, err)
		emitRemoteFinalProgress(onProgress, opID, loc.Path, "push", res)
		return res, nil
	}
	msg := "Push completed"
	if forceWithLease {
		msg = "Force push (--force-with-lease) completed"
	} else if needsUpstream {
		msg = fmt.Sprintf("Pushed and set upstream to %s", currentBranch)
	}
	res := OpResult{Success: true, Message: msg, Output: combined}
	emitRemoteFinalProgress(onProgress, opID, loc.Path, "push", res)
	return res, nil
}

// ListRemotes returns configured git remotes and their fetch/push URLs.
func ListRemotes(ctx context.Context, loc RepoLocation) ([]RemoteInfo, error) {
	out, stderr, err := RunGit(ctx, loc, "remote", "-v")
	if err != nil {
		return nil, fmt.Errorf("failed to list remotes: %s (%w)", strings.TrimSpace(stderr), err)
	}
	order := []string{}
	byName := make(map[string]*RemoteInfo)
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		name, urlStr, kind := fields[0], fields[1], fields[2]
		ri, ok := byName[name]
		if !ok {
			ri = &RemoteInfo{Name: name}
			byName[name] = ri
			order = append(order, name)
		}
		if strings.Contains(kind, "fetch") {
			ri.FetchURL = urlStr
		}
		if strings.Contains(kind, "push") {
			ri.PushURL = urlStr
		}
		low := strings.ToLower(urlStr)
		if strings.HasPrefix(low, "git@") || strings.HasPrefix(low, "ssh://") {
			ri.IsSSH = true
		}
	}
	res := make([]RemoteInfo, 0, len(order))
	for _, n := range order {
		res = append(res, *byName[n])
	}
	return res, nil
}

// SetRemoteURL updates (or adds) a remote URL.
func SetRemoteURL(ctx context.Context, loc RepoLocation, name, newURL string) (OpResult, error) {
	name = strings.TrimSpace(name)
	newURL = strings.TrimSpace(newURL)
	if name == "" || newURL == "" {
		return OpResult{Success: false, Message: "Remote name and URL are required"}, nil
	}
	// Check if remote exists
	_, _, checkErr := RunGit(ctx, loc, "remote", "get-url", name)
	var stdout, stderr string
	var err error
	if checkErr != nil {
		stdout, stderr, err = RunGitOp(ctx, loc, "remote", "add", name, newURL)
	} else {
		stdout, stderr, err = RunGitOp(ctx, loc, "remote", "set-url", name, newURL)
	}
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	if err != nil {
		return OpResult{
			Success: false,
			Message: firstNonEmpty(strings.TrimSpace(stderr), strings.TrimSpace(stdout), err.Error()),
			Output:  combined,
		}, nil
	}
	return OpResult{
		Success: true,
		Message: fmt.Sprintf("Updated remote %s -> %s", name, newURL),
		Output:  combined,
	}, nil
}

// RemoveRemote removes an existing configured remote by name.
func RemoveRemote(ctx context.Context, loc RepoLocation, name string) (OpResult, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return OpResult{Success: false, Message: "Remote name is required"}, nil
	}
	stdout, stderr, err := RunGitOp(ctx, loc, "remote", "remove", name)
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	if err != nil {
		return OpResult{
			Success: false,
			Message: firstNonEmpty(strings.TrimSpace(stderr), strings.TrimSpace(stdout), err.Error()),
			Output:  combined,
		}, nil
	}
	return OpResult{
		Success: true,
		Message: fmt.Sprintf("Removed remote %s", name),
		Output:  combined,
	}, nil
}

// CloneRepo executes git clone --progress and streams progress events via callback.
func CloneRepo(ctx context.Context, cloneID, repoURL, targetParent, folderName string, onProgress func(CloneProgressEvent)) (RepoLocation, error) {
	repoURL = strings.TrimSpace(repoURL)
	if repoURL == "" {
		return RepoLocation{}, fmt.Errorf("repository URL is required")
	}

	if strings.TrimSpace(folderName) == "" {
		folderName = inferRepoNameFromURL(repoURL)
	}

	parentLoc := ParseRepoLocation(targetParent)
	var destLoc RepoLocation
	var cmd *exec.Cmd
	var cloneArgs []string

	if parentLoc.IsWSL {
		targetLinux := path.Join(parentLoc.LinuxPath, folderName)
		destLoc = ParseRepoLocation(fmt.Sprintf("wsl://%s%s", parentLoc.Distro, targetLinux))
		// Ensure parent dir exists
		mk := exec.CommandContext(ctx, "wsl.exe", "-d", parentLoc.Distro, "-e", "mkdir", "-p", parentLoc.LinuxPath)
		hideWindow(mk)
		_ = mk.Run()

		sshCmd := resolveDefaultSSHCommand(ctx, parentLoc, true)
		cloneArgs = []string{"clone", "--progress", repoURL, targetLinux}
		cmd = exec.CommandContext(ctx, "wsl.exe", "-d", parentLoc.Distro, "-e", "git", "clone", "--progress", repoURL, targetLinux)
		env := append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "LC_ALL=C.UTF-8")
		wslEnv := "GIT_TERMINAL_PROMPT/u:LC_ALL/u"
		if sshCmd != "" {
			env = append(env, "GIT_SSH_COMMAND="+sshCmd)
			wslEnv += ":GIT_SSH_COMMAND/u"
		}
		cmd.Env = append(env, "WSLENV="+wslEnv)
	} else {
		if err := os.MkdirAll(parentLoc.Path, 0o755); err != nil {
			return RepoLocation{}, fmt.Errorf("failed to create parent directory: %w", err)
		}
		targetWin := filepath.Join(parentLoc.Path, folderName)
		destLoc = ParseRepoLocation(targetWin)
		sshCmd := resolveDefaultSSHCommand(ctx, parentLoc, true)
		cloneArgs = []string{"clone", "--progress", repoURL, targetWin}
		cmd = exec.CommandContext(ctx, "git", "clone", "--progress", repoURL, targetWin)
		env := append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "LC_ALL=C.UTF-8")
		if sshCmd != "" {
			env = append(env, "GIT_SSH_COMMAND="+sshCmd)
		}
		cmd.Env = env
	}
	hideWindow(cmd)

	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return RepoLocation{}, err
	}
	obs, cmdID, cmdStr, startedAt := emitCommandStart(ctx, destLoc.Path, cloneArgs)
	if err := cmd.Start(); err != nil {
		emitCommandEnd(obs, cmdID, destLoc.Path, cmdStr, startedAt, "", err.Error(), err)
		return RepoLocation{}, err
	}

	var lastLines []string
	reader := bufio.NewReader(stderrPipe)
	var tokenBuf strings.Builder

	emitLine := func(line string) {
		line = strings.TrimSpace(line)
		if line == "" {
			return
		}
		lastLines = append(lastLines, line)
		if len(lastLines) > 20 {
			lastLines = lastLines[len(lastLines)-20:]
		}
		stage, pct := parseProgressLine(line, "Cloning")
		if onProgress != nil {
			onProgress(CloneProgressEvent{
				ID:      cloneID,
				Stage:   stage,
				Percent: pct,
				Message: line,
			})
		}
	}

	buf := make([]byte, 1024)
	for {
		n, rerr := reader.Read(buf)
		if n > 0 {
			for _, b := range buf[:n] {
				if b == '\r' || b == '\n' {
					emitLine(tokenBuf.String())
					tokenBuf.Reset()
				} else {
					tokenBuf.WriteByte(b)
				}
			}
		}
		if rerr != nil {
			if rerr != io.EOF {
				emitLine(tokenBuf.String())
			}
			break
		}
	}
	if tokenBuf.Len() > 0 {
		emitLine(tokenBuf.String())
	}

	if err := cmd.Wait(); err != nil {
		errMsg := strings.Join(lastLines, "\n")
		if errMsg == "" {
			errMsg = err.Error()
		}
		emitCommandEnd(obs, cmdID, destLoc.Path, cmdStr, startedAt, "", errMsg, err)
		if onProgress != nil {
			onProgress(CloneProgressEvent{
				ID:      cloneID,
				Stage:   "Failed",
				Percent: 0,
				Message: errMsg,
				Done:    true,
				Error:   errMsg,
			})
		}
		return RepoLocation{}, fmt.Errorf("git clone failed: %s", errMsg)
	}
	emitCommandEnd(obs, cmdID, destLoc.Path, cmdStr, startedAt, "", "", nil)

	if onProgress != nil {
		onProgress(CloneProgressEvent{
			ID:      cloneID,
			Stage:   "Completed",
			Percent: 100,
			Message: "Repository cloned successfully",
			Done:    true,
		})
	}
	return ValidateGitRepo(ctx, destLoc.Path)
}

func inferRepoNameFromURL(u string) string {
	u = strings.TrimSuffix(strings.TrimSpace(u), "/")
	u = strings.TrimSuffix(u, ".git")
	if idx := strings.LastIndexAny(u, "/:"); idx >= 0 && idx+1 < len(u) {
		return u[idx+1:]
	}
	return "repo"
}

func isBinaryBytes(raw []byte) bool {
	checkLen := len(raw)
	if checkLen > 8192 {
		checkLen = 8192
	}
	return bytes.IndexByte(raw[:checkLen], 0) >= 0
}

const maxConflictFileBytes = 2 * 1024 * 1024

func readGitIndexStage(ctx context.Context, loc RepoLocation, stage int, slashPath string) (content string, ok bool, isBinary bool, tooLarge bool, size int64) {
	spec := fmt.Sprintf(":%d:%s", stage, slashPath)
	if sOut, _, serr := RunGit(ctx, loc, "cat-file", "-s", spec); serr == nil {
		sz, _ := strconv.ParseInt(strings.TrimSpace(sOut), 10, 64)
		if sz > maxConflictFileBytes {
			return "", false, false, true, sz
		}
		size = sz
	} else {
		return "", false, false, false, 0
	}
	stdout, _, err := RunGit(ctx, loc, "show", spec)
	if err != nil {
		return "", false, false, false, 0
	}
	raw := []byte(stdout)
	if int64(len(raw)) > maxConflictFileBytes {
		return "", false, false, true, int64(len(raw))
	}
	if isBinaryBytes(raw) {
		return "", true, true, false, size
	}
	return strings.ReplaceAll(stdout, "\r\n", "\n"), true, false, false, size
}

func isMarkerLine(line, marker string, allowLabel bool) (string, bool) {
	if !strings.HasPrefix(line, marker) {
		return "", false
	}
	ch := marker[0]
	i := len(marker)
	for i < len(line) && line[i] == ch {
		i++
	}
	rest := line[i:]
	if rest == "" {
		return "", true
	}
	if allowLabel && rest[0] == ' ' {
		return strings.TrimSpace(rest), true
	}
	return "", false
}

// GetConflictFile reads a conflicted file, fetches its 3-way Git index stages (:1: base, :2: ours, :3: theirs),
// and parses <<< === >>> (and optional ||||||| base) conflict blocks.
func GetConflictFile(ctx context.Context, loc RepoLocation, relPath string) (ConflictFileContent, error) {
	res := ConflictFileContent{Path: relPath, Blocks: []ConflictBlock{}}
	slashPath := filepath.ToSlash(relPath)

	rawBytes, rawSize, readErr := readRepoFileBytes(ctx, loc, relPath, maxConflictFileBytes+1)
	if readErr == nil {
		res.FileSize = rawSize
		if rawSize > maxConflictFileBytes {
			res.Truncated = true
			return res, nil
		}
		if isBinaryBytes(rawBytes) {
			res.IsBinary = true
			return res, nil
		}
		res.UseCRLF = bytes.Contains(rawBytes, []byte("\r\n"))
		res.RawContent = strings.ReplaceAll(string(rawBytes), "\r\n", "\n")
	}

	// Fetch 3-way stages from Git index (:1: = common ancestor/base, :2: = ours/HEAD, :3: = theirs/incoming).
	if base, ok, bin, tooLarge, sz := readGitIndexStage(ctx, loc, 1, slashPath); tooLarge {
		res.Truncated = true
		if sz > res.FileSize {
			res.FileSize = sz
		}
		return res, nil
	} else if bin {
		res.IsBinary = true
		return res, nil
	} else if ok {
		res.BaseContent = base
		res.HasBase = true
	}
	if ours, ok, bin, tooLarge, sz := readGitIndexStage(ctx, loc, 2, slashPath); tooLarge {
		res.Truncated = true
		if sz > res.FileSize {
			res.FileSize = sz
		}
		return res, nil
	} else if bin {
		res.IsBinary = true
		return res, nil
	} else if ok {
		res.OursContent = ours
		res.HasOurs = true
	}
	if theirs, ok, bin, tooLarge, sz := readGitIndexStage(ctx, loc, 3, slashPath); tooLarge {
		res.Truncated = true
		if sz > res.FileSize {
			res.FileSize = sz
		}
		return res, nil
	} else if bin {
		res.IsBinary = true
		return res, nil
	} else if ok {
		res.TheirsContent = theirs
		res.HasTheirs = true
	}

	if readErr != nil && !res.HasBase && !res.HasOurs && !res.HasTheirs {
		return res, readErr
	}

	if res.RawContent != "" {
		lines := strings.Split(res.RawContent, "\n")
		state := 0 // 0=normal, 1=ours, 2=theirs, 3=base (diff3)
		var cur ConflictBlock
		blockIdx := 0

		for i, line := range lines {
			if label, ok := isMarkerLine(line, "<<<<<<<", true); state == 0 && ok {
				state = 1
				cur = ConflictBlock{
					Index:       blockIdx,
					StartLine:   i + 1,
					OursLabel:   label,
					OursLines:   []string{},
					BaseLines:   []string{},
					TheirsLines: []string{},
				}
			} else if label, ok := isMarkerLine(line, "|||||||", true); state == 1 && ok {
				state = 3
				cur.BaseLabel = label
			} else if _, ok := isMarkerLine(line, "=======", false); (state == 1 || state == 3) && ok {
				state = 2
			} else if label, ok := isMarkerLine(line, ">>>>>>>", true); state == 2 && ok {
				cur.EndLine = i + 1
				cur.TheirsLabel = label
				res.Blocks = append(res.Blocks, cur)
				blockIdx++
				state = 0
			} else if state == 1 {
				cur.OursLines = append(cur.OursLines, line)
			} else if state == 3 {
				cur.BaseLines = append(cur.BaseLines, line)
			} else if state == 2 {
				cur.TheirsLines = append(cur.TheirsLines, line)
			}
		}
		res.HasConflicts = len(res.Blocks) > 0
	}
	return res, nil
}

// ResolveConflictSide resolves a conflicted file by taking either "ours" or "theirs" and staging the result.
// Handles delete/modify conflicts where checking out one side fails because the file was deleted on that side.
func ResolveConflictSide(ctx context.Context, loc RepoLocation, relPath, side string) (OpResult, error) {
	side = strings.ToLower(strings.TrimSpace(side))
	if side != "ours" && side != "theirs" {
		return OpResult{Success: false, Message: "Invalid conflict side; must be 'ours' or 'theirs'"}, nil
	}
	checkoutArgs := []string{"checkout", "--" + side, "--", relPath}
	obs, cmdID, cmdStr, startedAt := emitCommandStart(ctx, loc.Path, checkoutArgs)
	stdout, stderr, err := RunGit(ctx, loc, checkoutArgs...)
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	if err != nil {
		low := strings.ToLower(combined)
		if strings.Contains(low, "does not have") {
			rmOut, rmErrText, rmErr := RunGitOp(ctx, loc, "rm", "--", relPath)
			rmCombined := strings.TrimSpace(rmOut + "\n" + rmErrText)
			if rmErr != nil {
				return OpResult{
					Success: false,
					Message: firstNonEmpty(strings.TrimSpace(rmErrText), strings.TrimSpace(rmOut), rmErr.Error()),
					Output:  rmCombined,
				}, nil
			}
			return OpResult{
				Success: true,
				Message: fmt.Sprintf("Resolved %s by removing file (%s side)", relPath, side),
				Output:  rmCombined,
			}, nil
		}
		emitCommandEnd(obs, cmdID, loc.Path, cmdStr, startedAt, stdout, stderr, err)
		return OpResult{
			Success: false,
			Message: firstNonEmpty(strings.TrimSpace(stderr), strings.TrimSpace(stdout), err.Error()),
			Output:  combined,
		}, nil
	}
	emitCommandEnd(obs, cmdID, loc.Path, cmdStr, startedAt, stdout, stderr, nil)
	if stErr := StageFile(ctx, loc, relPath); stErr != nil {
		return OpResult{Success: false, Message: stErr.Error(), Output: combined}, nil
	}
	return OpResult{
		Success: true,
		Message: fmt.Sprintf("Resolved %s using %s version", relPath, side),
		Output:  combined,
	}, nil
}

// WriteRepoFile writes resolved text back to a file in the repository.
func WriteRepoFile(ctx context.Context, loc RepoLocation, relPath string, content string) error {
	if loc.IsWSL {
		target := path.Join(loc.LinuxPath, relPath)
		cmd := exec.CommandContext(ctx, "wsl.exe", "-d", loc.Distro, "-e", "tee", target)
		hideWindow(cmd)
		cmd.Stdin = strings.NewReader(content)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("failed to write WSL file: %s (%w)", strings.TrimSpace(string(out)), err)
		}
		return nil
	}
	fullPath := filepath.Join(loc.Path, filepath.FromSlash(relPath))
	return os.WriteFile(fullPath, []byte(content), 0o644)
}

// AbortMerge aborts an active merge, rebase, cherry-pick, or revert.
func AbortMerge(ctx context.Context, loc RepoLocation) (OpResult, error) {
	state, _ := detectMergeState(ctx, loc)
	var args []string
	switch state {
	case "rebase":
		args = []string{"rebase", "--abort"}
	case "cherry-pick":
		args = []string{"cherry-pick", "--abort"}
	case "revert":
		args = []string{"revert", "--abort"}
	default:
		args = []string{"merge", "--abort"}
	}
	stdout, stderr, err := RunGitOp(ctx, loc, args...)
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	if err != nil {
		return OpResult{Success: false, Message: firstNonEmpty(strings.TrimSpace(stderr), err.Error()), Output: combined}, nil
	}
	return OpResult{Success: true, Message: "Aborted " + firstNonEmpty(state, "merge"), Output: combined}, nil
}

// ContinueInProgressOp continues an active merge, rebase, cherry-pick, or revert after conflicts are resolved.
func ContinueInProgressOp(ctx context.Context, loc RepoLocation) (OpResult, error) {
	state, _ := detectMergeState(ctx, loc)
	var args []string
	switch state {
	case "rebase":
		args = []string{"-c", "core.editor=true", "rebase", "--continue"}
	case "cherry-pick":
		args = []string{"-c", "core.editor=true", "cherry-pick", "--continue"}
	case "revert":
		args = []string{"-c", "core.editor=true", "revert", "--continue"}
	case "merge":
		args = []string{"-c", "core.editor=true", "merge", "--continue"}
	default:
		return OpResult{Success: false, Message: "No merge, rebase, cherry-pick, or revert in progress"}, nil
	}
	stdout, stderr, err := RunGitOp(ctx, loc, args...)
	return classifyMergeOrRebaseResult("Continued "+state, stdout, stderr, err), nil
}

// SkipRebase skips the current conflicting commit during an active rebase.
func SkipRebase(ctx context.Context, loc RepoLocation) (OpResult, error) {
	state, _ := detectMergeState(ctx, loc)
	if state != "rebase" {
		return OpResult{Success: false, Message: "No rebase in progress"}, nil
	}
	stdout, stderr, err := RunGitOp(ctx, loc, "rebase", "--skip")
	return classifyMergeOrRebaseResult("Skipped rebase commit", stdout, stderr, err), nil
}
