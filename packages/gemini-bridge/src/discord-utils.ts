import type { Client, Message } from 'discord.js';
import fs from 'fs';

const DISCORD_MESSAGE_LIMIT = 2000;

export function chunkMessage(text: string): string[] {
  if (text.length <= DISCORD_MESSAGE_LIMIT) {
    return [text];
  }

  const chunks: string[] = [];
  const lines = text.split('\n');
  let currentChunk = '';
  let inCodeBlock = false;
  let codeFenceLang = ''; // e.g. "python", "ts", or ""

  const flush = () => {
    if (currentChunk.length > 0) {
      if (inCodeBlock) {
        // Close the open code block at end of this chunk
        currentChunk += '\n```';
      }
      chunks.push(currentChunk);
      if (inCodeBlock) {
        // Reopen the code block at start of next chunk
        currentChunk = '```' + codeFenceLang + '\n';
      } else {
        currentChunk = '';
      }
    }
  };

  const append = (segment: string) => {
    if (!segment) return;

    // Single segment exceeds limit — hard split
    if (segment.length > DISCORD_MESSAGE_LIMIT) {
      flush();
      let start = 0;
      while (start < segment.length) {
        const piece = segment.slice(start, start + DISCORD_MESSAGE_LIMIT);
        if (start + DISCORD_MESSAGE_LIMIT < segment.length) {
          chunks.push(piece);
        } else {
          currentChunk = piece;
        }
        start += DISCORD_MESSAGE_LIMIT;
      }
      return;
    }

    if (currentChunk.length + segment.length > DISCORD_MESSAGE_LIMIT && currentChunk.length > 0) {
      flush();
    }

    currentChunk += segment;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Track code fence state
    const fenceMatch = line.match(/^(`{3,})(.*)/);
    if (fenceMatch) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        codeFenceLang = fenceMatch[2].trim();
      } else {
        inCodeBlock = false;
        codeFenceLang = '';
      }
    }
    const segment = i < lines.length - 1 ? `${line}\n` : line;
    append(segment);
  }

  flush();
  return chunks;
}

export function convertMentions(
  text: string,
  channel: Message['channel'],
  client: Client,
): string {
  if (!channel.isTextBased()) return text;

  const nameToId = new Map<string, string>();

  client.users.cache.forEach((user) => {
    if (user.username) nameToId.set(user.username.toLowerCase(), user.id);
    if (user.globalName) nameToId.set(user.globalName.toLowerCase(), user.id);
  });

  if ('guild' in channel && channel.guild) {
    channel.guild.members.cache.forEach((member) => {
      if (member.user.username) nameToId.set(member.user.username.toLowerCase(), member.user.id);
      if (member.nickname) nameToId.set(member.nickname.toLowerCase(), member.user.id);
      if (member.user.globalName)
        nameToId.set(member.user.globalName.toLowerCase(), member.user.id);
    });
  }

  return text.replace(/@(\w+)/g, (match, name) => {
    const id = nameToId.get(name.toLowerCase());
    return id ? `<@${id}>` : match;
  });
}

export interface ExtractedMarkup {
  text: string;
  files: string[];
  reactions: string[];
}

/**
 * Extract [file:/path/to/file] and [react:emoji] markers from response text.
 * Returns cleaned text plus arrays of file paths and emoji to react with.
 */
export function extractMarkup(text: string): ExtractedMarkup {
  const files: string[] = [];
  const reactions: string[] = [];

  // Extract [file:...] markers
  const cleaned = text
    .replace(/\[file:([^\]]+)\]/g, (_, filePath) => {
      const trimmed = filePath.trim();
      if (fs.existsSync(trimmed)) {
        files.push(trimmed);
      }
      return '';
    })
    .replace(/\[react:([^\]]+)\]/g, (_, emoji) => {
      reactions.push(emoji.trim());
      return '';
    })
    .replace(/\n{3,}/g, '\n\n') // clean up extra blank lines from removed markers
    .trim();

  return { text: cleaned, files, reactions };
}
