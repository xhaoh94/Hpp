import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import projectCardSource from "./ProjectCard.tsx?raw";
import projectViewSource from "./ProjectView.tsx?raw";
import newSessionSource from "./NewSessionModal.tsx?raw";

const chatPanelStyles = readFileSync(new URL("../layout/ChatPanel.css", import.meta.url), "utf8");
const sidebarStyles = readFileSync(new URL("./Sidebar.css", import.meta.url), "utf8");

describe("ProjectCard lifecycle regression constraints", () => {
  it("waits for every backend close and preserves the project when any close truly fails", () => {
    const deleteHandler = projectCardSource.slice(
      projectCardSource.indexOf("const handleDeleteProject"),
      projectCardSource.indexOf("const handleResumeSession"),
    );

    expect(deleteHandler).toContain("Promise.allSettled");
    expect(deleteHandler).toContain('result.status === "rejected"');
    expect(deleteHandler).toContain("if (failures.length > 0)");
    expect(deleteHandler).toContain("项目未删除");
    expect(deleteHandler.indexOf("if (failures.length > 0)"))
      .toBeLessThan(deleteHandler.indexOf("removeProject(project.id)"));
    expect(deleteHandler).not.toContain(".finally(() =>");
  });

  it("treats a removed backend cleanup warning as a completed close", () => {
    const deleteHandler = projectCardSource.slice(
      projectCardSource.indexOf("const handleDeleteProject"),
      projectCardSource.indexOf("const handleResumeSession"),
    );

    expect(deleteHandler).toContain('result.status === "fulfilled" && result.value.warning');
    expect(deleteHandler).toContain("project sessions closed with cleanup warnings");
    expect(deleteHandler).toContain("deleteSessionsMessages(sessionIds)");
    expect(deleteHandler).toContain("purgeDeletedSessionData(sessionIds, [project.id])");
  });

  it("starts initialized-session activation without holding the tab click handler open", () => {
    const activationHandler = projectCardSource.slice(
      projectCardSource.indexOf("const handleSelectSession"),
      projectCardSource.indexOf("const handleCloseSession"),
    );

    expect(activationHandler).not.toContain("async (session");
    expect(activationHandler).toContain("void SessionCommandCoordinator.initializeSession");
  });

  // 空对话关闭后不该留下历史条目，而且必须先关后端再删 —— 后端还活着时把会话
  // 从列表抹掉会漏掉一个 CLI 进程。
  it("discards an empty session on close instead of archiving it", () => {
    const closeHandler = projectCardSource.slice(
      projectCardSource.indexOf("const handleCloseSession"),
      projectCardSource.indexOf("const handleDeleteProject"),
    );

    expect(closeHandler).toContain("await hasNoSessionMessages(sessionId)");
    expect(closeHandler).toContain("await discardSessionsCompletely([sessionId])");
    expect(closeHandler.indexOf("await SessionCommandCoordinator.closeSession(sessionId)"))
      .toBeLessThan(closeHandler.indexOf("if (empty) await discardSessionsCompletely"));
  });

  it("warns before closing a session with running background tasks", () => {
    const closeHandler = projectCardSource.slice(
      projectCardSource.indexOf("const handleCloseSession"),
      projectCardSource.indexOf("const handleDeleteProject"),
    );

    expect(closeHandler).toContain("collectRunningSubagents");
    expect(closeHandler).toContain("subagent.background === true");
    expect(closeHandler).toContain("showAppConfirm");
    expect(closeHandler).toContain("关闭会话会终止这些任务");
  });

  it("shows a background-task badge in the session row", () => {
    expect(projectCardSource).toContain("terminal-child-background-badge");
    expect(projectCardSource).toContain("backgroundRunningCount");
    expect(sidebarStyles).toContain(".terminal-child-background-badge");
  });

  it("purges messages, session entry and disk rows in one permanent-delete routine", () => {
    const discardSource = readFileSync(new URL("../../lib/session-discard.ts", import.meta.url), "utf8");

    expect(discardSource).toContain("deleteSessionsMessages(uniqueSessionIds)");
    expect(discardSource).toContain("projectState.removeSession(owner.id, sessionId)");
    expect(discardSource).toContain("await purgeDeletedSessionData(uniqueSessionIds)");
    expect(discardSource).toContain("uniqueSessionIds.length === 0");
  });

  it("still limits the history modal to closed sessions", () => {
    const historyDeletion = projectCardSource.slice(
      projectCardSource.indexOf("const handleDeleteHistorySessions"),
      projectCardSource.indexOf("const handleDeleteHistorySession ="),
    );

    expect(historyDeletion).toContain("session.closed");
    expect(historyDeletion).toContain("await discardSessionsCompletely(targets)");
    expect(historyDeletion).toContain("if (targets.length === 0) return;");
  });

  // 恢复会话后弹窗要留在原地：用户经常一次挑回好几个，关掉就得重新点开找。
  it("keeps the history modal open after restoring a session", () => {
    const resumeHandler = projectCardSource.slice(
      projectCardSource.indexOf("const handleResumeSession"),
      projectCardSource.indexOf("const handleDeleteHistorySessions"),
    );

    expect(resumeHandler).toContain("reopenSession(session.id, { activate: true })");
    expect(resumeHandler).not.toContain("setShowHistory(false)");
    expect(resumeHandler).not.toContain(".finally(() =>");
  });

  it("remembers each card's expanded state across restarts", () => {
    // 启动默认只对“从未手动切换过”的项目生效：默认展开当前会话所在的项目。
    expect(projectViewSource).toContain("projectDataHydrated && startupCollapseStateRef.current === null");
    expect(projectViewSource).toContain("project.id !== rememberedProjectId");
    expect(projectViewSource).toContain("project.sessionsCollapsed");
    // 手动切换后写回项目本身（随 projects.json 持久化），下次启动沿用。
    expect(projectCardSource).toContain("project.sessionsCollapsed ?? initialSessionsCollapsed");
    expect(projectCardSource).toContain("setProjectSessionsCollapsed(project.id, next)");
    // 不再每次渲染都把卡片状态重置成启动默认。
    expect(projectCardSource).not.toContain("useState(initialSessionsCollapsed)");
  });

  it("opens the add-project form as a centered modal without pushing the project list", () => {
    expect(projectViewSource).toContain("createPortal(");
    expect(projectViewSource).toContain('className="project-modal-overlay"');
    expect(projectViewSource).toContain('className="project-form project-modal"');
    expect(projectViewSource).toContain('role="dialog"');
    expect(projectViewSource).toContain('aria-modal="true"');
    expect(projectViewSource).toContain('aria-labelledby="add-project-title"');
    expect(projectViewSource).toContain('event.key !== "Escape"');
    expect(projectViewSource).toContain("document.body");
  });

  it("does not evaluate message-local debug variables while rendering the project list", () => {
    expect(projectCardSource).not.toContain("JSON.stringify(firstUserMsg");
    expect(projectCardSource).toContain('className="terminal-child-title"');
  });

  it("derives session tab titles from ordered composer messages", () => {
    expect(projectCardSource).toContain("getSessionPreviewLabel(firstUserMsg)");
    expect(projectCardSource).not.toContain("content={firstUserMsg.content}");
  });

  // 页签标题被 CSS + maxLength={30} 双重截断，悬浮 tips 必须是未截断的完整
  // 首条内容，否则长提示语的会话之间没法区分。
  it("shows the untruncated first message as the session tab tooltip", () => {
    const tabBlock = projectCardSource.slice(
      projectCardSource.indexOf("{openSessions.map((session) => {"),
      projectCardSource.indexOf("{(session.forkedFrom || session.forkContext) && ("),
    );

    expect(tabBlock).toContain("getSessionPreviewLabel(firstUserMsg)");
    expect(tabBlock).toContain("session.preview || \"\"");
    expect(tabBlock).toContain("const tabLabel = tabPreview || session.title;");
    expect(tabBlock).toContain("title={tabLabel}");
    // 展示仍用 30 字符截断版本，只有 tips 是完整的
    expect(tabBlock).toContain("maxLength={30}");
    expect(tabBlock).not.toContain("title={tabPreview.slice(0, 30)}");
  });

  it("uses one explicit title typography for command and file process summaries", () => {
    const titleRule = chatPanelStyles.slice(
      chatPanelStyles.indexOf(".chat-process-entry-title {"),
      chatPanelStyles.indexOf(".chat-subagent-entry {"),
    );
    expect(titleRule).toContain("font-size: 14px");
    expect(titleRule).toContain("font-weight: 400");
    expect(titleRule).toContain("line-height: 21px");
  });

  it("keeps the project bar scrollable while hiding its scrollbar completely", () => {
    const sidebarContentRule = sidebarStyles.slice(
      sidebarStyles.indexOf(".sidebar-content {"),
      sidebarStyles.indexOf(".project-list {"),
    );
    expect(sidebarContentRule).toContain("overflow-y: auto");
    expect(sidebarContentRule).toContain("scrollbar-width: none");
    expect(sidebarContentRule).toContain("-ms-overflow-style: none");
    expect(sidebarContentRule).toContain(".sidebar-content::-webkit-scrollbar");
    expect(sidebarContentRule).toContain("display: none");
  });

  it("prevents the hidden max-content Agent measurement row from creating horizontal overflow", () => {
    const sidebarContentRule = sidebarStyles.slice(
      sidebarStyles.indexOf(".sidebar-content {"),
      sidebarStyles.indexOf("}\n\n.placeholder-text"),
    );
    const terminalRule = sidebarStyles.slice(
      sidebarStyles.indexOf(".project-terminals {"),
      sidebarStyles.indexOf("}\n\n.project-terminal-measurements"),
    );
    expect(sidebarContentRule).toContain("overflow-x: hidden");
    expect(terminalRule).toContain("overflow-x: hidden");
    expect(terminalRule).toContain("overflow-y: visible");
  });

  it("separates entries in the overflow Agent picker", () => {
    expect(projectCardSource).toContain("project-agent-menu-separator");
    expect(projectCardSource).toContain("index > 0");
    expect(projectCardSource).toContain('role="separator"');
    expect(sidebarStyles).toContain(".project-agent-menu-separator {");
  });

  it("opens the same add-project modal styling for editing name and path", () => {
    const editModal = readFileSync(new URL("./ProjectEditModal.tsx", import.meta.url), "utf8");

    expect(projectCardSource).toContain("setShowEdit(true)");
    expect(projectCardSource).toContain("<ProjectEditModal");
    expect(projectCardSource).toContain("updateProject(project.id, { name, path })");
    expect(editModal).toContain('className="project-form project-modal"');
    expect(editModal).toContain('className="input-field path-input"');
    expect(editModal).toContain("window.electronAPI.openDirectory()");
  });

  // 默认工作区是内置卡片：路径只能存在设置里，否则两处各存一份、重启后互相覆盖。
  it("keeps the built-in default workspace path in settings and hides its delete button", () => {
    const saveHandler = projectCardSource.slice(
      projectCardSource.indexOf("const handleSaveProjectEdit"),
      projectCardSource.indexOf("const handleDeleteProject"),
    );
    expect(saveHandler).toContain("saveDefaultWorkspacePath(path)");
    expect(saveHandler).toContain("syncDefaultWorkspace(path)");
    expect(projectCardSource).toContain("{!isDefaultWorkspace && (");
    expect(projectViewSource).toContain("defaultWorkspaceProject");
    expect(projectViewSource).toContain("draggableProjects = visibleProjects.filter");
  });
});

describe("ProjectCard worktree session option", () => {
  it("asks for the workspace mode per new session", () => {
    expect(projectCardSource).toContain("const [newSessionAgent, setNewSessionAgent]");
    expect(projectCardSource).toContain("setNewSessionAgent(agent)");
    expect(projectCardSource).toContain("<NewSessionModal");
    expect(projectCardSource).toContain("workspaceMode");
    expect(newSessionSource).toContain("worktreeProbe(project.path)");
    expect(newSessionSource).toContain("{!defaultWorkspace && (");
    expect(newSessionSource).toContain("useWorktree && canUseWorktree ? \"worktree\" : \"shared\"");
    expect(sidebarStyles).toContain(".new-session-worktree");
    expect(sidebarStyles).toContain(".terminal-child-worktree-badge");
  });

  it("opens the multi-repo Git workspace from the git-project card and dirty new-session modal", () => {
    // 工作台由 ProjectView 统一托管，卡片只负责发「打开某个项目」的请求。
    expect(projectViewSource).toContain("<GitWorkspaceModal");
    expect(projectViewSource).toContain("gitProbe(");
    expect(projectViewSource).toContain("gitClone(");
    expect(projectCardSource).toContain("onOpenGit?.(project.id)");
    expect(projectCardSource).toContain("打开 Git 工作台");
    expect(projectCardSource).toContain("{isGitRepo && (");
    expect(newSessionSource).toContain("onOpenGit");
    expect(newSessionSource).toContain("打开 Git 工作台");
  });

  it("closes the new-session modal immediately without waiting for agent startup", () => {
    // 点创建就关窗：不再 await onConfirm，也没有 busy「创建中…」状态。
    expect(newSessionSource).toContain("    onClose();");
    expect(newSessionSource).toContain("    void onConfirm(");
    expect(newSessionSource).not.toContain("await onConfirm");
    expect(newSessionSource).not.toContain("创建中");
    expect(newSessionSource).not.toContain("setBusy");
    // 会话记录建好就返回，后端初始化放后台。
    expect(projectCardSource).toContain("createSessionWith(newSessionAgent, workspaceMode, true)");
    expect(projectCardSource).toContain("      deferRuntime,");
    expect(projectCardSource).toContain("创建会话失败：");
  });
});
