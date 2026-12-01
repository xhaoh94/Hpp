import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    setLoginItemSettings: vi.fn(),
  },
}));

import { buildLinuxAutostartEntry, getLinuxAutostartPath } from "./launch-at-login";

describe("launch at login", () => {
  it("builds a valid XDG autostart entry", () => {
    const entry = buildLinuxAutostartEntry("/opt/Hpp/hpp");
    expect(entry).toContain("[Desktop Entry]");
    expect(entry).toContain("Type=Application");
    expect(entry).toContain("Name=Hpp");
    expect(entry).toContain('Exec="/opt/Hpp/hpp"');
    expect(entry).toContain("X-GNOME-Autostart-enabled=true");
  });

  it("quotes paths with spaces and shell-sensitive characters", () => {
    const entry = buildLinuxAutostartEntry('/opt/Hpp App/hpp "$HOME"');
    expect(entry).toContain('Exec="/opt/Hpp App/hpp \\"\\$HOME\\""');
  });

  it("honors XDG_CONFIG_HOME", () => {
    expect(getLinuxAutostartPath({ XDG_CONFIG_HOME: "/tmp/cfg" })).toBe(
      join("/tmp/cfg", "autostart", "hpp.desktop"),
    );
  });
});