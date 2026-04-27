import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  Message,
  ChannelType,
  Collection,
  MessageFlags,
  type MessageReplyOptions,
} from 'discord.js';
import type { MessageReaction, PartialMessageReaction, User, PartialUser } from 'discord.js';
import { execFileSync } from 'child_process';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { loadSessions, clearSession, getSessionId, getSessionLastUsedAt, setSessionId } from './session-store';
import { sendMessage, abortChannel, closeSessionLog, TokenUsage, CODEX_CONFIG } from './codex-session';
import { chunkMessage, convertMentions, extractMarkup } from './discord-utils';
import { saveRestartState, loadRestartState, clearRestartState } from './restart-state';

dotenv.config();

const DISCORD_TOKEN = process.env.CODEX_DISCORD_TOKEN || process.env.DISCORD_TOKEN;
const CHANNEL_ID = process.env.CODEX_CHANNEL_ID || process.env.CHANNEL_ID || '';
const historyRequested = parseInt(process.env.CODEX_HISTORY_MESSAGES || process.env.HISTORY_LINES || '30', 10);
const HISTORY_MESSAGES = Number.isFinite(historyRequested)
  ? Math.max(20, Math.min(40, historyRequested))
  : 30;
const CATCHUP_PAGE_SIZE = parseInt(process.env.CATCHUP_PAGE_SIZE || '100', 10);
const CATCHUP_TOKEN_BUDGET = parseInt(process.env.CATCHUP_TOKEN_BUDGET || '40000', 10);
const CMD_PREFIX = process.env.CMD_PREFIX || 'c!';
const TRANSCRIPT_TIMEZONE = process.env.TRANSCRIPT_TIMEZONE || 'America/New_York';
const BOT_NAME = process.env.BOT_NAME || 'Codex';

if (!DISCORD_TOKEN) {
  console.error('CODEX_DISCORD_TOKEN is required in .env');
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

const WORK_DIR = process.env.CODEX_WORK_DIR || process.cwd();
const ATTACHMENTS_DIR = process.env.ATTACHMENTS_DIR || path.join(WORK_DIR, 'attachments');
const ATTACHMENT_MAX_DIMENSION = parseInt(process.env.ATTACHMENT_MAX_DIMENSION || '2000', 10);
const RASTER_IMAGE_EXT_RE = /\.(avif|gif|heic|heif|jpe?g|png|webp)$/i;
if (!fs.existsSync(ATTACHMENTS_DIR)) {
  fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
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
    if (fs.existsSync(resizedPath)) return resizedPath;
  } catch (err) {
    console.warn(`[attachment] Failed to resize ${attachment.name || path.basename(filePath)}:`, err);
  }

  return filePath;
}

async function downloadAttachments(message: Message): Promise<string[]> {
  if (message.attachments.size === 0) return [];

  const paths: string[] = [];
  const timestamp = Date.now();

  for (const [, attachment] of message.attachments) {
    try {
      const safeName = `${timestamp}-${attachment.name || 'file'}`;
      const filePath = path.join(ATTACHMENTS_DIR, safeName);
      const response = await fetch(attachment.url);
      const buffer = Buffer.from(await response.arrayBuffer());
      fs.writeFileSync(filePath, buffer);
      const preferredPath = resizeAttachmentIfNeeded(filePath, attachment);
      paths.push(preferredPath);
      console.log(
        `[attachment] Downloaded ${attachment.name} (${attachment.size} bytes) -> ${preferredPath}` +
          (preferredPath !== filePath ? ` [resized from ${filePath}]` : ''),
      );
    } catch (err) {
      console.error(`[attachment] Failed to download ${attachment.name}:`, err);
    }
  }

  return paths;
}

const processing = new Set<string>();
const lastTriggerMessageId = new Map<string, string>();
const lastTriggerTimestamp = new Map<string, number>();
const lastTokenUsage = new Map<string, TokenUsage>();
const pausedChannels = new Set<string>();
const consecutiveBotExchanges = new Map<string, number>();
const MAX_CONSECUTIVE_BOT_EXCHANGES = 1;
const messageQueue = new Map<string, Message[]>();

interface ReactionEvent {
  timestamp: number;
  text: string;
}

const reactionBuffer = new Map<string, ReactionEvent[]>();
const MAX_REACTION_BUFFER = 50;

function isBotMentioned(message: Message): boolean {
  const botId = client.user?.id;
  if (!botId) return false;

  if (message.mentions.has(botId)) return true;

  if (message.reference?.messageId) {
    const ref = message.channel.messages.cache.get(message.reference.messageId);
    if (ref?.author?.id === botId) return true;
  }

  return false;
}

function resolveMentions(content: string): string {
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
    // Discord typing endpoint failures are nonessential.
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

function safeReply(message: Message, payload: string | MessageReplyOptions): Promise<Message> {
  if (typeof payload === 'string') {
    return message.reply({
      content: payload,
      allowedMentions: { parse: [] },
    });
  }

  return message.reply({
    ...payload,
    allowedMentions: { parse: [] },
  });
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

function formatCurrentLocalTime(): string {
  return `[Current local time: ${currentTimeFormatter.format(new Date())}]`;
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

  if (reactions && reactions.length > 0) {
    for (const reaction of reactions) {
      lines.push({ timestamp: reaction.timestamp, text: reaction.text });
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
  attachmentPaths: string[];
}

async function fetchContext(message: Message, isNewSession: boolean): Promise<FetchContextResult> {
  try {
    const channelId = message.channelId;
    const channelReactions = reactionBuffer.get(channelId) || [];

    if (isNewSession) {
      const messages = await message.channel.messages.fetch({
        limit: HISTORY_MESSAGES,
        before: message.id,
      });

      if (messages.size === 0 && channelReactions.length === 0) {
        return { text: '', attachmentPaths: [] };
      }

      const contextAttachments: string[] = [];
      for (const [, m] of messages) {
        if (m.attachments.size > 0) {
          const paths = await downloadAttachments(m);
          contextAttachments.push(...paths);
        }
      }

      const timestamps = collectTranscriptTimestamps(messages, channelReactions);
      const header = formatTranscriptHeader('Recent channel history', timestamps);
      const formatted = formatMessages(messages, channelReactions, { forceFullDateOnFirstLine: true });
      reactionBuffer.delete(channelId);
      return {
        text: `${header}\n${formatted}\n\n[New message]`,
        attachmentPaths: contextAttachments,
      };
    }

    const afterId = lastTriggerMessageId.get(channelId);
    if (!afterId) return { text: '', attachmentPaths: [] };

    const afterTimestamp = lastTriggerTimestamp.get(channelId) || 0;

    const missed = await fetchCatchupMessages(message, afterTimestamp);

    const contextAttachments: string[] = [];
    for (const [, m] of missed) {
      if (m.attachments.size > 0) {
        const paths = await downloadAttachments(m);
        contextAttachments.push(...paths);
      }
    }

    const newReactions = channelReactions.filter((r) => r.timestamp > afterTimestamp);
    if (missed.size === 0 && newReactions.length === 0) {
      return { text: '', attachmentPaths: contextAttachments };
    }

    const timestamps = collectTranscriptTimestamps(missed, newReactions);
    const header = formatTranscriptHeader('Messages since we last spoke', timestamps);
    const formatted = formatMessages(missed, newReactions, { previousTimestamp: afterTimestamp });
    reactionBuffer.set(
      channelId,
      channelReactions.filter((r) => r.timestamp <= afterTimestamp),
    );

    return {
      text: `${header}\n${formatted}\n\n[New message]`,
      attachmentPaths: contextAttachments,
    };
  } catch {
    return { text: '', attachmentPaths: [] };
  }
}

async function fetchForkSeedContext(message: Message): Promise<FetchContextResult> {
  try {
    const channelReactions = reactionBuffer.get(message.channelId) || [];
    const messages = await message.channel.messages.fetch({
      limit: HISTORY_MESSAGES,
      before: message.id,
    });

    if (messages.size === 0 && channelReactions.length === 0) {
      return { text: '', attachmentPaths: [] };
    }

    const contextAttachments: string[] = [];
    for (const [, m] of messages) {
      if (m.attachments.size > 0) {
        const paths = await downloadAttachments(m);
        contextAttachments.push(...paths);
      }
    }

    const timestamps = collectTranscriptTimestamps(messages, channelReactions);
    const header = formatTranscriptHeader('Fork source context', timestamps);
    const formatted = formatMessages(messages, channelReactions, { forceFullDateOnFirstLine: true });
    return {
      text: `${header}\n${formatted}`,
      attachmentPaths: contextAttachments,
    };
  } catch {
    return { text: '', attachmentPaths: [] };
  }
}

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Codex bot logged in as ${readyClient.user.tag}`);
  console.log(`Watching channel: ${CHANNEL_ID || '(all channels)'}`);

  const restartState = loadRestartState();
  if (restartState) {
    setSessionId(restartState.channelId, restartState.sessionId);
    clearRestartState();
    console.log(`[restart] Resuming session ${restartState.sessionId} in channel ${restartState.channelId}`);
    try {
      const channel = await readyClient.channels.fetch(restartState.channelId);
      if (channel?.isTextBased() && 'send' in channel) {
        await safeSendTyping(channel);
        const response = await sendMessage(
          restartState.channelId,
          '[system: restart completed. you are back online. say hello.]',
        );

        if (response.text) {
          const markup = extractMarkup(response.text);
          if (markup.text) {
            const chunks = chunkMessage(markup.text);
            for (const chunk of chunks) {
              const sent = await withDiscordRetry(() => channel.send({
                content: chunk,
                flags: MessageFlags.SuppressEmbeds,
              }));
              lastTriggerMessageId.set(restartState.channelId, sent.id);
              lastTriggerTimestamp.set(restartState.channelId, Date.now());
            }
          }
        }

        await withDiscordRetry(() => channel.send({
          content: `-# Restart resumed session \`${restartState.sessionId.slice(0, 8)}...\`. Bridge process state was reset; Codex thread state was retained.`,
          flags: MessageFlags.SuppressEmbeds,
        }));

      }
    } catch (err) {
      console.error('[restart] Failed to resume after restart:', err);
    }
  }
});

function truncate(str: string, max: number): string {
  if (!str) return '';
  return str.length <= max ? str : `${str.slice(0, max)}...`;
}

function formatAge(timestamp: number | undefined): string {
  if (!timestamp) return 'n/a';

  const deltaMs = Math.max(0, Date.now() - timestamp);
  const seconds = Math.floor(deltaMs / 1000);
  if (seconds < 60) return `${seconds}s ago`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

async function sendToolTrace(channel: Message['channel'], trace: string): Promise<void> {
  if (!channel.isTextBased() || !('send' in channel)) return;

  try {
    await withDiscordRetry(() => channel.send({ content: trace, flags: MessageFlags.SuppressEmbeds }));
  } catch (err) {
    console.error('[trace] Failed to send tool trace:', err);
  }
}

client.on(Events.MessageReactionAdd, async (reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) => {
  if (user.id === client.user?.id) return;

  try {
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();

    const msg = reaction.message;
    const channelId = msg.channelId;

    if (CHANNEL_ID) {
      const isTarget = channelId === CHANNEL_ID;
      const isThread = msg.channel.type === ChannelType.PublicThread && msg.channel.parentId === CHANNEL_ID;
      if (!isTarget && !isThread) return;
    }

    const reactorName = msg.guild?.members.cache.get(user.id)?.displayName || user.globalName || user.username;
    const msgAuthorName = msg.member?.displayName || msg.author?.globalName || msg.author?.username || 'unknown';
    const emoji = reaction.emoji.name || '?';
    const snippet = truncate(msg.content || '', 50);

    const text = `[${reactorName} reacted ${emoji} to ${msgAuthorName}: "${snippet}"]`;

    if (!reactionBuffer.has(channelId)) {
      reactionBuffer.set(channelId, []);
    }
    const buffer = reactionBuffer.get(channelId)!;
    buffer.push({ timestamp: Date.now(), text });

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

  if (message.author.id === client.user?.id) return;

  const channelId = message.channelId;
  const isFromBot = message.author.bot;

  if (CHANNEL_ID) {
    const isTarget = channelId === CHANNEL_ID;
    const isThread =
      message.channel.type === ChannelType.PublicThread &&
      message.channel.parentId === CHANNEL_ID;
    if (!isTarget && !isThread) return;
  }

  if (!isFromBot) {
    consecutiveBotExchanges.set(channelId, 0);
  }

  const content = message.content.trim();

  // Commands are human-only
  if (!isFromBot) {
    if (content === `${CMD_PREFIX}newsession`) {
      const previousSessionId = getSessionId(channelId);
      closeSessionLog(channelId);
      clearSession(channelId);
      lastTriggerMessageId.delete(channelId);
      lastTriggerTimestamp.delete(channelId);
      lastTokenUsage.delete(channelId);

      reactionBuffer.delete(channelId);
      await message.react('🔄');
      await withDiscordRetry(() => safeReply(
        message,
        previousSessionId
          ? `-# Started a fresh Codex session. Cleared saved session \`${previousSessionId.slice(0, 8)}...\` and per-channel turn markers.`
          : '-# Started a fresh Codex session. There was no saved session to clear.',
      ));
      return;
    }

    if (content === `${CMD_PREFIX}ping`) {
      await withDiscordRetry(() => safeReply(message, 'pong'));
      return;
    }

    if (content === `${CMD_PREFIX}stop`) {
      const aborted = abortChannel(channelId);
      await message.react(aborted ? '🛑' : '🤷');
      return;
    }

    if (content === `${CMD_PREFIX}restart`) {
      const sessionId = getSessionId(channelId);
      if (sessionId) {
        saveRestartState({ channelId, sessionId, messageId: message.id });
      }
      await message.react('👋');
      await withDiscordRetry(() => safeReply(
        message,
        sessionId
          ? `-# Restarting bridge. Will attempt to resume session \`${sessionId.slice(0, 8)}...\` after boot.`
          : '-# Restarting bridge. No active session is saved, so the next turn will start fresh.',
      ));
      setTimeout(() => process.exit(0), 500);
      return;
    }

    if (content === `${CMD_PREFIX}compact`) {
      const previousSessionId = getSessionId(channelId);
      closeSessionLog(channelId);
      clearSession(channelId);
      lastTriggerMessageId.delete(channelId);
      lastTriggerTimestamp.delete(channelId);
      lastTokenUsage.delete(channelId);

      await message.react('🔄');
      await withDiscordRetry(() => safeReply(
        message,
        previousSessionId
          ? `-# Bridge compaction uses fresh sessions. Cleared saved session \`${previousSessionId.slice(0, 8)}...\`.`
          : '-# Bridge compaction uses fresh sessions. Started new with no prior saved session.',
      ));
      return;
    }

    if (content.startsWith(`${CMD_PREFIX}fork`)) {
      const forkName = content.slice(`${CMD_PREFIX}fork`.length).trim();
      if (!forkName) {
        await withDiscordRetry(() => safeReply(message, `Usage: \`${CMD_PREFIX}fork <name>\``));
        return;
      }

      const sourceSessionId = getSessionId(channelId);
      if (!sourceSessionId) {
        await withDiscordRetry(() => safeReply(message, 'No active session to fork from.'));
        return;
      }

      if (processing.has(channelId)) {
        await withDiscordRetry(() => safeReply(message, 'Can\'t fork while a response is in progress. Try again in a moment.'));
        return;
      }

      const ch = message.channel;
      const parentChannel =
        ch.type === ChannelType.PublicThread && ch.parent
          ? ch.parent
          : ch;

      if (!('threads' in parentChannel)) {
        await withDiscordRetry(() => safeReply(message, 'Can\'t create threads in this channel type.'));
        return;
      }

      try {
        await message.react('🍴');

        const thread = await parentChannel.threads.create({
          name: forkName,
          autoArchiveDuration: 4320,
          reason: `Forked from ${channelId} by ${message.author.tag}`,
        } as any);

        const threadId = thread.id;
        processing.add(threadId);

        await safeSendTyping(thread);
        const forkTypingInterval = setInterval(() => {
          thread.sendTyping().catch(() => {});
        }, 5000);

        try {
          const { text: forkContext, attachmentPaths } = await fetchForkSeedContext(message);
          const attachmentNote = attachmentPaths.length > 0
            ? `\n[Attachments downloaded to:\n${attachmentPaths.map((p) => `  ${p}`).join('\n')}\nUse tooling to inspect them.]`
            : '';
          // Codex's non-interactive CLI can resume sessions, but it cannot fork
          // them headlessly, so we seed the new thread with bridged transcript context.
          const forkPrompt = [
            formatCurrentLocalTime(),
            `[system: This session was forked into a new Discord thread called "${forkName}". The conversation context below was inherited from the source channel/thread up to the fork point. From here on this thread is an independent branch. Announce that the fork is ready and briefly note what context was carried over.]`,
            forkContext,
            attachmentNote,
          ].filter(Boolean).join('\n');

          await withDiscordRetry(() => thread.send({
            content: '-# Bootstrapping fork...',
            flags: MessageFlags.SuppressEmbeds,
          }));

          const response = await sendMessage(threadId, forkPrompt, {
            onToolUse: (tool) => {
              void sendToolTrace(thread, tool.trace);
            },
          });

          clearInterval(forkTypingInterval);

          if (response.aborted) {
            await withDiscordRetry(() => thread.send('Fork bootstrap was aborted.'));
            await message.react('❌');
            return;
          }

          if (response.tokenUsage) {
            lastTokenUsage.set(threadId, response.tokenUsage);
          }

          const markup = extractMarkup(response.text);
          const text = convertMentions(markup.text, thread, client);
          const chunks = chunkMessage(text);
          const files = markup.files.map((f) => ({ attachment: f }));

          let lastSentId: string | undefined;
          if ((chunks.length > 0 && chunks[0] !== '') || files.length > 0) {
            const first = await withDiscordRetry(() => thread.send({
              content: chunks[0] || '',
              files: files.length > 0 ? files : undefined,
              flags: MessageFlags.SuppressEmbeds,
            }));
            lastSentId = first.id;

            for (let i = 1; i < chunks.length; i++) {
              const sent = await withDiscordRetry(() => thread.send({
                content: chunks[i],
                flags: MessageFlags.SuppressEmbeds,
              }));
              lastSentId = sent.id;
            }
          }

          if (lastSentId) {
            lastTriggerMessageId.set(threadId, lastSentId);
            lastTriggerTimestamp.set(threadId, Date.now());
          }

          await message.react('✅');
          await withDiscordRetry(() => safeReply(message, `Forked → <#${threadId}>`));
        } catch (err) {
          clearInterval(forkTypingInterval);
          console.error('[fork] Failed to bootstrap fork:', err);
          await withDiscordRetry(() => thread.send('Fork bootstrap failed. You can mention me in the new thread to start there manually.'));
          await message.react('❌');
        } finally {
          processing.delete(threadId);
        }
      } catch (err) {
        console.error('[fork] Failed to create thread:', err);
        const errMsg = err instanceof Error ? err.message : 'Unknown error';
        await withDiscordRetry(() => safeReply(message, `Failed to create fork: ${errMsg.slice(0, 200)}`));
      }
      return;
    }

    if (content === `${CMD_PREFIX}pause`) {
      pausedChannels.add(channelId);
      await message.react('⏸️');
      return;
    }

    if (content === `${CMD_PREFIX}unpause`) {
      pausedChannels.delete(channelId);
      await message.react('▶️');
      return;
    }

    if (content === `${CMD_PREFIX}status` || content === `${CMD_PREFIX}help`) {
      const sessionId = getSessionId(channelId);
      const sessionLastUsedAt = getSessionLastUsedAt(channelId);
      const usage = lastTokenUsage.get(channelId);
      const restartState = loadRestartState();
      const queued = messageQueue.get(channelId)?.length || 0;
      const watching = CHANNEL_ID
        ? (channelId === CHANNEL_ID ? 'bound channel' : 'bound thread')
        : 'all channels';

      const lines = [
        `**Model:** ${CODEX_CONFIG.model}`,
        `**Workspace:** \`${CODEX_CONFIG.workDir}\``,
        `**Session:** ${sessionId ? `\`${sessionId.slice(0, 8)}...\`` : 'none'}`,
        `**Session activity:** ${formatAge(sessionLastUsedAt)}`,
        `**Access:** \`${CODEX_CONFIG.accessMode}\``,
        `**Tool traces:** ${CODEX_CONFIG.toolTraceMode}`,
        `**Paused:** ${pausedChannels.has(channelId) ? 'yes' : 'no'}`,
        `**Processing:** ${processing.has(channelId) ? 'yes' : 'no'}${queued > 0 ? ` (${queued} queued)` : ''}`,
        `**Watch scope:** ${watching}`,
        `**History window:** ${HISTORY_MESSAGES} messages`,
        `**Restart resume:** ${
          restartState?.channelId === channelId
            ? `pending for \`${restartState.sessionId.slice(0, 8)}...\``
            : 'none'
        }`,
      ];

      if (CODEX_CONFIG.addDirs.length > 0) {
        lines.push(`**Extra writable dirs:** ${CODEX_CONFIG.addDirs.map((d) => `\`${d}\``).join(', ')}`);
      }

      if (usage) {
        const cacheHitPct = usage.total > 0 ? Math.round((usage.cached / usage.total) * 100) : 0;
        const uncachedInput = Math.max(0, usage.input - usage.cached);
        lines.push(`**Tokens (last turn):** ${usage.total.toLocaleString()} total — ${cacheHitPct}% cache hit`);
        lines.push(`-# ${usage.cached.toLocaleString()} cached input, ${uncachedInput.toLocaleString()} uncached input, ${usage.output.toLocaleString()} output`);
      }

      lines.push('', `**Commands:** ${CMD_PREFIX}stop, ${CMD_PREFIX}compact, ${CMD_PREFIX}newsession, ${CMD_PREFIX}fork <name>, ${CMD_PREFIX}pause, ${CMD_PREFIX}unpause, ${CMD_PREFIX}restart, ${CMD_PREFIX}ping`);

      await withDiscordRetry(() => safeReply(message, lines.join('\n')));
      return;
    }
  }

  if (!isBotMentioned(message)) return;
  if (pausedChannels.has(channelId)) return;

  if (isFromBot) {
    const count = consecutiveBotExchanges.get(channelId) || 0;
    if (count >= MAX_CONSECUTIVE_BOT_EXCHANGES) return;
    consecutiveBotExchanges.set(channelId, count + 1);
  }

  if (processing.has(channelId)) {
    await message.react('⏳');
    if (!messageQueue.has(channelId)) {
      messageQueue.set(channelId, []);
    }
    messageQueue.get(channelId)!.push(message);
    return;
  }

  processing.add(channelId);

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
    const botDisplayName =
      message.guild?.members.me?.displayName ||
      client.user?.displayName ||
      client.user?.username ||
      BOT_NAME;

    const cleanContent = content
      .replace(new RegExp(`<@!?${client.user?.id}>`, 'g'), `@${botDisplayName}`)
      .trim();

    const authorName = message.member?.displayName || message.author.globalName || message.author.username;
    const isNewSession = !getSessionId(channelId);
    const { text: context, attachmentPaths: contextAttachments } = await fetchContext(message, isNewSession);

    const triggerAttachments = await downloadAttachments(message);
    const allAttachments = [...contextAttachments, ...triggerAttachments];
    const attachmentNote = allAttachments.length > 0
      ? `\n[Attachments downloaded to:\n${allAttachments.map((p) => `  ${p}`).join('\n')}\nUse tooling to inspect them.]`
      : '';

    if (!cleanContent && !context && !allAttachments.length) {
      clearInterval(typingInterval);
      await message.react('👋');
      return;
    }

    const userMessage = cleanContent || (allAttachments.length ? '(see attachments)' : '');
    const prompt = [
      formatCurrentLocalTime(),
      context,
      userMessage ? `${authorName}: ${userMessage}` : '',
      attachmentNote,
    ].filter(Boolean).join('\n');

    const response = await sendMessage(channelId, prompt, {
      onToolUse: (tool) => {
        void sendToolTrace(channel, tool.trace);
      },
    });

    if (response.aborted) {
      clearInterval(typingInterval);
      return;
    }

    if (response.tokenUsage) {
      lastTokenUsage.set(channelId, response.tokenUsage);
    }

    clearInterval(typingInterval);

    const markup = extractMarkup(response.text);

    for (const emoji of markup.reactions) {
      try {
        await message.react(emoji);
      } catch {
        // ignore
      }
    }

    const text = convertMentions(markup.text, message.channel, client);
    const chunks = chunkMessage(text);
    const files = markup.files.map((f) => ({ attachment: f }));

    const hasText = chunks.length > 0 && chunks[0] !== '';
    if (hasText || files.length > 0) {
      await withDiscordRetry(() => safeReply(message, {
        content: chunks[0] || '',
        files: files.length > 0 ? files : undefined,
        flags: MessageFlags.SuppressEmbeds,
      }));
      for (let i = 1; i < chunks.length; i++) {
        await withDiscordRetry(() => channel.send({ content: chunks[i], flags: MessageFlags.SuppressEmbeds }));
      }
    }

    lastTriggerMessageId.set(channelId, message.id);
    lastTriggerTimestamp.set(channelId, message.createdTimestamp);
  } catch (err) {
    clearInterval(typingInterval);
    console.error(`[${channelId}] Error:`, err);
    const errMsg = err instanceof Error ? err.message : 'Unknown error';
    await withDiscordRetry(() => safeReply(message, `Something went wrong: ${errMsg.slice(0, 200)}`)).catch(() => {});
  } finally {
    processing.delete(channelId);

    const queue = messageQueue.get(channelId);
    if (queue && queue.length > 0) {
      const next = queue.shift()!;
      if (queue.length === 0) messageQueue.delete(channelId);
      try {
        await next.reactions.cache.get('⏳')?.users.remove(client.user!.id);
      } catch {}
      client.emit(Events.MessageCreate, next as never);
    }
  }
});

loadSessions();
client.login(DISCORD_TOKEN);
