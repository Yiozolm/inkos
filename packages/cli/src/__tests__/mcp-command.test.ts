import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
