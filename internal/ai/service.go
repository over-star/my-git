package ai

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"

	"gitpulse/internal/store"
)

type Service struct {
	store       *store.Store
	withEcho    func(context.Context) context.Context
	mu          sync.Mutex
	sessionKeys map[string]string
	pending     *pendingPlan
}

func NewService(st *store.Store, withEcho func(context.Context) context.Context) *Service {
	return &Service{store: st, withEcho: withEcho}
}

type Channel struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	BaseURL   string   `json:"baseUrl"`
	Models    []string `json:"models"`
	Model     string   `json:"model"`
	AllowHTTP bool     `json:"allowHttp,omitempty"`
	HasKey    bool     `json:"hasKey"`
	// Write-only values. Never returned by GetSettings or SaveSettings.
	Key    string `json:"key,omitempty"`
	Forget bool   `json:"forget,omitempty"`
}

type Settings struct {
	Enabled    bool      `json:"enabled"`
	ActiveID   string    `json:"activeId"`
	Channels   []Channel `json:"channels"`
	Language   string    `json:"language"`
	Persistent bool      `json:"persistent"`
}

type connection struct {
	ID, BaseURL, Model, Language string
}

func (s *Service) settings() Settings {
	c := s.store.AIConfig()
	if c.Language == "" {
		c.Language = "zh"
	}
	result := Settings{Enabled: c.Enabled, ActiveID: c.ActiveID, Language: c.Language, Persistent: persistentKeys, Channels: []Channel{}}
	for _, ch := range c.Channels {
		result.Channels = append(result.Channels, Channel{
			ID: ch.ID, Name: ch.Name, BaseURL: ch.BaseURL, Model: ch.Model, Models: append([]string{}, ch.Models...),
			AllowHTTP: ch.AllowHTTP,
			HasKey:    len(ch.ProtectedKey) > 0 || s.sessionKeys[ch.ID] != "",
		})
	}
	return result
}

func (s *Service) GetSettings() Settings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings()
}

func isLocalOrPrivateHost(host string) bool {
	h := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	if h == "" {
		return false
	}
	if i := strings.IndexByte(h, '%'); i >= 0 {
		if addr, err := netip.ParseAddr(h[:i]); err == nil {
			return isPrivateAddr(addr)
		}
	}
	if addr, err := netip.ParseAddr(h); err == nil {
		return isPrivateAddr(addr)
	}
	if h == "localhost" || strings.HasSuffix(h, ".localhost") || !strings.Contains(h, ".") {
		return true
	}
	for _, suffix := range []string{".local", ".internal", ".lan", ".home", ".corp", ".intranet", ".arpa"} {
		if strings.HasSuffix(h, suffix) {
			return true
		}
	}
	return false
}

func isPrivateAddr(addr netip.Addr) bool {
	if addr.IsLoopback() || addr.IsPrivate() || addr.IsLinkLocalUnicast() {
		return true
	}
	// Include CGNAT (100.64.0.0/10) commonly used by Tailscale and corporate VPNs.
	if addr.Is4() {
		b := addr.As4()
		return b[0] == 100 && b[1] >= 64 && b[1] <= 127
	}
	return false
}

func normalize(ch Channel) (Channel, error) {
	ch.BaseURL = strings.TrimRight(strings.TrimSpace(ch.BaseURL), "/")
	ch.BaseURL = strings.TrimSuffix(ch.BaseURL, "/chat/completions")
	ch.Model = strings.TrimSpace(ch.Model)
	ch.Name = strings.TrimSpace(ch.Name)
	u, err := url.Parse(ch.BaseURL)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.ForceQuery {
		return ch, errors.New("请输入有效的 API 地址，不能包含账号、查询参数或片段")
	}
	allowedHTTP := ch.AllowHTTP || isLocalOrPrivateHost(u.Hostname())
	if u.Scheme != "https" && !(allowedHTTP && u.Scheme == "http") {
		return ch, errors.New("公网远程接口请使用 HTTPS，本机或内网接口可使用 HTTP；如需强制使用 HTTP，请在配置中勾选「允许 HTTP」")
	}
	return ch, nil
}

// Stored credentials are scoped to both channel ID and exact endpoint.
func (s *Service) resolve(ch Channel) (string, error) {
	key := strings.TrimSpace(ch.Key)
	if strings.ContainsAny(key, "\r\n") || len(key) > 8192 {
		return "", errors.New("API Key 格式无效")
	}
	if key != "" || ch.Forget {
		return key, nil
	}
	for _, old := range s.store.AIConfig().Channels {
		if ch.ID != old.ID || ch.BaseURL != old.BaseURL {
			continue
		}
		if !persistentKeys {
			return s.sessionKeys[ch.ID], nil
		}
		raw, err := cryptKey(old.ProtectedKey, false)
		if err != nil {
			return "", errors.New("无法读取已保存的 API Key，请重新输入或清除")
		}
		return string(raw), nil
	}
	return "", nil
}

func (s *Service) SaveSettings(cfg Settings) (Settings, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if cfg.Language != "en" {
		cfg.Language = "zh"
	}
	saved := store.AIConfig{Enabled: cfg.Enabled, ActiveID: cfg.ActiveID, Language: cfg.Language}
	session := make(map[string]string)
	seen := make(map[string]bool)
	activeModel := ""
	for _, item := range cfg.Channels {
		ch, err := normalize(item)
		if err != nil {
			return Settings{}, fmt.Errorf("%s · %w", item.Name, err)
		}
		if ch.ID == "" || seen[ch.ID] || ch.Name == "" {
			return Settings{}, errors.New("请检查渠道名称和编号")
		}
		seen[ch.ID] = true
		models := cleanModels(append(append([]string{}, ch.Models...), ch.Model))
		if ch.ID == cfg.ActiveID {
			activeModel = ch.Model
		}
		key, err := s.resolve(ch)
		if err != nil {
			return Settings{}, err
		}
		sealed, err := cryptKey([]byte(key), true)
		if err != nil {
			return Settings{}, errors.New("无法加密 API Key")
		}
		if !persistentKeys {
			session[ch.ID] = key
		}
		saved.Channels = append(saved.Channels, store.AIChannel{
			ID: ch.ID, Name: ch.Name, BaseURL: ch.BaseURL, Models: models, Model: ch.Model, AllowHTTP: ch.AllowHTTP, ProtectedKey: sealed,
		})
	}
	if cfg.Enabled && activeModel == "" {
		return Settings{}, errors.New("请为当前渠道选择模型")
	}
	if !seen[cfg.ActiveID] {
		saved.ActiveID = ""
	}
	if err := s.store.SaveAIConfig(saved); err != nil {
		return Settings{}, err
	}
	s.sessionKeys = session
	s.pending = nil
	return s.settings(), nil
}

func (s *Service) connect(ch Channel) (connection, string, error) {
	ch, err := normalize(ch)
	if err != nil {
		return connection{}, "", err
	}
	key, err := s.resolve(ch)
	return connection{ID: ch.ID, BaseURL: ch.BaseURL, Model: ch.Model}, key, err
}

func (s *Service) TestConnection(ctx context.Context, ch Channel) error {
	s.mu.Lock()
	cfg, key, err := s.connect(ch)
	s.mu.Unlock()
	if err != nil {
		return err
	}
	if cfg.Model == "" {
		return errors.New("请先选择模型")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	_, err = complete(ctx, cfg, key, "Reply briefly.", "Reply OK.")
	return err
}

func (s *Service) ListModels(ctx context.Context, ch Channel) ([]string, error) {
	s.mu.Lock()
	cfg, key, err := s.connect(ch)
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return listModels(ctx, cfg, key)
}

func (s *Service) active() (connection, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cfg := s.settings()
	if !cfg.Enabled {
		return connection{}, "", errors.New("请先在软件设置中启用 AI")
	}
	for _, ch := range cfg.Channels {
		if ch.ID == cfg.ActiveID && ch.Model != "" {
			c, k, err := s.connect(ch)
			c.Language = cfg.Language
			return c, k, err
		}
	}
	return connection{}, "", errors.New("请先选择当前渠道和模型")
}

type PreviewFile struct {
	Path         string `json:"path"`
	OrigPath     string `json:"origPath,omitempty"`
	Status       string `json:"status"`
	Additions    int    `json:"additions"`
	Deletions    int    `json:"deletions"`
	MetadataOnly bool   `json:"metadataOnly,omitempty"`
	Truncated    bool   `json:"truncated,omitempty"`
	Content      string `json:"content,omitempty"`
}

type Preview struct {
	Text     string        `json:"text"`
	Note     string        `json:"note"`
	Stamp    string        `json:"stamp"`
	Endpoint string        `json:"endpoint"`
	Model    string        `json:"model"`
	Files    []PreviewFile `json:"files,omitempty"`
}

func prepare(ctx context.Context, cfg connection, req Request) (Preview, error) {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	p, err := collect(ctx, req)
	if err != nil {
		return Preview{}, err
	}
	p.Endpoint = cfg.BaseURL
	p.Model = cfg.Model
	p.Stamp = fmt.Sprintf("%x", sha256.Sum256([]byte(strings.Join([]string{
		cfg.ID, cfg.BaseURL, cfg.Model, cfg.Language, req.Kind, req.RepoPath, p.Text, p.Note,
	}, "\x00"))))
	return p, nil
}

func (s *Service) Preview(ctx context.Context, req Request) (Preview, error) {
	cfg, _, err := s.active()
	if err != nil {
		return Preview{}, err
	}
	return prepare(ctx, cfg, req)
}

// Rebuild the preview before sending so a changed index or endpoint can't
// silently substitute different data for the user's reviewed input.
func (s *Service) Generate(ctx context.Context, req Request, stamp string) (Result, error) {
	cfg, key, err := s.active()
	if err != nil {
		return Result{}, err
	}
	p, err := prepare(ctx, cfg, req)
	if err != nil {
		return Result{}, err
	}
	if p.Stamp != stamp {
		return Result{}, errors.New("内容或 AI 设置已变化，请重新预览")
	}
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	content, err := complete(ctx, cfg, key, prompt(req.Kind, cfg.Language), p.Text)
	if err != nil {
		return Result{}, err
	}
	result, err := parseResult(req.Kind, content)
	if err != nil {
		return Result{}, err
	}
	if req.Kind == "plan" {
		if !strings.Contains(req.Instruction, result.action.Target) {
			return Result{}, errors.New("模型提供了指令中未指定的目标，请写明完整分支名或文件路径")
		}
		result.Plan, err = s.makePlan(ctx, req.RepoPath, result.action)
	}
	return result, err
}
