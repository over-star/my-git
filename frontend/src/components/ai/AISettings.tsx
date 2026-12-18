import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  Cloud,
  Cpu,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Trash2,
  Unplug,
  X,
} from "lucide-react";
import { Service, type Channel, type Settings } from "../../../bindings/gitpulse/internal/ai";

export const field =
  "w-full rounded-md bg-white border border-slate-300 px-3 py-2 text-[12px] text-slate-800 outline-none focus:border-sky-500 focus:ring-2 focus:ring-sky-100 disabled:bg-slate-100";
export const secondary =
  "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-300 bg-white text-slate-700 font-medium text-[12px] hover:bg-slate-50 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed";
export const primary =
  "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md border border-sky-600 bg-sky-600 text-white font-medium text-[12px] hover:bg-sky-700 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed";

type ChannelList = Settings & { channels: Channel[] };
type Status = { ok: boolean; text: string };
const isLocal = (rawUrl: string): boolean => {
  try {
    const u = new URL(rawUrl.trim());
    const h = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (!h) return false;
    if (h === "localhost" || h.endsWith(".localhost") || h === "::1") return true;
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (ipv4) {
      const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
      return (
        a === 127 ||
        a === 10 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254)
      );
    }
    if (h.includes(":")) {
      return h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80");
    }
    if (!h.includes(".")) return true;
    return [".local", ".internal", ".lan", ".home", ".corp", ".intranet", ".arpa"].some((s) =>
      h.endsWith(s),
    );
  } catch {
    return false;
  }
};

function newChannel(number: number): Channel {
  return {
    id: Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"),
    name: number === 1 ? "默认渠道" : "新渠道 " + number,
    baseUrl: "",
    model: "",
    models: [],
    hasKey: false,
  };
}

export function AISettings({ onSaved }: { onSaved?: (settings: Settings) => void }) {
  const [cfg, setCfg] = useState<ChannelList>();
  const [editing, setEditing] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Status>();
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    let live = true;
    Service.GetSettings()
      .then((s) => {
        if (!live) return;
        const channels = s.channels?.length ? s.channels : [newChannel(1)];
        const activeId = s.activeId || channels[0].id;
        setEditing(activeId);
        setCfg({ ...s, activeId, channels });
      })
      .catch((e) => {
        if (live) setMessage({ ok: false, text: String(e) });
      });
    return () => {
      live = false;
    };
  }, []);

  if (!cfg) return <p className="p-6 text-[12px] text-slate-600">{message?.text || "正在读取 AI 配置…"}</p>;
  const current = cfg.channels.find((c) => c.id === editing);
  const active = cfg.channels.find((c) => c.id === cfg.activeId);
  const change = (patch: Partial<ChannelList>) => {
    setCfg((prev) => prev && { ...prev, ...patch });
    setMessage(undefined);
    setDirty(true);
  };
  const add = () => {
    const item = newChannel(cfg.channels.length + 1);
    change({ channels: [...cfg.channels, item], activeId: cfg.activeId || item.id });
    setEditing(item.id);
  };
  const remove = () => {
    const rest = cfg.channels.filter((c) => c.id !== editing);
    const activeId = editing === cfg.activeId ? rest[0]?.id || "" : cfg.activeId;
    change({ channels: rest, activeId, enabled: !!rest.length && cfg.enabled });
    setEditing(activeId);
  };
  const edit = (patch: Partial<Channel>, activate = false) => {
    setCfg(
      (prev) =>
        prev && {
          ...prev,
          activeId: activate ? editing : prev.activeId,
          channels: prev.channels.map((c) => (c.id === editing ? { ...c, ...patch } : c)),
        },
    );
    setMessage(undefined);
    setDirty(true);
  };

  const save = async () => {
    setSaving(true);
    try {
      const channels = cfg.channels.filter((c) => c.baseUrl.trim() || c.model || c.key);
      const saved = await Service.SaveSettings({ ...cfg, channels });
      setCfg({ ...saved, channels: saved.channels || [] });
      if (!channels.some((c) => c.id === editing)) setEditing(saved.activeId || channels[0]?.id || "");
      setDirty(false);
      setMessage({ ok: true, text: saved.enabled ? "已保存并启用" : "已保存，AI 已关闭" });
      onSaved?.(saved);
    } catch (e) {
      setMessage({ ok: false, text: String(e) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <fieldset disabled={saving} className="min-w-0 text-[12px] text-slate-700">
      <div className="flex items-center gap-3 px-5 py-3 border-b border-slate-200">
        <button
          type="button"
          role="switch"
          aria-label="启用 AI"
          aria-checked={cfg.enabled}
          onClick={() => change({ enabled: !cfg.enabled })}
          className={
            "relative w-9 h-5 p-0.5 rounded-full cursor-pointer shrink-0 transition-colors " +
            (cfg.enabled ? "bg-sky-600" : "bg-slate-300")
          }
        >
          <span
            className={
              "block size-4 bg-white shadow-sm rounded-full transition-transform " +
              (cfg.enabled ? "translate-x-4" : "")
            }
          />
        </button>
        <span className="font-semibold text-[13px] text-slate-900 shrink-0">启用 AI</span>
        <span className="w-px h-4 bg-slate-200" />
        <div className="flex-1 min-w-0 flex items-center gap-2 text-slate-500">
          <Cpu className="size-4 shrink-0" />
          <span className="truncate" title={active?.model}>
            {active?.model ? active.name + "  /  " + active.model : "尚未选择模型"}
          </span>
        </div>
        <label className="flex gap-2 items-center shrink-0 text-slate-500">
          输出语言
          <select
            value={cfg.language}
            onChange={(e) => change({ language: e.target.value })}
            className="rounded-md border border-slate-200 px-2 py-1 bg-white text-slate-700 outline-sky-500"
          >
            <option value="zh">简体中文</option>
            <option value="en">English</option>
          </select>
        </label>
      </div>
      <div className="grid grid-cols-[minmax(158px,24%)_minmax(0,1fr)] min-h-[380px]">
        <aside className="flex flex-col gap-3 bg-slate-50 border-r border-slate-200 p-3 min-w-0">
          <div className="flex items-center justify-between pl-1 pr-0.5">
            <span className="font-medium text-slate-500">模型渠道 · {cfg.channels.length}</span>
          </div>
          <div className="flex flex-col gap-1.5 overflow-y-auto max-h-[330px]">
            {cfg.channels.map((c, i) => {
              const Icon = isLocal(c.baseUrl) ? Monitor : Cloud;
              const selected = c.id === editing;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setEditing(c.id)}
                  className={
                    "flex items-center gap-2 p-2 rounded-lg border text-left cursor-pointer " +
                    (selected ? "bg-white border-sky-200 shadow-sm" : "border-transparent hover:bg-slate-100")
                  }
                >
                  <span
                    className={
                      "rounded-lg size-8 grid place-content-center shrink-0 " +
                      [
                        "bg-sky-100 text-sky-700",
                        "bg-emerald-100 text-emerald-700",
                        "bg-violet-100 text-violet-700",
                        "bg-amber-100 text-amber-700",
                      ][i % 4]
                    }
                  >
                    <Icon className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex gap-1.5 items-center font-semibold text-slate-800">
                      <span className="truncate">{c.name || "未命名"}</span>
                      {cfg.activeId === c.id && c.model && (
                        <span title="当前选用" className="size-1.5 bg-emerald-500 rounded-full shrink-0" />
                      )}
                    </span>
                    <span className="block truncate text-[11px] mt-0.5 text-slate-500" title={c.model}>
                      {c.model || "待配置"}
                    </span>
                  </span>
                  {selected && <ChevronRight className="size-3.5 text-sky-600 shrink-0" />}
                </button>
              );
            })}
          </div>
          <button
            className="inline-flex items-center justify-center gap-1.5 border border-dashed border-slate-300 rounded-md text-slate-500 hover:bg-white hover:text-sky-700 py-2 cursor-pointer"
            type="button"
            onClick={add}
          >
            <Plus className="size-3.5" /> 新增渠道
          </button>
        </aside>
        {current ? (
          <ChannelEditor
            key={current.id}
            ch={current}
            active={cfg.activeId === current.id}
            edit={edit}
            remove={remove}
          />
        ) : (
          <div className="flex flex-col items-center justify-center gap-3 text-slate-500">
            <Server className="size-7 text-slate-400" />
            添加一个兼容 OpenAI 的模型渠道
            <button type="button" onClick={add} className={secondary}>
              添加渠道
            </button>
          </div>
        )}
      </div>
      <div className="border-t border-slate-200 bg-white flex gap-3 items-center px-5 py-3 sticky bottom-0 z-10">
        <span className="flex items-center gap-1.5 text-[11px] text-slate-500">
          <ShieldCheck className="size-4 shrink-0 text-emerald-600" />
          {cfg.persistent ? "密钥在本机加密保存" : "密钥仅用于本次运行"} · 发送内容可预览
        </span>
        <span
          role="status"
          className={
            "flex-1 text-right break-all " +
            (message ? (message.ok ? "text-emerald-700" : "text-rose-700") : "text-amber-700")
          }
        >
          {message?.text || (dirty ? "有未保存的更改" : "")}
        </span>
        <button type="button" className={primary + " shrink-0"} onClick={save}>
          {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}保存配置
        </button>
      </div>
    </fieldset>
  );
}

type EditorProps = {
  ch: Channel;
  active: boolean;
  edit: (patch: Partial<Channel>, activate?: boolean) => void;
  remove: () => void;
};

function ChannelEditor({ ch, active, edit, remove }: EditorProps) {
  const [reveal, setReveal] = useState(false);
  const [query, setQuery] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState("");
  const [status, setStatus] = useState<Status>();
  const task = useRef<{ cancel: () => unknown } | null>(null);
  const auto = useRef(false);
  const models = ch.models || [];
  const value = query.trim();
  const ordered = ch.model ? [ch.model, ...models.filter((m) => m !== ch.model)] : models;
  const filtered = ordered.filter((m) => m.toLowerCase().includes(value.toLowerCase()));
  const keep = ch.hasKey && !ch.forget;

  function cancel() {
    const old = task.current;
    task.current = null;
    void old?.cancel();
    setBusy("");
    setStatus(undefined);
  }
  useEffect(
    () => () => {
      const old = task.current;
      task.current = null;
      void old?.cancel();
    },
    [],
  );
  const isHttpRemote = /^http:\/\//i.test(ch.baseUrl.trim()) && !isLocal(ch.baseUrl);
  function setURL(url: string) {
    cancel();
    setQuery("");
    auto.current = true;
    const patch: Partial<Channel> = { baseUrl: url, key: "", forget: ch.hasKey, models: [], model: "" };
    if (/^https:\/\//i.test(url.trim())) patch.allowHttp = false;
    edit(patch);
  }

  async function fetchModels(channel: Channel = ch) {
    cancel();
    auto.current = false;
    setBusy("list");
    const call = Service.ListModels(channel);
    task.current = call;
    try {
      const ids = (await call) || [];
      if (task.current !== call) return;
      const merged = Array.from(new Set([...ids, ...(channel.models || [])]));
      edit({ models: merged });
      setQuery("");
      setStatus({ ok: true, text: "已获取 " + ids.length + " 个模型" });
    } catch (e) {
      if (task.current === call) setStatus({ ok: false, text: String(e) + "，可手动添加。" });
    } finally {
      if (task.current === call) {
        task.current = null;
        setBusy("");
      }
    }
  }

  async function test() {
    cancel();
    auto.current = false;
    setBusy("test");
    const call = Service.TestConnection(ch);
    task.current = call;
    const start = performance.now();
    try {
      await call;
      if (task.current === call)
        setStatus({ ok: true, text: "连接成功 · " + Math.round(performance.now() - start) + " ms" });
    } catch (e) {
      if (task.current === call) setStatus({ ok: false, text: String(e) });
    } finally {
      if (task.current === call) {
        task.current = null;
        setBusy("");
      }
    }
  }

  function choose(model: string) {
    cancel();
    edit({ model, models: models.includes(model) ? models : [model, ...models] }, true);
    setQuery("");
  }
  function autoFetch(e: React.FocusEvent<HTMLInputElement>) {
    if (!auto.current || !ch.baseUrl.trim() || (e.relatedTarget as HTMLElement)?.closest("[data-model-request]")) return;
    if (ch.key?.trim() || isLocal(ch.baseUrl) || ch.allowHttp) void fetchModels();
  }

  return (
    <section className="min-w-0 p-4 px-5 flex flex-col gap-3.5">
      <div className="flex items-center gap-2">
        <label title="编辑渠道名称" htmlFor="channel-name" className="cursor-text text-slate-400">
          <Pencil className="size-3.5" />
        </label>
        <input
          id="channel-name"
          aria-label="渠道名称"
          value={ch.name}
          onChange={(e) => edit({ name: e.target.value })}
          placeholder="填写渠道名称"
          className="text-[14px] font-semibold text-slate-900 min-w-0 flex-1 bg-transparent border-b border-transparent hover:border-slate-300 focus:border-sky-600 outline-none py-1"
        />
        {confirm ? (
          <>
            <button type="button" className={secondary} onClick={() => setConfirm(false)}>
              取消
            </button>
            <button type="button" className="text-red-700 hover:underline cursor-pointer" onClick={remove}>
              移除此渠道
            </button>
          </>
        ) : (
          <>
            {ch.model &&
              (active ? (
                <span className="flex items-center gap-1 text-[11px] text-emerald-700 rounded-full px-2 py-1 bg-emerald-50">
                  <Check className="size-3" />
                  已选用
                </span>
              ) : (
                <button type="button" className={secondary} onClick={() => choose(ch.model)}>
                  设为当前渠道
                </button>
              ))}
            <button
              type="button"
              title="删除渠道"
              aria-label="删除渠道"
              onClick={() => setConfirm(true)}
              className="p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-700 rounded cursor-pointer"
            >
              <Trash2 className="size-4" />
            </button>
          </>
        )}
      </div>
      <div className="grid grid-cols-[75px_minmax(0,1fr)] gap-x-3 gap-y-2 items-center">
        <label htmlFor="channel-url" className="font-medium">
          API 地址
        </label>
        <div className="relative">
          <input
            id="channel-url"
            className={field + " pr-20"}
            spellCheck={false}
            placeholder="https://api.example.com/v1"
            value={ch.baseUrl}
            onChange={(e) => setURL(e.target.value)}
            onBlur={autoFetch}
          />
          <button
            type="button"
            onClick={() => {
              const baseUrl = "http://localhost:11434/v1";
              if (ch.baseUrl === baseUrl) {
                void fetchModels();
                return;
              }
              setURL(baseUrl);
              void fetchModels({ ...ch, baseUrl, key: "", forget: true, allowHttp: false, models: [] });
            }}
            className="absolute inset-y-0 right-3 text-[11px] text-sky-700 hover:underline cursor-pointer"
          >
            本机地址
          </button>
        </div>
        {(isHttpRemote || ch.allowHttp) && (
          <label className="col-start-2 flex items-center gap-2 text-[11px] text-amber-800 cursor-pointer">
            <input
              type="checkbox"
              checked={!!ch.allowHttp}
              onChange={(e) => {
                cancel();
                edit({ allowHttp: e.target.checked });
              }}
            />
            允许使用不加密的 HTTP 连接（仅限内网或可信环境）
          </label>
        )}
        <label htmlFor="channel-key" className="font-medium">
          API Key
        </label>
        <div className="relative">
          <KeyRound className="absolute size-3.5 left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            id="channel-key"
            type={reveal ? "text" : "password"}
            value={ch.key || ""}
            autoComplete="off"
            spellCheck={false}
            placeholder={keep ? "已加密保存，留空继续使用" : "无需鉴权可留空"}
            className={field + " pl-9 pr-16"}
            onChange={(e) => {
              cancel();
              auto.current = true;
              edit({ key: e.target.value });
            }}
            onBlur={autoFetch}
            onKeyDown={(e) => {
              if (e.key === "Enter" && ch.baseUrl.trim() && !busy) void fetchModels();
            }}
          />
          <div className="absolute right-2 inset-y-0 flex items-center gap-1.5 text-slate-500">
            {keep && (
              <button
                type="button"
                title="清除密钥"
                aria-label="清除密钥"
                className="cursor-pointer"
                onClick={() => {
                  cancel();
                  edit({ forget: true, key: "" });
                }}
              >
                <X className="size-4" />
              </button>
            )}
            <button
              type="button"
              aria-label="切换密钥可见性"
              className="cursor-pointer"
              onClick={() => setReveal(!reveal)}
            >
              {reveal ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
        </div>
        <p className="col-start-2 text-[11px] text-slate-500">
          {ch.forget && !ch.key
            ? "保存时会清除原密钥。"
            : "兼容 OpenAI 接口 · 填写密钥后离开输入框可自动获取模型。"}
        </p>
      </div>
      <div className="border-t border-slate-100 pt-3 flex items-center gap-2">
        <h3 className="font-semibold text-slate-900">模型列表</h3>
        <span className="px-1.5 rounded bg-slate-100 text-slate-500 text-[11px]">{models.length}</span>
        <span className="flex-1" />
        {status?.ok && (
          <span
            role="status"
            className="inline-flex gap-1 items-center rounded-md text-[11px] bg-emerald-50 text-emerald-700 px-2 py-1"
          >
            <Check className="size-3.5" />
            {status.text}
          </span>
        )}
        <button
          type="button"
          data-model-request
          disabled={!ch.baseUrl || !!busy}
          onClick={() => fetchModels()}
          className={secondary}
        >
          <RefreshCw className={"size-3.5 " + (busy === "list" ? "animate-spin" : "")} />
          获取模型
        </button>
        <button
          type="button"
          data-model-request
          disabled={!ch.model || !!busy}
          onClick={test}
          className={secondary}
          title="发送简短测试消息，不含代码"
        >
          {busy === "test" ? <Loader2 className="size-3.5 animate-spin" /> : <Unplug className="size-3.5" />}
          测试连接
        </button>
      </div>
      {status && !status.ok && (
        <p role="alert" className="break-all text-rose-700 bg-rose-50 rounded-md px-3 py-2">
          {status.text}
        </p>
      )}
      <div className="border border-slate-200 rounded-lg overflow-hidden">
        <div className="flex items-center gap-2 px-3 bg-slate-50/80 border-b border-slate-200">
          <Search className="size-3.5 text-slate-400" />
          <input
            className="flex-1 min-w-0 py-2.5 outline-none"
            placeholder="搜索模型，或输入模型 ID 后按回车添加"
            value={query}
            aria-label="搜索或添加模型"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && value) choose(value);
            }}
          />
          {value && !models.includes(value) && (
            <button
              type="button"
              className="text-sky-700 cursor-pointer font-medium"
              onClick={() => choose(value)}
            >
              添加并选用
            </button>
          )}
          {query && (
            <button
              aria-label="清空搜索"
              type="button"
              className="cursor-pointer"
              onClick={() => setQuery("")}
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
        <div
          key={ch.model}
          className="overflow-y-auto max-h-[clamp(112px,20vh,220px)] divide-y divide-slate-100"
        >
          {filtered.length ? (
            filtered.map((model) => {
              const selected = ch.model === model;
              return (
                <div
                  key={model}
                  className={
                    "group flex items-center px-3 gap-2 " +
                    (selected ? "sticky top-0 z-[1] bg-sky-50 text-sky-800" : "hover:bg-slate-50")
                  }
                >
                  <button
                    type="button"
                    aria-pressed={selected && active}
                    onClick={() => choose(model)}
                    className="flex gap-2.5 min-w-0 flex-1 items-center py-2.5 cursor-pointer text-left"
                  >
                    <span
                      className={
                        "size-3.5 rounded-full border shrink-0 " +
                        (selected ? "border-[4px] border-sky-600 bg-white" : "border-slate-300")
                      }
                    />
                    <span className="font-mono truncate flex-1" title={model}>
                      {model}
                    </span>
                    {selected && (
                      <span className="text-[11px] text-sky-700">{active ? "当前模型" : "上次选用"}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={"移除 " + model}
                    title="从列表移除"
                    className="opacity-0 group-hover:opacity-100 focus:opacity-100 text-slate-400 hover:text-red-600 cursor-pointer"
                    onClick={() => {
                      cancel();
                      edit({ models: models.filter((m) => m !== model), model: selected ? "" : ch.model });
                    }}
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              );
            })
          ) : (
            <div className="flex gap-2.5 items-center justify-center min-h-[86px] text-slate-500">
              <Cpu className="size-5 text-slate-400" />
              {value ? "没有匹配项，可手动添加此 ID" : "获取渠道模型，或手动输入模型 ID"}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
