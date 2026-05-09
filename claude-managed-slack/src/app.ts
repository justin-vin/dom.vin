/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * CLAUDE SLACK AGENT — DESIGN NOTES (MUST READ BEFORE MODIFYING)
 * ═══════════════════════════════════════════════════════════════════════════════
 *
 * 1. NO LEGACY FALLBACKS — EVER
 *    Every code path uses Slack Assistant APIs exclusively. No sayStream(),
 *    no manual chat.postMessage/chat.update loops, no polyfills. If an API
 *    doesn't exist yet, we wait or find the beta equivalent.
 *
 * 2. ALL ASSISTANT FEATURES — EVERY PATH
 *    setTitle, setStatus (with loading_messages), setSuggestedPrompts,
 *    saveThreadContext, getThreadContext, chatStream — all used everywhere.
 *    DMs, channel messages, thread replies: identical UX.
 *
 * 3. BLEEDING EDGE / BETA APIs
 *    We use beta/experimental APIs without polyfills:
 *    - assistant.threads.* namespace
 *    - chat.stream for real-time streaming
 *    - Future: assistant.threads.info, assistant.threads.history
 *    If Slack changes these, we update. No defensive shims.
 *
 * 4. NO @MENTION FILTERING
 *    This is a private interface channel (user + bot only). The bot responds
 *    to EVERY message, not just @mentions. No mention stripping.
 *
 * 5. THREAD-ALL CHANNEL MESSAGES
 *    Every response is posted in a thread anchored to the triggering message.
 *    This keeps conversation history coherent and lets Slack's assistant
 *    thread context work properly.
 *
 * 6. SINGLE STREAM RELAY
 *    One relayStream() function. One way to stream. No divergent paths.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import 'dotenv/config';
import { App, Assistant } from '@slack/bolt';
// Note: slackifyMarkdown removed — Slack's streaming API accepts markdown natively
import { AnthropicSessionManager } from './sessions';
import { ToolCall } from './types';
import http from 'http';

// ─── Config ───
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN!;
const SLACK_APP_TOKEN = process.env.SLACK_APP_TOKEN!;
const SLACK_SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET!;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY!;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN!;
const ADMIN_PORT = parseInt(process.env.ADMIN_PORT || '3001', 10);

if (!SLACK_BOT_TOKEN || !SLACK_APP_TOKEN || !ANTHROPIC_API_KEY) {
  console.error('Missing required environment variables. Check .env file.');
  process.exit(1);
}

// ─── Clients ───
const app = new App({
  token: SLACK_BOT_TOKEN,
  appToken: SLACK_APP_TOKEN,
  socketMode: true,
  signingSecret: SLACK_SIGNING_SECRET,
});

const anthropicMgr = new AnthropicSessionManager(ANTHROPIC_API_KEY);

// Bot user ID cache
let botUserId: string | null = null;

async function getBotUserId(): Promise<string> {
  if (!botUserId) {
    const auth = await app.client.auth.test();
    botUserId = auth.user_id!;
  }
  return botUserId;
}

// ─── Admin HTTP Server (health + restart) ───
function startAdminServer() {
  const server = http.createServer((req, res) => {
    const writeJson = (status: number, body: object) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && req.url === '/health') {
      writeJson(200, { status: 'ok', service: 'claude-managed-slack', uptime: process.uptime() });
      return;
    }

    if (req.method === 'POST' && req.url === '/restart') {
      const auth = req.headers.authorization || '';
      const expected = ADMIN_TOKEN ? `Bearer ${ADMIN_TOKEN}` : '';
      if (!ADMIN_TOKEN || auth !== expected) {
        writeJson(401, { error: 'Unauthorized' });
        return;
      }

      writeJson(200, { status: 'restarting' });
      console.log('[Admin] Restart triggered via /restart');
      // Give the response time to flush, then exit so PM2 restarts us
      setTimeout(() => {
        process.exit(0);
      }, 500);
      return;
    }

    writeJson(404, { error: 'Not found' });
  });

  server.listen(ADMIN_PORT, () => {
    console.log(`🔧 Admin server listening on port ${ADMIN_PORT}`);
    console.log(`   GET  /health  → health check`);
    console.log(`   POST /restart → restart agent (requires Bearer token)`);
  });

  return server;
}

// ─── Unified Stream Relay (single path — assistant chatStream only) ───
// ChatStreamer.append() accumulates markdown_text in a buffer (default 256 chars).
// We pass ONLY the delta text, not the full accumulated text.
// Tool calls use task_update chunks (bypass buffer, render as timeline cards).
interface Streamer {
  append: (args: { markdown_text?: string; chunks?: any[] }) => Promise<any>;
  stop: (args?: { markdown_text?: string; chunks?: any[]; blocks?: any[] }) => Promise<any>;
}

async function relayStream(
  streamer: Streamer,
  sessionId: string,
  onError: (msg: string) => Promise<void>
): Promise<void> {
  let fullMarkdown = '';
  const toolCalls: Map<string, { name: string; status: string }> = new Map();

  try {
    const stream = await anthropicMgr.streamSession(sessionId);

    // Start with a plan title for the thinking trace
    await streamer.append({
      chunks: [{
        type: 'plan_update',
        title: 'Working on your request',
      }],
    });

    for await (const event of stream) {
      switch (event.type) {
        case 'agent.message': {
          const text = (event.content as any[])
            ?.filter((c: any) => c.type === 'text')
            .map((c: any) => c.text)
            .join('') || '';

          if (text) {
            fullMarkdown += text;
            // Stream raw markdown directly — Slack's streaming API accepts markdown natively
            const delta = text; // Anthropic gives us deltas, stream directly

            if (delta) {
              await streamer.append({ markdown_text: delta });
            }
          }
          break;
        }

        case 'agent.tool_use': {
          const toolName = (event as any).name || 'tool';
          const toolId = `tool_${toolCalls.size}`;
          toolCalls.set(toolId, { name: toolName, status: 'in_progress' });

          // task_update chunk renders as a timeline card in Slack
          await streamer.append({
            chunks: [{
              type: 'task_update',
              id: toolId,
              title: toolName,
              status: 'in_progress',
              details: `Running ${toolName}...`,
            }],
          });
          break;
        }

        case 'agent.tool_result': {
          // Find the most recent in-progress tool
          let lastToolId: string | null = null;
          for (const [id, tool] of [...toolCalls].reverse()) {
            if (tool.status === 'in_progress') {
              lastToolId = id;
              break;
            }
          }

          if (lastToolId) {
            const tool = toolCalls.get(lastToolId)!;
            tool.status = 'complete';

            await streamer.append({
              chunks: [{
                type: 'task_update',
                id: lastToolId,
                title: tool.name,
                status: 'complete',
                output: 'Done',
              }],
            });
          }
          break;
        }

        case 'session.status_idle': {
          // Flush any remaining buffer and finalize the stream with feedback buttons
          await streamer.stop({
            blocks: [{
              type: 'actions',
              elements: [
                {
                  type: 'button',
                  text: { type: 'plain_text', text: '👍 Helpful' },
                  action_id: 'feedback_positive',
                  style: 'primary',
                },
                {
                  type: 'button',
                  text: { type: 'plain_text', text: '👎 Not helpful' },
                  action_id: 'feedback_negative',
                  style: 'danger',
                },
              ],
            }],
          });
          return;
        }

        case 'session.error': {
          const errMsg = (event as any).message || 'Unknown session error';
          console.error(`[${sessionId}] Session error:`, errMsg);
          await streamer.stop({
            chunks: [{
              type: 'markdown_text',
              text: `❌ Error: ${errMsg}`,
            }],
          });
          return;
        }
      }
    }
  } catch (error: any) {
    console.error('[Stream] Error:', error);
    await streamer.stop({
      chunks: [{
        type: 'markdown_text',
        text: `❌ Error: ${error.message}`,
      }],
    });
    await onError(error.message);
  }
}

// ─── Process any incoming message (DM or channel) with assistant APIs ───
async function processMessage(
  client: any,
  msg: any,
  isDM: boolean
): Promise<void> {
  const channel = msg.channel;
  const threadTs = msg.thread_ts || msg.ts;
  const text = msg.text;
  const userId = msg.user;
  const files = msg.files || [];

  const contextLabel = isDM ? '[DM]' : '[Channel]';
  console.log(`${contextLabel} <@${userId}>: ${text.slice(0, 100)}`);

  // ── Assistant status ──
  await client.assistant.threads.setStatus({
    channel_id: channel,
    thread_ts: threadTs,
    status: 'Claude is thinking...',
    loading_messages: [
      'Teaching the hamsters to type faster…',
      'Polishing up the response just for you…',
      'Convincing Claude to stop overthinking…',
    ],
  });

  const store = anthropicMgr.getStore();
  const existing = store.get(threadTs);

  // ── Streaming via chatStream (assistant API only) ──
  const streamer = client.chatStream({
    channel,
    thread_ts: threadTs,
    recipient_user_id: userId,
    recipient_team_id: msg.team || '',
    buffer_size: 50,
  });

  if (existing) {
    await anthropicMgr.continueSession(existing.sessionId, text);
    await relayStream(streamer, existing.sessionId, async (err) => {
      console.error(`${contextLabel} Stream error:`, err);
    });
  } else {
    const sessionId = await anthropicMgr.createSession(channel, threadTs, text, files);
    await relayStream(streamer, sessionId, async (err) => {
      console.error(`${contextLabel} Stream error:`, err);
    });
  }

  // Clear status
  await client.assistant.threads.setStatus({
    channel_id: channel,
    thread_ts: threadTs,
    status: '',
  });
}

// ─── Assistant Thread Start Handler ───
async function handleThreadStarted({
  event,
  say,
  saveThreadContext,
  setSuggestedPrompts,
}: {
  event: any;
  say: any;
  saveThreadContext: any;
  setSuggestedPrompts: any;
}) {
  const { context } = event.assistant_thread;
  console.log('[Assistant] Thread started, context:', context);

  try {
    await say("Hi! I'm Claude. How can I help you today?");
    await saveThreadContext();

    if (context?.channel_id) {
      await setSuggestedPrompts({
        title: 'Actions for this channel',
        prompts: [
          {
            title: 'Summarize channel activity',
            message: 'Summarize the recent activity in this channel.',
          },
          {
            title: 'Find action items',
            message: 'Find any action items or todos mentioned recently.',
          },
        ],
      });
    } else {
      await setSuggestedPrompts({
        title: 'How can I help?',
        prompts: [
          {
            title: 'Write some code',
            message: 'Help me write a TypeScript function that processes JSON data.',
          },
          {
            title: 'Review and improve',
            message: 'Review this code and suggest improvements.',
          },
          {
            title: 'Explain a concept',
            message: 'Explain how async/await works in JavaScript.',
          },
        ],
      });
    }
  } catch (err: any) {
    console.error('[Assistant] Thread start error:', err);
  }
}

async function handleThreadContextChanged({
  event,
  saveThreadContext,
}: {
  event: any;
  saveThreadContext: any;
}) {
  console.log('[Assistant] Context changed:', event.assistant_thread.context);
  try {
    await saveThreadContext();
  } catch (err: any) {
    console.error('[Assistant] Context save error:', err);
  }
}

// ─── Assistant Message Handler (formal assistant threads) ───
async function handleAssistantMessage({
  message,
  client,
  say,
  getThreadContext,
  setStatus,
  setTitle,
}: {
  message: any;
  client: any;
  say: any;
  getThreadContext: any;
  setStatus: any;
  setTitle: any;
}) {
  const channel = message.channel;
  const threadTs = message.thread_ts || message.ts;
  const text = message.text || '';
  const userId = message.user;

  console.log(`[Assistant] Formal assistant thread from <@${userId}>: ${text.slice(0, 100)}`);

  try {
    await setTitle(text.slice(0, 100).replace(/\n/g, ' '));
    await setStatus({
      status: 'Claude is thinking...',
      loading_messages: [
        'Teaching the hamsters to type faster…',
        'Polishing up the response just for you…',
        'Convincing Claude to stop overthinking…',
      ],
    });

    const threadContext = await getThreadContext();
    let prompt = text;
    if (threadContext?.channel_id) {
      prompt += `\n\n[Context: This conversation is about the <#${threadContext.channel_id}> channel]`;
    }

    const store = anthropicMgr.getStore();
    const existing = store.get(threadTs);
    const files = message.files || [];

    const streamer = client.chatStream({
      channel,
      thread_ts: threadTs,
      recipient_user_id: userId,
      recipient_team_id: threadContext?.team_id || '',
      buffer_size: 50,
    });

    if (existing) {
      await anthropicMgr.continueSession(existing.sessionId, prompt);
      await relayStream(streamer, existing.sessionId, async (err) => {
        await say({ text: `❌ Error: ${err}` });
      });
    } else {
      const sessionId = await anthropicMgr.createSession(channel, threadTs, prompt, files);
      await relayStream(streamer, sessionId, async (err) => {
        await say({ text: `❌ Error: ${err}` });
      });
    }
  } catch (err: any) {
    console.error('[Assistant] Message error:', err);
    await setStatus('');
    await say({ text: `❌ Sorry, something went wrong: ${err.message}` });
  }
}

// ─── Assistant Setup ───
const assistant = new Assistant({
  threadStarted: handleThreadStarted,
  threadContextChanged: handleThreadContextChanged,
  userMessage: handleAssistantMessage,
});

app.assistant(assistant);

// ─── Unified Message Handler (ALL messages — DMs + channels) ───
// This is the ONLY message handler — no other handler should process messages.
app.message(async ({ message, client }) => {
  const msg = message as any;

  // Skip bot's own messages and message edits
  if (msg.subtype === 'bot_message') return;
  if (msg.bot_id) return;
  if (!msg.text) return;
  if (msg.subtype === 'message_changed') return;

  const myBotId = await getBotUserId();
  if (msg.user === myBotId) return;

  const isDM = msg.channel_type === 'im';
  const isChannel = msg.channel_type === 'channel' || msg.channel_type === 'group';

  // Only handle DMs and channels — ignore other message types
  if (!isDM && !isChannel) return;

  await processMessage(client, msg, isDM);
});

// ─── Error Handler ───
app.error(async (error) => {
  console.error('❌ Bolt error:', error);
});

// ─── Startup ───
console.log('🤖 Claude Slack Agent (v2.2)');
console.log(`Workspace: ${SLACK_BOT_TOKEN ? 'Configured' : 'Missing token'}`);
console.log(`Anthropic API: ${ANTHROPIC_API_KEY ? 'Configured' : 'Missing API key'}`);

(async () => {
  await app.start();
  startAdminServer();
  console.log('⚡️ Claude Slack Agent is running in Socket Mode!');
})();
