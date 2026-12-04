import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Activity, X } from "lucide-react";
import { formatProcessDuration } from "@shared/process-view";
import { useChatStore, type ChatMessage } from "@/stores/chat-store";
import { SUBAGENT_MONITOR_OPEN_EVENT } from "@/lib/app-events";
import {
  collectRunningSubagents,
  collectSubagents,
  computeSubagentMonitorWidth,
  formatIdleAgo,
  formatSubagentCost,
  formatSubagentTokenCount,
  formatSubagentUsage,
  getSubagentIdleMs,
  isSubagentStalled,
  summarizeSubagentCosts,
  type MonitoredSubagent,
  type SubagentModelCost,
} from "./subagentMonitorModel";
import { getSubagentDisplayTitle } from "./processBlockUtils";
import { MarkdownRenderer } from "@/components/shared/MarkdownRenderer";
import "./SubagentMonitor.css";

const EMPTY_MESSAGES: ChatMessage[] = [];

const STATUS_TEXT: Record<string, string> = {
  running: "运行中",
  pending: "等待启动",
  completed: "已完成",
  error: "失败",
  interrupted: "已中断",
};

type SubagentMonitorViewProps = {
  subagents: MonitoredSubagent[];
  now: number;
  open: boolean;
  selectedId: string | null;
  onToggle: () => void;
  onClose: () => void;
  onSelect: (id: string) => void;
  onStop?: (subagent: MonitoredSubagent) => void;
  costs?: SubagentModelCost[];
  /** 停止失败等一次性提示；成功时由调用方清空。 */
  notice?: string | null;
};

/** 纯展示层：不读 store，便于直接渲染测试。 */
export function SubagentMonitorView({
  subagents,
  now,
  open,
  selectedId,
  onToggle,
  onClose,
  onSelect,
  onStop,
  costs = [],
  notice = null,
}: SubagentMonitorViewProps) {
  const selected = subagents.find((subagent) => subagent.id === selectedId) || subagents[0];
  const outputRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const [outputExpanded, setOutputExpanded] = useState(false);
  const [panelWidth, setPanelWidth] = useState<number | null>(null);

  // 面板宽度跟着页签走：每行最多 3 个，宽度按最宽的页签预留，
  // 第 4 个页签起由网格换行。上限取聊天区可用宽度，防止被 .chat-panel 裁掉。
  useLayoutEffect(() => {
    if (!open) return;
    const list = listRef.current;
    if (!list) return;

    const updateWidth = () => {
      const tabs = Array.from(list.children) as HTMLElement[];
      if (tabs.length === 0) return;
      const host = panelRef.current?.closest(".chat-panel");
      const available = (host?.clientWidth || window.innerWidth) - 32;
      if (available <= 0) return;
      const width = computeSubagentMonitorWidth(
        tabs.map((tab) => tab.getBoundingClientRect().width),
        available,
      );
      setPanelWidth((previous) => (previous === width ? previous : width));
    };

    updateWidth();
    // 字体加载、聊天区拖宽、页签增删都会改变所需宽度。
    const observer = new ResizeObserver(updateWidth);
    for (const tab of Array.from(list.children)) observer.observe(tab);
    const host = panelRef.current?.closest(".chat-panel");
    if (host) observer.observe(host);
    return () => observer.disconnect();
  }, [open, subagents]);

  // activity 固定一行，显示最后一行非空文字（实时进展总在末尾，且行高恒定不抖）。
  const activityLines = (selected?.message || "").split(/\r?\n/).filter((line) => line.trim());
  const activityLine = activityLines.length > 0 ? activityLines[activityLines.length - 1] : "正在等待第一段输出…";
  // 切换子任务时收起上一条的展开输出。
  useEffect(() => setOutputExpanded(false), [selected?.id]);

  useEffect(() => {
    const node = outputRef.current;
    if (node && outputExpanded) node.scrollTop = node.scrollHeight;
  }, [selected?.liveOutput, selected?.id, outputExpanded]);

  // 点面板和胶囊之外（页面空白处）关掉浮层。只认 mousedown，不碰滚动/resize，
  // 详情区本来就滚，不能像菜单那样一滚就关。
  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (pillRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => document.removeEventListener("mousedown", handleMouseDown);
  }, [open, onClose]);

  if (subagents.length === 0 || !selected) return null;

  const startedAtList = subagents
    .map((subagent) => subagent.startedAt)
    .filter((value): value is number => typeof value === "number");
  const totalElapsed = startedAtList.length > 0 ? now - Math.min(...startedAtList) : undefined;
  const backgroundCount = subagents.filter((subagent) => subagent.background === true).length;
  const pillLabel = backgroundCount === subagents.length
    ? `${subagents.length} 个后台任务运行中`
    : `${subagents.length} 个 Subagent 运行中`;
  const idle = getSubagentIdleMs(selected, now);
  const stalled = isSubagentStalled(selected, now);

  return (
    <>
      <button
        ref={pillRef}
        type="button"
        className={`subagent-monitor-pill ${open ? "open" : ""}`}
        onClick={onToggle}
        aria-expanded={open}
        title="查看 Subagent 运行状态"
      >
        <Activity size={14} />
        <span>{pillLabel}</span>
        {totalElapsed !== undefined && (
          <span className="subagent-monitor-pill-time">{formatProcessDuration(totalElapsed)}</span>
        )}
      </button>

      {open && (
        <div
          ref={panelRef}
          className="subagent-monitor-panel"
          role="dialog"
          aria-label="Subagent 运行状态"
          style={panelWidth ? { width: panelWidth } : undefined}
        >
          <div className="subagent-monitor-header">
            <span className="subagent-monitor-title">
              <Activity size={14} /> Subagent 监视
            </span>
            <button
              type="button"
              className="subagent-monitor-close"
              onClick={onClose}
              aria-label="关闭"
              title="关闭"
            >
              <X size={14} />
            </button>
          </div>

          {notice && (
            <div className="subagent-monitor-notice" role="status">{notice}</div>
          )}

          <div className="subagent-monitor-body">
            <ul className="subagent-monitor-list" ref={listRef}>
              {subagents.map((subagent) => {
                const itemStalled = isSubagentStalled(subagent, now);
                return (
                  <li key={subagent.id}>
                    <button
                      type="button"
                      className={`subagent-monitor-item ${subagent.id === selected.id ? "active" : ""} ${itemStalled ? "stalled" : ""}`}
                      onClick={() => onSelect(subagent.id)}
                    >
                      <span className={`subagent-monitor-dot ${itemStalled ? "stalled" : subagent.status || ""}`} />
                      {/* 页签显示任务标题（prompt 首句），身份标签 Scout/Worker 放 tooltip。 */}
                      <span className="subagent-monitor-item-label" title={subagent.label}>
                        {getSubagentDisplayTitle(subagent)}
                      </span>
                      {subagent.background && (
                        <span className="subagent-monitor-badge" title="后台任务：主回合结束后仍继续运行">后台</span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>

            <div className="subagent-monitor-detail">
              {/* 固定头：标题 / 状态 / 模型 / 消耗 / 最后活动。内容再长也不滚出视野。 */}
              <div className="subagent-monitor-detail-head">
                <strong title={selected.label}>{getSubagentDisplayTitle(selected)}</strong>
                <span>{STATUS_TEXT[selected.status || ""] || selected.status}</span>
                {selected.model && <span className="subagent-monitor-model">{selected.model}</span>}
                {selected.background && (
                  <span className="subagent-monitor-badge" title="后台任务：主回合结束后仍继续运行">后台</span>
                )}
                {onStop && selected.taskId && (selected.status === "running" || selected.status === "pending") && (
                  <button
                    type="button"
                    className="subagent-monitor-stop"
                    onClick={() => onStop(selected)}
                    title="停止这个子任务（不影响主会话）"
                  >
                    停止
                  </button>
                )}
              </div>
              <div className="subagent-monitor-detail-meta">
                {formatSubagentUsage(selected.usage) && (
                  <span className="subagent-monitor-usage">{formatSubagentUsage(selected.usage)}</span>
                )}
                {selected.rounds && selected.rounds > 1 && (
                  <span className="subagent-monitor-usage">共 {selected.rounds} 轮对话</span>
                )}
                {idle !== undefined && (
                  <span className={`subagent-monitor-idle ${stalled ? "stalled" : ""}`}>
                    最后活动 {formatIdleAgo(idle)}{stalled ? "（可能已卡住）" : ""}
                  </span>
                )}
              </div>
              {/* 活动固定一行；输出固定一行、点一下展开全文。高度恒定，面板不抖。 */}
              <div className="subagent-monitor-detail-scroll">
                {/* 这里只放最后一行进展当悬停提示：整段 message 是 markdown，
                    塞进原生 title 会变成一大坨源码，完整内容看下面的展开输出。 */}
                <div className="subagent-monitor-activity" title={activityLine}>
                  {activityLine}
                </div>
                {selected.liveOutput && (
                  <div
                    className={`subagent-monitor-output ${outputExpanded ? "expanded" : ""}`}
                    ref={outputRef}
                    role="button"
                    tabIndex={0}
                    onClick={() => setOutputExpanded((v) => !v)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setOutputExpanded((v) => !v);
                      }
                    }}
                    title={outputExpanded ? "点击收起" : "点击展开完整输出（Markdown）"}
                    aria-expanded={outputExpanded}
                  >
                    {outputExpanded
                      ? <MarkdownRenderer content={selected.liveOutput} deferHighlight />
                      : <span className="subagent-monitor-output-line">{selected.liveOutput.split(/\r?\n/).filter((line) => line.trim()).slice(-1)[0] || "展开查看输出"}</span>}
                  </div>
                )}
              </div>
            </div>
          </div>

          {costs.length > 0 && (
            <div className="subagent-monitor-costs">
              <span className="subagent-monitor-costs-title">按模型汇总（本会话子任务）</span>
              {costs.map((item) => (
                <div className="subagent-monitor-costs-row" key={item.model}>
                  <span className="subagent-monitor-costs-model" title={item.model}>{item.model}</span>
                  <span className="subagent-monitor-costs-tokens">
                    {[
                      `入 ${formatSubagentTokenCount(item.inputTokens) || 0}`,
                      item.cacheReadTokens > 0 ? `缓存 ${formatSubagentTokenCount(item.cacheReadTokens)}` : "",
                      `出 ${formatSubagentTokenCount(item.outputTokens) || 0}`,
                      item.tasks > 1 ? `${item.tasks} 个任务` : "",
                      formatSubagentCost(item.cost),
                    ].filter(Boolean).join(" · ")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}

/**
 * 子任务监视窗：胶囊入口 + 浮层详情。
 *
 * 常驻展示会让界面噪声过大，所以默认只给一个"N 个运行中"的胶囊，
 * 点开才看列表与实时输出；全部结束后整体消失。
 */
export function SubagentMonitor({ sessionId }: { sessionId: string | null }) {
  const messages = useChatStore((state) => {
    if (!sessionId) return EMPTY_MESSAGES;
    if (state.activeSessionId === sessionId) return state.messages;
    return state.sessionMessages[sessionId] || EMPTY_MESSAGES;
  });
  const running = useMemo(() => collectRunningSubagents(messages), [messages]);
  const allSubagents = useMemo(() => collectSubagents(messages), [messages]);
  const costs = useMemo(() => summarizeSubagentCosts(allSubagents), [allSubagents]);
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [stopNotice, setStopNotice] = useState<string | null>(null);

  useEffect(() => {
    if (running.length === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running.length]);

  // 任务全部结束就收起浮层，否则会留一个空壳挡住聊天。
  useEffect(() => {
    if (running.length === 0 && open) setOpen(false);
  }, [open, running.length]);

  // 聊天里的胶囊是入口：点哪颗就展开监视窗并对齐到那颗。
  useEffect(() => {
    const handleOpen = (event: Event) => {
      const subagentId = (event as CustomEvent<{ subagentId?: string }>).detail?.subagentId;
      if (subagentId) setSelectedId(subagentId);
      setOpen(true);
    };
    window.addEventListener(SUBAGENT_MONITOR_OPEN_EVENT, handleOpen);
    return () => window.removeEventListener(SUBAGENT_MONITOR_OPEN_EVENT, handleOpen);
  }, []);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [open]);

  return (
    <SubagentMonitorView
      subagents={running}
      now={now}
      open={open}
      selectedId={selectedId}
      onToggle={() => setOpen((value) => !value)}
      onClose={() => setOpen(false)}
      onSelect={setSelectedId}
      onStop={async (subagent) => {
        const taskId = subagent.taskId;
        if (!taskId || !sessionId) return;
        setStopNotice(null);
        try {
          const result = await window.electronAPI.agentStopSubagent?.(sessionId, taskId);
          if (!result) {
            setStopNotice("停止请求未送达：接口不可用。");
            return;
          }
          if (!result.success) {
            setStopNotice(`停止失败：${result.error || "未知原因"}`);
            return;
          }
          if (result.stopped === false) {
            setStopNotice("停止请求未生效：任务可能已经结束。");
          }
        } catch (error) {
          setStopNotice(`停止失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }}
      costs={costs}
      notice={stopNotice}
    />
  );
}
