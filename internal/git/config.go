package git

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// GetGitConfig reads local (if repoPath given), global, and effective Git configuration.
// If distroOverride is provided for global config, global config is read from that WSL2 distro.
// Otherwise, if repoPath points to a WSL2 repo, global config is also read from that WSL2 distro.
func GetGitConfig(ctx context.Context, repoPath, distroOverride string) (GitConfigBundle, error) {
	bundle := GitConfigBundle{}
	var loc RepoLocation
	if strings.TrimSpace(repoPath) != "" {
		loc = ParseRepoLocation(repoPath)
		bundle.RepoName = loc.Name
		bundle.RepoPath = loc.Path
		bundle.IsWSL = loc.IsWSL
		bundle.Distro = loc.Distro
	}

	globalLoc := RepoLocation{}
	if strings.TrimSpace(distroOverride) != "" {
		globalLoc = RepoLocation{IsWSL: true, Distro: strings.TrimSpace(distroOverride)}
	} else if loc.IsWSL {
		globalLoc = RepoLocation{IsWSL: true, Distro: loc.Distro}
	}

	if globalLoc.IsWSL {
		bundle.ScopeEnvLabel = fmt.Sprintf("WSL2 (%s)", globalLoc.Distro)
	} else {
		bundle.ScopeEnvLabel = "Windows Local"
	}

	if loc.Path != "" && strings.TrimSpace(distroOverride) == "" {
		if global, local, effective, ok := readAllConfigScopes(ctx, loc); ok {
			bundle.Global = global
			bundle.Local = local
			bundle.Effective = effective
			return bundle, nil
		}
	}

	bundle.Global = readConfigScope(ctx, globalLoc, "--global", true)

	if loc.Path != "" {
		bundle.Local = readConfigScope(ctx, loc, "--local", false)
		bundle.Effective = readConfigScope(ctx, loc, "", false)
	} else {
		bundle.Effective = bundle.Global
	}

	return bundle, nil
}

func readAllConfigScopes(ctx context.Context, loc RepoLocation) (global, local, effective GitIdentity, ok bool) {
	out, _, err := RunGit(ctx, loc, "config", "--show-scope", "--list")
	if err != nil {
		return GitIdentity{}, GitIdentity{}, GitIdentity{}, false
	}
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		tabIdx := strings.IndexByte(line, '\t')
		if tabIdx <= 0 {
			continue
		}
		scope := strings.ToLower(strings.TrimSpace(line[:tabIdx]))
		kv := strings.SplitN(line[tabIdx+1:], "=", 2)
		if len(kv) != 2 {
			continue
		}
		k := strings.ToLower(strings.TrimSpace(kv[0]))
		v := strings.TrimSpace(kv[1])
		applyConfigKeyValue(&effective, k, v)
		switch scope {
		case "global":
			applyConfigKeyValue(&global, k, v)
		case "local":
			applyConfigKeyValue(&local, k, v)
		}
	}
	return global, local, effective, true
}

func readConfigScope(ctx context.Context, loc RepoLocation, scopeFlag string, skipCD bool) GitIdentity {
	args := []string{"config"}
	if scopeFlag != "" {
		args = append(args, scopeFlag)
	}
	args = append(args, "--list")

	var out string
	var err error
	if skipCD {
		out, _, err = RunGitInDir(ctx, loc, args...)
	} else {
		out, _, err = RunGit(ctx, loc, args...)
	}
	if err != nil || out == "" {
		return GitIdentity{}
	}

	var id GitIdentity
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		kv := strings.SplitN(line, "=", 2)
		if len(kv) != 2 {
			continue
		}
		k := strings.ToLower(strings.TrimSpace(kv[0]))
		v := strings.TrimSpace(kv[1])
		applyConfigKeyValue(&id, k, v)
	}
	return id
}

func applyConfigKeyValue(id *GitIdentity, k, v string) {
	switch k {
	case "user.name":
		id.UserName = v
	case "user.email":
		id.UserEmail = v
	case "init.defaultbranch":
		id.DefaultBranch = v
	case "core.autocrlf":
		id.AutoCRLF = v
	case "pull.rebase":
		id.PullRebase = v
	case "core.filemode":
		id.FileMode = v
	case "core.ignorecase":
		id.IgnoreCase = v
	case "push.autosetupremote":
		id.PushAutoSetupRemote = v
	case "fetch.prune":
		id.FetchPrune = v
	case "commit.gpgsign":
		id.GPGSign = v
	case "user.signingkey":
		id.SigningKey = v
	case "core.sshcommand":
		id.SSHCommand = v
	}
}

// SaveGitConfig writes Git configuration keys to either --local (for a repo) or --global (Windows or WSL2).
func SaveGitConfig(ctx context.Context, upd GitConfigUpdate) (OpResult, error) {
	isLocal := upd.Scope == "local"
	var loc RepoLocation
	skipCD := false
	scopeFlag := "--global"

	if isLocal {
		if strings.TrimSpace(upd.RepoPath) == "" {
			return OpResult{Success: false, Message: "No repository open for local config"}, nil
		}
		loc = ParseRepoLocation(upd.RepoPath)
		scopeFlag = "--local"
	} else {
		skipCD = true
		if strings.TrimSpace(upd.Distro) != "" {
			loc = RepoLocation{IsWSL: true, Distro: strings.TrimSpace(upd.Distro)}
		} else if strings.TrimSpace(upd.RepoPath) != "" {
			parsed := ParseRepoLocation(upd.RepoPath)
			if parsed.IsWSL {
				loc = RepoLocation{IsWSL: true, Distro: parsed.Distro}
			}
		}
	}

	pairs := []struct {
		key string
		val string
	}{
		{"user.name", strings.TrimSpace(upd.UserName)},
		{"user.email", strings.TrimSpace(upd.UserEmail)},
		{"core.autocrlf", strings.TrimSpace(upd.AutoCRLF)},
		{"pull.rebase", strings.TrimSpace(upd.PullRebase)},
		{"core.filemode", strings.TrimSpace(upd.FileMode)},
		{"core.ignorecase", strings.TrimSpace(upd.IgnoreCase)},
		{"push.autoSetupRemote", strings.TrimSpace(upd.PushAutoSetupRemote)},
		{"fetch.prune", strings.TrimSpace(upd.FetchPrune)},
		{"commit.gpgsign", strings.TrimSpace(upd.GPGSign)},
		{"user.signingkey", strings.TrimSpace(upd.SigningKey)},
		{"core.sshCommand", strings.TrimSpace(upd.SSHCommand)},
	}
	if !isLocal {
		pairs = append(pairs, struct {
			key string
			val string
		}{"init.defaultBranch", strings.TrimSpace(upd.DefaultBranch)})
	}

	// Read current values once so unchanged or already-unset keys don't spawn extra processes (especially in WSL2).
	existing := make(map[string]string)
	var listOut string
	var listErr error
	if skipCD {
		listOut, _, listErr = RunGitInDir(ctx, loc, "config", scopeFlag, "--list")
	} else {
		listOut, _, listErr = RunGit(ctx, loc, "config", scopeFlag, "--list")
	}
	hasSnapshot := listErr == nil
	if hasSnapshot {
		for _, line := range strings.Split(strings.ReplaceAll(listOut, "\r\n", "\n"), "\n") {
			if kv := strings.SplitN(line, "=", 2); len(kv) == 2 {
				existing[strings.ToLower(strings.TrimSpace(kv[0]))] = strings.TrimSpace(kv[1])
			}
		}
	}

	for _, p := range pairs {
		lk := strings.ToLower(p.key)
		if hasSnapshot {
			curVal, exists := existing[lk]
			if p.val == "" && !exists {
				continue
			}
			if p.val != "" && exists && curVal == p.val {
				continue
			}
		}
		var args []string
		if p.val == "" {
			args = []string{"config", scopeFlag, "--unset-all", p.key}
		} else {
			args = []string{"config", scopeFlag, p.key, p.val}
		}

		var stdout, stderr string
		var err error
		if p.val == "" {
			if skipCD {
				stdout, stderr, err = RunGitInDir(ctx, loc, args...)
			} else {
				stdout, stderr, err = RunGit(ctx, loc, args...)
			}
			if err == nil {
				obs, id, cmdStr, st := emitCommandStart(ctx, loc.Path, args)
				emitCommandEnd(obs, id, loc.Path, cmdStr, st, stdout, stderr, nil)
			}
		} else {
			if skipCD {
				stdout, stderr, err = RunGitInDirOp(ctx, loc, args...)
			} else {
				stdout, stderr, err = RunGitOp(ctx, loc, args...)
			}
		}
		if err != nil {
			// git config --unset-all returns exit code 5 if key didn't exist; ignore that safely
			if p.val == "" && (strings.TrimSpace(stderr) == "" || strings.Contains(err.Error(), "exit status 5")) {
				continue
			}
			if p.val == "" {
				obs, id, cmdStr, st := emitCommandStart(ctx, loc.Path, args)
				emitCommandEnd(obs, id, loc.Path, cmdStr, st, stdout, stderr, err)
			}
			return OpResult{
				Success: false,
				Message: firstNonEmpty(strings.TrimSpace(stderr), strings.TrimSpace(stdout), err.Error()),
			}, nil
		}
	}

	if isLocal && loc.Path != "" {
		_, _, _ = RunGit(ctx, loc, "update-index", "--really-refresh", "-q")
	}

	targetLabel := "Global (Windows)"
	if isLocal {
		targetLabel = "Repository (" + loc.Name + ")"
	} else if loc.IsWSL {
		targetLabel = "Global (WSL2 · " + loc.Distro + ")"
	}
	return OpResult{
		Success: true,
		Message: "Saved Git config to " + targetLabel,
	}, nil
}

// SetRepoConfigKey sets a single --local config key for a repository.
func SetRepoConfigKey(ctx context.Context, repoPath, key, value string) (OpResult, error) {
	loc := ParseRepoLocation(repoPath)
	stdout, stderr, err := RunGitOp(ctx, loc, "config", "--local", key, value)
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	if err != nil {
		return OpResult{
			Success: false,
			Message: firstNonEmpty(strings.TrimSpace(stderr), strings.TrimSpace(stdout), err.Error()),
			Output:  combined,
		}, nil
	}
	if key == "core.filemode" || key == "core.autocrlf" {
		_, _, _ = RunGit(ctx, loc, "update-index", "--really-refresh", "-q")
	}
	return OpResult{
		Success: true,
		Message: fmt.Sprintf("Set %s = %s", key, value),
		Output:  combined,
	}, nil
}

// ListSSHKeys discovers SSH private keys in Windows %USERPROFILE%\.ssh and optionally a WSL2 distro's ~/.ssh.
func ListSSHKeys(ctx context.Context, distro string) []SSHKeyInfo {
	var keys []SSHKeyInfo
	ignored := map[string]bool{
		"known_hosts": true, "known_hosts.old": true,
		"config": true, "authorized_keys": true, "environment": true,
	}

	if home, err := os.UserHomeDir(); err == nil {
		sshDir := filepath.Join(home, ".ssh")
		if entries, err := os.ReadDir(sshDir); err == nil {
			for _, e := range entries {
				if e.IsDir() {
					continue
				}
				name := e.Name()
				if strings.HasSuffix(name, ".pub") || ignored[strings.ToLower(name)] {
					continue
				}
				keys = append(keys, SSHKeyInfo{
					Name:   name,
					Path:   filepath.Join(sshDir, name),
					Source: "windows",
				})
			}
		}
	}

	if strings.TrimSpace(distro) != "" {
		script := `for f in "$HOME/.ssh/"*; do
  [ -f "$f" ] || continue
  b=$(basename "$f")
  case "$b" in *.pub|known_hosts*|config|authorized_keys) continue ;; esac
  printf '%s\t%s\n' "$b" "$f"
done
`
		cmd := exec.CommandContext(ctx, "wsl.exe", "-d", strings.TrimSpace(distro), "-e", "sh", "-s")
		cmd.Stdin = strings.NewReader(script)
		hideWindow(cmd)
		if out, err := cmd.Output(); err == nil {
			for _, line := range strings.Split(strings.ReplaceAll(string(out), "\r\n", "\n"), "\n") {
				parts := strings.SplitN(strings.TrimSpace(line), "\t", 2)
				if len(parts) == 2 && parts[0] != "" {
					keys = append(keys, SSHKeyInfo{
						Name:   parts[0],
						Path:   parts[1],
						Source: "wsl",
					})
				}
			}
		}
	}
	return keys
}

// TestSSHConnection tests SSH authentication against the repo's first remote (or git@github.com).
func TestSSHConnection(ctx context.Context, repoPath, sshCommand, distro string) OpResult {
	var loc RepoLocation
	skipCD := true
	targetURL := "git@github.com:octocat/Hello-World.git"

	if strings.TrimSpace(repoPath) != "" {
		loc = ParseRepoLocation(repoPath)
		skipCD = false
		if remotes, err := ListRemotes(ctx, loc); err == nil {
			for _, r := range remotes {
				u := r.PushURL
				if u == "" {
					u = r.FetchURL
				}
				if strings.HasPrefix(strings.ToLower(u), "git@") || strings.HasPrefix(strings.ToLower(u), "ssh://") {
					targetURL = u
					break
				}
			}
		}
	} else if strings.TrimSpace(distro) != "" {
		loc = RepoLocation{IsWSL: true, Distro: strings.TrimSpace(distro)}
	}

	args := []string{}
	if strings.TrimSpace(sshCommand) != "" {
		args = append(args, "-c", "core.sshCommand="+strings.TrimSpace(sshCommand))
	}
	args = append(args, "ls-remote", targetURL, "HEAD")

	var stdout, stderr string
	var err error
	if skipCD {
		stdout, stderr, err = RunGitInDirOp(ctx, loc, args...)
	} else {
		stdout, stderr, err = RunGitOp(ctx, loc, args...)
	}
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	if err != nil {
		return OpResult{
			Success: false,
			Message: firstNonEmpty(strings.TrimSpace(stderr), strings.TrimSpace(stdout), err.Error()),
			Output:  combined,
		}
	}
	return OpResult{
		Success: true,
		Message: "SSH connection succeeded for " + targetURL,
		Output:  combined,
	}
}

// OpenGitConfigFile opens either the repository's .git/config (scope == "local")
// or the global ~/.gitconfig (Windows or WSL2 distro) in the external editor.
func OpenGitConfigFile(ctx context.Context, repoPath, scope, distro string) error {
	if scope == "local" {
		if strings.TrimSpace(repoPath) == "" {
			return fmt.Errorf("no repository open for local config")
		}
		loc := ParseRepoLocation(repoPath)
		gitDirOut, _, err := RunGit(ctx, loc, "rev-parse", "--git-common-dir")
		gitDir := strings.TrimSpace(gitDirOut)
		if err != nil || gitDir == "" {
			return OpenInEditor(loc, ".git/config")
		}
		if loc.IsWSL {
			cfgPath := gitDir
			if !strings.HasPrefix(cfgPath, "/") {
				cfgPath = strings.TrimRight(loc.LinuxPath, "/") + "/" + cfgPath
			}
			cfgPath = strings.TrimRight(cfgPath, "/") + "/config"
			return OpenInEditor(RepoLocation{
				IsWSL:     true,
				Distro:    loc.Distro,
				LinuxPath: cfgPath,
			}, "")
		}
		if !filepath.IsAbs(gitDir) {
			gitDir = filepath.Join(loc.Path, gitDir)
		}
		return OpenInEditor(RepoLocation{Path: filepath.Join(gitDir, "config")}, "")
	}

	targetDistro := strings.TrimSpace(distro)
	if targetDistro == "" && strings.TrimSpace(repoPath) != "" {
		if parsed := ParseRepoLocation(repoPath); parsed.IsWSL {
			targetDistro = parsed.Distro
		}
	}
	if targetDistro != "" {
		cmd := exec.CommandContext(ctx, "wsl.exe", "-d", targetDistro, "-e", "sh", "-c", `printf '%s' "$HOME/.gitconfig"`)
		hideWindow(cmd)
		out, err := cmd.Output()
		if err != nil || strings.TrimSpace(string(out)) == "" {
			return fmt.Errorf("failed to resolve WSL ~/.gitconfig path")
		}
		return OpenInEditor(RepoLocation{
			IsWSL:     true,
			Distro:    targetDistro,
			LinuxPath: strings.TrimSpace(string(out)),
		}, "")
	}

	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	cfgPath := filepath.Join(home, ".gitconfig")
	if _, statErr := os.Stat(cfgPath); os.IsNotExist(statErr) {
		_ = os.WriteFile(cfgPath, []byte{}, 0644)
	}
	return OpenInEditor(RepoLocation{Path: cfgPath}, "")
}
