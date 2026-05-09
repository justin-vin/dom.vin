// Slack stream response shape
export interface SlackStreamStartResult {
  ok: boolean;
  ts: string;
  error?: string;
}

// Anthropic session mapping
export interface SessionMapping {
  sessionId: string;
  channel: string;
  threadTs: string;
  createdAt: Date;
}

// Tool call tracking for UI
export interface ToolCall {
  id: string;
  name: string;
  status: 'in_progress' | 'complete' | 'error';
}

// Stream state
export interface StreamState {
  ts: string;
  channel: string;
  threadTs: string;
  fullResponse: string;
  toolCalls: ToolCall[];
  isActive: boolean;
}
