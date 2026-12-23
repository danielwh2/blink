import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultAppPath, sandboxAppPaths } from "./app-paths";

describe("app paths without Electron", () => {
  it("matches Electron's locations for Blink on macOS", () => {
    expect(defaultAppPath("userData", "darwin", {}, "/Users/ada")).toBe(
      join("/Users/ada", "Library", "Application Support", "Blink"),
    );
    expect(defaultAppPath("logs", "darwin", {}, "/Users/ada")).toBe(
      join("/Users/ada", "Library", "Logs", "Blink"),
    );
    expect(defaultAppPath("home", "darwin", {}, "/Users/ada")).toBe(
      "/Users/ada",
    );
  });

  it("follows APPDATA and XDG_CONFIG_HOME on other platforms", () => {
    expect(
      defaultAppPath("userData", "win32", { APPDATA: "/roaming" }, "/home"),
    ).toBe(join("/roaming", "Blink"));
    expect(
      defaultAppPath("logs", "linux", { XDG_CONFIG_HOME: "/xdg" }, "/home"),
    ).toBe(join("/xdg", "Blink", "logs"));
  });

  it("keeps a sandboxed app and its MCP server in one profile", () => {
    const root = resolve("/tmp/sandbox");
    expect(sandboxAppPaths("/tmp/sandbox")).toEqual({
      userData: join(root, "app-data"),
      sessionData: join(root, "chromium"),
      logs: join(root, "logs"),
      home: join(root, "home"),
    });
  });
});
