import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { getEffectiveChannelEffort } from './channel-settings';
import { getSessionId, setSessionId } from './session-store';

const WORK_DIR = process.env.CLAUDE_WORK_DIR || process.cwd();
const LOGS_DIR = path.join(__dirname, '..', 'logs');

interface ContentBlock {
  type?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface MessageUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

interface ToolUseResult {
  stdout?: string;
  stderr?: string;
  interrupted?: boolean;
}

interface StreamMessage {
  type: string;
  subtype?: string;
  session_id?: string;
  message?: { id?: string; content?: ContentBlock[]; usage?: MessageUsage };
  result?: string;
  usage?: MessageUsage;
  tool_use_result?: ToolUseResult;
  modelUsage?: Record<string, { contextWindow?: number }>;
}

// Session logger — writes human-readable log of all events to a file.
// One log file per Claude session (persists across message exchanges).
// Per-channel symlinks for easy tailing.

// Track open loggers by session key so multiple messages in the same session append
const activeLoggers = new Map<string, SessionLogger>();
// Track channel → session key mapping for cleanup
const channelToSessionKey = new Map<string, string>();

class SessionLogger {
  private fd: number | null = null;
  private logPath: string | null = null;
  private sessionKey: string;

  private constructor(sessionKey: string, channelId: string, sessionId: string | null) {
    this.sessionKey = sessionKey;

    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }

    const shortSession = sessionKey.slice(0, 8);
    const shortChannel = channelId.slice(-6);
    this.logPath = path.join(LOGS_DIR, `session_${shortSession}_${shortChannel}.log`);

    // Append mode — same file across message exchanges in a session
    this.fd = fs.openSync(this.logPath, 'a');

    // Per-channel symlink for easy tailing
    const channelLink = path.join(LOGS_DIR, `channel_${shortChannel}.log`);
    try { fs.unlinkSync(channelLink); } catch {}
    try { fs.symlinkSync(this.logPath, channelLink); } catch {}

    // Also update a generic "latest.log" symlink
    const latestLink = path.join(LOGS_DIR, 'latest.log');
    try { fs.unlinkSync(latestLink); } catch {}
    try { fs.symlinkSync(this.logPath, latestLink); } catch {}

    activeLoggers.set(this.sessionKey, this);
    channelToSessionKey.set(channelId, this.sessionKey);

    this.write(`\n=== Session started: ${new Date().toISOString()} ===`);
    if (sessionId) this.write(`Session ID: ${sessionId}`);
  }

  static getOrCreate(channelId: string, sessionId: string | null): SessionLogger {
    const sessionKey = sessionId || `nosession_${channelId}`;

    // Return existing logger instance (not a copy)
    const existing = activeLoggers.get(sessionKey);
    if (existing && existing.fd !== null) {
      return existing;
    }

    return new SessionLogger(sessionKey, channelId, sessionId);
  }

  // Re-key when we learn the real session ID (fixes nosession_ leak)
  rekey(channelId: string, newSessionId: string): void {
    const newKey = newSessionId;
    if (newKey === this.sessionKey) return;

    activeLoggers.delete(this.sessionKey);
    this.sessionKey = newKey;
    activeLoggers.set(newKey, this);
    channelToSessionKey.set(channelId, newKey);
    this.write(`Session ID: ${newSessionId}`);
  }

  write(line: string): void {
    if (this.fd === null) return;
    const ts = new Date().toISOString().split('T')[1].replace('Z', '');
    fs.writeSync(this.fd, `[${ts}] ${line}\n`);
  }

  logUserMessage(message: string): void {
    this.write(`USER: ${message.slice(0, 500)}`);
  }

  logAssistantText(text: string): void {
    this.write(`ASSISTANT: ${text}`);
  }

  logToolUse(name: string, input: Record<string, unknown>): void {
    if (name === 'Bash') {
      this.write(`TOOL: Bash > ${input.command}`);
    } else if (name === 'Read') {
      this.write(`TOOL: Read > ${input.file_path}`);
    } else if (name === 'Write') {
      this.write(`TOOL: Write > ${input.file_path}`);
    } else if (name === 'Edit') {
      this.write(`TOOL: Edit > ${input.file_path}`);
    } else if (name === 'Grep') {
      this.write(`TOOL: Grep > ${input.pattern} ${input.path || ''}`);
    } else if (name === 'Glob') {
      this.write(`TOOL: Glob > ${input.pattern}`);
    } else if (name === 'Task') {
      this.write(`TOOL: Task > ${input.description || input.prompt || ''}`);
    } else {
      this.write(`TOOL: ${name} > ${JSON.stringify(input).slice(0, 200)}`);
    }
  }

  logToolResult(result: ToolUseResult): void {
    if (result.stdout) {
      for (const line of result.stdout.split('\n')) {
        this.write(`  | ${line}`);
      }
    }
    if (result.stderr) {
      for (const line of result.stderr.split('\n')) {
        if (line.trim()) this.write(`  ! ${line}`);
      }
    }
  }

  // Called at end of each message exchange — don't close the fd,
  // just mark the turn boundary
  endTurn(): void {
    if (this.fd !== null) {
      this.write(`--- turn complete ---`);
    }
  }

  // Only close when session is truly done (e.g. !newsession)
  close(): void {
    if (this.fd !== null) {
      this.write(`=== Session ended: ${new Date().toISOString()} ===\n`);
      fs.closeSync(this.fd);
      this.fd = null;
      activeLoggers.delete(this.sessionKey);
    }
  }
}

// Close a logger when a session is cleared
export function closeSessionLog(channelId: string): void {
  const sessionKey = channelToSessionKey.get(channelId);
  if (sessionKey) {
    const logger = activeLoggers.get(sessionKey);
    if (logger) logger.close();
    channelToSessionKey.delete(channelId);
  }
}

export interface ToolUseEvent {
  name: string;
  input: Record<string, unknown>;
}

export interface TokenUsage {
  input: number;
  cacheCreation: number;
  cacheRead: number;
  total: number;
}

export interface ClaudeResponse {
  text: string;
  sessionId: string | null;
  inputTokens?: number;
  contextPercent?: number;
  tokenUsage?: TokenUsage;
  aborted?: boolean;
}

const DEFAULT_CONTEXT_WINDOW = 200_000;

function getContextWindow(msg: StreamMessage): number | undefined {
  if (!msg.modelUsage) return undefined;
  for (const usage of Object.values(msg.modelUsage)) {
    if (typeof usage?.contextWindow === 'number' && usage.contextWindow > 0) {
      return usage.contextWindow;
    }
  }
  return undefined;
}

// Track active child processes per channel so they can be aborted
const activeProcs = new Map<string, ReturnType<typeof spawn>>();

export function abortChannel(channelId: string): boolean {
  const proc = activeProcs.get(channelId);
  if (proc) {
    proc.kill('SIGTERM');
    activeProcs.delete(channelId);
    return true;
  }
  return false;
}

export function sendMessage(
  channelId: string,
  message: string,
  options?: {
    onChunk?: (textSoFar: string) => void;
    onToolUse?: (tool: ToolUseEvent) => void;
    onText?: (text: string) => void;
    forkFromSession?: string;
  },
): Promise<ClaudeResponse> {
  return new Promise((resolve, reject) => {
    const existingSession = getSessionId(channelId);
    const claudeBin = process.env.CLAUDE_BIN || 'claude';
    const claudeModel = process.env.CLAUDE_MODEL?.trim();
    const claudeEffort = getEffectiveChannelEffort(channelId);

    let logger: SessionLogger;

    const hasInlineSystemPrompt = Object.prototype.hasOwnProperty.call(
      process.env,
      'CLAUDE_SYSTEM_PROMPT',
    );

    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--dangerously-skip-permissions',
      '--verbose',
    ];

    if (claudeModel) {
      args.push('--model', claudeModel);
    }
    if (claudeEffort) {
      args.push('--effort', claudeEffort);
    }

    // Inline prompt takes precedence, including the intentional empty-string case.
    if (hasInlineSystemPrompt) {
      args.push('--system-prompt', process.env.CLAUDE_SYSTEM_PROMPT ?? '');
    } else if (process.env.CLAUDE_SYSTEM_PROMPT_FILE) {
      args.push('--system-prompt-file', process.env.CLAUDE_SYSTEM_PROMPT_FILE);
    }

    if (options?.forkFromSession) {
      // Fork: resume from parent session but create a new session ID
      args.push('--resume', options.forkFromSession, '--fork-session');
    } else if (existingSession) {
      args.push('--resume', existingSession);
    }

    const proc = spawn(claudeBin, args, {
      cwd: WORK_DIR,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    activeProcs.set(channelId, proc);

    let turnText = '';
    let fullText = '';
    let sessionId: string | null = existingSession || null;

    // Start session logger
    logger = SessionLogger.getOrCreate(channelId, sessionId);
    logger.logUserMessage(message);
    proc.stdin.write(message);
    proc.stdin.end();
    let inputTokens: number | undefined;
    let tokenUsage: TokenUsage | undefined;
    const seenUsageKeys = new Set<string>();
    let contextWindow = DEFAULT_CONTEXT_WINDOW;
    let buffer = '';

    function recordUsage(usage: MessageUsage, key?: string): void {
      const input = usage.input_tokens || 0;
      const cacheCreation = usage.cache_creation_input_tokens || 0;
      const cacheRead = usage.cache_read_input_tokens || 0;
      const total = input + cacheCreation + cacheRead;
      inputTokens = total;

      if (key && seenUsageKeys.has(key)) {
        return;
      }
      if (key) {
        seenUsageKeys.add(key);
      }

      if (!tokenUsage) {
        tokenUsage = { input: 0, cacheCreation: 0, cacheRead: 0, total: 0 };
      }
      tokenUsage.input += input;
      tokenUsage.cacheCreation += cacheCreation;
      tokenUsage.cacheRead += cacheRead;
      tokenUsage.total += total;
    }

    proc.stdout.on('data', (data: Buffer) => {
      buffer += data.toString();

      // stream-json outputs newline-delimited JSON
      const lines = buffer.split('\n');
      // Keep the last incomplete line in the buffer
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        try {
          const msg: StreamMessage = JSON.parse(trimmed);

          // Skip stream_event messages (partial tokens) — we only care about complete messages
          if (msg.type === 'stream_event') continue;

          if (msg.type === 'assistant' && msg.message?.content) {
            // Emit previous turn's text before starting a new turn
            if (fullText && options?.onText) {
              options.onText(fullText);
            }
            turnText = '';
            let hasToolUse = false;
            for (const block of msg.message.content) {
              if (block.type === 'text' && block.text) {
                turnText += block.text;
              } else if (block.type === 'tool_use' && block.name) {
                hasToolUse = true;
                logger.logToolUse(block.name, block.input || {});
                if (options?.onToolUse) {
                  options.onToolUse({
                    name: block.name,
                    input: block.input || {},
                  });
                }
              }
            }
            // If this turn has tool use, emit text now (it's intermediate)
            // and clear fullText so the final turn's text becomes the response
            if (hasToolUse && turnText && options?.onText) {
              logger.logAssistantText(turnText);
              options.onText(turnText);
              fullText = '';
            } else {
              fullText = turnText;
            }
            // `inputTokens` tracks the final model call's prompt size so context %
            // stays meaningful, while `tokenUsage` aggregates all assistant calls
            // in the turn for `!status`.
            if (msg.message.usage) {
              const usageKey = msg.message.id ? `assistant:${msg.message.id}` : undefined;
              recordUsage(msg.message.usage, usageKey);
            }
            if (options?.onChunk) options.onChunk(fullText);
          } else if (msg.type === 'user' && msg.tool_use_result) {
            // Tool result — log stdout/stderr
            logger.logToolResult(msg.tool_use_result);
          } else if (msg.type === 'result') {
            if (msg.session_id && msg.session_id !== sessionId) {
              sessionId = msg.session_id;
              logger.rekey(channelId, sessionId);
            }
            contextWindow = getContextWindow(msg) || contextWindow;
            if (!fullText && msg.result) {
              fullText = msg.result;
            }
          }
        } catch {
          // Not valid JSON, skip
        }
      }
    });

    let stderr = '';
    proc.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    // Close stdin so claude doesn't wait for input
    proc.stdin.end();

    proc.on('close', (code) => {
      activeProcs.delete(channelId);
      // Process any remaining buffer
      if (buffer.trim()) {
        try {
          const msg: StreamMessage = JSON.parse(buffer.trim());
          if (msg.type === 'assistant' && msg.message?.content) {
            turnText = '';
            for (const block of msg.message.content) {
              if (block.type === 'text' && block.text) {
                turnText += block.text;
              }
            }
            fullText = turnText;
            if (msg.message.usage) {
              const usageKey = msg.message.id ? `assistant:${msg.message.id}` : undefined;
              recordUsage(msg.message.usage, usageKey);
            }
          } else if (msg.type === 'result') {
            if (msg.session_id && msg.session_id !== sessionId) {
              sessionId = msg.session_id;
              logger.rekey(channelId, sessionId);
            }
            contextWindow = getContextWindow(msg) || contextWindow;
            if (!fullText && msg.result) {
              fullText = msg.result;
            }
          }
        } catch {
          // ignore
        }
      }

      // Log final response text
      if (fullText) logger.logAssistantText(fullText);
      logger.endTurn();

      // SIGTERM (from !stop) gives code=null — treat as clean abort
      if (code === null) {
        resolve({
          text: fullText || '',
          sessionId,
          inputTokens,
          contextPercent: inputTokens ? Math.round((inputTokens / contextWindow) * 100) : undefined,
          tokenUsage,
          aborted: true,
        });
        return;
      }

      if (code !== 0 && !fullText) {
        reject(new Error(`Claude Code exited with code ${code}: ${stderr}`));
        return;
      }

      // Store session ID for future resumption
      if (sessionId) {
        setSessionId(channelId, sessionId);
      }

      resolve({
        text: fullText || '(no response)',
        sessionId,
        inputTokens,
        contextPercent: inputTokens ? Math.round((inputTokens / contextWindow) * 100) : undefined,
        tokenUsage,
      });
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn ${claudeBin}: ${err.message}`));
    });
  });
}
