import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  Message,
  ChannelType,
  Collection,
  MessageFlags,
} from 'discord.js';
import type { MessageReaction, PartialMessageReaction, User, PartialUser } from 'discord.js';
import { execFileSync } from 'child_process';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import {
  VALID_EFFORTS,
  clearChannelEffort,
  copyChannelSettings,
  getChannelEffort,
  getDefaultClaudeEffort,
  isClaudeEffort,
  loadChannelSettings,
  setChannelEffort,
} from './channel-settings';
import { loadSessions, clearSession, getSessionId, setSessionId } from './session-store';
import { sendMessage, abortChannel, closeSessionLog, ToolUseEvent, TokenUsage } from './claude-session';
import { chunkMessage, convertMentions, extractMarkup } from './discord-utils';
import { saveRestartState, loadRestartState, clearRestartState } from './restart-state';

dotenv.config();

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID || '';
const HISTORY_LINES = parseInt(process.env.HISTORY_LINES || '50', 10);
const CATCHUP_PAGE_SIZE = parseInt(process.env.CATCHUP_PAGE_SIZE || '100', 10);
const CATCHUP_TOKEN_BUDGET = parseInt(process.env.CATCHUP_TOKEN_BUDGET || '40000', 10);
const TRANSCRIPT_TIMEZONE = process.env.TRANSCRIPT_TIMEZONE || 'America/New_York';
const BOT_NAME = process.env.BOT_NAME || 'Claude';
const PLAN_USAGE_ENABLED = !['0', 'false', 'no', 'off'].includes(
  (process.env.PLAN_USAGE_ENABLED || 'true').trim().toLowerCase(),
);
const CREDENTIALS_PATH = path.join(process.env.HOME || '', '.claude', '.credentials.json');

interface PlanUsage {
  fiveHour: { utilization: number; resetsAt: string } | null;
  sevenDay: { utilization: number; resetsAt: string } | null;
  sevenDayOpus: { utilization: number; resetsAt: string } | null;
  sevenDaySonnet: { utilization: number; resetsAt: string } | null;
}

async function fetchPlanUsage(): Promise<PlanUsage | null> {
  if (!PLAN_USAGE_ENABLED) return null;

  try {
    const creds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf-8'));
    const token = creds?.claudeAiOauth?.accessToken;
    if (!token) return null;

    const resp = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
      },
    });
    if (!resp.ok) return null;

    const data = await resp.json() as Record<string, { utilization?: number; resets_at?: string } | null>;
    const parse = (key: string) => {
      const v = data[key];
      return v && v.utilization != null && v.resets_at
        ? { utilization: v.utilization, resetsAt: v.resets_at }
        : null;
    };
    return {
      fiveHour: parse('five_hour'),
      sevenDay: parse('seven_day'),
      sevenDayOpus: parse('seven_day_opus'),
      sevenDaySonnet: parse('seven_day_sonnet'),
    };
  } catch {
    return null;
  }
}

if (!DISCORD_TOKEN) {
  console.error('DISCORD_TOKEN is required in .env');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.GuildMessageReactions,
  ],
  partials: [Partials.Channel, Partials.Message, Partials.Reaction],
});

const WORK_DIR = process.env.CLAUDE_WORK_DIR || process.cwd();
const ATTACHMENTS_DIR = process.env.ATTACHMENTS_DIR || path.join(WORK_DIR, 'attachments');
const ATTACHMENT_MAX_DIMENSION = parseInt(process.env.ATTACHMENT_MAX_DIMENSION || '2000', 10);

// Ensure attachments directory exists
if (!fs.existsSync(ATTACHMENTS_DIR)) {
  fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
}

interface DownloadedAttachment {
  originalPath: string;
  preferredPath: string;
  normalizedPath?: string;
  wasNormalized: boolean;
}

const GOOGLE_PHOTOS_MARKERS = [
  Buffer.from('http://ns.google.com/photos/1.0/container/'),
  Buffer.from('GCamera:MotionPhoto'),
  Buffer.from('GainMap'),
];
const RASTER_IMAGE_EXT_RE = /\.(avif|gif|heic|heif|jpe?g|png|webp)$/i;

function shouldNormalizeAttachment(name: string, contentType: string | null | undefined, buffer: Buffer): boolean {
  const loweredName = name.toLowerCase();
  const isJpeg = contentType?.startsWith('image/jpeg') || /\.(jpe?g)$/i.test(loweredName);
  if (!isJpeg) return false;
  if (loweredName.includes('.mp.')) return true;
  return GOOGLE_PHOTOS_MARKERS.some((marker) => buffer.includes(marker));
}

function isRasterImageAttachment(name: string, contentType: string | null | undefined): boolean {
  return Boolean((contentType && contentType.startsWith('image/')) || RASTER_IMAGE_EXT_RE.test(name.toLowerCase()));
}

function getImageDimensions(filePath: string): { width: number; height: number } | null {
  try {
    const raw = execFileSync('identify', ['-format', '%w %h', filePath], { encoding: 'utf8' }).trim();
    const [width, height] = raw.split(/\s+/).map((value) => parseInt(value, 10));
    if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
    return { width, height };
  } catch {
    return null;
  }
}

function resizeAttachmentIfNeeded(filePath: string, attachment: { name?: string | null; contentType?: string | null }): string {
  if (!isRasterImageAttachment(attachment.name || '', attachment.contentType)) return filePath;
  const dimensions = getImageDimensions(filePath);
  if (!dimensions) return filePath;
  if (Math.max(dimensions.width, dimensions.height) <= ATTACHMENT_MAX_DIMENSION) return filePath;

  const parsed = path.parse(filePath);
  const resizedPath = path.join(parsed.dir, `${parsed.name}.fit${parsed.ext}`);
  try {
    execFileSync(
      'convert',
      [filePath, '-strip', '-resize', `${ATTACHMENT_MAX_DIMENSION}x${ATTACHMENT_MAX_DIMENSION}>`, resizedPath],
      { stdio: 'ignore' },
    );
    if (fs.existsSync(resizedPath)) {
      return resizedPath;
    }
  } catch (err) {
    console.warn(`[attachment] Failed to resize ${attachment.name || path.basename(filePath)}:`, err);
  }

  return filePath;
}

function normalizeAttachmentIfNeeded(filePath: string, attachment: { name?: string | null; contentType?: string | null }, buffer: Buffer): DownloadedAttachment {
  const originalPath = filePath;
  let preferredPath = originalPath;
  let wasNormalized = false;

  if (shouldNormalizeAttachment(attachment.name || '', attachment.contentType, buffer)) {
    const normalizedPath = filePath.replace(/\.(jpe?g)$/i, '.flat.jpg');
    try {
      execFileSync('convert', [originalPath, '-strip', normalizedPath], { stdio: 'ignore' });
      if (fs.existsSync(normalizedPath)) {
        preferredPath = normalizedPath;
        wasNormalized = true;
      }
    } catch (err) {
      console.warn(`[attachment] Failed to normalize ${attachment.name || path.basename(filePath)}:`, err);
    }
  }

  const resizedPath = resizeAttachmentIfNeeded(preferredPath, attachment);
  if (resizedPath !== preferredPath) {
    preferredPath = resizedPath;
    wasNormalized = true;
  }

  return {
    originalPath,
    preferredPath,
    normalizedPath: wasNormalized ? preferredPath : undefined,
    wasNormalized,
  };
}

async function downloadAttachments(message: Message): Promise<DownloadedAttachment[]> {
  if (message.attachments.size === 0) return [];

  const downloads: DownloadedAttachment[] = [];
  const timestamp = Date.now();

  for (const [, attachment] of message.attachments) {
    try {
      const safeName = `${timestamp}-${attachment.name || 'file'}`;
      const filePath = path.join(ATTACHMENTS_DIR, safeName);
      const response = await fetch(attachment.url);
      const buffer = Buffer.from(await response.arrayBuffer());
      fs.writeFileSync(filePath, buffer);
      const downloaded = normalizeAttachmentIfNeeded(filePath, attachment, buffer);
      downloads.push(downloaded);
      console.log(
        `[attachment] Downloaded ${attachment.name} (${attachment.size} bytes) -> ${downloaded.preferredPath}` +
          (downloaded.wasNormalized ? ` [normalized from ${filePath}]` : ''),
      );
    } catch (err) {
      console.error(`[attachment] Failed to download ${attachment.name}:`, err);
    }
  }

  return downloads;
}

// Track which channels have an active Claude process
const processing = new Set<string>();

// Track the last triggering message ID and timestamp per channel, so we can fetch
// messages that arrived between the last trigger and now
const lastTriggerMessageId = new Map<string, string>();
const lastTriggerTimestamp = new Map<string, number>();
const forceNextFullDate = new Set<string>();

// Track last known context usage per channel
const lastContextPercent = new Map<string, number>();
const lastTokenUsage = new Map<string, TokenUsage>();

// Track last known plan usage (global, not per-channel)
let lastFiveHourUtil: number | null = null;
let lastSevenDayUtil: number | null = null;

// Paused channels — bot won't respond to mentions here
const pausedChannels = new Set<string>();

// Track consecutive bot-to-bot exchanges per channel (resets when a human speaks)
const consecutiveBotExchanges = new Map<string, number>();
const MAX_CONSECUTIVE_BOT_EXCHANGES = 1;

// Message queue — messages that arrive while processing are queued and auto-processed
const messageQueue = new Map<string, Message[]>();

// Reaction event buffer — stores formatted reaction events per channel for context
interface ReactionEvent {
  timestamp: number;
  text: string;
}
const reactionBuffer = new Map<string, ReactionEvent[]>();
const MAX_REACTION_BUFFER = 50; // per channel

function isBotMentioned(message: Message): boolean {
  const botId = client.user?.id;
  if (!botId) return false;

  // Direct @mention
  if (message.mentions.has(botId)) return true;

  // Reply to one of the bot's messages
  if (message.reference?.messageId) {
    // We check the cached message first; if not cached, we'll allow it
    // (Discord populates this for recent replies)
    const ref = message.channel.messages.cache.get(message.reference.messageId);
    if (ref?.author?.id === botId) return true;
  }

  return false;
}

function resolveMentions(content: string): string {
  // Replace <@123456> and <@!123456> with display names
  return content.replace(/<@!?(\d+)>/g, (match, id) => {
    const user = client.users.cache.get(id);
    if (user) return `@${user.globalName || user.username}`;
    return match;
  });
}

async function safeSendTyping(channel: { sendTyping: () => Promise<unknown> }): Promise<void> {
  try {
    await channel.sendTyping();
  } catch {
    // Typing indicators are optional. Transient Discord 5xx responses
    // should not take down the bridge.
  }
}

function isRetryableDiscordError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const maybeStatus = (err as { status?: number }).status;
  return typeof maybeStatus === 'number' && maybeStatus >= 500 && maybeStatus < 600;
}

async function withDiscordRetry(fn: () => Promise<any>, attempts = 3): Promise<any> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryableDiscordError(err) || attempt === attempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
  }
  throw lastErr;
}

interface TimestampedLine {
  timestamp: number;
  text: string;
}

interface FormatMessagesOptions {
  previousTimestamp?: number;
  forceFullDateOnFirstLine?: boolean;
}

const TIMESTAMP_GAP_MS = 10 * 60 * 1000;
const transcriptDateFormatter = new Intl.DateTimeFormat('en-US', {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: TRANSCRIPT_TIMEZONE,
});
const transcriptTimeFormatter = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
  timeZone: TRANSCRIPT_TIMEZONE,
});
const currentTimeFormatter = new Intl.DateTimeFormat('en-US', {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
  timeZone: TRANSCRIPT_TIMEZONE,
  timeZoneName: 'short',
});

function isSameTranscriptDay(left: number, right: number): boolean {
  return transcriptDateFormatter.format(new Date(left)) === transcriptDateFormatter.format(new Date(right));
}

function formatTranscriptMarker(timestamp: number, includeDate: boolean): string {
  const time = transcriptTimeFormatter.format(new Date(timestamp));
  if (!includeDate) return `[${time}]`;
  const date = transcriptDateFormatter.format(new Date(timestamp));
  return `[${date}, ${time}]`;
}

function collectTranscriptTimestamps(messages: Collection<string, Message>, reactions?: ReactionEvent[]): number[] {
  const timestamps: number[] = [];

  for (const [, message] of messages) {
    timestamps.push(message.createdTimestamp);
  }

  if (reactions) {
    for (const reaction of reactions) {
      timestamps.push(reaction.timestamp);
    }
  }

  return timestamps.sort((a, b) => a - b);
}

function approximateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function isBridgeHandledCommandText(content: string): boolean {
  const trimmed = content.trim().toLowerCase();
  if (!trimmed) return false;

  return [
    '!newsession',
    '!ping',
    '!stop',
    '!restart',
    '!compact',
    '!pause',
    '!unpause',
    '!status',
    '!help',
    '!fork',
    '!thinking',
  ].includes(trimmed) || trimmed.startsWith('!fork ') || trimmed.startsWith('!thinking ');
}

function filterBridgeCommands(messages: Collection<string, Message>): Collection<string, Message> {
  return messages.filter((msg) => !isBridgeHandledCommandText(msg.content));
}

type EffortSource = 'override' | 'deployment default' | 'Claude default';

function getEffectiveThinking(channelId: string): { effort: string; source: EffortSource } {
  const override = getChannelEffort(channelId);
  if (override) {
    return { effort: override, source: 'override' };
  }

  const envDefault = getDefaultClaudeEffort();
  if (envDefault) {
    return { effort: envDefault, source: 'deployment default' };
  }

  return { effort: 'default', source: 'Claude default' };
}

function getConfiguredModel(): string | undefined {
  const value = process.env.CLAUDE_MODEL?.trim();
  return value || undefined;
}

function approximateMessageTokens(message: Message): number {
  const authorName =
    message.member?.displayName || message.author.globalName || message.author.username;
  const content = convertMentions(message.content, message.channel, client);
  return approximateTextTokens(`${authorName}: ${content}`) + 16;
}

async function fetchCatchupMessages(
  message: Message,
  afterTimestamp: number,
): Promise<Collection<string, Message>> {
  const botId = client.user?.id;
  const selectedNewestFirst: Message[] = [];
  let estimatedTokens = 0;
  let beforeId = message.id;
  let done = false;

  while (!done) {
    const page = await message.channel.messages.fetch({
      limit: CATCHUP_PAGE_SIZE,
      before: beforeId,
    });
    if (page.size === 0) break;

    const pageNewestFirst = [...page.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);

    for (const candidate of pageNewestFirst) {
      if (candidate.createdTimestamp <= afterTimestamp) {
        done = true;
        break;
      }
      if (candidate.author.id === botId) continue;
      if (isBridgeHandledCommandText(candidate.content)) continue;

      const estimate = approximateMessageTokens(candidate);
      if (selectedNewestFirst.length > 0 && estimatedTokens + estimate > CATCHUP_TOKEN_BUDGET) {
        done = true;
        break;
      }

      selectedNewestFirst.push(candidate);
      estimatedTokens += estimate;
    }

    const oldest = page.last();
    if (!oldest || page.size < CATCHUP_PAGE_SIZE) break;
    beforeId = oldest.id;
  }

  const selected = new Collection<string, Message>();
  for (const candidate of selectedNewestFirst.reverse()) {
    selected.set(candidate.id, candidate);
  }
  return selected;
}

function formatTranscriptHeader(label: string, timestamps: number[]): string {
  if (timestamps.length === 0) return `[${label}]`;

  const first = timestamps[0]!;
  const last = timestamps[timestamps.length - 1]!;
  const firstDate = transcriptDateFormatter.format(new Date(first));
  const lastDate = transcriptDateFormatter.format(new Date(last));

  if (firstDate === lastDate) {
    return `[${label} - ${firstDate}]`;
  }

  return `[${label} - ${firstDate} to ${lastDate}]`;
}

function formatMessages(
  messages: Collection<string, Message>,
  reactions?: ReactionEvent[],
  options: FormatMessagesOptions = {},
): string {
  const lines: TimestampedLine[] = messages
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .map((m) => {
      const name = m.member?.displayName || m.author.globalName || m.author.username;
      const tag = m.author.bot ? ' [bot]' : '';
      return {
        timestamp: m.createdTimestamp,
        text: `${name}${tag}: ${resolveMentions(m.content)}`,
      };
    });

  // Merge in reaction events if provided
  if (reactions && reactions.length > 0) {
    for (const r of reactions) {
      lines.push({ timestamp: r.timestamp, text: r.text });
    }
  }

  const sorted = lines.sort((a, b) => a.timestamp - b.timestamp);
  const output: string[] = [];
  let previousTimestamp = options.previousTimestamp;
  let forceFirstMarker = options.forceFullDateOnFirstLine ?? false;

  for (const line of sorted) {
    const hasGap = previousTimestamp !== undefined && line.timestamp - previousTimestamp >= TIMESTAMP_GAP_MS;
    if (forceFirstMarker || hasGap) {
      const includeDate =
        forceFirstMarker ||
        previousTimestamp === undefined ||
        !isSameTranscriptDay(previousTimestamp, line.timestamp);
      output.push(formatTranscriptMarker(line.timestamp, includeDate));
      forceFirstMarker = false;
    }

    output.push(line.text);
    previousTimestamp = line.timestamp;
  }

  return output.join('\n');
}

interface FetchContextResult {
  text: string;
  attachments: DownloadedAttachment[];
}

async function fetchContext(
  message: Message,
  isNewSession: boolean,
): Promise<FetchContextResult> {
  try {
    const channelId = message.channelId;
    const channelReactions = reactionBuffer.get(channelId) || [];
    const shouldForceFullDate = forceNextFullDate.has(channelId);

    if (isNewSession) {
      // New session: grab recent history for initial context
      const rawMessages = await message.channel.messages.fetch({
        limit: HISTORY_LINES,
        before: message.id,
      });
      const messages = filterBridgeCommands(rawMessages);
      if (messages.size === 0 && channelReactions.length === 0) return { text: '', attachments: [] };

      // Download attachments from context messages
      const contextAttachments: DownloadedAttachment[] = [];
      for (const [, m] of messages) {
        if (m.attachments.size > 0) {
          const paths = await downloadAttachments(m);
          contextAttachments.push(...paths);
        }
      }

      // Include all buffered reactions (they're recent enough to be relevant)
      const timestamps = collectTranscriptTimestamps(messages, channelReactions);
      const header = formatTranscriptHeader('Recent channel history', timestamps);
      const formatted = formatMessages(messages, channelReactions, { forceFullDateOnFirstLine: true });
      // Clear reactions we've now included
      reactionBuffer.delete(channelId);
      return { text: `${header}\n${formatted}\n\n[New message]`, attachments: contextAttachments };
    }

    // Resumed session: fetch messages since the last triggering message
    const afterId = lastTriggerMessageId.get(channelId);
    if (!afterId) return { text: '', attachments: [] };

    // Use stored timestamp to filter reactions
    const afterTimestamp = lastTriggerTimestamp.get(channelId) || 0;

    const missed = await fetchCatchupMessages(message, afterTimestamp);

    // Download attachments from missed messages
    const contextAttachments: DownloadedAttachment[] = [];
    for (const [, m] of missed) {
      if (m.attachments.size > 0) {
        const paths = await downloadAttachments(m);
        contextAttachments.push(...paths);
      }
    }

    // Filter reactions to only those since last trigger
    const newReactions = channelReactions.filter((r) => r.timestamp > afterTimestamp);

    if (missed.size === 0 && newReactions.length === 0) return { text: '', attachments: contextAttachments };

    const timestamps = collectTranscriptTimestamps(missed, newReactions);
    const header = formatTranscriptHeader('Messages since we last spoke', timestamps);
    const formatted = formatMessages(missed, newReactions, {
      previousTimestamp: afterTimestamp,
      forceFullDateOnFirstLine: shouldForceFullDate,
    });
    // Clear consumed reactions
    reactionBuffer.set(
      channelId,
      channelReactions.filter((r) => r.timestamp <= afterTimestamp),
    );
    if (shouldForceFullDate) {
      forceNextFullDate.delete(channelId);
    }
    return { text: `${header}\n${formatted}\n\n[New message]`, attachments: contextAttachments };
  } catch {
    return { text: '', attachments: [] };
  }
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  console.log(`Watching channel: ${CHANNEL_ID || '(all channels)'}`);
  console.log(`History lines: ${HISTORY_LINES}`);

  // Check for pending restart — auto-resume the session
  const restartState = loadRestartState();
  if (restartState) {
    setSessionId(restartState.channelId, restartState.sessionId);
    clearRestartState();
    console.log(`[restart] Resuming session ${restartState.sessionId} in channel ${restartState.channelId}`);
    try {
      const channel = await c.channels.fetch(restartState.channelId);
      if (channel?.isTextBased() && 'send' in channel) {
        await safeSendTyping(channel);
        const onText = async (text: string) => {
          if (!text.trim()) return;
          try {
            const markup = extractMarkup(text);
            if (markup.text) {
              const chunks = chunkMessage(markup.text);
              const files = markup.files.map(f => ({ attachment: f }));
              for (let i = 0; i < chunks.length; i++) {
                await withDiscordRetry(() => channel.send({
                  content: chunks[i],
                  files: i === 0 && files.length > 0 ? files : undefined,
                  flags: MessageFlags.SuppressEmbeds,
                }));
              }
            } else if (markup.files.length > 0) {
              await withDiscordRetry(() => channel.send({ files: markup.files.map(f => ({ attachment: f })) }));
            }
          } catch {
            // ignore
          }
        };
        const response = await sendMessage(
          restartState.channelId,
          '[system: restart completed successfully. you triggered this restart and are now back online. confirm to the user that you are back.]',
          { onText },
        );
        if (response.text) {
          const markup = extractMarkup(response.text);
          if (markup.text) {
            const chunks = chunkMessage(markup.text);
            const files = markup.files.map(f => ({ attachment: f }));
            for (let i = 0; i < chunks.length; i++) {
              const sent = await withDiscordRetry(() => channel.send({
                content: chunks[i],
                files: i === 0 && files.length > 0 ? files : undefined,
                flags: MessageFlags.SuppressEmbeds,
              }));
              lastTriggerMessageId.set(restartState.channelId, sent.id);
              lastTriggerTimestamp.set(restartState.channelId, Date.now());
            }
          }
        }
        if (response.contextPercent) {
          const pct = response.contextPercent;
          const thresholds = [95, 90, 75, 50];
          for (const t of thresholds) {
            if (pct >= t) {
              await withDiscordRetry(() => channel.send(`-# Context at **${pct}%** after restart.`));
              break;
            }
          }
          lastContextPercent.set(restartState.channelId, response.contextPercent);
        }
        if (response.tokenUsage) {
          lastTokenUsage.set(restartState.channelId, response.tokenUsage);
        }
      }
    } catch (err) {
      console.error('[restart] Failed to resume after restart:', err);
    }
  }
});

function shortenPath(filePath: string): string {
  if (!filePath) return '(unknown)';
  const parts = filePath.split('/');
  if (parts.length <= 3) return filePath;
  return parts.slice(-2).join('/');
}

function truncate(str: string, max: number): string {
  if (!str) return '';
  return str.length <= max ? str : str.slice(0, max) + '...';
}

client.on(Events.MessageReactionAdd, async (reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) => {
  // Ignore own reactions
  if (user.id === client.user?.id) return;

  try {
    // Fetch partial reaction/message if needed
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();

    const msg = reaction.message;
    const channelId = msg.channelId;

    // Channel filtering
    if (CHANNEL_ID) {
      const isTarget = channelId === CHANNEL_ID;
      const ch = msg.channel;
      const isThread = ch.type === ChannelType.PublicThread && ch.parentId === CHANNEL_ID;
      if (!isTarget && !isThread) return;
    }

    // Build the reaction event text
    const reactorName = (msg.guild?.members.cache.get(user.id))?.displayName || user.globalName || user.username;
    const msgAuthorName = msg.member?.displayName || msg.author?.globalName || msg.author?.username || 'unknown';
    const emoji = reaction.emoji.name || '?';
    const snippet = truncate(msg.content || '', 50);

    const text = `[${reactorName} reacted ${emoji} to ${msgAuthorName}: "${snippet}"]`;

    // Add to buffer
    if (!reactionBuffer.has(channelId)) {
      reactionBuffer.set(channelId, []);
    }
    const buffer = reactionBuffer.get(channelId)!;
    buffer.push({ timestamp: Date.now(), text });

    // Trim buffer if too large
    if (buffer.length > MAX_REACTION_BUFFER) {
      buffer.splice(0, buffer.length - MAX_REACTION_BUFFER);
    }
  } catch (err) {
    console.error('[reaction] Failed to process reaction:', err);
  }
});

client.on(Events.MessageCreate, async (message: Message) => {
  // Ignore system messages (pins, boosts, joins, etc.)
  if (message.type !== 0 && message.type !== 19) return; // 0 = DEFAULT, 19 = REPLY

  // Ignore own messages
  if (message.author.id === client.user?.id) return;

  const channelId = message.channelId;
  const isFromBot = message.author.bot;

  // Channel filtering: if CHANNEL_ID is set, only respond there + its threads
  if (CHANNEL_ID) {
    const isTarget = channelId === CHANNEL_ID;
    const isThread =
      message.channel.type === ChannelType.PublicThread &&
      message.channel.parentId === CHANNEL_ID;
    if (!isTarget && !isThread) return;
  }

  // Track consecutive bot exchanges — reset counter when a human speaks
  if (!isFromBot) {
    consecutiveBotExchanges.set(channelId, 0);
  }

  const content = message.content.trim();

  // Commands are human-only
  if (!isFromBot) {
    if (content === '!newsession') {
      closeSessionLog(channelId);
      clearSession(channelId);
      lastTriggerMessageId.delete(channelId);
      lastTriggerTimestamp.delete(channelId);
      forceNextFullDate.delete(channelId);
      reactionBuffer.delete(channelId);
      await message.react('🔄');
      return;
    }

    if (content === '!ping') {
      await withDiscordRetry(() => message.reply('pong'));
      return;
    }

    if (content === '!stop') {
      const aborted = abortChannel(channelId);
      await message.react(aborted ? '🛑' : '🤷');
      processing.delete(channelId);
      return;
    }

    if (content === '!restart') {
      const sessionId = getSessionId(channelId);
      if (sessionId) {
        saveRestartState({ channelId, sessionId, messageId: message.id });
      }
      await message.react('👋');
      setTimeout(() => process.exit(0), 500);
      return;
    }

    if (content === '!compact') {
      const sessionId = getSessionId(channelId);
      if (!sessionId) {
        await message.react('❌');
        return;
      }
      await message.react('🗜️');
      processing.add(channelId);
      try {
        await sendMessage(channelId, '/compact', {});
        forceNextFullDate.add(channelId);
        await message.react('✅');
      } catch {
        forceNextFullDate.delete(channelId);
        await message.react('❌');
      } finally {
        processing.delete(channelId);
      }
      return;
    }

    if (content.startsWith('!fork')) {
      const forkName = content.slice(5).trim();
      if (!forkName) {
        await withDiscordRetry(() => message.reply('Usage: `!fork <name>`'));
        return;
      }

      // Find the source session — works from channels and threads
      const sourceSessionId = getSessionId(channelId);
      if (!sourceSessionId) {
        await withDiscordRetry(() => message.reply('No active session to fork from.'));
        return;
      }

      // Don't fork while the source channel is mid-response
      if (processing.has(channelId)) {
        await withDiscordRetry(() => message.reply('Can\'t fork while a response is in progress. Try again in a moment.'));
        return;
      }

      // Resolve the parent channel for thread creation:
      // if invoked from a thread, create a sibling thread under the parent channel
      const ch = message.channel;
      const parentChannel =
        ch.type === ChannelType.PublicThread && ch.parent
          ? ch.parent
          : ch;

      if (!('threads' in parentChannel)) {
        await withDiscordRetry(() => message.reply('Can\'t create threads in this channel type.'));
        return;
      }

      try {
        await message.react('🍴');

        // Create the thread (3 days auto-archive = 4320 minutes)
        const thread = await parentChannel.threads.create({
          name: forkName,
          autoArchiveDuration: 4320,
          reason: `Forked from ${channelId} by ${message.author.tag}`,
        } as any);

        const threadId = thread.id;
        copyChannelSettings(channelId, threadId);

        // Mark as processing to prevent concurrent access
        processing.add(threadId);

        // Start typing in the new thread
        await safeSendTyping(thread);
        const forkTypingInterval = setInterval(() => {
          thread.sendTyping().catch(() => {});
        }, 5000);

        try {
          const forkPrompt = `[system: This session was forked into a new Discord thread called "${forkName}". The conversation history up to this point is shared with the parent channel/thread, but from here on this is an independent branch. Announce to the user that the fork is ready and briefly note what the conversation context is.]`;

          const onText = async (text: string) => {
            if (!text.trim()) return;
            try {
              const markup = extractMarkup(text);
              if (markup.text) {
                const converted = convertMentions(markup.text, thread, client);
                const chunks = chunkMessage(converted);
                const files = markup.files.map(f => ({ attachment: f }));
                for (let i = 0; i < chunks.length; i++) {
                  await withDiscordRetry(() => thread.send({
                    content: chunks[i],
                    files: i === 0 && files.length > 0 ? files : undefined,
                    flags: MessageFlags.SuppressEmbeds,
                  }));
                }
              } else if (markup.files.length > 0) {
                await withDiscordRetry(() => thread.send({ files: markup.files.map(f => ({ attachment: f })) }));
              }
            } catch {
              // ignore
            }
          };

          const onToolUse = async (tool: ToolUseEvent) => {
            // Minimal tool status in fork bootstrap
            try {
              const status = `-# Working...`;
              await withDiscordRetry(() => thread.send({ content: status, flags: MessageFlags.SuppressEmbeds }));
            } catch {
              // ignore
            }
          };

          const response = await sendMessage(threadId, forkPrompt, {
            onText,
            onToolUse,
            forkFromSession: sourceSessionId,
          });

          clearInterval(forkTypingInterval);

          if (response.text) {
            const markup = extractMarkup(response.text);
            if (markup.text) {
              const converted = convertMentions(markup.text, thread, client);
              const chunks = chunkMessage(converted);
              const files = markup.files.map(f => ({ attachment: f }));
              for (let i = 0; i < chunks.length; i++) {
                const sent = await withDiscordRetry(() => thread.send({
                  content: chunks[i],
                  files: i === 0 && files.length > 0 ? files : undefined,
                  flags: MessageFlags.SuppressEmbeds,
                }));
                lastTriggerMessageId.set(threadId, sent.id);
                lastTriggerTimestamp.set(threadId, Date.now());
              }
            }
          }

          // Context usage note if high
          if (response.contextPercent) {
            lastContextPercent.set(threadId, response.contextPercent);
            if (response.contextPercent >= 75) {
              await withDiscordRetry(() => thread.send(`-# Forked at **${response.contextPercent}%** context usage.`));
            }
          }
          if (response.tokenUsage) {
            lastTokenUsage.set(threadId, response.tokenUsage);
          }

          await message.react('✅');
          await withDiscordRetry(() => message.reply(`Forked → <#${threadId}>`));
        } catch (err) {
          clearInterval(forkTypingInterval);
          console.error(`[fork] Failed to bootstrap fork:`, err);
          await withDiscordRetry(() => thread.send('Fork bootstrap failed. You can try mentioning me to start fresh in this thread.'));
          await message.react('❌');
        } finally {
          processing.delete(threadId);
        }
      } catch (err) {
        console.error(`[fork] Failed to create thread:`, err);
        const errMsg = err instanceof Error ? err.message : 'Unknown error';
        await withDiscordRetry(() => message.reply(`Failed to create fork: ${errMsg.slice(0, 200)}`));
      }
      return;
    }

    if (content === '!pause') {
      pausedChannels.add(channelId);
      await message.react('⏸️');
      return;
    }

    if (content === '!unpause') {
      pausedChannels.delete(channelId);
      await message.react('▶️');
      return;
    }

    if (content.startsWith('!thinking')) {
      const parts = content.split(/\s+/).filter(Boolean);
      if (parts.length === 1) {
        const thinking = getEffectiveThinking(channelId);
        const validValues = VALID_EFFORTS.join(', ');
        await withDiscordRetry(() => message.reply(
          `Thinking is currently \`${thinking.effort}\` (${thinking.source}). Valid values: \`${validValues}\`, or \`default\`.`,
        ));
        return;
      }

      if (parts.length !== 2) {
        await withDiscordRetry(() => message.reply(
          `Usage: \`!thinking <${VALID_EFFORTS.join('|')}|default>\``,
        ));
        return;
      }

      const requested = parts[1]!.toLowerCase();
      if (requested === 'default') {
        clearChannelEffort(channelId);
        await message.react('🧠');
        await withDiscordRetry(() => message.reply('Thinking reset to deployment/Claude default for this channel.'));
        return;
      }

      if (!isClaudeEffort(requested)) {
        await withDiscordRetry(() => message.reply(
          `Invalid thinking effort \`${requested}\`. Valid values: \`${VALID_EFFORTS.join('`, `')}\`, or \`default\`.`,
        ));
        return;
      }

      setChannelEffort(channelId, requested);
      await message.react('🧠');
      await withDiscordRetry(() => message.reply(`Thinking set to \`${requested}\` for this channel.`));
      return;
    }

    if (content === '!status' || content === '!help') {
      const sessionId = getSessionId(channelId);
      const ctxPct = lastContextPercent.get(channelId);
      const usage = lastTokenUsage.get(channelId);
      const thinking = getEffectiveThinking(channelId);
      const model = getConfiguredModel();
      const lines = [
        '**Commands:**',
        '`!status` / `!help` — show this info',
        '`!thinking <low|medium|high|max|default>` — set thinking effort for this channel',
        '`!stop` — abort current response',
        '`!compact` — compact context (keep session)',
        '`!fork <name>` — fork session into a new thread',
        '`!newsession` — clear session, start fresh',
        '`!pause` — pause bot in this channel',
        '`!unpause` — unpause bot in this channel',
        '`!restart` — restart bot (auto-resumes session)',
        '`!ping` — check if bot is alive',
        '',
        `**Session:** ${sessionId ? `\`${sessionId.slice(0, 8)}...\`` : 'none'}`,
        `**Model:** ${model ? `\`${model}\`` : 'default (Claude Code)'}`,
        `**Thinking:** \`${thinking.effort}\` (${thinking.source})`,
        `**Context:** ${ctxPct != null ? `${ctxPct}%` : 'unknown'}`,
        `**Paused:** ${pausedChannels.has(channelId) ? 'yes' : 'no'}`,
      ];
      if (usage) {
        const cacheHitPct = usage.total > 0 ? Math.round((usage.cacheRead / usage.total) * 100) : 0;
        lines.push(`**Tokens (last turn):** ${usage.total.toLocaleString()} total — ${cacheHitPct}% cache hit`);
        lines.push(`-# ${usage.cacheRead.toLocaleString()} cached, ${usage.cacheCreation.toLocaleString()} new cache, ${usage.input.toLocaleString()} uncached`);
      }

      // Fetch plan usage from Anthropic API if enabled
      const plan = await fetchPlanUsage();
      if (plan) {
        const formatReset = (resetsAt: string) => {
          const ms = new Date(resetsAt).getTime() - Date.now();
          if (ms <= 0) return 'now';
          const h = Math.floor(ms / 3600000);
          const m = Math.floor((ms % 3600000) / 60000);
          return h > 0 ? `${h}h ${m}m` : `${m}m`;
        };
        lines.push('');
        lines.push('**Plan Usage:**');
        if (plan.fiveHour) {
          lines.push(`5h window: **${plan.fiveHour.utilization}%** (resets in ${formatReset(plan.fiveHour.resetsAt)})`);
        }
        if (plan.sevenDay) {
          lines.push(`7d window: **${plan.sevenDay.utilization}%** (resets in ${formatReset(plan.sevenDay.resetsAt)})`);
        }
        if (plan.sevenDayOpus && plan.sevenDayOpus.utilization > 0) {
          lines.push(`-# 7d opus: ${plan.sevenDayOpus.utilization}%`);
        }
        if (plan.sevenDaySonnet && plan.sevenDaySonnet.utilization > 0) {
          lines.push(`-# 7d sonnet: ${plan.sevenDaySonnet.utilization}%`);
        }
      }

      await withDiscordRetry(() => message.reply(lines.join('\n')));
      return;
    }
  }

  // Only respond when mentioned or replied to
  if (!isBotMentioned(message)) return;

  // Check if paused in this channel
  if (pausedChannels.has(channelId)) return;

  // Bot-to-bot exchange cap: only respond to bots if under the limit
  if (isFromBot) {
    const count = consecutiveBotExchanges.get(channelId) || 0;
    if (count >= MAX_CONSECUTIVE_BOT_EXCHANGES) return;
    consecutiveBotExchanges.set(channelId, count + 1);
  }

  // Queue messages that arrive while processing — they'll be handled when the current turn finishes
  if (processing.has(channelId)) {
    await message.react('⏳');
    if (!messageQueue.has(channelId)) {
      messageQueue.set(channelId, []);
    }
    messageQueue.get(channelId)!.push(message);
    return;
  }

  processing.add(channelId);

  // Start typing
  const channel = message.channel;
  if (!channel.isTextBased() || !('send' in channel)) {
    processing.delete(channelId);
    return;
  }

  const typingInterval = setInterval(() => {
    channel.sendTyping().catch(() => {});
  }, 5000);
  await safeSendTyping(channel);

  try {
    // Replace bot mention with display name (so we see "@Claude" not "<@123>")
    const botDisplayName = message.guild?.members.me?.displayName || client.user?.displayName || client.user?.username || BOT_NAME;
    const cleanContent = content
      .replace(new RegExp(`<@!?${client.user?.id}>`, 'g'), `@${botDisplayName}`)
      .trim();

    // Build prompt — include channel history only when relevant
    const authorName =
      message.member?.displayName || message.author.globalName || message.author.username;
    const isNewSession = !getSessionId(channelId);
    const { text: context, attachments: contextAttachments } = await fetchContext(message, isNewSession);

    // Download any attachments from the triggering message
    const triggerAttachments = await downloadAttachments(message);
    const allAttachments = [...contextAttachments, ...triggerAttachments];
    const attachmentNote = allAttachments.length > 0
      ? `\n[Attachments downloaded to:\n${allAttachments.map((attachment) => {
        const suffix = attachment.wasNormalized
          ? ` (normalized from ${path.basename(attachment.originalPath)})`
          : '';
        return `  ${attachment.preferredPath}${suffix}`;
      }).join('\n')}\nUse the Read tool to view them.]`
      : '';

    // Handle empty mention (user just tagged the bot with no text)
    if (!cleanContent && !context && !allAttachments.length) {
      clearInterval(typingInterval);
      await message.react('👋');
      return;
    }

    const userMessage = cleanContent || (allAttachments.length ? '(see attachments)' : '');
    const shouldForceCurrentTimestamp = Boolean(userMessage) && !context && (isNewSession || forceNextFullDate.has(channelId));
    if (shouldForceCurrentTimestamp) {
      forceNextFullDate.delete(channelId);
    }
    // Always prepend current local time so the model has a fresh clock
    const currentTimeStr = `[Current local time: ${currentTimeFormatter.format(new Date())}]`;

    const prompt = [
      currentTimeStr,
      context,
      shouldForceCurrentTimestamp ? formatTranscriptMarker(message.createdTimestamp, true) : '',
      userMessage ? `${authorName}: ${userMessage}` : '',
      attachmentNote,
    ].filter(Boolean).join('\n');

    function formatToolStatus(tool: ToolUseEvent): string | null {
      switch (tool.name) {
        case 'Read':
          return `-# Reading \`${shortenPath(tool.input.file_path as string)}\``;
        case 'Write':
          return `-# Writing \`${shortenPath(tool.input.file_path as string)}\``;
        case 'Edit':
          return `-# Editing \`${shortenPath(tool.input.file_path as string)}\``;
        case 'Bash':
          return `-# Running \`${truncate(tool.input.command as string, 80)}\``;
        case 'Glob':
          return `-# Searching for \`${tool.input.pattern}\``;
        case 'Grep':
          return `-# Searching for \`${truncate(tool.input.pattern as string, 60)}\``;
        case 'WebFetch':
          return `-# Fetching ${truncate(tool.input.url as string, 60)}`;
        case 'WebSearch':
          return `-# Searching: ${truncate(tool.input.query as string, 60)}`;
        case 'Task':
          return `-# ${tool.input.description || 'Working on subtask...'}`;
        case 'TodoWrite':
          return null; // don't spam with todo updates
        default:
          return `-# Using ${tool.name}`;
      }
    }

    const onToolUse = async (tool: ToolUseEvent) => {
      const status = formatToolStatus(tool);
      if (!status) return;

      try {
        await withDiscordRetry(() => channel.send({ content: status, flags: MessageFlags.SuppressEmbeds }));
      } catch {
        // ignore send failures
      }
    };

    const onText = async (text: string) => {
      if (!text.trim()) return;
      try {
        const markup = extractMarkup(text);
        for (const emoji of markup.reactions) {
          try { await message.react(emoji); } catch { /* ignore */ }
        }
        if (markup.text) {
          const converted = convertMentions(markup.text, message.channel, client);
          const chunks = chunkMessage(converted);
          const files = markup.files.map(f => ({ attachment: f }));
          for (let i = 0; i < chunks.length; i++) {
            await withDiscordRetry(() => channel.send({
              content: chunks[i],
              files: i === 0 && files.length > 0 ? files : undefined,
              flags: MessageFlags.SuppressEmbeds,
            }));
          }
        } else if (markup.files.length > 0) {
          await withDiscordRetry(() => channel.send({ files: markup.files.map(f => ({ attachment: f })) }));
        }
      } catch {
        // ignore send failures
      }
    };

    const response = await sendMessage(channelId, prompt, { onToolUse, onText });

    // If aborted via !stop, just clean up silently
    if (response.aborted) {
      clearInterval(typingInterval);
      return;
    }

    // Store token usage for !status (context % updated after threshold check below)
    if (response.tokenUsage) {
      lastTokenUsage.set(channelId, response.tokenUsage);
    }

    // Stop typing BEFORE sending reply
    clearInterval(typingInterval);

    // Extract file attachments and reactions from response
    const markup = extractMarkup(response.text);

    // React to the user's message if requested
    for (const emoji of markup.reactions) {
      try {
        await message.react(emoji);
      } catch {
        // invalid emoji or missing permissions
      }
    }

    // Convert @mentions and split into Discord-sized chunks
    const text = convertMentions(markup.text, message.channel, client);
    const chunks = chunkMessage(text);

    // Build file attachments array
    const files = markup.files.map(f => ({ attachment: f }));

    // Send first chunk as reply (with files if any), rest as follow-ups
    const hasText = chunks.length > 0 && chunks[0] !== '';
    if (hasText || files.length > 0) {
      const reply = await withDiscordRetry(() => message.reply({
        content: chunks[0] || '',
        files: files.length > 0 ? files : undefined,
        flags: MessageFlags.SuppressEmbeds,
      }));
      let lastId = reply.id;
      for (let i = 1; i < chunks.length; i++) {
        const followUp = await withDiscordRetry(() => channel.send({ content: chunks[i], flags: MessageFlags.SuppressEmbeds }));
        lastId = followUp.id;
      }
    }
    // Track last trigger message ID and timestamp — NOT the reply ID, so messages
    // that arrived during processing are included in next context fetch
    lastTriggerMessageId.set(channelId, message.id);
    lastTriggerTimestamp.set(channelId, message.createdTimestamp);

    // Context usage warnings — only warn when crossing a threshold
    if (response.contextPercent) {
      const pct = response.contextPercent;
      const prevPct = lastContextPercent.get(channelId) || 0;
      const thresholds = [
        { at: 95, msg: `Context is at **${pct}%** — you should \`!compact\` or \`!newsession\` soon.` },
        { at: 90, msg: `Context at **${pct}%** — getting close to the edge.` },
        { at: 75, msg: `Context at **${pct}%**.` },
        { at: 50, msg: `Context at **${pct}%**.` },
      ];
      for (const t of thresholds) {
        if (pct >= t.at && prevPct < t.at) {
          await withDiscordRetry(() => channel.send({ content: `-# ${t.msg}`, flags: MessageFlags.SuppressEmbeds }));
          break;
        }
      }
      lastContextPercent.set(channelId, pct);
    }

    // Plan usage warnings — check 5h and 7d windows for threshold crossings + reset detection
    try {
      const plan = await fetchPlanUsage();
      if (plan) {
        const planThresholds = [
          { at: 95, label: 'critical' },
          { at: 90, label: 'high' },
          { at: 75, label: '' },
          { at: 50, label: '' },
        ];

        // 5h window nags
        if (plan.fiveHour) {
          const pct5 = plan.fiveHour.utilization;
          const prev5 = lastFiveHourUtil ?? 0;

          // Reset detection: utilization dropped significantly → window reset
          if (prev5 > 0 && pct5 < prev5 * 0.5) {
            const formatReset = (resetsAt: string) => {
              const ms = new Date(resetsAt).getTime() - Date.now();
              if (ms <= 0) return 'now';
              const h = Math.floor(ms / 3600000);
              const m = Math.floor((ms % 3600000) / 60000);
              return h > 0 ? `${h}h ${m}m` : `${m}m`;
            };
            await withDiscordRetry(() => channel.send({
              content: `-# 5h usage window reset — now at **${pct5}%** (next reset in ${formatReset(plan.fiveHour!.resetsAt)})`,
              flags: MessageFlags.SuppressEmbeds,
            }));
          } else {
            // Threshold crossing nags
            for (const t of planThresholds) {
              if (pct5 >= t.at && prev5 < t.at) {
                const suffix = t.label ? ` — ${t.label}` : '';
                await withDiscordRetry(() => channel.send({
                  content: `-# 5h plan usage at **${pct5}%**${suffix}`,
                  flags: MessageFlags.SuppressEmbeds,
                }));
                break;
              }
            }
          }
          lastFiveHourUtil = pct5;
        }

        // 7d window nags
        if (plan.sevenDay) {
          const pct7 = plan.sevenDay.utilization;
          const prev7 = lastSevenDayUtil ?? 0;

          for (const t of planThresholds) {
            if (pct7 >= t.at && prev7 < t.at) {
              const suffix = t.label ? ` — ${t.label}` : '';
              await withDiscordRetry(() => channel.send({
                content: `-# 7d plan usage at **${pct7}%**${suffix}`,
                flags: MessageFlags.SuppressEmbeds,
              }));
              break;
            }
          }
          lastSevenDayUtil = pct7;
        }
      }
    } catch {
      // don't let plan usage check failures break the response flow
    }
  } catch (err) {
    clearInterval(typingInterval);
    console.error(`[${channelId}] Error:`, err);
    const errMsg = err instanceof Error ? err.message : 'Unknown error';
    await message.reply({ content: `Something went wrong: ${errMsg.slice(0, 200)}`, allowedMentions: { parse: [] } }).catch(() => {});
    // Advance the trigger cursor even on failure so one bad turn doesn't
    // keep getting replayed into every later prompt.
    lastTriggerMessageId.set(channelId, message.id);
    lastTriggerTimestamp.set(channelId, message.createdTimestamp);
  } finally {
    processing.delete(channelId);

    // Drain queue: if messages arrived while processing, handle the next one
    const queue = messageQueue.get(channelId);
    if (queue && queue.length > 0) {
      const next = queue.shift()!;
      if (queue.length === 0) messageQueue.delete(channelId);
      // Remove the ⏳ reaction now that we're handling it
      try { await next.reactions.cache.get('⏳')?.users.remove(client.user!.id); } catch {}
      // Re-emit so it goes through the full handler
      client.emit(Events.MessageCreate, next as any);
    }
  }
});

// Startup
loadSessions();
loadChannelSettings();
client.login(DISCORD_TOKEN);
