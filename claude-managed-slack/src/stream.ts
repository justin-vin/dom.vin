import { SlackStreamStartResult, StreamState, ToolCall } from './types';

const SLACK_API_URL = 'https://slack.com/api';

/**
 * Slack Streaming API Manager
 *
 * Uses raw fetch with form encoding to avoid streaming_mode_mismatch errors.
 * Slack's streaming endpoints require application/x-www-form-urlencoded.
 */
export class SlackStreamManager {
  private token: string;
  private activeStreams = new Map<string, StreamState>(); // key: `${channel}:${threadTs}`

  constructor(token: string) {
    this.token = token;
  }

  private async apiCall(method: string, params: Record<string, string | undefined>): Promise<any> {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) body.append(key, value);
    }

    console.log(`[SlackStream] ${method} → ${Object.keys(params).join(', ')}`);

    const response = await fetch(`${SLACK_API_URL}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });

    const result = (await response.json()) as any;
    if (!result.ok) {
      console.error(`[SlackStream] ${method} FAILED:`, result.error);
      throw new Error(`Slack API error (${method}): ${result.error}`);
    }
    console.log(`[SlackStream] ${method} OK`);
    return result;
  }

  /**
   * Start a new streaming message in a thread.
   */
  async start(
    channel: string,
    threadTs: string,
    text: string,
    recipientUserId?: string,
    recipientTeamId?: string
  ): Promise<string> {
    const params: Record<string, string | undefined> = {
      channel,
      thread_ts: threadTs,
      text,
    };
    if (recipientUserId) params.recipient_user_id = recipientUserId;
    if (recipientTeamId) params.recipient_team_id = recipientTeamId;

    const result = (await this.apiCall('chat.startStream', params)) as SlackStreamStartResult;

    const streamKey = `${channel}:${threadTs}`;
    this.activeStreams.set(streamKey, {
      ts: result.ts,
      channel,
      threadTs,
      fullResponse: '',
      toolCalls: [],
      isActive: true,
    });

    return result.ts;
  }

  /**
   * Append text to an active stream.
   */
  async appendText(channel: string, ts: string, text: string): Promise<void> {
    // Slack has a 3000 char limit per append; chunk if needed
    const maxLen = 3000;
    for (let i = 0; i < text.length; i += maxLen) {
      const chunk = text.slice(i, i + maxLen);
      await this.apiCall('chat.appendStream', {
        channel,
        ts,
        text: chunk,
      });
    }
  }

  /**
   * Append markdown-formatted text to an active stream.
   */
  async appendMarkdown(channel: string, ts: string, markdown: string): Promise<void> {
    const maxLen = 3000;
    for (let i = 0; i < markdown.length; i += maxLen) {
      const chunk = markdown.slice(i, i + maxLen);
      await this.apiCall('chat.appendStream', {
        channel,
        ts,
        markdown_text: chunk,
      });
    }
  }

  /**
   * Append task updates (tool call cards) to the stream.
   */
  async appendTasks(channel: string, ts: string, toolCalls: ToolCall[]): Promise<void> {
    const chunks = toolCalls.map((t, i) => ({
      type: 'task_update' as const,
      id: `task_${i}`,
      title: t.name,
      status: t.status,
    }));

    await this.apiCall('chat.appendStream', {
      channel,
      ts,
      chunks: JSON.stringify(chunks),
    });
  }

  /**
   * Stop the stream with final text.
   */
  async stop(channel: string, ts: string, finalText: string): Promise<void> {
    await this.apiCall('chat.stopStream', {
      channel,
      ts,
      text: finalText,
    });

    // Clean up active stream tracking
    for (const [key, state] of this.activeStreams) {
      if (state.ts === ts) {
        state.isActive = false;
        this.activeStreams.delete(key);
        break;
      }
    }
  }

  /**
   * Stop stream with an error message.
   */
  async stopWithError(channel: string, ts: string, errorMessage: string): Promise<void> {
    await this.stop(channel, ts, `❌ Error: ${errorMessage}`);
  }

  /**
   * Get active stream for a thread, if any.
   */
  getActiveStream(channel: string, threadTs: string): StreamState | undefined {
    return this.activeStreams.get(`${channel}:${threadTs}`);
  }

  /**
   * Check if a stream is active for a thread.
   */
  isActive(channel: string, threadTs: string): boolean {
    const stream = this.activeStreams.get(`${channel}:${threadTs}`);
    return stream?.isActive ?? false;
  }
}
