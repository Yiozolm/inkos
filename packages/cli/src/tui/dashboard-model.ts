import type {
  ExecutionStatus,
  InteractionMessage,
  InteractionSession,
} from "@actalk/inkos-core";
import type { TuiCopy } from "./i18n.js";
import { renderMarkdown } from "./markdown.js";
import { isAppleTerminal } from "./theme.js";
import { wrapTerminalLines } from "./viewport-lines.js";

export interface DashboardMessageRow {
  readonly key: string;
  readonly label: string;
  readonly role: InteractionMessage["role"];
  readonly content: string;
}

export interface DashboardConversationLine {
  readonly key: string;
  readonly role: InteractionMessage["role"] | "spacer";
  readonly prefix: string;
  readonly text: string;
}

export interface DashboardViewModel {
  readonly projectName: string;
  readonly activeBookTitle?: string;
  readonly modelLabel: string;
  readonly executionStatus: ExecutionStatus;
  readonly executionLabel: string;
  readonly headerLine: string;
  readonly statusPrimaryLine: string;
  readonly statusSecondaryLine: string;
  readonly messageRows: ReadonlyArray<DashboardMessageRow>;
  readonly visibleLines: ReadonlyArray<DashboardConversationLine>;
  readonly terminalRows: number;
  readonly terminalColumns: number;
  readonly conversationHeight: number;
  readonly totalConversationLines: number;
  readonly scrollOffset: number;
  readonly maxScrollOffset: number;
  readonly composerPlaceholder: string;
  readonly composerHelper: string;
  readonly composerStatus: string;
  readonly errorText?: string;
}

export interface BuildDashboardViewModelParams {
  readonly projectName: string;
  readonly activeBookTitle?: string;
  readonly modelLabel: string;
  readonly depthLabel?: string;
  readonly copy: TuiCopy;
  readonly session: InteractionSession;
  readonly isSubmitting: boolean;
  readonly lastError?: string;
  readonly sinceTimestamp?: number;
  readonly terminalRows?: number;
  readonly terminalColumns?: number;
  readonly scrollOffset?: number;
  readonly composerExtraLines?: number;
  readonly slashSuggestionCount?: number;
  readonly plainAssistantText?: boolean;
}

const FIXED_CHROME_ROWS = 11;

export function buildDashboardViewModel(params: BuildDashboardViewModelParams): DashboardViewModel {
  const status = params.session.currentExecution?.status ?? "idle";
  const executionLabel = params.session.currentExecution?.stageLabel
    ?? (status === "idle" ? params.copy.labels.ready : status);
  const bookLabel = params.activeBookTitle ?? params.session.activeBookId ?? params.copy.labels.none;
  const sinceTimestamp = params.sinceTimestamp ?? 0;
  const terminalRows = Math.max(8, params.terminalRows ?? process.stdout.rows ?? 24);
  const terminalColumns = Math.max(24, params.terminalColumns ?? process.stdout.columns ?? 80);
  const composerExtraLines = Math.max(0, Math.min(3, params.composerExtraLines ?? 0));
  const slashCount = Math.max(0, Math.min(6, params.slashSuggestionCount ?? 0));
  const slashMenuRows = slashCount > 0 ? slashCount + 2 : 0;
  const conversationHeight = Math.max(1, terminalRows - FIXED_CHROME_ROWS - composerExtraLines - slashMenuRows);
  // Inner width = terminalColumns - paddingX(4) - gutter prefix(2)
  const contentWidth = Math.max(10, terminalColumns - 6);
  const plainAssistant = params.plainAssistantText ?? isAppleTerminal;

  const filteredMessages = params.session.messages
    .filter((message) => message.timestamp >= sinceTimestamp);

  const messageRows: DashboardMessageRow[] = filteredMessages.map((message, index) => ({
    key: `${message.timestamp}-${index}`,
    label: roleLabel(message.role, params.copy),
    role: message.role,
    content: message.content,
  }));

  const allLines: DashboardConversationLine[] = [];
  for (let msgIndex = 0; msgIndex < filteredMessages.length; msgIndex += 1) {
    const message = filteredMessages[msgIndex]!;
    const rendered = message.role === "assistant" && !plainAssistant
      ? renderMarkdown(message.content, contentWidth)
      : message.content;
    const wrapped = wrapTerminalLines(rendered, contentWidth);
    const firstPrefix = rolePrefix(message.role);
    for (let lineIndex = 0; lineIndex < wrapped.length; lineIndex += 1) {
      allLines.push({
        key: `${message.timestamp}-${msgIndex}-${lineIndex}`,
        role: message.role,
        prefix: lineIndex === 0 ? firstPrefix : "  ",
        text: wrapped[lineIndex]!,
      });
    }
    if (msgIndex < filteredMessages.length - 1) {
      allLines.push({
        key: `${message.timestamp}-${msgIndex}-spacer`,
        role: "spacer",
        prefix: "",
        text: "",
      });
    }
  }

  const maxScrollOffset = Math.max(0, allLines.length - conversationHeight);
  const scrollOffset = Math.max(0, Math.min(params.scrollOffset ?? 0, maxScrollOffset));
  const endLine = allLines.length - scrollOffset;
  const startLine = Math.max(0, endLine - conversationHeight);
  const visibleLines = allLines.slice(startLine, endLine);

  const isEn = params.copy.locale === "en";
  const scrollHint = scrollOffset > 0
    ? (isEn ? ` · ↑ ${scrollOffset}L (PgDn)` : ` · ↑ 上翻 ${scrollOffset} 行（PgDn 回底部）`)
    : maxScrollOffset > 0
      ? (isEn ? " · PgUp/PgDn scroll" : " · PgUp/PgDn 翻页")
      : "";

  return {
    projectName: params.projectName,
    activeBookTitle: params.activeBookTitle ?? params.session.activeBookId,
    modelLabel: params.modelLabel,
    executionStatus: status,
    executionLabel,
    headerLine: [
      `${params.copy.labels.project} ${params.projectName}`,
      `${params.copy.labels.book} ${bookLabel}`,
      `${params.copy.labels.depth} ${params.depthLabel ?? params.copy.depthLabels.normal}`,
      `${params.copy.labels.session} ${params.session.sessionId.slice(-4)}`,
      params.copy.labels.messageCount(params.session.messages.length),
    ].filter(Boolean).join(" · "),
    statusPrimaryLine: `${params.copy.labels.stage} ${executionLabel} · ${params.copy.labels.model} ${params.modelLabel}${scrollHint}`,
    statusSecondaryLine: params.lastError
      ? `${params.copy.labels.error} · ${compactInline(params.lastError)}`
      : `${params.copy.labels.ready} · ${bookLabel}`,
    messageRows,
    visibleLines,
    terminalRows,
    terminalColumns,
    conversationHeight,
    totalConversationLines: allLines.length,
    scrollOffset,
    maxScrollOffset,
    composerPlaceholder: params.copy.composer.placeholder,
    composerHelper: params.copy.composer.helper,
    composerStatus: params.isSubmitting
      ? params.copy.composer.submitting
      : params.lastError
        ? params.copy.composer.failed
        : params.copy.composer.ready,
    errorText: params.lastError,
  };
}

function rolePrefix(role: InteractionMessage["role"]): string {
  switch (role) {
    case "user":
      return "│ ";
    case "system":
      return "· ";
    default:
      return "◆ ";
  }
}

function roleLabel(role: InteractionMessage["role"], copy: TuiCopy): string {
  switch (role) {
    case "user":
      return copy.roles.user;
    case "assistant":
      return copy.roles.assistant;
    case "system":
      return copy.roles.system;
    default:
      return role;
  }
}

function compactInline(value: string): string {
  const singleLine = value.replace(/\s+/g, " ").trim();
  return singleLine.length > 72 ? singleLine.slice(0, 69) + "..." : singleLine;
}
