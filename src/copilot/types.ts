export interface CopilotToken {
  token: string;
  expiresAt: number;
  baseUrl: string;
}

export interface DeviceFlowState {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface CopilotCompletionRequest {
  model: string;
  messages: CopilotMessage[];
  stream: boolean;
  stream_options?: {
    include_usage?: boolean;
  };
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  n?: number;
  stop?: string | string[];
  reasoning_effort?: string;
  tools?: CopilotTool[];
  tool_choice?: string | { type: string; function?: { name: string } };
}

export type CopilotContentPart =
  | { type: "text"; text: string }
  | {
      type: "image_url";
      image_url: {
        url: string;
        detail?: "low" | "high" | "auto";
      };
    };

export interface CopilotMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | CopilotContentPart[] | null;
  name?: string;
  tool_calls?: CopilotToolCall[];
  tool_call_id?: string;
}

export interface CopilotToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface CopilotTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface CopilotCompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: CopilotChoice[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
    /** Top-level reasoning token count emitted by some Copilot backends (e.g. Gemini). */
    reasoning_tokens?: number;
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
}

export interface CopilotResponseMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  name?: string;
  tool_calls?: CopilotToolCall[];
  tool_call_id?: string;
}

export interface CopilotChoice {
  index: number;
  message?: CopilotResponseMessage;
  delta?: Partial<CopilotResponseMessage>;
  finish_reason: string | null;
}

export interface CopilotStreamChunk {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: CopilotStreamChoice[];
}

export interface CopilotStreamChoice {
  index: number;
  delta: {
    role?: string;
    content?: string | null;
    refusal?: string | null;
    reasoning_text?: string | null;
    reasoning_content?: string | null;
    reasoning?: string | null;
    tool_calls?: Array<{
      index: number;
      id?: string;
      type?: string;
      function?: {
        name?: string;
        arguments?: string;
      };
    }>;
  };
  finish_reason: string | null;
}
