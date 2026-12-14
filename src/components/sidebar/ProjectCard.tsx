import { Fragment, useCallback, useMemo, useState, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useProjectStore, type AgentStatus, type Project, type ProjectSession } from "@/stores/project-store";
import type { AgentDescriptor } from "@/types";
import { useChatStore, isUserSpeechMessage, type ChatMessage } from "@/stores/chat-store";
import { useShallow } from "zustand/react/shallow";
import { useAgentCatalogStore } from "@/stores/agent-catalog-store";
import { SessionHistoryModal } from "@/components/shared/SessionHistoryModal";
import { AttachmentPreviewText } from "@/components/shared/AttachmentPreviewText";
import { BrailleSpinner } from "@/components/shared/BrailleSpinner";
import { getSessionPreviewLabel } from "@/lib/chat-message-preview";
import { filterEnabledAgents, getAgentName, getInstallHint, normalizeAgentOrder, orderAgents } from "@/lib/agents";
import { SessionCommandCoordinator } from "@/lib/session-command-coordinator";
import { purgeDeletedSessionData } from "@/hooks/useDataPersistence";
import { hasNoSessionMessages } from "@/lib/session-lifecycle";
import { discardSessionsCompletely } from "@/lib/session-discard";
import { calculateVisibleAgentCount } from "@/lib/agent-shortcuts-layout";
import { resolveAgentMenuPosition } from "@/lib/agent-menu-position";
import { collectRunningSubagents } from "@/components/layout/subagentMonitorModel";
import { isDefaultWorkspaceProject, saveDefaultWorkspacePath } from "@/lib/default-workspace";
import { shouldCreateSessionDirectly } from "@/lib/new-session-flow";
import { ProjectEditModal } from "./ProjectEditModal";
import { ProjectOpenMenu } from "./ProjectOpenMenu";
import { NewSessionModal } from "./NewSessionModal";
import { showAppAlert, showAppConfirm } from "@/lib/app-dialog";
import { GitBranch, Pencil, Terminal, Activity, EyeOff } from "lucide-react";

const AGENT_SETTINGS_UPDATED_EVENT = "agent-settings-updated";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function getStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : undefined;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const getSessionAgentBadgeLabel = (agentId: string) => agentId.trim() || "agent";

const getSessionSortTime = (session: ProjectSession) => {
  const timestamp = Date.parse(session.lastActiveAt || session.createdAt);
  return Number.isFinite(timestamp) ? timestamp : 0;
};

interface Props {
  project: Project;
  initialSessionsCollapsed?: boolean;
  /** 是否是 Git 仓库：只有仓库才显示工作台入口。 */
  isGitRepo?: boolean;
  /** 卡片上显示的当前分支（探测结果，可能为空）。 */
  gitBranch?: string;
  /** 打开 Git 工作台并选中本项目页签，由 ProjectView 统一托管。 */
  onOpenGit?: (projectId: string) => void;
  /** 临时从侧栏隐藏本项目（不删除数据），由 ProjectView 负责持久化。 */
  onHideProject?: (projectId: string) => void;
  /** 工作台操作后 +1，用来让新建会话弹窗重新探测 worktree 可用性。 */
  gitProbeVersion?: number;
}

export function ProjectCard({ project, initialSessionsCollapsed = false, isGitRepo = false, gitBranch, onOpenGit, onHideProject, gitProbeVersion = 0 }: Props) {
  const {
    removeProject,
    removeSession,
    updateProject,
    setProjectSessionsCollapsed,
    syncDefaultWorkspace,
    activeProjectId,
    activeSessionId,
  } = useProjectStore(useShallow((state) => ({
    removeProject: state.removeProject,
    removeSession: state.removeSession,
    updateProject: state.updateProject,
    setProjectSessionsCollapsed: state.setProjectSessionsCollapsed,
    syncDefaultWorkspace: state.syncDefaultWorkspace,
    activeProjectId: state.activeProjectId,
    activeSessionId: state.activeSessionId,
  })));
  // 只返回本项目会话的状态。其它项目会话状态变化时，useShallow
  // 可以复用当前结果，避免所有 ProjectCard 一起重渲染。
  const agentStatuses = useProjectStore(useShallow((state) => {
    const statuses: Record<string, AgentStatus | undefined> = {};
    for (const session of project.sessions) statuses[session.id] = state.agentStatuses[session.id];
    return statuses;
  }));
  const deleteSessionsMessages = useChatStore((state) => state.deleteSessionsMessages);
  // 只订阅本项目会话的消息。聊天流式期间 store 每 120ms 写一次，订阅整个
  // sessionMessages 会让侧栏里每张互不相干的项目卡片都跟着重渲染。
  const sessionMessages = useChatStore(useShallow((state) => {
    const next: Record<string, ChatMessage[]> = {};
    for (const session of project.sessions) {
      const messages = state.sessionMessages[session.id];
      if (messages) next[session.id] = messages;
    }
    return next;
  }));
  const [showHistory, setShowHistory] = useState(false);
  const [showEdit, setShowEdit] = useState(false);
  // 展开/收起状态跟着项目走：手动切换过就用记住的值，从未切换过才用启动默认。
  const [sessionsCollapsed, setSessionsCollapsed] = useState(
    () => project.sessionsCollapsed ?? initialSessionsCollapsed,
  );
  // 卡片可能在项目数据持久化字段到达之前就挂载了（启动时先有一份早期快照，
  // 随后 hydration 才把 sessionsCollapsed 填进来）。那时 useState 的初始值已经
  // 定死，表现为“记住的状态重启后失效”，所以这里等字段真正到达后补应用一次；
  // 应用过之后用户的手动切换优先，不再被覆盖。
  const appliedPersistedCollapseRef = useRef(project.sessionsCollapsed !== undefined);
  useEffect(() => {
    if (appliedPersistedCollapseRef.current) return;
    if (project.sessionsCollapsed === undefined) return;
    appliedPersistedCollapseRef.current = true;
    setSessionsCollapsed(project.sessionsCollapsed);
  }, [project.name, project.sessionsCollapsed]);
  const [agentOrder, setAgentOrder] = useState<string[]>([]);
  // 设置页的「启用」勾选（general.enabledAgents）；null 表示用户从未保存过，按全部启用处理。
  const [enabledAgentIds, setEnabledAgentIds] = useState<string[] | null>(null);
  const [installedAgents, setInstalledAgents] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [showAgentPicker, setShowAgentPicker] = useState(false);
  const [newSessionAgent, setNewSessionAgent] = useState<AgentDescriptor | null>(null);
  const [visibleAgentCount, setVisibleAgentCount] = useState(0);
  const [agentMenuPosition, setAgentMenuPosition] = useState<{ left: number; top: number } | null>(null);
  const agentShortcutsRef = useRef<HTMLDivElement>(null);
  const agentMeasurementsRef = useRef<HTMLDivElement>(null);
  const agentPickerRef = useRef<HTMLDivElement>(null);
  const agentMoreButtonRef = useRef<HTMLButtonElement>(null);
  const agentMenuRef = useRef<HTMLDivElement>(null);
  const agents = useAgentCatalogStore((state) => state.agents);
  const loadAgents = useAgentCatalogStore((state) => state.loadAgents);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  // Load display order and package status; plugin catalog controls which buttons are shown.
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      setLoading(true);
      // Load settings
      const data = await window.electronAPI.loadData("settings");
      if (cancelled) return;
      const settings = asRecord(data);
      const general = asRecord(settings.general);
      setAgentOrder(normalizeAgentOrder(getStringArray(general.agentOrder), agents));
      const savedEnabled = getStringArray(general.enabledAgents);
      setEnabledAgentIds(savedEnabled ? savedEnabled : null);
      setLoading(false);

      // Check all agents in parallel
      const checks = agents.map(async (agent) => {
        try {
          const status = await window.electronAPI.agentGetStatus(agent.id);
          return { id: agent.id, installed: status.installed };
        } catch {
          return { id: agent.id, installed: false };
        }
      });
      const results = await Promise.all(checks);
      if (cancelled) return;
      const installed: Record<string, boolean> = {};
      for (const r of results) {
        installed[r.id] = r.installed;
      }
      setInstalledAgents(installed);
    };
    run();
    return () => { cancelled = true; };
  }, [agents]);

  useEffect(() => {
    const handleAgentSettingsUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ agentOrder?: string[]; enabledAgents?: string[] }>).detail;
      if (Array.isArray(detail?.agentOrder)) setAgentOrder(normalizeAgentOrder(detail.agentOrder, agents));
      if (Array.isArray(detail?.enabledAgents)) setEnabledAgentIds(detail.enabledAgents);
    };
    window.addEventListener(AGENT_SETTINGS_UPDATED_EVENT, handleAgentSettingsUpdated);
    return () => window.removeEventListener(AGENT_SETTINGS_UPDATED_EVENT, handleAgentSettingsUpdated);
  }, [agents]);

  const updateAgentMenuPosition = useCallback(() => {
    const button = agentMoreButtonRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    const menu = agentMenuRef.current;
    // 首次点击时菜单还没渲染，先按向下摆放；layout effect 拿到真实高度后会再校正。
    const position = resolveAgentMenuPosition(
      { left: rect.left, top: rect.top, bottom: rect.bottom },
      { width: menu?.offsetWidth || 168, height: menu?.offsetHeight || 0 },
      { width: window.innerWidth, height: window.innerHeight },
    );
    // 相同位置返回原对象，避免 layout effect 测量后反复 setState。
    setAgentMenuPosition((previous) => (
      previous && previous.left === position.left && previous.top === position.top
        ? previous
        : position
    ));
  }, []);

  // 菜单渲染前拿不到高度，挂载后按真实尺寸再定位一次（在浏览器绘制前完成，不会闪）。
  useLayoutEffect(() => {
    if (!showAgentPicker || !agentMenuPosition) return;
    updateAgentMenuPosition();
  }, [showAgentPicker, agentMenuPosition, updateAgentMenuPosition]);

  useEffect(() => {
    if (!showAgentPicker) {
      setAgentMenuPosition(null);
      return;
    }
    updateAgentMenuPosition();
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !agentPickerRef.current?.contains(target) &&
        !agentMenuRef.current?.contains(target)
      ) {
        setShowAgentPicker(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowAgentPicker(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", updateAgentMenuPosition);
    window.addEventListener("scroll", updateAgentMenuPosition, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", updateAgentMenuPosition);
      window.removeEventListener("scroll", updateAgentMenuPosition, true);
    };
  }, [showAgentPicker, updateAgentMenuPosition]);

  const handleStartAgent = async (agentId: string) => {
    // Check if agent is installed before starting
    let packageInstalled = installedAgents[agentId];
    if (packageInstalled !== true) {
      try {
        const status = await window.electronAPI.agentGetStatus(agentId);
        packageInstalled = status.installed;
        setInstalledAgents((prev) => ({ ...prev, [agentId]: status.installed }));
      } catch {
        packageInstalled = false;
      }
    }

    if (packageInstalled !== true) {
      const agent = agents.find((a) => a.id === agentId);
      const name = agent?.name || agentId;
      const cmd = agent?.command || agentId;
      showAppAlert(`${name} 未安装，请先安装：\n\n${getInstallHint(agent || cmd)}`);
      return;
    }

    const agent = agents.find((candidate) => candidate.id === agentId);
    if (!agent) return;

    // 没有 Git 环境（含默认工作区）直接建会话：弹窗里只剩一个用不了的 worktree 选项，
    // 白让人多点一次。只有探测失败才退回弹窗，避免静默改变有 worktree 可用时的行为。
    const defaultWorkspace = isDefaultWorkspaceProject(project);
    const probe = defaultWorkspace
      ? null
      : await window.electronAPI.worktreeProbe(project.path).catch(() => null);
    if (shouldCreateSessionDirectly(defaultWorkspace, probe)) {
      await createSessionWith(agent, "shared");
      return;
    }
    setNewSessionAgent(agent);
  };

  const createSessionWith = async (
    agent: AgentDescriptor,
    workspaceMode: "shared" | "worktree",
    deferRuntime = false,
  ) => {
    await SessionCommandCoordinator.createSession({
      projectId: project.id,
      agentId: agent.id,
      activate: true,
      verifyInstalled: false,
      workspaceMode,
      deferRuntime,
    });
    setNewSessionAgent(null);
  };

  const handleConfirmNewSession = async ({ workspaceMode }: { workspaceMode: "shared" | "worktree" }) => {
    if (!newSessionAgent) return;
    // deferRuntime：会话页签建好就关弹窗，不让用户干等 agent 启动。
    // 弹窗已经关了，这里失败只能弹全局提示，不能靠弹窗内的 error 状态。
    try {
      await createSessionWith(newSessionAgent, workspaceMode, true);
    } catch (error) {
      showAppAlert(`创建会话失败：${getErrorMessage(error)}`);
    }
  };

  const handleSelectSession = (session: ProjectSession) => {
    setShowHistory(false);
    void SessionCommandCoordinator.initializeSession(session.id, {
      activate: true,
      recordFailure: true,
    }).catch((error: unknown) => {
      console.error("[agent] session activation failed:", getErrorMessage(error));
    });
  };

  // 空对话关闭后不留历史：直接删掉，否则「历史会话」会被一排没内容的条目塞满。
  // 关后端必须成功才删 —— 后端还活着就把会话从列表抹掉会漏掉一个 CLI 进程。
  const handleCloseSession = (e: React.MouseEvent, sessionId: string) => {
    e.stopPropagation();
    void (async () => {
      try {
        // 关闭会话会 dispose worker 并终止后台子 Agent；先让用户知道。
        const chatState = useChatStore.getState();
        const sessionMessagesForClose = chatState.activeSessionId === sessionId
          ? chatState.messages
          : chatState.sessionMessages[sessionId] || [];
        const runningBackground = collectRunningSubagents(sessionMessagesForClose)
          .filter((subagent) => subagent.background === true);
        if (runningBackground.length > 0) {
          const confirmed = await showAppConfirm(
            `该会话还有 ${runningBackground.length} 个后台任务在运行。关闭会话会终止这些任务。`,
            { title: "关闭会话？", confirmLabel: "关闭并终止", cancelLabel: "取消" },
          );
          if (!confirmed) return;
        }
        const empty = await hasNoSessionMessages(sessionId);
        await SessionCommandCoordinator.closeSession(sessionId);
        if (empty) await discardSessionsCompletely([sessionId]);
      } catch (error) {
        console.error("[agent] session close failed:", getErrorMessage(error));
      }
    })();
  };

  const isDefaultWorkspace = isDefaultWorkspaceProject(project);

  // 默认工作区的路径只存设置里：卡片编辑与设置页写同一个字段，否则两处各存一份、重开就打架。
  const handleSaveProjectEdit = ({ name, path }: { name: string; path: string }) => {
    if (isDefaultWorkspace) {
      void saveDefaultWorkspacePath(path)
        .then(() => syncDefaultWorkspace(path))
        .catch((error: unknown) => showAppAlert(`保存失败：${getErrorMessage(error)}`));
      return;
    }
    updateProject(project.id, { name, path });
  };

  const handleDeleteProject = () => {
    const sessionIds = project.sessions.map((session) => session.id);
    void Promise.allSettled(sessionIds.map((sessionId) => SessionCommandCoordinator.closeSession(sessionId)))
      .then((results) => {
        const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (failures.length > 0) {
          showAppAlert(
            `项目未删除，${failures.length} 个会话关闭失败：\n\n${failures.map(getErrorMessage).join("\n")}`,
          );
          return;
        }

        const warnings = results.flatMap((result) => (
          result.status === "fulfilled" && result.value.warning ? [result.value.warning] : []
        ));
        if (warnings.length > 0) console.warn("[agent] project sessions closed with cleanup warnings:", warnings);

        deleteSessionsMessages(sessionIds);
        removeProject(project.id);
        void purgeDeletedSessionData(sessionIds, [project.id]).catch((error) => {
          console.error("[persistence] project cleanup failed:", error);
        });
      });
  };

  // 恢复后保持历史会话弹窗打开：一次挑回好几个是常态，关掉就得重新点开。
  // 恢复的会话会立刻从 closedSessions 里移出，列表本身已经给出反馈。
  const handleResumeSession = (session: ProjectSession) => {
    void SessionCommandCoordinator.reopenSession(session.id, { activate: true }).catch((error: unknown) => {
      console.error("[agent] session resume failed:", getErrorMessage(error));
    });
  };

  const handleDeleteHistorySessions = async (sessionIds: string[]) => {
    const targets = sessionIds.filter((sessionId) =>
      project.sessions.some((session) => session.id === sessionId && session.closed)
    );
    if (targets.length === 0) return;

    try {
      await discardSessionsCompletely(targets);
    } catch (error) {
      console.error("[persistence] session cleanup failed:", error);
      showAppAlert(`会话已从列表移除，但磁盘数据清理失败：${getErrorMessage(error)}`);
      throw error;
    }
  };

  const handleDeleteHistorySession = (sessionId: string) =>
    handleDeleteHistorySessions([sessionId]);

  // 卡片上的快捷按钮只显示设置页里勾选启用的 Agent；未勾选的新插件不应自己冒出来。
  const orderedAgents = useMemo(
    () => orderAgents(filterEnabledAgents(agents, enabledAgentIds), agentOrder),
    [agents, agentOrder, enabledAgentIds],
  );
  const cardAgents = orderedAgents.slice(0, visibleAgentCount);
  const overflowAgents = orderedAgents.slice(visibleAgentCount);

  useLayoutEffect(() => {
    if (loading) return;
    const container = agentShortcutsRef.current;
    const measurements = agentMeasurementsRef.current;
    if (!container || !measurements) return;

    let animationFrame = 0;
    const measure = () => {
      const buttons = Array.from(
        measurements.querySelectorAll<HTMLElement>("[data-agent-shortcut-measure]")
      );
      const moreButton = measurements.querySelector<HTMLElement>("[data-agent-more-measure]");
      const styles = window.getComputedStyle(container);
      const nextCount = calculateVisibleAgentCount(
        buttons.map((button) => button.getBoundingClientRect().width),
        container.clientWidth,
        moreButton?.getBoundingClientRect().width || 24,
        Number.parseFloat(styles.columnGap || styles.gap) || 0,
      );
      setVisibleAgentCount((current) => current === nextCount ? current : nextCount);
    };
    const scheduleMeasure = () => {
      window.cancelAnimationFrame(animationFrame);
      animationFrame = window.requestAnimationFrame(measure);
    };

    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleMeasure);
    observer?.observe(container);
    window.addEventListener("resize", scheduleMeasure);
    void document.fonts?.ready.then(scheduleMeasure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
      window.cancelAnimationFrame(animationFrame);
    };
  }, [loading, orderedAgents, sessionsCollapsed]);

  useEffect(() => {
    if (overflowAgents.length === 0) setShowAgentPicker(false);
  }, [overflowAgents.length]);
  const openSessions = useMemo(
    () => project.sessions.filter((session) => !session.closed),
    [project.sessions]
  );
  const closedSessions = useMemo(
    () => project.sessions
      .filter((session) => session.closed)
      .sort((a, b) => getSessionSortTime(b) - getSessionSortTime(a)),
    [project.sessions]
  );

  return (
    <>
      <div className={`project-item always-active ${project.id === activeProjectId ? "active" : ""}`}>
        <div
          className={`project-info ${sessionsCollapsed ? "sessions-collapsed" : ""}`}
          onClick={(event) => {
            if ((event.target as HTMLElement).closest("button")) return;
            const next = !sessionsCollapsed;
            appliedPersistedCollapseRef.current = true;
            setSessionsCollapsed(next);
            setProjectSessionsCollapsed(project.id, next);
          }}
          title={sessionsCollapsed ? "展开会话" : "收起会话"}
        >
          <div className="project-card-actions">
            <ProjectOpenMenu
              projectPath={project.path}
              triggerClassName="project-edit-btn"
              iconSize={12}
            />
            {isGitRepo && (
              <button
                className="project-edit-btn"
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenGit?.(project.id);
                }}
                title={gitBranch ? `打开 Git 工作台（当前分支 ${gitBranch}）` : "打开 Git 工作台"}
                aria-label={`打开 Git 工作台：${project.name}`}
              >
                <GitBranch size={12} strokeWidth={1.8} />
              </button>
            )}
            <button
              className="project-edit-btn"
              onClick={(event) => {
                event.stopPropagation();
                onHideProject?.(project.id);
              }}
              title="临时隐藏项目"
              aria-label={`临时隐藏项目：${project.name}`}
            >
              <EyeOff size={12} strokeWidth={1.8} />
            </button>
            <button
              className="project-edit-btn"
              onClick={(event) => {
                event.stopPropagation();
                setShowEdit(true);
              }}
              title="编辑项目名称与路径"
              aria-label={`编辑项目：${project.name}`}
            >
              <Pencil size={12} strokeWidth={1.8} />
            </button>
            {project.sessions.some(s => s.closed) && (
              <button
                className="project-history-btn"
                onClick={() => setShowHistory(true)}
                title="历史会话"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
                  <path
                    d="M21 12C21 16.4183 16.9706 20 12 20C10.5109 20 9.11662 19.6978 7.88198 19.1546L3 21L4.39455 16.8328C3.51219 15.4868 3 13.8077 3 12C3 7.58172 7.02944 4 12 4C16.9706 4 21 7.58172 21 12Z"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            )}
            {!isDefaultWorkspace && (
              <button
                className="project-close-btn"
                onClick={handleDeleteProject}
                title="删除项目"
              >
                ×
              </button>
            )}
          </div>
          <div className="project-name">
            <span className="project-name-text">{project.name}</span>
            {isDefaultWorkspace && <span className="project-default-badge">默认</span>}
          </div>
          <div className="project-path" title={project.path}>{project.path}</div>
          {!sessionsCollapsed && <div className="project-terminals" ref={agentShortcutsRef}>
            {loading ? (
              <div className="project-terminals-loading">
                <BrailleSpinner />
                <span style={{ fontSize: 11, color: '#888', marginLeft: 4 }}>检查 Agent...</span>
              </div>
            ) : (
              <>
                {cardAgents.map((a) => (
                  <button
                    type="button"
                    key={a.id}
                    className="project-terminal-btn"
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleStartAgent(a.id);
                    }}
                    title={`启动 ${a.name}`}
                  >
                    <span>{a.name}</span>
                  </button>
                ))}
                {overflowAgents.length > 0 && (
                  <div className="project-agent-picker" ref={agentPickerRef}>
                    <button
                      type="button"
                      ref={agentMoreButtonRef}
                      className="project-terminal-btn project-agent-more-btn"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (showAgentPicker) {
                          setShowAgentPicker(false);
                        } else {
                          updateAgentMenuPosition();
                          setShowAgentPicker(true);
                        }
                      }}
                      title="选择其他 Agent"
                      aria-label="选择其他 Agent"
                      aria-haspopup="menu"
                      aria-expanded={showAgentPicker}
                    >
                      <Terminal size={13} strokeWidth={1.8} />
                    </button>
                    {showAgentPicker && agentMenuPosition && createPortal(
                      <div
                        className="project-agent-menu"
                        ref={agentMenuRef}
                        role="menu"
                        style={{ left: agentMenuPosition.left, top: agentMenuPosition.top }}
                      >
                        {overflowAgents.map((agent, index) => (
                          <Fragment key={agent.id}>
                            {index > 0 && (
                              <div
                                className="project-agent-menu-separator"
                                role="separator"
                              />
                            )}
                            <button
                              type="button"
                              className="project-agent-menu-item"
                              onClick={(event) => {
                                event.stopPropagation();
                                setShowAgentPicker(false);
                                void handleStartAgent(agent.id);
                              }}
                              title={`启动 ${agent.name}`}
                              role="menuitem"
                            >
                              <span>{agent.name}</span>
                            </button>
                          </Fragment>
                        ))}
                      </div>,
                      document.body
                    )}
                  </div>
                )}
                <div className="project-terminal-measurements" ref={agentMeasurementsRef} aria-hidden="true">
                  {orderedAgents.map((agent) => (
                    <button
                      type="button"
                      key={agent.id}
                      className="project-terminal-btn"
                      data-agent-shortcut-measure
                      tabIndex={-1}
                    >
                      <span>{agent.name}</span>
                    </button>
                  ))}
                  <button
                    type="button"
                    className="project-terminal-btn project-agent-more-btn"
                    data-agent-more-measure
                    tabIndex={-1}
                  >
                    <Terminal size={13} strokeWidth={1.8} />
                  </button>
                </div>
              </>
            )}
          </div>}
        </div>
      </div>

      {/* Session tabs - tree child nodes (newest at bottom), filtered to non-closed sessions */}
      {!sessionsCollapsed && openSessions.length > 0 && (
        <div className="project-terminal-children">
          {openSessions.map((session) => {
            const status = agentStatuses[session.id];
            const agentBadgeLabel = getSessionAgentBadgeLabel(session.agentId);
            const firstUserMsg = sessionMessages[session.id]?.find((m) => isUserSpeechMessage(m));
            // 未访问会话正文尚未加载时使用轻量摘要；当前会话仍优先使用内存中的
            // 消息，保证用户刚发出的首条请求立即反映到页签。
            const tabPreview = firstUserMsg
              ? getSessionPreviewLabel(firstUserMsg)
              : session.preview || "";
            const tabLabel = tabPreview || session.title;
            // 后台子任务不阻塞主回合；会话切走后也要能看出它还在跑。
            // 只读 sessionMessages（非活跃会话的持久化快照），避免侧栏在流式
            // 输出期间订阅当前会话的 messages 而频繁重渲染。
            const backgroundRunningCount = collectRunningSubagents(
              sessionMessages[session.id] || [],
            ).filter((subagent) => subagent.background === true).length;
            return (
              <div
                key={session.id}
                className={`project-terminal-child ${session.id === activeSessionId ? "active" : ""}`}
                onClick={() => handleSelectSession(session)}
                title={tabLabel}
              >
                {status === "running" && <BrailleSpinner />}
                <span
                  className="terminal-child-agent-badge"
                  title={getAgentName(session.agentId)}
                >
                  {agentBadgeLabel}
                </span>
                <span className="terminal-child-title">
                  {tabPreview
                    ? <AttachmentPreviewText content={tabPreview} maxLength={30} />
                    : session.title}
                </span>
                {(session.forkedFrom || session.forkContext) && (
                  <span
                    className="terminal-child-fork-badge"
                    title={`Fork 自 ${session.forkedFrom?.sourceTitle || session.forkContext?.sourceTitle || "原会话"}`}
                  >
                    <GitBranch size={11} strokeWidth={2} />
                  </span>
                )}
                {session.workspace && (
                  <span
                    className="terminal-child-worktree-badge"
                    title={`独立工作区：${session.workspace.branch}\n${session.workspace.rootPath}`}
                  >
                    <GitBranch size={11} strokeWidth={2} />
                  </span>
                )}
                {backgroundRunningCount > 0 && (
                  <span
                    className="terminal-child-background-badge"
                    title={`${backgroundRunningCount} 个后台任务运行中`}
                  >
                    <Activity size={11} strokeWidth={2} />
                    {backgroundRunningCount > 1 ? backgroundRunningCount : null}
                  </span>
                )}
                {status === "completed" && session.id !== activeSessionId && (
                  <span className="terminal-child-dot" />
                )}
                <button
                  className="terminal-child-close"
                  onClick={(e) => handleCloseSession(e, session.id)}
                  title="关闭会话（空对话直接删除）"
                  aria-label={`关闭会话（空对话直接删除）：${session.title}`}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                    <path d="M18 6L6 18M6 6L18 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                </button>
              </div>
            );
          })}
        </div>
      )}

      {showEdit && (
        <ProjectEditModal
          project={project}
          onClose={() => setShowEdit(false)}
          onSubmit={handleSaveProjectEdit}
        />
      )}

      {newSessionAgent && (
        <NewSessionModal
          project={project}
          agent={newSessionAgent}
          onClose={() => setNewSessionAgent(null)}
          onConfirm={handleConfirmNewSession}
          onOpenGit={() => onOpenGit?.(project.id)}
          probeVersion={gitProbeVersion}
        />
      )}

      <SessionHistoryModal
        isOpen={showHistory}
        onClose={() => setShowHistory(false)}
        sessions={closedSessions}
        sessionMessages={sessionMessages}
        allSessions={project.sessions}
        projectName={project.name}
        onResume={handleResumeSession}
        onDelete={handleDeleteHistorySession}
        onDeleteAll={() => handleDeleteHistorySessions(closedSessions.map((session) => session.id))}
      />
    </>
  );
}
