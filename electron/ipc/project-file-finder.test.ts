import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { findProjectFileInTree } from "./project-file-finder";

async function createProject() {
  const root = await mkdtemp(join(tmpdir(), "hpp-find-file-"));
  await mkdir(join(root, "src-tauri", "target", "release"), { recursive: true });
  await mkdir(join(root, "src-tauri", "target", "debug", "incremental"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(root, "src-tauri", "target", "release", "hp2p.exe"), "bin");
  await writeFile(join(root, "src-tauri", "target", "debug", "incremental", "huge.bin"), "x");
  await writeFile(join(root, "src", "index.ts"), "export {};");
  await writeFile(join(root, "node_modules", "pkg", "hp2p.exe"), "bin");
  return root;
}

describe("findProjectFileInTree", () => {
  it("finds Tauri artifacts below src-tauri/target", async () => {
    const root = await createProject();
    const found = await findProjectFileInTree(root, "target\\release\\hp2p.exe");
    expect(found).toBe(join(root, "src-tauri", "target", "release", "hp2p.exe"));
    await rm(root, { recursive: true, force: true });
  });

  it("finds nested source paths and strips line suffixes", async () => {
    const root = await createProject();
    const found = await findProjectFileInTree(root, "src/index.ts:42");
    expect(found).toBe(join(root, "src", "index.ts"));
    await rm(root, { recursive: true, force: true });
  });

  it("never walks into node_modules", async () => {
    const root = await createProject();
    const found = await findProjectFileInTree(root, "pkg\\hp2p.exe");
    expect(found).toBeNull();
    await rm(root, { recursive: true, force: true });
  });

  it("rejects parent traversal", async () => {
    const root = await createProject();
    const found = await findProjectFileInTree(root, "../src/index.ts");
    expect(found).toBeNull();
    await rm(root, { recursive: true, force: true });
  });

  it("honors the visited budget", async () => {
    const root = await createProject();
    const found = await findProjectFileInTree(root, "target\\release\\hp2p.exe", { maxVisited: 1 });
    expect(found).toBeNull();
    await rm(root, { recursive: true, force: true });
  });
});