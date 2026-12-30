import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StateManager, createInitialRuntimeState, syncWorkSourceArtifacts, type BookConfig } from "@actalk/inkos-core";
import {
  DEFAULT_ANTIGRAVITY_EAGER_TOOLS,
  buildAntigravityMcpServerEntry,
  installAntigravityIntegration,
  mergeAntigravityMcpConfig,
} from "../mcp/antigravity.js";
import {
  buildClaudeMcpServerEntry,
  defaultClaudeConfigPath,
  defaultClaudeSkillDir,
  installClaudeIntegration,
  mergeClaudeMcpConfig,
} from "../mcp/claude.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Antigravity MCP installer and CLI stdio server", () => {
  it("merges mcp_config.json without clobbering existing servers and installs companion skill", async () => {
    const dir = await mkdtemp(join(tmpdir(), "inkos-agy-install-"));
    tempDirs.push(dir);

    const configPath = join(dir, "mcp_config.json");
    const skillDir = join(dir, "skills", "inkos-writing");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          "agy-fast_fast": { command: "node", args: ["fast.mjs"] },
        },
        otherSetting: true,
      }, null, 2),
      "utf-8",
    );

    const installed = await installAntigravityIntegration({
      projectRoot: dir,
      configPath,
      skillDir,
      noPipeline: true,
      cliEntryPath: "/abs/inkos/dist/index.js",
      nodePath: "/usr/bin/node",
    });

    const expectedEagerTools = Object.fromEntries(
      DEFAULT_ANTIGRAVITY_EAGER_TOOLS.map((name) => [name, { eager: true }]),
    );

    expect(installed.serverName).toBe("inkos");
    expect(installed.entry).toEqual({
      command: "/usr/bin/node",
      args: ["/abs/inkos/dist/index.js", "mcp", "--project", resolve(dir), "--no-pipeline"],
      tools: expectedEagerTools,
    });

    const savedConfig = JSON.parse(await readFile(configPath, "utf-8")) as {
      otherSetting: boolean;
      mcpServers: Record<string, unknown>;
    };
    expect(savedConfig.otherSetting).toBe(true);
    expect(savedConfig.mcpServers["agy-fast_fast"]).toEqual({ command: "node", args: ["fast.mjs"] });
    expect(savedConfig.mcpServers["inkos"]).toEqual(installed.entry);

    const skillText = await readFile(installed.skillPath!, "utf-8");
    expect(skillText).toContain("name: inkos-writing");
    expect(skillText).toContain("inkos_commit_chapter");
    expect(skillText).toContain("CORRUPTED_NESTED_ARGUMENT");
  });

  it("supports --use-bin, lazy loading override, and rejects malformed existing mcp_config.json", () => {
    const eagerEntry = buildAntigravityMcpServerEntry({ useBin: true, noPipeline: true });
    expect(eagerEntry).toEqual({
      command: "inkos",
      args: ["mcp", "--no-pipeline"],
      tools: Object.fromEntries(DEFAULT_ANTIGRAVITY_EAGER_TOOLS.map((name) => [name, { eager: true }])),
    });

    const lazyEntry = buildAntigravityMcpServerEntry({ useBin: true, noPipeline: true, toolLoading: "lazy" });
    expect(lazyEntry).toEqual({ command: "inkos", args: ["mcp", "--no-pipeline"] });

    expect(() => mergeAntigravityMcpConfig("{broken", "inkos", lazyEntry)).toThrow(/not valid JSON/i);
  });

  it("spawns `inkos mcp` over real stdio and answers initialize + tools/list + inkos_list_works", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "inkos-mcp-e2e-"));
    tempDirs.push(projectDir);

    const state = new StateManager(projectDir);
    const now = new Date().toISOString();
    const book: BookConfig = {
      id: "demo-book",
      title: "Demo Book",
      platform: "custom",
      genre: "scifi",
      status: "active",
      targetChapters: 30,
      chapterWordCount: 4000,
      language: "zh",
      createdAt: now,
      updatedAt: now,
    };
    await state.saveBookConfig("demo-book", book);
    await state.ensureControlDocuments("demo-book");
    await state.saveChapterIndex("demo-book", []);
    await createInitialRuntimeState({ bookDir: state.bookDir("demo-book"), language: "zh" });
    await syncWorkSourceArtifacts({ projectRoot: projectDir, workId: "demo-book", accept: true });

    const cliDist = resolve(fileURLToPath(new URL("../../dist/index.js", import.meta.url)));
    const child = spawn(process.execPath, [cliDist, "mcp", "--project", projectDir, "--no-pipeline"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));

    const requests = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "inkos_list_works", arguments: {} } },
    ];
    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      child.on("error", rejectExit);
      child.on("close", (code) => resolveExit(code));
    });

    expect(exitCode, `stderr: ${stderrChunks.join("")}`).toBe(0);
    const responses = stdoutChunks.join("").trim().split("\n").map((line) => JSON.parse(line) as {
      id: number;
      result?: Record<string, unknown>;
      error?: unknown;
    });
    expect(responses).toHaveLength(3);
    expect(responses[0]!.id).toBe(1);
    expect(responses[0]!.error).toBeUndefined();

    const listedTools = (responses[1]!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(listedTools).toContain("inkos_commit_chapter");
    expect(listedTools).not.toContain("inkos_pipeline_write_chapters");

    const callResult = responses[2]!.result as { content: Array<{ text: string }>; isError?: boolean };
    expect(callResult.isError).toBeFalsy();
    const parsedWorks = JSON.parse(callResult.content[0]!.text) as { works: Array<{ id: string }> };
    expect(parsedWorks.works.map((w) => w.id)).toEqual(["demo-book"]);
  });
});

describe("Claude Code MCP installer", () => {
  it("merges .claude.json without losing Claude Code state and installs the host-neutral skill", async () => {
    const dir = await mkdtemp(join(tmpdir(), "inkos-claude-install-"));
    tempDirs.push(dir);

    const configPath = join(dir, ".claude.json");
    const skillDir = join(dir, "skills", "inkos-writing");
    await writeFile(
      configPath,
      JSON.stringify({
        numStartups: 7,
        projects: { "D:/novel": { allowedTools: [] } },
        mcpServers: {
          other: { type: "http", url: "https://example.com/mcp" },
          inkos: { type: "stdio", command: "stale", args: [], tools: { inkos_list_works: { eager: true } } },
        },
      }),
      "utf-8",
    );

    const installed = await installClaudeIntegration({
      projectRoot: dir,
      configPath,
      skillDir,
      noPipeline: true,
      cliEntryPath: "/abs/inkos/dist/index.js",
      nodePath: "/usr/bin/node",
    });

    expect(installed.entry).toEqual({
      type: "stdio",
      command: "/usr/bin/node",
      args: ["/abs/inkos/dist/index.js", "mcp", "--project", resolve(dir), "--no-pipeline"],
    });
    expect(JSON.parse(await readFile(configPath, "utf-8"))).toEqual({
      numStartups: 7,
      projects: { "D:/novel": { allowedTools: [] } },
      mcpServers: {
        other: { type: "http", url: "https://example.com/mcp" },
        inkos: installed.entry,
      },
    });
    expect((await readdir(dir)).sort()).toEqual([".claude.json", "skills"]);

    const skillText = await readFile(installed.skillPath!, "utf-8");
    expect(skillText).toMatch(/^---\nname: inkos-writing\n/u);
    expect(skillText).toContain("inkos_commit_chapter");
    expect(skillText).not.toMatch(/antigravity|call_mcp_tool/iu);
  });

  it("creates a missing config and honours --no-skill", async () => {
    const dir = await mkdtemp(join(tmpdir(), "inkos-claude-fresh-"));
    tempDirs.push(dir);

    const configPath = join(dir, "nested", ".mcp.json");
    const installed = await installClaudeIntegration({ configPath, installSkill: false });

    expect(installed.skillPath).toBeUndefined();
    expect(JSON.parse(await readFile(configPath, "utf-8"))).toEqual({ mcpServers: { inkos: installed.entry } });
  });

  it("leaves a malformed config untouched", async () => {
    const dir = await mkdtemp(join(tmpdir(), "inkos-claude-broken-"));
    tempDirs.push(dir);

    const configPath = join(dir, ".claude.json");
    await writeFile(configPath, "{broken", "utf-8");

    await expect(installClaudeIntegration({ configPath, installSkill: false })).rejects.toThrow(/not valid JSON/i);
    expect(await readFile(configPath, "utf-8")).toBe("{broken");
    expect(() => mergeClaudeMcpConfig('{"mcpServers":[]}', "inkos", buildClaudeMcpServerEntry())).toThrow(/must be an object/i);
  });

  it("wraps the PATH shim with cmd only on Windows and follows CLAUDE_CONFIG_DIR", () => {
    expect(buildClaudeMcpServerEntry({ useBin: true, platform: "win32" })).toEqual({
      type: "stdio",
      command: "cmd",
      args: ["/c", "inkos", "mcp"],
    });
    expect(buildClaudeMcpServerEntry({ useBin: true, platform: "linux" })).toEqual({
      type: "stdio",
      command: "inkos",
      args: ["mcp"],
    });

    expect(defaultClaudeConfigPath("/home/me", "")).toBe(join("/home/me", ".claude.json"));
    expect(defaultClaudeConfigPath("/home/me", "/cfg")).toBe(join("/cfg", ".claude.json"));
    expect(defaultClaudeSkillDir("/home/me", "")).toBe(join("/home/me", ".claude", "skills", "inkos-writing"));
    expect(defaultClaudeSkillDir("/home/me", "/cfg")).toBe(join("/cfg", "skills", "inkos-writing"));
  });
});
