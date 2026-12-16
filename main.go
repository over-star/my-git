package main

import (
	"embed"
	"log"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"gitpulse/internal/ai"
	"gitpulse/internal/git"
	"gitpulse/internal/store"
)

//go:embed all:frontend/dist
var assets embed.FS

func init() {
	application.RegisterEvent[git.CloneProgressEvent]("clone:progress")
	application.RegisterEvent[git.RemoteProgressEvent]("remote:progress")
	application.RegisterEvent[git.CommandEvent]("git:command")
	application.RegisterEvent[UpdateStatus]("update:status")
	application.RegisterEvent[string]("app:open-repo")
	application.RegisterEvent[string]("repo:changed")
	application.RegisterEvent[bool]("app:window-focus")
}

func main() {
	st, err := store.NewStore()
	if err != nil {
		log.Fatal(err)
	}
	gitService := NewGitService(st)
	updateService := NewUpdateService(AppVersion, githubRepoSlug)

	var app *application.App
	var mainWin *application.WebviewWindow
	var allowQuit atomic.Bool

	showMainWindow := func() {
		if mainWin == nil {
			return
		}
		if mainWin.IsMinimised() {
			mainWin.UnMinimise()
		}
		mainWin.Show()
		mainWin.Focus()
		if app != nil {
			app.Event.Emit("app:window-focus", true)
		}
	}

	updateService.setQuitCallback(func(allow bool) {
		allowQuit.Store(allow)
	})
	updateService.setTokenGetter(func() string {
		return st.GetAppSettings().GithubToken
	})

	app = application.New(application.Options{
		Name:        "mygit",
		Description: "Lightweight Windows & WSL2 Git GUI Client",
		Services: []application.Service{
			application.NewService(gitService),
			application.NewService(ai.NewService(st, gitService.withCmdEcho)),
			application.NewService(updateService),
		},
		Assets: application.AssetOptions{
			Handler: application.AssetFileServerFS(assets),
		},
		SingleInstance: &application.SingleInstanceOptions{
			UniqueID: "com.overstar.mygit",
			OnSecondInstanceLaunch: func(data application.SecondInstanceData) {
				showMainWindow()
				if app != nil && len(data.Args) > 0 {
					candidate := strings.TrimSpace(data.Args[0])
					if candidate != "" {
						app.Event.Emit("app:open-repo", candidate)
					}
				}
			},
		},
		Windows: application.WindowsOptions{
			DisableQuitOnLastWindowClosed: true,
		},
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
	})
	gitService.SetApp(app)
	if err := updateService.AttachApp(app); err != nil {
		log.Printf("updater init warning: %v", err)
	}

	winState := st.GetWindowState()
	startState := application.WindowStateNormal
	if winState.Maximised {
		startState = application.WindowStateMaximised
	}

	var winMu sync.Mutex
	lastWindowState := winState
	var saveWinTimer *time.Timer

	captureAndSaveWindowState := func() {
		if mainWin == nil || !mainWin.IsVisible() || mainWin.IsMinimised() {
			return
		}
		maximised := mainWin.IsMaximised()
		winMu.Lock()
		if saveWinTimer != nil {
			saveWinTimer.Stop()
			saveWinTimer = nil
		}
		next := lastWindowState
		next.Maximised = maximised
		if !maximised {
			w, h := mainWin.Size()
			if w >= store.MinWindowWidth && h >= store.MinWindowHeight {
				next.Width = w
				next.Height = h
			}
		}
		lastWindowState = next
		winMu.Unlock()
		st.SaveWindowState(next)
	}

	scheduleWindowSave := func() {
		winMu.Lock()
		if saveWinTimer != nil {
			saveWinTimer.Stop()
		}
		saveWinTimer = time.AfterFunc(300*time.Millisecond, captureAndSaveWindowState)
		winMu.Unlock()
	}

	mainWin = app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:                      "mygit",
		Width:                      winState.Width,
		Height:                     winState.Height,
		MinWidth:                   store.MinWindowWidth,
		MinHeight:                  store.MinWindowHeight,
		StartState:                 startState,
		Frameless:                  true,
		DefaultContextMenuDisabled: true,
		Mac: application.MacWindow{
			InvisibleTitleBarHeight: 36,
			Backdrop:                application.MacBackdropTranslucent,
			TitleBar:                application.MacTitleBarHiddenInset,
		},
		BackgroundColour: application.NewRGB(248, 249, 255),
		URL:              "/",
	})

	for _, ev := range []events.WindowEventType{
		events.Common.WindowDidResize,
		events.Common.WindowMaximise,
		events.Common.WindowUnMaximise,
		events.Common.WindowRestore,
	} {
		mainWin.OnWindowEvent(ev, func(_ *application.WindowEvent) {
			scheduleWindowSave()
		})
	}

	mainWin.OnWindowEvent(events.Common.WindowFocus, func(_ *application.WindowEvent) {
		if app != nil {
			app.Event.Emit("app:window-focus", true)
		}
	})

	mainWin.RegisterHook(events.Common.WindowClosing, func(event *application.WindowEvent) {
		captureAndSaveWindowState()
		if allowQuit.Load() {
			gitService.StopWatcher()
			return
		}
		event.Cancel()
		mainWin.Hide()
	})

	tray := app.SystemTray.New()
	tray.SetIcon(trayIcon)
	tray.SetTooltip("mygit")
	trayMenu := application.NewMenu()
	trayMenu.Add("显示主窗口").OnClick(func(_ *application.Context) {
		showMainWindow()
	})
	trayMenu.AddSeparator()
	trayMenu.Add("退出 mygit").OnClick(func(_ *application.Context) {
		captureAndSaveWindowState()
		gitService.StopWatcher()
		allowQuit.Store(true)
		app.Quit()
	})
	tray.SetMenu(trayMenu)
	tray.OnClick(func() {
		showMainWindow()
	})
	tray.OnDoubleClick(func() {
		showMainWindow()
	})

	if err := app.Run(); err != nil {
		log.Fatal(err)
	}
}
