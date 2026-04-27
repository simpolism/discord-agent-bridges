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
import { loadSessions, clearSession, getSessionId, setSessionId } from './session-store';
import { sendMessage, abortChannel, closeSessionLog, ToolUseEvent, TokenUsage } from './gemini-session';
import { chunkMessage, convertMentions, extractMarkup } from './discord-utils';
import { saveRestartState, loadRestartState, clearRestartState } from './restart-state';

dotenv.config();

const DISCORD_TOKEN = process.env.GEMINI_DISCORD_TOKEN || process.env.DISCORD_TOKEN;
const CHANNEL_ID = process.env.GEMINI_CHANNEL_ID || process.env.CHANNEL_ID || '';
const HISTORY_LINES = parseInt(process.env.HISTORY_LINES || '50', 10);
const CATCHUP_PAGE_SIZE = parseInt(process.env.CATCHUP_PAGE_SIZE || '100', 10);
const CATCHUP_TOKEN_BUDGET = parseInt(process.env.CATCHUP_TOKEN_BUDGET || '40000', 10);
const TRANSCRIPT_TIMEZONE = process.env.TRANSCRIPT_TIMEZONE || 'America/New_York';
const BOT_NAME = process.env.BOT_NAME || 'Gemini';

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

const WORK_DIR = process.env.GEMINI_WORK_DIR || process.cwd();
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
        `[attachment] Downloaded ${attachment.name} (${attachment.size} bytes) → ${preferredPath}` +
          (preferredPath !== filePath ? ` [resized from ${filePath}]` : ''),
      );
    } catch (err) {
      console.error(`[attachment] Failed to download ${attachment.name}:`, err);
    }
  }

  return paths;
}

// State tracking
const processing = new Set<string>();
const lastTriggerMessageId = new Map<string, string>();
const lastTriggerTimestamp = new Map<string, number>();
const lastContextPercent = new Map<string, number>();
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
  attachmentPaths: string[];
}

async function fetchContext(
  message: Message,
  isNewSession: boolean,
): Promise<FetchContextResult> {
  try {
    const channelId = message.channelId;
    const channelReactions = reactionBuffer.get(channelId) || [];

    if (isNewSession) {
      const messages = await message.channel.messages.fetch({
        limit: HISTORY_LINES,
        before: message.id,
      });
      if (messages.size === 0 && channelReactions.length === 0) return { text: '', attachmentPaths: [] };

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
      return { text: `${header}\n${formatted}\n\n[New message]`, attachmentPaths: contextAttachments };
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

    if (missed.size === 0 && newReactions.length === 0) return { text: '', attachmentPaths: contextAttachments };

    const timestamps = collectTranscriptTimestamps(missed, newReactions);
    const header = formatTranscriptHeader('Messages since we last spoke', timestamps);
    const formatted = formatMessages(missed, newReactions, { previousTimestamp: afterTimestamp });
    reactionBuffer.set(
      channelId,
      channelReactions.filter((r) => r.timestamp <= afterTimestamp),
    );
    return { text: `${header}\n${formatted}\n\n[New message]`, attachmentPaths: contextAttachments };
  } catch {
    return { text: '', attachmentPaths: [] };
  }
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Gemini bot logged in as ${c.user.tag}`);
  console.log(`Watching channel: ${CHANNEL_ID || '(all channels)'}`);

  // Check for pending restart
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
            }
          } catch {
            // ignore
          }
        };
        const response = await sendMessage(
          restartState.channelId,
          '[system: restart completed. you are back online. say hello.]',
          { onText },
        );
        if (response.text) {
          const markup = extractMarkup(response.text);
          if (markup.text) {
            const chunks = chunkMessage(markup.text);
            for (const chunk of chunks) {
              const sent = await channel.send({
                content: chunk,
                flags: MessageFlags.SuppressEmbeds,
              });
              lastTriggerMessageId.set(restartState.channelId, sent.id);
              lastTriggerTimestamp.set(restartState.channelId, Date.now());
            }
          }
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
  if (user.id === client.user?.id) return;

  try {
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();

    const msg = reaction.message;
    const channelId = msg.channelId;

    if (CHANNEL_ID) {
      const isTarget = channelId === CHANNEL_ID;
      const ch = msg.channel;
      const isThread = ch.type === ChannelType.PublicThread && ch.parentId === CHANNEL_ID;
      if (!isTarget && !isThread) return;
    }

    const reactorName = (msg.guild?.members.cache.get(user.id))?.displayName || user.globalName || user.username;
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
  const CMD_PREFIX = process.env.CMD_PREFIX || 'g!';

  // Commands are human-only
  if (!isFromBot) {
    if (content === `${CMD_PREFIX}newsession`) {
      closeSessionLog(channelId);
      clearSession(channelId);
      lastTriggerMessageId.delete(channelId);
      lastTriggerTimestamp.delete(channelId);
      reactionBuffer.delete(channelId);
      await message.react('🔄');
      return;
    }

    if (content === `${CMD_PREFIX}ping`) {
      await withDiscordRetry(() => message.reply('pong 💎'));
      return;
    }

    if (content === `${CMD_PREFIX}stop`) {
      const aborted = abortChannel(channelId);
      await message.react(aborted ? '🛑' : '🤷');
      processing.delete(channelId);
      return;
    }

    if (content === `${CMD_PREFIX}restart`) {
      const sessionId = getSessionId(channelId);
      if (sessionId) {
        saveRestartState({ channelId, sessionId, messageId: message.id });
      }
      await message.react('👋');
      setTimeout(() => process.exit(0), 500);
      return;
    }

    if (content === `${CMD_PREFIX}compact`) {
      // Gemini doesn't have a /compact command — start a new session instead
      closeSessionLog(channelId);
      clearSession(channelId);
      lastTriggerMessageId.delete(channelId);
      lastTriggerTimestamp.delete(channelId);
      await message.react('🔄');
      await withDiscordRetry(() => message.reply("-# Gemini sessions don't support compaction — started a fresh session instead."));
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
      const usage = lastTokenUsage.get(channelId);
      const lines = [
        `**Gemini Bridge Commands** (prefix: \`${CMD_PREFIX}\`)**:**`,
        `\`${CMD_PREFIX}status\` / \`${CMD_PREFIX}help\` — show this info`,
        `\`${CMD_PREFIX}stop\` — abort current response`,
        `\`${CMD_PREFIX}newsession\` — clear session, start fresh`,
        `\`${CMD_PREFIX}pause\` — pause bot in this channel`,
        `\`${CMD_PREFIX}unpause\` — unpause bot in this channel`,
        `\`${CMD_PREFIX}restart\` — restart bot (auto-resumes session)`,
        `\`${CMD_PREFIX}ping\` — check if bot is alive`,
        '',
        `**Session:** ${sessionId ? `\`${sessionId.slice(0, 8)}...\`` : 'none'}`,
        `**Paused:** ${pausedChannels.has(channelId) ? 'yes' : 'no'}`,
      ];
      if (usage) {
        lines.push(`**Tokens (last turn):** ${usage.total.toLocaleString()} total (${usage.cached.toLocaleString()} cached)`);
      }
      await withDiscordRetry(() => message.reply(lines.join('\n')));
      return;
    }
  }

  // Only respond when mentioned or replied to
  if (!isBotMentioned(message)) return;

  if (pausedChannels.has(channelId)) return;

  // Bot-to-bot exchange cap
  if (isFromBot) {
    const count = consecutiveBotExchanges.get(channelId) || 0;
    if (count >= MAX_CONSECUTIVE_BOT_EXCHANGES) return;
    consecutiveBotExchanges.set(channelId, count + 1);
  }

  // Queue messages during processing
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
    const botDisplayName = message.guild?.members.me?.displayName || client.user?.displayName || client.user?.username || BOT_NAME;
    const cleanContent = content
      .replace(new RegExp(`<@!?${client.user?.id}>`, 'g'), `@${botDisplayName}`)
      .trim();

    const authorName =
      message.member?.displayName || message.author.globalName || message.author.username;
    const isNewSession = !getSessionId(channelId);
    const { text: context, attachmentPaths: contextAttachments } = await fetchContext(message, isNewSession);

    const triggerAttachments = await downloadAttachments(message);
    const allAttachments = [...contextAttachments, ...triggerAttachments];

    const attachmentSections: string[] = [];
    if (triggerAttachments.length > 0) {
      attachmentSections.push(
        [
          '[Active message attachments downloaded to:',
          ...triggerAttachments.map(p => `  ${p}`),
          'Use the read_file tool to view them.]',
        ].join('\n'),
      );
    }
    if (contextAttachments.length > 0) {
      attachmentSections.push(
        [
          '[Background-context attachments from earlier messages downloaded to:',
          ...contextAttachments.map(p => `  ${p}`),
          'Only inspect them if they are clearly relevant to the active message.]',
        ].join('\n'),
      );
    }
    const attachmentNote = attachmentSections.length > 0 ? `\n${attachmentSections.join('\n')}` : '';

    if (!cleanContent && !context && !allAttachments.length) {
      clearInterval(typingInterval);
      await message.react('👋');
      return;
    }

    const userMessage = cleanContent || (allAttachments.length ? '(see attachments)' : '');

    // Surface reply context so Gemini knows which message is being replied to
    let replyContext = '';
    if (message.reference?.messageId) {
      try {
        const ref = await message.channel.messages.fetch(message.reference.messageId);
        if (ref) {
          const refAuthorName = ref.member?.displayName || ref.author.globalName || ref.author.username;
          const refContent = ref.content?.slice(0, 150) || '';
          replyContext = ` (replying to @${refAuthorName}: "${refContent}${ref.content && ref.content.length > 150 ? '…' : ''}")`;
        }
      } catch {}
    }

    const activeTurnInstruction = context
      ? [
          '[Active turn instruction]',
          'Reply to the single active message below.',
          'Treat earlier transcript lines only as background context.',
          'Do not answer an older message unless the active message explicitly asks you to.',
          '',
          '[Active message]',
        ].join('\n')
      : '';
    const prompt = [
      formatCurrentLocalTime(),
      context,
      activeTurnInstruction,
      userMessage ? `${authorName}${replyContext}: ${userMessage}` : '',
      attachmentNote,
    ].filter(Boolean).join('\n');

    function formatToolStatus(tool: ToolUseEvent): string | null {
      switch (tool.name) {
        case 'read_file':
          return `-# Reading \`${shortenPath((tool.input.file_path || tool.input.path || '') as string)}\``;
        case 'write_file':
          return `-# Writing \`${shortenPath((tool.input.file_path || tool.input.path || '') as string)}\``;
        case 'replace':
          return `-# Editing \`${shortenPath((tool.input.file_path || tool.input.path || '') as string)}\``;
        case 'run_shell_command':
          return `-# Running \`${truncate((tool.input.command || '') as string, 80)}\``;
        case 'glob':
          return `-# Searching for \`${tool.input.pattern}\``;
        case 'grep_search':
          return `-# Searching for \`${truncate((tool.input.query || tool.input.pattern || '') as string, 60)}\``;
        case 'web_fetch':
          return `-# Fetching ${truncate((tool.input.url || '') as string, 60)}`;
        case 'google_web_search':
          return `-# Searching: ${truncate((tool.input.query || '') as string, 60)}`;
        case 'save_memory':
          return null; // don't spam
        default:
          return `-# Using ${tool.name}`;
      }
    }

    // Filter out system scaffold that leaks through Gemini's chain-of-thought
    const SCAFFOLD_PATTERNS = [
      /CRITICAL INSTRUCTION/i,
      /You may have access to a variety of tools/i,
      /ALWAYS use custom grep tools/i,
      /NEVER run cat inside a bash command/i,
      /Before making tool calls T/i,
      /DO NOT use ls for listing/i,
      /prioritize using the most specific tool/i,
    ];

    const isScaffold = (text: string) => SCAFFOLD_PATTERNS.some(p => p.test(text));

    const onThought = async (thought: string) => {
      if (!thought.trim()) return;
      if (isScaffold(thought)) return;
      try {
        await withDiscordRetry(() => channel.send({ content: `-# ${thought.trim()}`, flags: MessageFlags.SuppressEmbeds }));
      } catch {
        // ignore
      }
    };

    const onToolUse = async (tool: ToolUseEvent) => {
      const status = formatToolStatus(tool);
      if (!status) return;
      try {
        await withDiscordRetry(() => channel.send({ content: status, flags: MessageFlags.SuppressEmbeds }));
      } catch {
        // ignore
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
        // ignore
      }
    };

    const response = await sendMessage(channelId, prompt, { onToolUse, onText, onThought });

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
      try { await message.react(emoji); } catch { /* ignore */ }
    }

    const text = convertMentions(markup.text, message.channel, client);
    const chunks = chunkMessage(text);
    const files = markup.files.map(f => ({ attachment: f }));

    const hasText = chunks.length > 0 && chunks[0] !== '';
    if (hasText || files.length > 0) {
      const reply = await withDiscordRetry(() => message.reply({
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
    await withDiscordRetry(() => message.reply(`Something went wrong: ${errMsg.slice(0, 200)}`)).catch(() => {});
  } finally {
    processing.delete(channelId);

    // Drain queue
    const queue = messageQueue.get(channelId);
    if (queue && queue.length > 0) {
      const next = queue.shift()!;
      if (queue.length === 0) messageQueue.delete(channelId);
      try { await next.reactions.cache.get('⏳')?.users.remove(client.user!.id); } catch {}
      client.emit(Events.MessageCreate, next as any);
    }
  }
});

// Startup
loadSessions();
client.login(DISCORD_TOKEN);
