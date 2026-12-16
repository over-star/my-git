import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, Check, Copy, Loader2, RefreshCw, Settings2, Sparkles, X } from "lucide-react";
import {
  Service,
  type Finding,
  type Preview,
  type Request,
  type Result,
} from "../../../bindings/gitpulse/internal/ai";
import { AISettings, field, primary, secondary } from "./AISettings";

const tools = {
  commit: ["生成提交信息", "根据暂存区生成可编辑的标题和说明"],
  review: ["提交前审查", "检查暂存变更，不会执行提交"],
  conflict: ["合并建议", "仅处理当前冲突块，采用后仍可编辑"],
  explain: ["解释变更", "根据当前文件显示的文本差异进行分析"],
  report: ["日报与周报", "按本机日期汇总当前仓库的非合并提交"],
  plan: ["自然语言操作 Git", "只发送你的要求，执行前需确认命令"],
};
type Kind = keyof typeof tools;
type Props = {
  kind: Kind;
  label: string;
  repoPath: string;
  disabled?: boolean;
  input?: () => Partial<Request>;
  onApply?: (result: Result) => void;
  onLocate?: (finding: Finding) => void;
  onExecuted?: () => Promise<void>;
};

function dateRange(period: string) {
  const now = new Date();
  const offset = (now.getDay() + 6) % 7;
  function date(delta: number) {
    const d = new Date(now);
    d.setDate(d.getDate() + delta);
    return [
      d.getFullYear(),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    ].join("-");
  }
  if (period === "本周") return { from: date(-offset), to: date(0) };
  if (period === "上周") return { from: date(-offset - 7), to: date(-offset - 1) };
  const day = date(period === "昨天" ? -1 : 0);
  return { from: day, to: day };
}

export function AITool(props: Props) {
  const [request, setRequest] = useState<Request>();
  return (
    <>
      <button
        type="button"
        disabled={props.disabled}
        title={"AI " + tools[props.kind][0]}
        className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 bg-sky-50 text-[11px] leading-4 font-medium text-sky-700 border border-sky-200 hover:bg-sky-100 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
        onClick={(e) => {
          e.stopPropagation();
          setRequest({
            repoPath: props.repoPath,
            kind: props.kind,
            ...(props.kind === "report" ? dateRange("今天") : {}),
            ...props.input?.(),
          });
        }}
      >
        <Sparkles className="size-3" />
        {props.label}
      </button>
      {request &&
        request.repoPath === props.repoPath &&
        createPortal(
          <Assistant {...props} initial={request} close={() => setRequest(undefined)} />,
          document.body,
        )}
    </>
  );
}

type AssistantProps = Props & { initial: Request; close: () => void };
function Assistant({ kind, initial, close, onApply, onLocate, onExecuted }: AssistantProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [req, setReq] = useState(initial);
  const [configuring, setConfiguring] = useState(false);
  const [ready, setReady] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [revision, reload] = useState(0);
  const [result, setResult] = useState<Result>();
  const [output, setOutput] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const pending = useRef<{ cancel: () => unknown } | null>(null);
  const executing = busy === "执行中";
  const plan = result?.plan;
  const [title, hint] = tools[kind];

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    let live = true;
    Service.GetSettings()
      .then((cfg) => {
        if (!live) return;
        setReady(true);
        setConfiguring(!cfg.enabled);
      })
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
      void pending.current?.cancel();
      el.close();
    };
  }, []);

  useEffect(() => {
    if (!ready || configuring || (kind === "plan" && !req.instruction?.trim())) return;
    let current = true;
    let call: ReturnType<typeof Service.Preview> | undefined;
    const timer = window.setTimeout(
      async () => {
        setBusy("整理预览中");
        try {
          call = Service.Preview(req);
          const p = await call;
          if (current) setPreview(p);
        } catch (e) {
          if (current) setError(String(e));
        } finally {
          if (current) setBusy("");
        }
      },
      kind === "report" || kind === "plan" ? 300 : 0,
    );
    return () => {
      current = false;
      window.clearTimeout(timer);
      void call?.cancel();
    };
  }, [req, revision, ready, configuring, kind]);

  function reset(patch?: Partial<Request>) {
    setPreview(undefined);
    setError("");
    setBusy("");
    setResult(undefined);
    setOutput("");
    setCopied(false);
    if (patch) setReq((prev) => ({ ...prev, ...patch }));
    else reload((x) => x + 1);
  }

  async function generate() {
    if (!preview || busy) return;
    setBusy("正在生成");
    setError("");
    setCopied(false);
    setResult(undefined);
    setOutput("");
    const call = Service.Generate(req, preview.stamp);
    pending.current = call;
    try {
      const response = await call;
      if (pending.current === call) setResult(response);
    } catch (e) {
      if (pending.current === call) setError(String(e));
    } finally {
      if (pending.current === call) {
        pending.current = null;
        setBusy("");
      }
    }
  }

  async function apply() {
    if (!result || !preview || !onApply) return;
    setBusy("校验中");
    setError("");
    try {
      if (kind === "commit") {
        const call = Service.Preview(req);
        pending.current = call;
        const checked = await call;
        if (pending.current !== call) return;
        if (checked.stamp !== preview.stamp) throw new Error("暂存内容发生变化，请刷新预览后重新生成。");
      }
      onApply(result);
      close();
    } catch (e) {
      setError(String(e));
    } finally {
      pending.current = null;
      setBusy("");
    }
  }

  async function execute() {
    if (!plan || busy || output) return;
    setBusy("执行中");
    setError("");
    try {
      setOutput(await Service.ExecutePlan(req.repoPath, plan.id));
    } catch (e) {
      setError(String(e));
      setResult(undefined);
    } finally {
      setBusy("");
      if (plan.writes) void onExecuted?.();
    }
  }

  async function copy() {
    if (!result) return;
    const text =
      output ||
      [
        result.summary,
        result.description,
        result.text,
        result.merged,
        plan?.command,
        ...(result.findings ?? []).map((f) => f.path + ":" + f.line + " " + f.issue + "\n" + f.suggestion),
      ]
        .filter(Boolean)
        .join("\n\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setError("无法访问剪贴板，请选中内容手动复制。");
    }
  }

  return (
    <dialog
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (!executing) close();
      }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      className={
        "m-auto p-0 rounded-xl border border-slate-200 shadow-2xl backdrop:bg-slate-950/35 max-h-[90vh] bg-white text-slate-700 text-[12px] " +
        (configuring ? "w-[min(920px,94vw)]" : "w-[min(780px,94vw)]")
      }
    >
      <div className="flex flex-col max-h-[89vh]">
        <div className="flex items-center gap-3 border-b border-slate-200 bg-slate-50 px-5 py-3 shrink-0">
          <Sparkles className="size-5 text-sky-600" />
          <div className="flex-1 min-w-0">
            <h2 className="font-semibold text-slate-900 text-[14px]">{configuring ? "AI 配置" : title}</h2>
            <p className="text-slate-500 truncate" title={req.repoPath}>
              {configuring ? "保存并启用后即可继续" : hint + " · " + req.repoPath}
            </p>
          </div>
          {!configuring && (
            <button
              type="button"
              className={secondary}
              disabled={!!busy}
              onClick={() => {
                reset();
                setConfiguring(true);
              }}
            >
              <Settings2 className="size-3.5" />
              配置
            </button>
          )}
          <button
            type="button"
            aria-label="关闭"
            disabled={executing}
            className="p-1 rounded hover:bg-slate-200 cursor-pointer"
            onClick={close}
          >
            <X className="size-4" />
          </button>
        </div>
        <div
          className={
            "flex flex-col gap-4 overflow-y-auto min-h-0 [&>*]:shrink-0 " + (configuring ? "" : "px-5 py-4")
          }
        >
          {configuring ? (
            <AISettings
              onSaved={(s) => {
                if (s.enabled) {
                  setReady(true);
                  setConfiguring(false);
                }
              }}
            />
          ) : (
            <>
              {kind === "report" && (
                <fieldset
                  disabled={!!busy && busy !== "整理预览中"}
                  className="flex flex-wrap gap-2 items-end"
                >
                  <div className="flex gap-1.5 w-full">
                    {["今天", "昨天", "本周", "上周"].map((period) => (
                      <button
                        key={period}
                        type="button"
                        className={secondary}
                        onClick={() => reset(dateRange(period))}
                      >
                        {period}
                      </button>
                    ))}
                  </div>
                  <label>
                    开始日期
                    <input
                      className={field}
                      type="date"
                      value={req.from}
                      onChange={(e) => reset({ from: e.target.value })}
                    />
                  </label>
                  <label>
                    结束日期
                    <input
                      className={field}
                      type="date"
                      value={req.to}
                      onChange={(e) => reset({ to: e.target.value })}
                    />
                  </label>
                  <label className="flex-1 min-w-44">
                    作者姓名或邮箱（留空为全部）
                    <input
                      className={field}
                      value={req.author || ""}
                      onChange={(e) => reset({ author: e.target.value })}
                    />
                  </label>
                </fieldset>
              )}
              {kind === "plan" && (
                <div className="flex flex-col gap-2">
                  <label className="font-medium">希望在该仓库执行什么操作？</label>
                  <input
                    autoFocus
                    className={field}
                    value={req.instruction || ""}
                    disabled={!!busy && busy !== "整理预览中"}
                    maxLength={500}
                    placeholder="例如，创建并切换到 feature/search"
                    onChange={(e) => reset({ instruction: e.target.value })}
                  />
                  <p className="text-slate-500">
                    支持查询状态、最近 20
                    条提交、分支、标签、储藏、变更统计，创建或切换本地分支，以及暂存或取消暂存单个文件。每次执行一项。
                  </p>
                </div>
              )}
              {preview && (
                <>
                  <details
                    key={result ? "result" : "preview"}
                    open={!result && kind !== "plan"}
                    className="border border-slate-200 rounded-lg overflow-hidden"
                  >
                    <summary className="cursor-pointer bg-slate-50 py-2.5 px-3 break-all text-slate-600">
                      <strong className="text-slate-800">发送预览</strong> · {preview.model} ·{" "}
                      {preview.endpoint}
                    </summary>
                    <pre className="p-3 max-h-[32vh] overflow-auto whitespace-pre-wrap break-all text-[11px] select-text">
                      {preview.text}
                    </pre>
                  </details>
                  {preview.note && <p className="text-amber-800">{preview.note}</p>}
                </>
              )}
              {result && (
                <div className="space-y-3 select-text break-words">
                  {result.summary && (
                    <p className="text-[14px] font-semibold text-slate-900">{result.summary}</p>
                  )}
                  {(result.text || result.description) && (
                    <p className="whitespace-pre-wrap text-[13px] leading-relaxed">
                      {result.text || result.description}
                    </p>
                  )}
                  {kind === "conflict" && result.merged !== null && (
                    <>
                      <p className="font-semibold text-slate-800">建议内容 · 采用后可在预览区继续编辑</p>
                      <pre className="bg-slate-50 p-3 rounded-lg border border-slate-200 overflow-auto max-h-[36vh]">
                        {result.merged || "（删除当前冲突段）"}
                      </pre>
                    </>
                  )}
                  {kind === "review" && (
                    <Findings
                      items={result.findings ?? []}
                      locate={(f) => {
                        onLocate?.(f);
                        close();
                      }}
                    />
                  )}
                  {plan && (
                    <div className="space-y-2">
                      <p className={plan.writes ? "text-amber-700 font-medium" : "text-emerald-700"}>
                        {plan.writes ? "会修改仓库，请确认分支和目标" : "只读查询"}
                        {plan.branch && " · " + plan.branch}
                      </p>
                      <pre className="rounded-md p-3 bg-slate-900 text-sky-100 whitespace-pre-wrap break-all">
                        {plan.command}
                      </pre>
                      {output && (
                        <pre className="whitespace-pre-wrap break-all border border-slate-200 rounded-md p-3">
                          {output}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              )}
              {!result && !busy && preview && (
                <p className="text-slate-500">
                  请确认预览中不含敏感信息。点击生成后，会将以上内容发送至配置的模型服务。
                </p>
              )}
            </>
          )}
          {error && (
            <p
              role="alert"
              className="rounded-md bg-rose-50 border border-rose-100 text-rose-700 px-3 py-2 whitespace-pre-wrap break-all"
            >
              {error}
            </p>
          )}
        </div>
        {!configuring && (
          <div className="border-t border-slate-200 flex flex-wrap items-center gap-2 px-5 py-3 shrink-0">
            {busy ? (
              <span role="status" className="flex items-center gap-2 text-sky-700">
                <Loader2 className="size-4 animate-spin" />
                {busy}…
              </span>
            ) : (
              <button type="button" className={secondary} onClick={() => reset()}>
                <RefreshCw className="size-3.5" />
                刷新预览
              </button>
            )}
            <div className="flex-1" />
            {result && !busy && (
              <button type="button" className={secondary} onClick={copy}>
                <Copy className="size-3.5" />
                {copied ? "已复制" : "复制"}
              </button>
            )}
            {busy && !executing && (
              <button type="button" className={secondary} onClick={close}>
                取消
              </button>
            )}
            {!busy && (
              <button
                type="button"
                className={result ? secondary : primary}
                disabled={!preview}
                onClick={generate}
              >
                <Sparkles className="size-3.5" />
                {result ? "重新生成" : kind === "plan" ? "生成计划" : "发送并生成"}
              </button>
            )}
            {!busy && result && onApply && (kind !== "conflict" || result.merged !== null) && (
              <button type="button" className={primary} onClick={apply}>
                <Check className="size-3.5" />
                {kind === "commit" ? "填入提交框" : "采用此建议"}
              </button>
            )}
            {!busy && plan && !output && (
              <button type="button" className={primary} onClick={execute}>
                <ArrowRight className="size-3.5" />
                确认执行
              </button>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}

function Findings({ items, locate }: { items: Finding[]; locate: (f: Finding) => void }) {
  if (!items.length) return <p className="text-emerald-700">当前分析范围内没有发现明确问题。</p>;
  return (
    <>
      {items.map((f, i) => (
        <article key={i} className="border border-slate-200 rounded-lg p-3 space-y-1.5">
          <div className="flex items-center gap-2">
            <span
              className={
                "rounded px-2 py-0.5 " +
                (f.severity === "high"
                  ? "bg-red-50 text-red-700"
                  : f.severity === "medium"
                    ? "bg-amber-50 text-amber-800"
                    : "bg-sky-50 text-sky-800")
              }
            >
              {f.severity === "high" ? "高" : f.severity === "medium" ? "中" : "低"}
            </span>
            {f.path && (
              <button
                type="button"
                onClick={() => locate(f)}
                className="font-mono text-sky-700 hover:underline text-left break-all cursor-pointer"
              >
                {f.path}
                {f.line > 0 && ":" + f.line} ↗
              </button>
            )}
          </div>
          <p className="whitespace-pre-wrap font-medium text-slate-900">{f.issue}</p>
          <p className="whitespace-pre-wrap text-slate-600">{f.suggestion}</p>
        </article>
      ))}
    </>
  );
}
