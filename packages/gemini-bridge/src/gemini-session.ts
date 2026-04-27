import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { getSessionId, setSessionId } from './session-store';

const WORK_DIR = process.env.GEMINI_WORK_DIR || process.cwd();
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3-pro-preview';
const LOGS_DIR = path.join(__dirname, '..', 'logs');

// Gemini stream-json event types
interface GeminiInitEvent {
  type: 'init';
  timestamp: string;
  session_id: string;
  model: string;
}

interface GeminiMessageEvent {
  type: 'message';
  timestamp: string;
  role: 'user' | 'assistant';
  content: string;
  delta?: boolean;
}

interface GeminiToolUseEvent {
  type: 'tool_use';
  timestamp: string;
  tool_name: string;
  tool_id: string;
  parameters: Record<string, unknown>;
}

interface GeminiToolResultEvent {
  type: 'tool_result';
  timestamp: string;
  tool_id: string;
  status: string;
  output: string;
}

interface GeminiThoughtEvent {
  type: 'thought';
  timestamp: string;
  content: string;
}

interface GeminiResultEvent {
  type: 'result';
  timestamp: string;
  status: string;
  stats: {
    total_tokens: number;
    input_tokens: number;
    output_tokens: number;
    cached: number;
    input: number;
    duration_ms: number;
    tool_calls: number;
  };
}

type GeminiStreamEvent =
  | GeminiInitEvent
  | GeminiMessageEvent
  | GeminiToolUseEvent
  | GeminiToolResultEvent
  | GeminiThoughtEvent
  | GeminiResultEvent;

// Session logger
const activeLoggers = new Map<string, SessionLogger>();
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

    this.fd = fs.openSync(this.logPath, 'a');

    const channelLink = path.join(LOGS_DIR, `channel_${shortChannel}.log`);
    try { fs.unlinkSync(channelLink); } catch {}
    try { fs.symlinkSync(this.logPath, channelLink); } catch {}

    const latestLink = path.join(LOGS_DIR, 'latest.log');
    try { fs.unlinkSync(latestLink); } catch {}
    try { fs.symlinkSync(this.logPath, latestLink); } catch {}

    activeLoggers.set(this.sessionKey, this);
    channelToSessionKey.set(channelId, this.sessionKey);

    this.write(`\n=== Gemini session started: ${new Date().toISOString()} ===`);
    if (sessionId) this.write(`Session ID: ${sessionId}`);
  }

  static getOrCreate(channelId: string, sessionId: string | null): SessionLogger {
    const sessionKey = sessionId || `nosession_${channelId}`;
    const existing = activeLoggers.get(sessionKey);
    if (existing && existing.fd !== null) {
      return existing;
    }
    return new SessionLogger(sessionKey, channelId, sessionId);
  }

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

  logToolUse(name: string, params: Record<string, unknown>): void {
    if (name === 'run_shell_command') {
      this.write(`TOOL: shell > ${params.command}`);
    } else if (name === 'read_file') {
      this.write(`TOOL: read > ${params.file_path || params.path || ''}`);
    } else if (name === 'write_file') {
      this.write(`TOOL: write > ${params.file_path || params.path || ''}`);
    } else if (name === 'grep_search') {
      this.write(`TOOL: grep > ${params.query || params.pattern || ''}`);
    } else if (name === 'glob') {
      this.write(`TOOL: glob > ${params.pattern || ''}`);
    } else {
      this.write(`TOOL: ${name} > ${JSON.stringify(params).slice(0, 200)}`);
    }
  }

  logToolResult(output: string): void {
    if (!output) return;
    for (const line of output.split('\n').slice(0, 10)) {
      this.write(`  | ${line}`);
    }
    const lines = output.split('\n');
    if (lines.length > 10) {
      this.write(`  | ... (${lines.length - 10} more lines)`);
    }
  }

  endTurn(): void {
    if (this.fd !== null) {
      this.write(`--- turn complete ---`);
    }
  }

  close(): void {
    if (this.fd !== null) {
      this.write(`=== Session ended: ${new Date().toISOString()} ===\n`);
      fs.closeSync(this.fd);
      this.fd = null;
      activeLoggers.delete(this.sessionKey);
    }
  }
}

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
  output: number;
  total: number;
  cached: number;
}

export interface GeminiResponse {
  text: string;
  sessionId: string | null;
  inputTokens?: number;
  contextPercent?: number;
  tokenUsage?: TokenUsage;
  aborted?: boolean;
}

// Gemini's context window varies by model, but 1M is typical for Pro
const CONTEXT_WINDOW = 1_000_000;

// Track active child processes per channel
const activeProcs = new Map<string, ReturnType<typeof spawn>>();

export function abortChannel(channelId: string): boolean {
  const proc = activeProcs.get(channelId);
  if (proc && proc.pid) {
    // Kill the entire process group (negative PID) to catch subprocesses
    try {
      process.kill(-proc.pid, 'SIGTERM');
    } catch {
      // Fallback to direct kill if process group kill fails
      proc.kill('SIGTERM');
    }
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
    onThought?: (thought: string) => void;
  },
): Promise<GeminiResponse> {
  return new Promise((resolve, reject) => {
    const existingSession = getSessionId(channelId);

    const args = [
      '-m', GEMINI_MODEL,
      '-y',
      '--output-format', 'stream-json',
    ];

    if (existingSession) {
      args.splice(0, 0, '--resume', existingSession);
    }

    const proc = spawn('gemini', args, {
      cwd: WORK_DIR,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });

    activeProcs.set(channelId, proc);

    let fullText = '';
    let currentText = '';
    let sessionId: string | null = existingSession || null;
    let tokenUsage: TokenUsage | undefined;
    let inputTokens: number | undefined;

    let logger = SessionLogger.getOrCreate(channelId, sessionId);
    logger.logUserMessage(message);

    proc.stdin.write(message);
    proc.stdin.end();

    let buffer = '';
    let lastToolName: string | null = null;

    proc.stdout.on('data', (data: Buffer) => {
      buffer += data.toString();

      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        try {
          const evt: GeminiStreamEvent = JSON.parse(trimmed);

          switch (evt.type) {
            case 'init':
              if (evt.session_id && evt.session_id !== sessionId) {
                sessionId = evt.session_id;
                logger.rekey(channelId, sessionId);
              }
              break;

            case 'message':
              if (evt.role === 'assistant') {
                // Gemini sends delta messages — accumulate them
                currentText += evt.content;
                if (options?.onChunk) options.onChunk(currentText);
              }
              break;

            case 'thought':
              if (options?.onThought) {
                options.onThought(evt.content);
              }
              break;

            case 'tool_use': {
              // Emit accumulated text before tool use (it's intermediate)
              if (currentText && options?.onText) {
                logger.logAssistantText(currentText);
                options.onText(currentText);
                currentText = '';
              }
              lastToolName = evt.tool_name;
              logger.logToolUse(evt.tool_name, evt.parameters);
              if (options?.onToolUse) {
                options.onToolUse({
                  name: evt.tool_name,
                  input: evt.parameters,
                });
              }
              break;
            }

            case 'tool_result':
              logger.logToolResult(evt.output);
              lastToolName = null;
              break;

            case 'result':
              if (evt.stats) {
                inputTokens = evt.stats.input_tokens;
                tokenUsage = {
                  input: evt.stats.input_tokens,
                  output: evt.stats.output_tokens,
                  total: evt.stats.total_tokens,
                  cached: evt.stats.cached,
                };
              }
              break;
          }
        } catch {
          // Not valid JSON, skip
        }
      }
    });

    let stderr = '';
    proc.stderr.on('data', (data: Buffer) => {
      const text = data.toString();
      // Filter out the noisy "YOLO mode" and "Hook registry" lines
      if (!text.includes('YOLO mode') && !text.includes('Hook registry') && !text.includes('Loaded cached')) {
        stderr += text;
      }
    });

    proc.stdin.end();

    proc.on('close', (code) => {
      activeProcs.delete(channelId);

      // Process remaining buffer
      if (buffer.trim()) {
        try {
          const evt: GeminiStreamEvent = JSON.parse(buffer.trim());
          if (evt.type === 'message' && evt.role === 'assistant') {
            currentText += evt.content;
          } else if (evt.type === 'result' && evt.stats) {
            inputTokens = evt.stats.input_tokens;
            tokenUsage = {
              input: evt.stats.input_tokens,
              output: evt.stats.output_tokens,
              total: evt.stats.total_tokens,
              cached: evt.stats.cached,
            };
          }
        } catch {
          // ignore
        }
      }

      // Use accumulated text as final response
      fullText = currentText;

      if (fullText) logger.logAssistantText(fullText);
      logger.endTurn();

      // SIGTERM (from !stop)
      if (code === null) {
        resolve({
          text: fullText || '',
          sessionId,
          inputTokens,
          contextPercent: inputTokens ? Math.round((inputTokens / CONTEXT_WINDOW) * 100) : undefined,
          tokenUsage,
          aborted: true,
        });
        return;
      }

      if (code !== 0 && !fullText) {
        reject(new Error(`Gemini CLI exited with code ${code}: ${stderr}`));
        return;
      }

      if (sessionId) {
        setSessionId(channelId, sessionId);
      }

      resolve({
        text: fullText || '(no response)',
        sessionId,
        inputTokens,
        contextPercent: inputTokens ? Math.round((inputTokens / CONTEXT_WINDOW) * 100) : undefined,
        tokenUsage,
      });
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn gemini: ${err.message}`));
    });
  });
}
