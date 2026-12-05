package git

import (
	"bytes"
	"context"
	"fmt"
	"strings"
)

type rawDiffLine struct {
	kind      byte // ' ', '+', '-'
	rawBody   string
	noNewline bool
}

type rawDiffHunk struct {
	header   string
	oldStart int
	oldCount int
	newStart int
	newCount int
	lines    []rawDiffLine
}

type rawParsedDiff struct {
	headerLines []string
	hunks       []rawDiffHunk
	isNewFile   bool
	isDelFile   bool
	isBinary    bool
}

// ApplyHunkPatch stages, unstages, or discards a single diff hunk or selected lines within it.
// action must be "stage", "unstage", or "discard".
// lineIndices contains 0-based indices into the hunk's Lines slice; when empty, the entire hunk is applied.
func ApplyHunkPatch(
	ctx context.Context,
	loc RepoLocation,
	relPath string,
	staged bool,
	isUntracked bool,
	action string,
	hunkIndex int,
	lineIndices []int,
) error {
	switch action {
	case "stage", "unstage", "discard":
	default:
		return fmt.Errorf("invalid hunk action: %q", action)
	}
	if action == "stage" && staged {
		return fmt.Errorf("cannot stage an already staged change")
	}
	if action == "unstage" && !staged {
		return fmt.Errorf("cannot unstage an unstaged change")
	}
	if action == "discard" && staged {
		return fmt.Errorf("unstage changes before discarding")
	}
	if hunkIndex < 0 {
		return fmt.Errorf("invalid hunk index: %d", hunkIndex)
	}

	if isUntracked && !staged {
		return applyUntrackedPartial(ctx, loc, relPath, action, hunkIndex, lineIndices)
	}

	diffArgs := []string{"diff", "--no-color", "--unified=3"}
	if staged {
		diffArgs = append(diffArgs, "--cached")
	}
	diffArgs = append(diffArgs, "--", relPath)

	stdout, stderr, err := RunGit(ctx, loc, diffArgs...)
	if err != nil && stdout == "" {
		return fmt.Errorf("git diff failed: %s (%w)", strings.TrimSpace(stderr), err)
	}

	parsed := parseRawUnifiedDiff(stdout)
	if parsed.isBinary {
		return fmt.Errorf("hunk/line operations are not supported on binary files")
	}
	if hunkIndex >= len(parsed.hunks) {
		return fmt.Errorf("hunk index %d out of range (found %d hunks)", hunkIndex, len(parsed.hunks))
	}

	patch, err := buildPartialPatch(relPath, parsed, hunkIndex, lineIndices, action != "stage")
	if err != nil {
		return err
	}

	applyArgs := []string{"apply"}
	switch action {
	case "stage":
		applyArgs = append(applyArgs, "--cached", "--recount", "-")
	case "unstage":
		applyArgs = append(applyArgs, "--cached", "--reverse", "--recount", "-")
	case "discard":
		applyArgs = append(applyArgs, "--reverse", "--recount", "-")
	}

	_, applyStderr, applyErr := RunGitWithStdinOp(ctx, loc, patch, applyArgs...)
	if applyErr != nil {
		return fmt.Errorf("%s hunk failed: %s (%w)", action, strings.TrimSpace(applyStderr), applyErr)
	}
	return nil
}

func applyUntrackedPartial(
	ctx context.Context,
	loc RepoLocation,
	relPath string,
	action string,
	hunkIndex int,
	lineIndices []int,
) error {
	if hunkIndex != 0 {
		return fmt.Errorf("untracked file only has 1 hunk")
	}
	if len(lineIndices) == 0 {
		if action == "stage" {
			return StageFile(ctx, loc, relPath)
		}
		return DiscardFile(ctx, loc, relPath, true)
	}

	raw, size, err := readRepoFileBytes(ctx, loc, relPath, 5*1024*1024)
	if err != nil {
		return fmt.Errorf("failed to read untracked file: %w", err)
	}
	if size > 5*1024*1024 {
		return fmt.Errorf("untracked file is too large for line-level operation")
	}
	checkLen := len(raw)
	if checkLen > 8192 {
		checkLen = 8192
	}
	if bytes.IndexByte(raw[:checkLen], 0) >= 0 {
		return fmt.Errorf("line-level operations are not supported on binary files")
	}

	useCRLF := bytes.Contains(raw, []byte("\r\n"))
	hasTrailingLF := len(raw) > 0 && raw[len(raw)-1] == '\n'
	normalized := strings.ReplaceAll(string(raw), "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}

	selected := make(map[int]bool, len(lineIndices))
	for _, idx := range lineIndices {
		if idx >= 0 && idx < len(lines) {
			selected[idx] = true
		}
	}
	if len(selected) == 0 {
		return fmt.Errorf("no lines selected")
	}
	if len(selected) == len(lines) {
		if action == "stage" {
			return StageFile(ctx, loc, relPath)
		}
		return DiscardFile(ctx, loc, relPath, true)
	}

	lineEnding := "\n"
	if useCRLF {
		lineEnding = "\r\n"
	}

	if action == "discard" {
		kept := make([]string, 0, len(lines)-len(selected))
		for i, l := range lines {
			if !selected[i] {
				kept = append(kept, l)
			}
		}
		content := strings.Join(kept, lineEnding)
		if hasTrailingLF && len(kept) > 0 {
			content += lineEnding
		}
		return WriteRepoFile(ctx, loc, relPath, content)
	}

	// Stage selected lines of an untracked file as a new file in the index.
	var sb strings.Builder
	sb.WriteString("diff --git a/")
	sb.WriteString(relPath)
	sb.WriteString(" b/")
	sb.WriteString(relPath)
	sb.WriteString("\nnew file mode 100644\n--- /dev/null\n+++ b/")
	sb.WriteString(relPath)
	sb.WriteString("\n")
	sb.WriteString(fmt.Sprintf("@@ -0,0 +1,%d @@\n", len(selected)))
	for i, l := range lines {
		if !selected[i] {
			continue
		}
		sb.WriteByte('+')
		sb.WriteString(l)
		if useCRLF {
			sb.WriteByte('\r')
		}
		sb.WriteByte('\n')
		if i == len(lines)-1 && !hasTrailingLF {
			sb.WriteString(`\ No newline at end of file`)
			sb.WriteByte('\n')
		}
	}

	_, stderr, applyErr := RunGitWithStdinOp(ctx, loc, sb.String(), "apply", "--cached", "--unidiff-zero", "-")
	if applyErr != nil {
		return fmt.Errorf("stage lines failed: %s (%w)", strings.TrimSpace(stderr), applyErr)
	}
	return nil
}

func parseRawUnifiedDiff(raw string) rawParsedDiff {
	res := rawParsedDiff{}
	if strings.TrimSpace(raw) == "" {
		return res
	}

	lines := strings.Split(raw, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}

	inHeader := true
	var cur *rawDiffHunk

	for _, line := range lines {
		noCR := strings.TrimSuffix(line, "\r")
		if strings.HasPrefix(noCR, "Binary files ") || strings.HasPrefix(noCR, "GIT binary patch") {
			res.isBinary = true
			return res
		}
		if strings.HasPrefix(noCR, "@@ ") {
			inHeader = false
			if cur != nil {
				res.hunks = append(res.hunks, *cur)
			}
			os, oc, ns, nc := parseHunkHeader(noCR)
			cur = &rawDiffHunk{
				header:   noCR,
				oldStart: os,
				oldCount: oc,
				newStart: ns,
				newCount: nc,
			}
			continue
		}
		if inHeader {
			res.headerLines = append(res.headerLines, noCR)
			if noCR == "--- /dev/null" {
				res.isNewFile = true
			}
			if noCR == "+++ /dev/null" {
				res.isDelFile = true
			}
			continue
		}
		if cur == nil {
			continue
		}
		if noCR == `\ No newline at end of file` {
			if len(cur.lines) > 0 {
				cur.lines[len(cur.lines)-1].noNewline = true
			}
			continue
		}
		if len(line) == 0 {
			cur.lines = append(cur.lines, rawDiffLine{kind: ' ', rawBody: ""})
			continue
		}
		switch line[0] {
		case '+', '-', ' ':
			cur.lines = append(cur.lines, rawDiffLine{kind: line[0], rawBody: line[1:]})
		}
	}
	if cur != nil {
		res.hunks = append(res.hunks, *cur)
	}
	return res
}

func buildPartialPatch(
	relPath string,
	parsed rawParsedDiff,
	hunkIndex int,
	lineIndices []int,
	reverse bool,
) (string, error) {
	hunk := parsed.hunks[hunkIndex]
	selected := make(map[int]bool)

	if len(lineIndices) == 0 {
		for i, l := range hunk.lines {
			if l.kind == '+' || l.kind == '-' {
				selected[i] = true
			}
		}
	} else {
		for _, idx := range lineIndices {
			if idx >= 0 && idx < len(hunk.lines) {
				k := hunk.lines[idx].kind
				if k == '+' || k == '-' {
					selected[idx] = true
				}
			}
		}
	}

	if len(selected) == 0 {
		return "", fmt.Errorf("no changed lines selected in hunk")
	}

	var outLines []rawDiffLine
	oldCount, newCount := 0, 0
	hasContext := false

	i := 0
	for i < len(hunk.lines) {
		l := hunk.lines[i]
		if l.kind == ' ' {
			outLines = append(outLines, l)
			oldCount++
			newCount++
			hasContext = true
			i++
			continue
		}

		// Collect contiguous del* + add* change block so paired edits stay aligned.
		delStart := i
		for i < len(hunk.lines) && hunk.lines[i].kind == '-' {
			i++
		}
		delEnd := i
		addStart := i
		for i < len(hunk.lines) && hunk.lines[i].kind == '+' {
			i++
		}
		addEnd := i

		delLen := delEnd - delStart
		addLen := addEnd - addStart
		maxLen := delLen
		if addLen > maxLen {
			maxLen = addLen
		}

		// Check if the entire block is selected so we can preserve standard del-then-add ordering.
		allBlockSelected := true
		for idx := delStart; idx < addEnd; idx++ {
			if !selected[idx] {
				allBlockSelected = false
				break
			}
		}

		if allBlockSelected {
			for idx := delStart; idx < delEnd; idx++ {
				outLines = append(outLines, hunk.lines[idx])
				oldCount++
			}
			for idx := addStart; idx < addEnd; idx++ {
				outLines = append(outLines, hunk.lines[idx])
				newCount++
			}
			continue
		}

		for k := 0; k < maxLen; k++ {
			if !reverse {
				if k < delLen {
					dl := hunk.lines[delStart+k]
					if selected[delStart+k] {
						outLines = append(outLines, dl)
						oldCount++
					} else {
						outLines = append(outLines, rawDiffLine{kind: ' ', rawBody: dl.rawBody, noNewline: dl.noNewline})
						oldCount++
						newCount++
						hasContext = true
					}
				}
				if k < addLen && selected[addStart+k] {
					outLines = append(outLines, hunk.lines[addStart+k])
					newCount++
				}
			} else {
				if k < delLen && selected[delStart+k] {
					outLines = append(outLines, hunk.lines[delStart+k])
					oldCount++
				}
				if k < addLen {
					al := hunk.lines[addStart+k]
					if selected[addStart+k] {
						outLines = append(outLines, al)
						newCount++
					} else {
						outLines = append(outLines, rawDiffLine{kind: ' ', rawBody: al.rawBody, noNewline: al.noNewline})
						oldCount++
						newCount++
						hasContext = true
					}
				}
			}
		}
	}

	headerLines := parsed.headerLines
	oldStart := hunk.oldStart
	newStart := hunk.newStart

	// Partial reverse of a newly added file (or partial forward of a deleted file)
	// leaves remaining lines as context, so it must be patched against a/relPath -> b/relPath.
	if (parsed.isNewFile && reverse && hasContext) || (parsed.isDelFile && !reverse && hasContext) {
		headerLines = []string{
			fmt.Sprintf("diff --git a/%s b/%s", relPath, relPath),
			fmt.Sprintf("--- a/%s", relPath),
			fmt.Sprintf("+++ b/%s", relPath),
		}
		oldStart = 1
		newStart = 1
	}

	var sb strings.Builder
	for _, h := range headerLines {
		sb.WriteString(h)
		sb.WriteByte('\n')
	}
	sb.WriteString(fmt.Sprintf("@@ -%d,%d +%d,%d @@\n", oldStart, oldCount, newStart, newCount))
	for idx, l := range outLines {
		sb.WriteByte(l.kind)
		sb.WriteString(l.rawBody)
		sb.WriteByte('\n')
		if l.noNewline && canEmitNoNewline(outLines, idx, l.kind) {
			sb.WriteString(`\ No newline at end of file`)
			sb.WriteByte('\n')
		}
	}
	return sb.String(), nil
}

func canEmitNoNewline(lines []rawDiffLine, idx int, kind byte) bool {
	hasOldAfter := false
	hasNewAfter := false
	for j := idx + 1; j < len(lines); j++ {
		nextKind := lines[j].kind
		if nextKind == '-' || nextKind == ' ' {
			hasOldAfter = true
		}
		if nextKind == '+' || nextKind == ' ' {
			hasNewAfter = true
		}
	}
	switch kind {
	case '-':
		return !hasOldAfter
	case '+':
		return !hasNewAfter
	case ' ':
		return !hasOldAfter
	default:
		return false
	}
}
