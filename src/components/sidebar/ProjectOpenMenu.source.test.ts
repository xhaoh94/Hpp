import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const readSource = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

describe("project open menu", () => {
  it("offers detected editors and an open-in-terminal action", () => {
    const source = readSource("src/components/sidebar/ProjectOpenMenu.tsx");

    expect(source).toContain("listInstalledEditors()");
    expect(source).toContain("openProjectInEditor(projectPath, editorId)");
    expect(source).toContain("openProjectInTerminal(projectPath)");
    expect(source).toContain("在终端打开");
    expect(source).toContain('className="editor-app-menu"');
    expect(source).toContain("EditorAppIcon");
    expect(source).not.toContain("editorBridgeListTargets()");
  });

  it("is mounted at the far right of the chat header, not the explorer header", () => {
    const chatPanel = readSource("src/components/layout/ChatPanel.tsx");
    const fileExplorer = readSource("src/components/sidebar/FileExplorer.tsx");

    expect(chatPanel).toContain("<ProjectOpenMenu projectPath={activeWorkspacePath} />");
    expect(fileExplorer).not.toContain("openEditorMenu");
    expect(fileExplorer).not.toContain("EditorAppIcon");
  });
});