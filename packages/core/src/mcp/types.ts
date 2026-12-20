import type { PipelineRunner } from "../pipeline/runner.js";

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: JsonRpcId;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: JsonRpcError;
}

export interface McpToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: McpToolAnnotations;
}

export interface McpTextContent {
  readonly type: "text";
  readonly text: string;
}

export interface McpToolCallResult {
  readonly content: ReadonlyArray<McpTextContent>;
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
}

export interface McpResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpResourceContents {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text: string;
}

export interface McpPromptArgument {
  readonly name: string;
  readonly description?: string;
  readonly required?: boolean;
}

export interface McpPrompt {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: ReadonlyArray<McpPromptArgument>;
}

export interface McpPromptMessage {
  readonly role: "user" | "assistant";
  readonly content: McpTextContent;
}

export interface McpPromptResult {
  readonly description?: string;
  readonly messages: ReadonlyArray<McpPromptMessage>;
}

export interface McpPipelineContext {
  readonly pipeline: PipelineRunner;
  readonly language?: "zh" | "en";
}

export type McpPipelineResolver = (projectRoot: string) => Promise<McpPipelineContext>;

export interface InkosMcpServerOptions {
  readonly defaultProjectRoot: string;
  readonly serverVersion?: string;
  /** Optional lazy resolver for InkOS LLM-backed pipeline tools. Omit to expose only deterministic zero-LLM tools. */
  readonly resolvePipeline?: McpPipelineResolver;
  /** When false, hides the optional LLM-backed pipeline tools even if resolvePipeline is omitted. Default: true when resolvePipeline is provided. */
  readonly includePipelineTools?: boolean;
}
