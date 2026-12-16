<p align="center">
  <img src="frontend/public/mygit-icon.png" alt="" width="88" height="88">
</p>

<h1 align="center">mygit</h1>

<p align="center">
  面向 Windows 和 WSL2 的桌面 Git 客户端
</p>

<p align="center">
  <a href="https://github.com/over-star/my-git/actions/workflows/release.yml"><img src="https://github.com/over-star/my-git/actions/workflows/release.yml/badge.svg" alt="Windows 发布工作流"></a>
</p>

<p align="center">
  <a href="https://github.com/over-star/my-git/releases/latest"><strong>下载 Windows 版</strong></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#日常使用">日常使用</a> ·
  <a href="#ai-助手">AI 助手</a> ·
  <a href="#从源码运行">从源码运行</a> ·
  <a href="https://github.com/over-star/my-git/issues">反馈问题</a>
</p>

mygit 把 Windows 目录和 WSL2 仓库放在同一个标签栏。你可以先沿着提交图找到一次修改，再查看每一行的差异。提交自己的改动时，也能只选中其中几行。

<details>
<summary>界面设计稿 · 提交图、暂存区与冲突解决</summary>

以下三张图来自项目早期的 GitPulse 设计稿，实际按钮位置和名称以当前版本为准。

**提交图与文件历史**

![提交图设计稿，包含分支轨迹、提交信息和文件差异](stitch_elegant_desktop_git_client/commit_graph_history_fork_win11/screen.png)

**暂存区与并排差异**

![暂存区设计稿，左侧为文件列表，右侧对比修改前后的代码](stitch_elegant_desktop_git_client/staging_diff_inspector_fork_win11/screen.png)

**冲突解决与结果预览**

![冲突解决设计稿，展示两侧变更和下方的合并预览](stitch_elegant_desktop_git_client/merge_conflict_resolver_fork_win11/screen.png)

</details>

## 快速开始

在 Windows x64 上安装 [Git for Windows](https://gitforwindows.org/)，确认终端能运行 `git --version`。界面使用 [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)，如果系统缺少该组件，请先安装。

从 [GitHub Releases](https://github.com/over-star/my-git/releases/latest) 下载适合你的文件。

| 文件 | 用途 |
| --- | --- |
| `mygit-amd64-installer.exe` | 运行安装向导，安装到当前用户目录 |
| `mygit-windows-amd64.zip` | 解压后直接运行 `mygit.exe` |
| `checksums.txt` | 用 PowerShell 的 `Get-FileHash` 核对下载文件的 SHA-256 |

第一次打开时，选择 **Open & Recent** 打开已有仓库，或用 **Clone Remote** 克隆远程仓库、**Init Repository** 初始化新仓库。之后点击标签栏的 **＋** 就能再打开一个项目。

**使用 WSL2** 时，请在对应的 Linux 发行版内安装 Git。在 **WSL2 Browser** 中选择发行版，再打开 `/home/you/projects/atlas-notes` 这样的 Linux 路径。mygit 会在该发行版内运行 Git 命令。也可直接输入 `\\wsl.localhost\Ubuntu\home\you\projects\atlas-notes` 这样的路径。

> [!TIP]
> 关闭主窗口会将 mygit 收到系统托盘。要完全退出，请右键托盘图标，选择「退出 mygit」。

## 日常使用

### 查看提交历史

单击左侧分支名可查看提交图，不会切换工作区。选择「全部提交」查看不同分支在哪里分叉、合并，或选择「仅所选分支」缩小范围。

按 `Ctrl + F` 输入提交信息、作者或哈希。选中一条提交后，可以查看变更文件、逐行差异和当时的文件树。

双击分支可切换到该分支。如果它已在另一个 Worktree 中检出，mygit 会打开相应的工作树标签页。

### 只提交一部分改动

同一个文件里同时有修复和重构时，可以分两次提交。

1. 打开「本地变更」，选中未暂存的文件。用 **Unified** 或 **Split** 查看差异。
2. 点击变更行的行号，按住 `Shift` 再点一次可选中一段。点击 **Stage Selected** 暂存所选行，或用 **Stage Hunk** 暂存整个差异块。
3. 在 **Staged Changes** 中复核本次要提交的内容，填写标题和说明，再选择 **Commit** 或 **Commit & Push**。

### 逐块解决冲突

合并或变基遇到冲突时，打开「冲突解决」。对每个文本冲突块，可以采用 **Ours**、**Theirs**，保留双方并调整顺序，或直接手改。下方会实时预览合并结果。

检查剩余冲突和标记，确认无误后点击「完成并暂存文件」。所有文件处理完毕后，再完成合并提交或继续变基。

### 分支与工作区

| 场景 | 操作 |
| --- | --- |
| 当前改动还没完成，需要临时修复另一条分支 | 新建 **Worktree**，在独立目录和标签页处理修复 |
| 暂时收起本地修改 | 使用 **Stash**，之后选择 **Apply** 保留储藏记录，或 **Pop** 恢复并移除记录 |
| 只需要另一条分支中的一次提交 | 在提交图中右键目标提交，选择 **Cherry-pick Commit** |
| 查看远程同步进度 | 在工具栏运行 **Fetch**、**Pull** 或 **Push**，展开命令记录查看执行结果 |

## AI 助手

从 [v0.1.15](https://github.com/over-star/my-git/releases/tag/v0.1.15) 起，mygit 提供可选的 AI 助手。AI 默认关闭，日常 Git 操作无需配置模型。

| 入口 | 可完成的工作 |
| --- | --- |
| 本地变更 | 根据暂存区生成提交标题和说明，或在提交前审查代码并定位到相关行 |
| 文件差异 | 解释工作区或历史提交中当前文件的改动 |
| 冲突解决 | 分析单个冲突块并生成可编辑的合并建议 |
| 工作报告 | 按日期和作者汇总当前仓库的提交，生成日报或周报 |
| AI 操作 | 用自然语言查询状态、创建或切换本地分支、暂存单个文件，确认命令后执行 |

打开 **设置 → AI 配置**，添加兼容 OpenAI Chat Completions 的渠道。填写地址和密钥后可获取模型列表，也可以手动输入模型 ID。选中模型，测试连接，开启 AI 并保存。多个渠道各自保留配置，同一时间使用一个模型。

> [!IMPORTANT]
> 使用远程模型时，点击生成会将预览中的内容发送给所选服务。请先检查代码和提交记录中是否含有敏感信息。有关本机模型、密钥存储和发送范围，请参阅 [AI 助手使用说明](docs/ai.md)。

## 快捷键

| 快捷键 | 操作 |
| --- | --- |
| `Ctrl + 1` / `Ctrl + 2` / `Ctrl + 3` | 切换到本地变更、提交历史、冲突解决 |
| `Ctrl + F` | 进入提交历史并聚焦搜索框 |
| `F5` 或 `Ctrl + R` | 刷新当前仓库 |
| `↑` / `↓` | 在未暂存和已暂存文件间移动 |
| `Ctrl + Enter` | 按提交按钮当前模式执行，可能包含推送 |
| `Ctrl + Shift + Enter` | 提交并推送 |
| `Ctrl + W` | 关闭当前仓库标签页 |

## 从源码运行

后端使用 Go 和 Wails 3，前端使用 React、TypeScript、Vite 和 Tailwind CSS。以下命令适用于 Windows PowerShell，使用项目 [发布工作流](.github/workflows/release.yml) 中的 Go 1.25 和 Wails CLI 版本。建议使用 Node.js 22.12 或更高的 22.x 版本。

```powershell
git clone https://github.com/over-star/my-git.git
cd my-git
go install github.com/wailsapp/wails/v3/cmd/wails3@v3.0.0-beta.20
npm --prefix frontend ci
wails3 dev
```

确保 Go 的可执行文件目录已加入 `PATH`。停止开发进程后，在项目根目录运行以下命令。

```powershell
# 生成前端绑定与资源，构建 Windows 桌面应用
wails3 build

# 运行 Go 测试
go test ./...

# 启动构建产物
.\bin\mygit.exe
```

### 源码导航

| 目录 | 内容 |
| --- | --- |
| [internal/git](internal/git/) | Git 命令、Windows 与 WSL2 路径处理、差异解析、分支和工作树 |
| [internal/ai](internal/ai/) | 模型渠道、上下文收集、生成结果校验和 Git 操作计划 |
| [internal/store](internal/store/) · [internal/watch](internal/watch/) | 应用设置、仓库列表与文件变更监听 |
| [frontend/src](frontend/src/) | React 界面、提交图、差异查看器与冲突编辑器 |
| [build/windows](build/windows/) | Windows 构建任务、图标和安装程序配置 |
