import fs from 'fs';
import path from 'path';

export const VALID_EFFORTS = ['low', 'medium', 'high', 'max'] as const;
export type ClaudeEffort = (typeof VALID_EFFORTS)[number];

interface ChannelSettingsEntry {
  effort?: ClaudeEffort;
}

interface ChannelSettingsMap {
  [channelOrThreadId: string]: ChannelSettingsEntry;
}

const STORE_PATH = path.join(__dirname, '..', 'channel-settings.json');

let settings: ChannelSettingsMap = {};

export function loadChannelSettings(): void {
  try {
    if (fs.existsSync(STORE_PATH)) {
      settings = JSON.parse(fs.readFileSync(STORE_PATH, 'utf-8'));
      console.log(`Loaded ${Object.keys(settings).length} saved channel settings`);
    }
  } catch {
    console.warn('Could not load channel settings file, starting fresh');
    settings = {};
  }
}

function save(): void {
  fs.writeFileSync(STORE_PATH, JSON.stringify(settings, null, 2));
}

export function isClaudeEffort(value: string): value is ClaudeEffort {
  return (VALID_EFFORTS as readonly string[]).includes(value);
}

export function normalizeClaudeEffort(value: string | undefined | null): ClaudeEffort | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  return isClaudeEffort(normalized) ? normalized : undefined;
}

export function getChannelEffort(channelId: string): ClaudeEffort | undefined {
  return settings[channelId]?.effort;
}

export function setChannelEffort(channelId: string, effort: ClaudeEffort): void {
  settings[channelId] = {
    ...settings[channelId],
    effort,
  };
  save();
}

export function clearChannelEffort(channelId: string): void {
  const entry = settings[channelId];
  if (!entry?.effort) return;

  delete entry.effort;
  if (Object.keys(entry).length === 0) {
    delete settings[channelId];
  } else {
    settings[channelId] = entry;
  }
  save();
}

export function copyChannelSettings(sourceChannelId: string, targetChannelId: string): void {
  const source = settings[sourceChannelId];
  if (!source) return;

  settings[targetChannelId] = { ...source };
  save();
}

export function getDefaultClaudeEffort(): ClaudeEffort | undefined {
  return normalizeClaudeEffort(process.env.CLAUDE_EFFORT);
}

export function getEffectiveChannelEffort(channelId: string): ClaudeEffort | undefined {
  return getChannelEffort(channelId) || getDefaultClaudeEffort();
}
