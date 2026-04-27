import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import { getSessionId, setSessionId } from './session-store';

const WORK_DIR = process.env.CODEX_WORK_DIR || process.cwd();
const CODEX_MODEL = process.env.CODEX_MODEL?.trim();
const CODEX_ADD_DIRS = (process.env.CODEX_ADD_DIRS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const LOGS_DIR = path.join(__dirname, '..', 'logs');
const USER_LOG_MAX_CHARS = 1600;

interface JsonRecord {
  [key: string]: unknown;
}

function shorten(value: string, max = 220): string {
  if (!value) return '';
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length <= max ? compact : `${compact.slice(0, max)}...`;
}

function selectToolTarget(input: Record<string, unknown>): string {
  const keys = [
    'cmd',
    'command',
    'path',
    'file',
    'uri',
    'url',
    'location',
    'q',
    'query',
    'ticker',
  ];

  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value;
  }

  for (const value of Object.values(input)) {
    if (typeof value === 'string' && value.trim()) return value;
  }

  return '';
}

function extractLoggableUserPayload(message: string): string {
  const marker = '</system-context>';
  const markerIdx = message.indexOf(marker);
  const rawPayload = markerIdx >= 0
    ? message.slice(markerIdx + marker.length).trimStart()
    : message;

  // Prefer the turn boundary marker injected by the bridge context builder.
  const newMessageMarker = '[New message]';
  const newMessageIdx = rawPayload.lastIndexOf(newMessageMarker);
  let payload = newMessageIdx >= 0
    ? rawPayload.slice(newMessageIdx + newMessageMarker.length).trimStart()
    : rawPayload;

  // Fallback for prompts that include role-formatted transcripts.
  if (!payload) {
    const assistantMarkers = ['\nASSISTANT:', '\nAssistant:', '\nassistant:'];
    let assistantIdx = -1;
    for (const markerText of assistantMarkers) {
      const idx = rawPayload.lastIndexOf(markerText);
      if (idx > assistantIdx) assistantIdx = idx;
    }
    if (assistantIdx >= 0) payload = rawPayload.slice(assistantIdx + 1).trimStart();
  }

  if (payload.length <= USER_LOG_MAX_CHARS) return payload;
  return `...${payload.slice(payload.length - USER_LOG_MAX_CHARS)}`;
}

// Session logger
const activeLoggers = new Map<string, SessionLogger>();
const channelToSessionKey = new Map<string, string>();

class SessionLogger {
  private fd: number | null = null;
  private sessionKey: string;

  private constructor(sessionKey: string, channelId: string, sessionId: string | null) {
    this.sessionKey = sessionKey;

    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }

    const shortSession = sessionKey.slice(0, 8);
    const shortChannel = channelId.slice(-6);
    const logPath = path.join(LOGS_DIR, `session_${shortSession}_${shortChannel}.log`);

    this.fd = fs.openSync(logPath, 'a');

    const channelLink = path.join(LOGS_DIR, `channel_${shortChannel}.log`);
    try {
      fs.unlinkSync(channelLink);
    } catch {}
    try {
      fs.symlinkSync(logPath, channelLink);
    } catch {}

    const latestLink = path.join(LOGS_DIR, 'latest.log');
    try {
      fs.unlinkSync(latestLink);
    } catch {}
    try {
      fs.symlinkSync(logPath, latestLink);
    } catch {}

    activeLoggers.set(this.sessionKey, this);
    channelToSessionKey.set(channelId, this.sessionKey);

    this.write(`\n=== Codex session started: ${new Date().toISOString()} ===`);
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
    this.write(`USER: ${extractLoggableUserPayload(message)}`);
  }

  logAssistantText(text: string): void {
    this.write(`ASSISTANT: ${text}`);
  }

  logToolUse(name: string, input: Record<string, unknown>): void {
    const target = shorten(selectToolTarget(input));

    if (name === 'exec_command' || name === 'run_shell_command') {
      this.write(`TOOL: shell${target ? ` > ${target}` : ''}`);
    } else if (name === 'apply_patch') {
      this.write('TOOL: apply_patch');
    } else {
      this.write(`TOOL: ${name}${target ? ` > ${target}` : ''}`);
    }
  }

  logToolResult(_name: string, _exitCode?: number): void {
    // Intentionally suppressed to keep logs concise: log call + target only.
  }

  logToolOutput(_output: string): void {
    // Intentionally suppressed to keep logs concise: call + target only.
  }

  endTurn(): void {
    this.write('--- turn complete ---');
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

export interface TokenUsage {
  input: number;
  output: number;
  total: number;
  cached: number;
}

export interface ToolUseEvent {
  name: string;
  target: string;
  trace: string;
}

export interface CodexResponse {
  text: string;
  sessionId: string | null;
  tokenUsage?: TokenUsage;
  aborted?: boolean;
}

export interface SendMessageOptions {
  onToolUse?: (tool: ToolUseEvent) => void;
}

interface InvocationResult {
  response: CodexResponse;
  supportsSessionFlag: boolean;
}

const activeProcs = new Map<string, ChildProcess>();

export function abortChannel(channelId: string): boolean {
  const proc = activeProcs.get(channelId);
  if (proc && proc.pid) {
    try {
      process.kill(-proc.pid, 'SIGTERM');
    } catch {
      proc.kill('SIGTERM');
    }
    setTimeout(() => {
      const stillActive = activeProcs.get(channelId);
      if (!stillActive || stillActive !== proc || !proc.pid) return;
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        proc.kill('SIGKILL');
      }
    }, 2000);
    return true;
  }
  return false;
}

function stripQuotes(value: string): string {
  return value.replace(/^['"]|['"]$/g, '');
}

function unwrapShellWrapper(command: string): string {
  const trimmed = command.trim();
  const match = trimmed.match(/^(?:\/bin\/)?(?:bash|sh|zsh)\s+-lc\s+([\s\S]+)$/);
  if (!match) return trimmed;

  const wrapped = match[1].trim();
  if (
    (wrapped.startsWith("'") && wrapped.endsWith("'")) ||
    (wrapped.startsWith('"') && wrapped.endsWith('"'))
  ) {
    return wrapped.slice(1, -1);
  }

  return wrapped;
}

function splitShellTokens(command: string): string[] {
  const matches = command.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  return matches.map(stripQuotes);
}

function selectShellPath(tokens: string[]): string {
  for (let i = tokens.length - 1; i >= 1; i -= 1) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith('-')) continue;
    if (token === '&&' || token === '||' || token === '|') continue;
    if (token.includes('=') && !token.startsWith('/') && !token.startsWith('./') && !token.startsWith('../')) continue;
    return token;
  }
  return '';
}

function summarizeShellCommand(command: string): { name: string; target: string; trace: string } {
  const inner = unwrapShellWrapper(command);
  const compact = shorten(inner, 120);
  const tokens = splitShellTokens(inner);
  const head = tokens[0] || '';

  if (head === 'sed' || head === 'cat' || head === 'head' || head === 'tail' || head === 'nl' || head === 'wc') {
    const target = selectShellPath(tokens);
    if (target) {
      return { name: 'read', target, trace: `-# Reading \`${target}\`` };
    }
  }

  if (head === 'rg' || head === 'grep' || head === 'find') {
    const target = selectShellPath(tokens) || compact;
    return { name: 'search', target, trace: `-# Searching \`${target}\`` };
  }

  if (head === 'ls' || (head === 'git' && tokens[1] === 'status')) {
    const target = head === 'git' ? '.' : (selectShellPath(tokens) || '.');
    return { name: 'list', target, trace: `-# Listing \`${target}\`` };
  }

  if (
    (head === 'npm' && tokens[1] === 'run') ||
    head === 'pnpm' ||
    head === 'yarn' ||
    head === 'tsc' ||
    head === 'pytest' ||
    head === 'vitest' ||
    head === 'jest'
  ) {
    return { name: 'run', target: compact, trace: `-# Running \`${compact}\`` };
  }

  return { name: 'shell', target: compact, trace: `-# Running \`${compact}\`` };
}

function extractApplyPatchPaths(input: Record<string, unknown>): string[] {
  const candidates = [input.raw, input.patch, input.value];

  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;

    const matches = [...candidate.matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)];
    const paths = matches
      .map((match) => match[1]?.trim())
      .filter((value): value is string => Boolean(value));

    if (paths.length > 0) {
      return [...new Set(paths)];
    }
  }

  return [];
}

function summarizeApplyPatch(input: Record<string, unknown>): { target: string; trace: string } {
  const paths = extractApplyPatchPaths(input);
  if (paths.length === 0) {
    return { target: '', trace: '-# Editing files' };
  }

  if (paths.length === 1) {
    return { target: paths[0], trace: `-# Editing \`${paths[0]}\`` };
  }

  const preview = paths.slice(0, 3).join('`, `');
  const suffix = paths.length > 3 ? ` +${paths.length - 3} more` : '';
  return {
    target: paths.join(', '),
    trace: `-# Editing \`${preview}\`${suffix}`,
  };
}

function summarizeToolUse(name: string, input: Record<string, unknown>): ToolUseEvent {
  if (name === 'exec_command' || name === 'run_shell_command') {
    const command = typeof input.cmd === 'string'
      ? input.cmd
      : (typeof input.command === 'string' ? input.command : '');
    return summarizeShellCommand(command);
  }

  if (name === 'apply_patch') {
    const summary = summarizeApplyPatch(input);
    return { name, target: summary.target, trace: summary.trace };
  }

  const target = shorten(selectToolTarget(input), 120);
  return {
    name,
    target,
    trace: target ? `-# ${name} \`${target}\`` : `-# ${name}`,
  };
}

function appendUniqueText(bucket: string[], text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  if (bucket.length === 0 || bucket[bucket.length - 1] !== trimmed) {
    bucket.push(trimmed);
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;

  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as JsonRecord;
      if (typeof obj.text === 'string') {
        parts.push(obj.text);
      } else if (typeof obj.content === 'string') {
        parts.push(obj.content);
      }
    }
    return parts.join('');
  }

  return '';
}

function parseTokenUsage(obj: JsonRecord): TokenUsage | undefined {
  if (obj.last_token_usage && typeof obj.last_token_usage === 'object') {
    const last = obj.last_token_usage as JsonRecord;
    if (typeof last.input_tokens === 'number' && typeof last.output_tokens === 'number') {
      return {
        input: last.input_tokens,
        output: last.output_tokens,
        total: typeof last.total_tokens === 'number' ? last.total_tokens : last.input_tokens + last.output_tokens,
        cached: typeof last.cached_input_tokens === 'number' ? last.cached_input_tokens : 0,
      };
    }
  }

  if (typeof obj.input === 'number' && typeof obj.output === 'number') {
    const total = typeof obj.total === 'number' ? obj.total : obj.input + obj.output;
    return {
      input: obj.input,
      output: obj.output,
      total,
      cached: typeof obj.cached === 'number' ? obj.cached : 0,
    };
  }

  if (obj.total_token_usage && typeof obj.total_token_usage === 'object') {
    const total = obj.total_token_usage as JsonRecord;
    if (typeof total.input_tokens === 'number' && typeof total.output_tokens === 'number') {
      return {
        input: total.input_tokens,
        output: total.output_tokens,
        total: typeof total.total_tokens === 'number' ? total.total_tokens : total.input_tokens + total.output_tokens,
        cached: typeof total.cached_input_tokens === 'number' ? total.cached_input_tokens : 0,
      };
    }
  }

  return undefined;
}

interface ParseState {
  sessionId: string | null;
  logger: SessionLogger;
  assistantMessages: string[];
  streamingTextParts: string[];
  tokenUsage?: TokenUsage;
  errors: string[];
  loggedToolCalls: Set<string>;
  loggedToolOutputs: Set<string>;
  onToolUse?: (tool: ToolUseEvent) => void;
}

function handleMessageLike(obj: JsonRecord, state: ParseState): void {
  const role = typeof obj.role === 'string' ? obj.role : null;
  if (role !== 'assistant') return;
  const text = extractTextFromContent(obj.content);
  appendUniqueText(state.assistantMessages, text);
}

function parseToolInput(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { value: parsed };
    } catch {
      return { raw };
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return { value: raw };
}

function toToolOutputText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw === null || raw === undefined) return '';
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

function collectEventItems(evt: JsonRecord): JsonRecord[] {
  const items: JsonRecord[] = [];
  const addItem = (candidate: unknown): void => {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      items.push(candidate as JsonRecord);
    }
  };

  addItem(evt.item);
  addItem(evt.delta);
  addItem(evt.output_item);

  if (Array.isArray(evt.output)) {
    for (const out of evt.output) addItem(out);
  }

  if (evt.response && typeof evt.response === 'object' && !Array.isArray(evt.response)) {
    const response = evt.response as JsonRecord;
    addItem(response.item);
    addItem(response.output_item);
    if (Array.isArray(response.output)) {
      for (const out of response.output) addItem(out);
    }
  }

  return items;
}

function extractToolCall(item: JsonRecord): { key: string; name: string; input: Record<string, unknown> } | null {
  const type = typeof item.type === 'string' ? item.type : '';
  const likelyToolType = type.includes('tool') || type.includes('function_call');

  const fn = item.function && typeof item.function === 'object'
    ? (item.function as JsonRecord)
    : null;

  const name =
    (typeof item.name === 'string' ? item.name : null) ||
    (typeof item.tool === 'string' ? item.tool : null) ||
    (fn && typeof fn.name === 'string' ? fn.name : null);

  if (!name || (!likelyToolType && !('arguments' in item) && !('input' in item) && !('command' in item))) {
    return null;
  }

  const argsRaw =
    item.arguments ??
    item.input ??
    item.parameters ??
    item.args ??
    (fn ? fn.arguments : undefined);
  const input = parseToolInput(argsRaw);

  const id =
    (typeof item.call_id === 'string' ? item.call_id : null) ||
    (typeof item.tool_call_id === 'string' ? item.tool_call_id : null) ||
    (typeof item.id === 'string' ? item.id : null);
  const keyBase = id || `${name}:${JSON.stringify(input).slice(0, 300)}`;

  return { key: `call:${keyBase}`, name, input };
}

function extractToolOutput(item: JsonRecord): { key: string; text: string } | null {
  const type = typeof item.type === 'string' ? item.type : '';
  const likelyOutputType =
    type.includes('tool_output') || type.includes('function_call_output') || type.includes('tool_result');
  const hasCallId =
    typeof item.call_id === 'string' ||
    typeof item.tool_call_id === 'string';
  const hasStructuredOutput = 'output' in item || 'result' in item;
  if (!likelyOutputType && !hasCallId && !hasStructuredOutput) return null;

  const outputRaw =
    item.output ??
    item.result ??
    (likelyOutputType || hasCallId ? (item.text ?? item.content) : undefined);
  const text = toToolOutputText(outputRaw);
  if (!text.trim()) return null;

  const id =
    (typeof item.call_id === 'string' ? item.call_id : null) ||
    (typeof item.tool_call_id === 'string' ? item.tool_call_id : null) ||
    (typeof item.id === 'string' ? item.id : null);
  const keyBase = id || text.slice(0, 300);

  return { key: `out:${keyBase}`, text };
}

function parseEvent(evt: JsonRecord, state: ParseState): void {
  const type = typeof evt.type === 'string' ? evt.type : '';

  // Runtime metrics emitted by codex --json.
  if (type === 'event_msg' && evt.payload && typeof evt.payload === 'object') {
    const payload = evt.payload as JsonRecord;
    const payloadType = typeof payload.type === 'string' ? payload.type : '';

    if (payloadType === 'task_started') {
      // context window tracking removed
    }

    if (payloadType === 'token_count' && payload.info && typeof payload.info === 'object') {
      const info = payload.info as JsonRecord;
      const usage = parseTokenUsage(info);
      if (usage) state.tokenUsage = usage;
      // context window tracking removed
    }
  }

  // Session ID from thread.started
  if (type === 'thread.started' && typeof evt.thread_id === 'string') {
    state.sessionId = evt.thread_id;
  }

  if (!state.sessionId) {
    if (typeof evt.thread_id === 'string') state.sessionId = evt.thread_id;
    if (typeof evt.session_id === 'string') state.sessionId = evt.session_id;
  }

  // Tool and message events from codex --json can appear as:
  // - item.completed { item: ... }
  // - response.output_item.* { item/output_item: ... }
  // - response.completed { response: { output: [...] } }
  const items = collectEventItems(evt);
  for (const item of items) {
    const itemType = typeof item.type === 'string' ? item.type : '';
    if (itemType === 'agent_message' && typeof item.text === 'string') {
      appendUniqueText(state.assistantMessages, item.text);
    }

    if (itemType === 'command_execution') {
      const command = typeof item.command === 'string' ? item.command : '';
      const id = typeof item.id === 'string' ? item.id : command;
      const status = typeof item.status === 'string' ? item.status : '';
      const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;

      const callKey = `cmd-call:${id}`;
      if (!state.loggedToolCalls.has(callKey)) {
        state.loggedToolCalls.add(callKey);
        state.logger.logToolUse('exec_command', { cmd: command });
        state.onToolUse?.(summarizeShellCommand(command));
      }

      if (status === 'completed') {
        const doneKey = `cmd-done:${id}`;
        if (!state.loggedToolOutputs.has(doneKey)) {
          state.loggedToolOutputs.add(doneKey);
          state.logger.logToolResult('exec_command', exitCode);
        }
      }
    }

    const toolCall = extractToolCall(item);
    if (toolCall && !state.loggedToolCalls.has(toolCall.key)) {
      state.loggedToolCalls.add(toolCall.key);
      state.logger.logToolUse(toolCall.name, toolCall.input);
      state.onToolUse?.(summarizeToolUse(toolCall.name, toolCall.input));
    }

    const toolOutput = extractToolOutput(item);
    if (toolOutput && !state.loggedToolOutputs.has(toolOutput.key)) {
      state.loggedToolOutputs.add(toolOutput.key);
      const name = typeof item.tool === 'string'
        ? item.tool
        : (typeof item.name === 'string' ? item.name : 'tool');
      state.logger.logToolResult(name);
    }
  }

  // turn.completed — token usage
  // Format: {"type":"turn.completed","usage":{"input_tokens":N,"cached_input_tokens":N,"output_tokens":N}}
  if (type === 'turn.completed' && evt.usage && typeof evt.usage === 'object') {
    const usage = evt.usage as JsonRecord;
    const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
    const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
    const cached = typeof usage.cached_input_tokens === 'number' ? usage.cached_input_tokens : 0;
    state.tokenUsage = {
      input: inputTokens,
      output: outputTokens,
      total: inputTokens + outputTokens,
      cached,
    };
  }

  // Error handling
  if (type === 'error' && typeof evt.message === 'string') {
    state.errors.push(evt.message);
  }

  if (type === 'turn.failed' && evt.error && typeof evt.error === 'object') {
    const error = evt.error as JsonRecord;
    if (typeof error.message === 'string') {
      state.errors.push(error.message);
    }
  }
}

function looksLikeSessionFlagUnsupported(stderr: string): boolean {
  return (
    stderr.includes('--session-id') &&
    (stderr.includes('unexpected argument') ||
      stderr.includes('unrecognized option') ||
      stderr.includes('unknown option') ||
      stderr.includes('Found argument'))
  );
}

function buildArgs(prompt: string, existingSession: string | undefined, useSessionFlag: boolean): string[] {
  if (existingSession) {
    const args = ['exec', 'resume', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox'];
    if (CODEX_MODEL) args.push('--model', CODEX_MODEL);
    if (useSessionFlag) {
      args.push('--session-id', existingSession);
    } else {
      args.push(existingSession);
    }
    return args;
  }

  const args = ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--cd', WORK_DIR];
  if (CODEX_MODEL) args.push('--model', CODEX_MODEL);
  return args;
}

function invokeCodex(
  channelId: string,
  prompt: string,
  existingSession: string | undefined,
  useSessionFlag: boolean,
  options?: SendMessageOptions,
): Promise<InvocationResult> {
  return new Promise((resolve, reject) => {
    const args = buildArgs(prompt, existingSession, useSessionFlag);

    const proc = spawn('codex', args, {
      cwd: WORK_DIR,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });

    activeProcs.set(channelId, proc);

    let sessionId: string | null = existingSession || null;
    const logger = SessionLogger.getOrCreate(channelId, sessionId);
    const state: ParseState = {
      sessionId,
      logger,
      assistantMessages: [],
      streamingTextParts: [],
      errors: [],
      loggedToolCalls: new Set<string>(),
      loggedToolOutputs: new Set<string>(),
      onToolUse: options?.onToolUse,
    };

    let stdoutBuffer = '';
    let stderrBuffer = '';
    let stderrText = '';

    logger.logUserMessage(prompt);
    proc.stdin.write(prompt);

    const consume = (raw: string, source: 'stdout' | 'stderr') => {
      const lines = raw.split('\n');
      const remainder = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
          try {
            const evt = JSON.parse(trimmed) as JsonRecord;
            parseEvent(evt, state);
            if (state.sessionId && state.sessionId !== sessionId) {
              sessionId = state.sessionId;
              logger.rekey(channelId, sessionId);
            }
            continue;
          } catch {
            // not valid JSON, fall through to stderr capture
          }
        }

        const isNoisy =
          trimmed.includes('failed to clean up stale arg0 temp dirs') ||
          trimmed.includes('proceeding, even though we could not update PATH');

        if (source === 'stderr' && !isNoisy) {
          stderrText += `${trimmed}\n`;
        }
      }

      if (source === 'stdout') {
        stdoutBuffer = remainder;
      } else {
        stderrBuffer = remainder;
      }
    };

    proc.stdout.on('data', (data: Buffer) => {
      consume(stdoutBuffer + data.toString(), 'stdout');
    });

    proc.stderr.on('data', (data: Buffer) => {
      consume(stderrBuffer + data.toString(), 'stderr');
    });

    proc.stdin.end();

    proc.on('close', (code, signal) => {
      activeProcs.delete(channelId);

      if (stdoutBuffer.trim()) {
        consume(`${stdoutBuffer}\n`, 'stdout');
      }
      if (stderrBuffer.trim()) {
        consume(`${stderrBuffer}\n`, 'stderr');
      }

      const finalAssistant = state.assistantMessages.length > 0
        ? state.assistantMessages[state.assistantMessages.length - 1]
        : '';
      const streamedText = state.streamingTextParts.join('');
      const fullText = (finalAssistant || streamedText || '').trim();

      if (fullText) logger.logAssistantText(fullText);
      logger.endTurn();

      const aborted = signal === 'SIGTERM' || code === 143;

      if (sessionId) {
        setSessionId(channelId, sessionId);
      }

      if (aborted) {
        resolve({
          response: {
            text: fullText,
            sessionId,
            tokenUsage: state.tokenUsage,
            aborted: true,
          },
          supportsSessionFlag: true,
        });
        return;
      }

      if (code !== 0 && !fullText) {
        const combined = `${stderrText}${state.errors.join('\n')}`.trim();
        if (existingSession && useSessionFlag && looksLikeSessionFlagUnsupported(combined)) {
          resolve({
            response: {
              text: '',
              sessionId,
              tokenUsage: state.tokenUsage,
            },
            supportsSessionFlag: false,
          });
          return;
        }

        reject(new Error(`Codex CLI exited with code ${code}: ${combined || 'no stderr output'}`));
        return;
      }

      resolve({
        response: {
          text: fullText || '(no response)',
          sessionId,
          tokenUsage: state.tokenUsage,
        },
        supportsSessionFlag: true,
      });
    });

    proc.on('error', (err) => {
      activeProcs.delete(channelId);
      reject(new Error(`Failed to spawn codex: ${err.message}`));
    });
  });
}

export async function sendMessage(channelId: string, message: string, options?: SendMessageOptions): Promise<CodexResponse> {
  const existingSession = getSessionId(channelId);

  const firstTry = await invokeCodex(channelId, message, existingSession, true, options);
  if (firstTry.supportsSessionFlag) {
    return firstTry.response;
  }

  const retry = await invokeCodex(channelId, message, existingSession, false, options);
  return retry.response;
}

// Expose config for c!status
export const CODEX_CONFIG = {
  model: CODEX_MODEL || '(default)',
  workDir: WORK_DIR,
  addDirs: CODEX_ADD_DIRS,
  accessMode: 'dangerously-bypass-approvals-and-sandbox',
  toolTraceMode: 'semantic',
};
