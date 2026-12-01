import { createElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import artifactsSource from "./MessageArtifacts.tsx?raw";
import { MessageArtifacts } from "./MessageArtifacts";
import { collectMessageArtifacts } from "@/lib/message-artifacts";
import type { ChatMessage } from "@/stores/chat-store";

// 与真实会话库里记下的结构一致（来自 session-messages.sqlite 的一条 assistant 消息）。
const realMessage = {
  id: "m-real",
  role: "assistant",
  content: "演示页已创建",
  timestamp: 1,
  process: {
    startedAt: 1,
    endedAt: 2,
    entries: [
      { id: "t1", type: "thinking", title: "思考", detail: "准备写演示页" },
      {
        id: "w1",
        type: "tool",
        toolKind: "write_file",
        title: "已写入 1 个文件",
        files: [{ file: "tmp/artifact-demo.html", action: "written" }],
        state: "completed",
        timestamp: 2,
      },
    ],
  },
} as unknown as ChatMessage;

describe("产物清单渲染探针", () => {
  it("能从真实的 write_file 记录里收集到产物", () => {
    expect(collectMessageArtifacts(realMessage).map((a) => a.name)).toEqual(["artifact-demo.html"]);
  });

  it("能渲染出「产物 1」", () => {
    const html = renderToStaticMarkup(createElement(MessageArtifacts, {
      message: realMessage,
      onOpenFile: () => {},
    }));
    // 收起态只显示计数；文件名在展开后才有。
    expect(html).toContain("产物 1");
    expect(html).toContain("chat-artifacts");
  });

  it("产物行只显示文件名，不显示路径", () => {
    // 路径仍保留在 title 里供 hover 定位，但不再作为可见文本渲染。
    expect(artifactsSource).not.toContain('className="chat-artifact-path"');
    expect(artifactsSource).toContain("title={artifact.path}");
  });

  it("产物行支持右键菜单（在资源管理器打开）", () => {
    // 复用聊天内其它文件的统一右键菜单：在资源管理器打开 / 添加到聊天 / 复制路径。
    expect(artifactsSource).toContain("FileContextMenu");
    expect(artifactsSource).toContain("onContextMenu");
    // 模型写相对路径时，右键动作必须先按会话工作区解析成绝对路径。
    expect(artifactsSource).toContain("resolveProjectFilePath");
  });

  it("产物清单宽度随文件名自适应", () => {
    const css = readFileSync(resolve(process.cwd(), "src/components/layout/MessageArtifacts.css"), "utf8");
    expect(css).toContain("width: fit-content");
    expect(css).toContain("max-width: min(420px, 80vw)");
  });
});
