import { join, resolve } from "node:path";
import { Command } from "commander";
import {
  PipelineRunner,
  createInkosMcpServer,
  recoverAtomicFileSets,
  type McpPipelineResolver,
} from "@actalk/inkos-core";
import { createRequire } from "node:module";
import { buildPipelineConfig, loadConfig, log, logError } from "../utils.js";
import {
  DEFAULT_ANTIGRAVITY_MCP_SERVER_NAME,
  buildAntigravityMcpServerEntry,
  installAntigravityIntegration,
  type AntigravityToolLoading,
} from "../mcp/antigravity.js";
import { DEFAULT_CLAUDE_MCP_SERVER_NAME, installClaudeIntegration } from "../mcp/claude.js";

function parseToolLoadingOption(value: string | undefined): AntigravityToolLoading {
  if (!value || value === "eager") return "eager";
  if (value === "lazy") return "lazy";
  throw new Error(`Invalid --tool-loading value "${value}". Expected "eager" or "lazy".`);
}

const require = createRequire(import.meta.url);
const { version } = require("../../package.json") as { version: string };

function redirectStdoutConsoleToStderr(): () => void {
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalDebug = console.debug;
  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);
  console.debug = (...args: unknown[]) => console.error(...args);
  return () => {
    console.log = originalLog;
    console.info = originalInfo;
    console.debug = originalDebug;
  };
}

function createCliPipelineResolver(): McpPipelineResolver {
  return async (projectRoot: string) => {
    const config = await loadConfig({ projectRoot, requireApiKey: true });
    const pipeline = new PipelineRunner(buildPipelineConfig(config, projectRoot, { quiet: true }));
    return {
      pipeline,
      language: config.language === "en" ? "en" : "zh",
    };
  };
}

export const mcpCommand = new Command("mcp")
  .description("Run InkOS as an MCP (Model Context Protocol) stdio server for Antigravity, Claude Code and other MCP clients")
  .option("--project <dir>", "Default InkOS project root directory (defaults to INKOS_PROJECT_ROOT or current directory)")
  .option("--no-pipeline", "Disable optional InkOS LLM pipeline tools (expose only zero-LLM deterministic tools)")
  .action(async (opts: { project?: string; pipeline?: boolean }) => {
    const restoreConsole = redirectStdoutConsoleToStderr();
    try {
      const defaultProjectRoot = resolve(opts.project?.trim() || process.env.INKOS_PROJECT_ROOT?.trim() || process.cwd());
      // Scope startup journal recovery strictly to works/ so launching `inkos mcp`
      // from a home directory or non-InkOS cwd never recursively scans unrelated folders.
      await recoverAtomicFileSets(join(defaultProjectRoot, "works"), true).catch(() => undefined);

      const includePipelineTools = opts.pipeline !== false;
      const server = createInkosMcpServer({
        defaultProjectRoot,
        serverVersion: version,
        includePipelineTools,
        ...(includePipelineTools ? { resolvePipeline: createCliPipelineResolver() } : {}),
      });

      await server.serveStdio();
    } catch (error) {
      logError(`MCP server failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    } finally {
      restoreConsole();
    }
  });

mcpCommand
  .command("print-config")
  .description("Print the Antigravity mcp_config.json snippet for connecting InkOS")
  .option("--project <dir>", "Optional default InkOS novel project directory")
  .option("--name <serverName>", "MCP server name in mcpServers", DEFAULT_ANTIGRAVITY_MCP_SERVER_NAME)
  .option("--no-pipeline", "Expose only zero-LLM deterministic tools")
  .option("--tool-loading <mode>", 'Antigravity tool loading mode: "eager" (default, typed native core tools) or "lazy"', "eager")
  .option("--use-bin", 'Use "inkos" from PATH instead of pinning the current node binary and dist entrypoint')
  .action((opts: { project?: string; name?: string; pipeline?: boolean; toolLoading?: string; useBin?: boolean }) => {
    try {
      const serverName = opts.name?.trim() || DEFAULT_ANTIGRAVITY_MCP_SERVER_NAME;
      const toolLoading = parseToolLoadingOption(opts.toolLoading);
      const entry = buildAntigravityMcpServerEntry({
        projectRoot: opts.project,
        noPipeline: opts.pipeline === false,
        toolLoading,
        useBin: opts.useBin,
      });
      log(JSON.stringify({ mcpServers: { [serverName]: entry } }, null, 2));
    } catch (error) {
      logError(`Failed to generate Antigravity config: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  });

mcpCommand
  .command("install-antigravity")
  .description("Register the InkOS MCP server in Antigravity (~/.gemini/config/mcp_config.json) and install the companion skill")
  .option("--project <dir>", "Optional default InkOS novel project directory")
  .option("--name <serverName>", "MCP server name in mcpServers", DEFAULT_ANTIGRAVITY_MCP_SERVER_NAME)
  .option("--config <path>", "Custom mcp_config.json path (defaults to ~/.gemini/config/mcp_config.json)")
  .option("--skill-dir <dir>", "Custom skill directory (defaults to ~/.gemini/config/skills/inkos-writing)")
  .option("--no-pipeline", "Expose only zero-LLM deterministic tools")
  .option("--tool-loading <mode>", 'Antigravity tool loading mode: "eager" (default, typed native core tools) or "lazy"', "eager")
  .option("--no-skill", "Skip installing the companion inkos-writing Antigravity skill")
  .option("--use-bin", 'Use "inkos" from PATH instead of pinning the current node binary and dist entrypoint')
  .action(async (opts: {
    project?: string;
    name?: string;
    config?: string;
    skillDir?: string;
    pipeline?: boolean;
    toolLoading?: string;
    skill?: boolean;
    useBin?: boolean;
  }) => {
    try {
      const toolLoading = parseToolLoadingOption(opts.toolLoading);
      const installed = await installAntigravityIntegration({
        projectRoot: opts.project,
        serverName: opts.name,
        configPath: opts.config,
        skillDir: opts.skillDir,
        noPipeline: opts.pipeline === false,
        toolLoading,
        installSkill: opts.skill !== false,
        useBin: opts.useBin,
      });
      const eagerCount = installed.entry.tools ? Object.keys(installed.entry.tools).length : 0;
      log(`Registered MCP server "${installed.serverName}" in ${installed.configPath} (tool loading: ${toolLoading}${eagerCount > 0 ? `, ${eagerCount} core tools eager` : ""})`);
      if (installed.skillPath) {
        log(`Installed companion Antigravity skill at ${installed.skillPath}`);
      }
      log("Restart Antigravity (or start a new session) to load the InkOS MCP tools.");
    } catch (error) {
      logError(`Failed to install Antigravity integration: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  });

mcpCommand
  .command("install-claude-code")
  .description("Register the InkOS MCP server in Claude Code (~/.claude.json, user scope) and install the companion skill")
  .option("--project <dir>", "Optional default InkOS novel project directory")
  .option("--name <serverName>", "MCP server name in mcpServers", DEFAULT_CLAUDE_MCP_SERVER_NAME)
  .option("--config <path>", "Custom config path (defaults to ~/.claude.json; use <repo>/.mcp.json for project scope)")
  .option("--skill-dir <dir>", "Custom skill directory (defaults to ~/.claude/skills/inkos-writing)")
  .option("--no-pipeline", "Expose only zero-LLM deterministic tools")
  .option("--no-skill", "Skip installing the companion inkos-writing skill")
  .option("--use-bin", 'Use "inkos" from PATH instead of pinning the current node binary and dist entrypoint')
  .action(async (opts: {
    project?: string;
    name?: string;
    config?: string;
    skillDir?: string;
    pipeline?: boolean;
    skill?: boolean;
    useBin?: boolean;
  }) => {
    try {
      const installed = await installClaudeIntegration({
        projectRoot: opts.project,
        serverName: opts.name,
        configPath: opts.config,
        skillDir: opts.skillDir,
        noPipeline: opts.pipeline === false,
        installSkill: opts.skill !== false,
        useBin: opts.useBin,
      });
      log(`Registered MCP server "${installed.serverName}" in ${installed.configPath}`);
      if (installed.skillPath) {
        log(`Installed companion Claude Code skill at ${installed.skillPath}`);
      }
      log("Start a new Claude Code session to load the InkOS MCP tools.");
    } catch (error) {
      logError(`Failed to install Claude Code integration: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  });
