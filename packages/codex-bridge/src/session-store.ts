import fs from 'fs';
import path from 'path';

interface SessionRecord {
  sessionId: string;
  lastUsedAt: number;
}

interface SessionMap {
  [channelOrThreadId: string]: SessionRecord;
}

const STORE_PATH = path.join(__dirname, '..', 'sessions.json');

let sessions: SessionMap = {};

function normalize(raw: unknown): SessionMap {
  if (!raw || typeof raw !== 'object') return {};

  const normalized: SessionMap = {};
  for (const [channelId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') {
      normalized[channelId] = { sessionId: value, lastUsedAt: Date.now() };
      continue;
    }

    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      const sessionId = typeof record.sessionId === 'string' ? record.sessionId : null;
      const lastUsedAt =
        typeof record.lastUsedAt === 'number' && Number.isFinite(record.lastUsedAt)
          ? record.lastUsedAt
          : Date.now();

      if (sessionId) {
        normalized[channelId] = { sessionId, lastUsedAt };
      }
    }
  }

  return normalized;
}

export function loadSessions(): void {
  try {
    if (fs.existsSync(STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf-8'));
      sessions = normalize(parsed);
      console.log(`Loaded ${Object.keys(sessions).length} saved sessions`);
    }
  } catch {
    console.warn('Could not load sessions file, starting fresh');
    sessions = {};
  }
}

function save(): void {
  fs.writeFileSync(STORE_PATH, JSON.stringify(sessions, null, 2));
}

function isExpired(record: SessionRecord, ttlMs?: number): boolean {
  if (!ttlMs || ttlMs <= 0) return false;
  return Date.now() - record.lastUsedAt > ttlMs;
}

export function getSessionId(channelId: string, ttlMs?: number): string | undefined {
  const record = sessions[channelId];
  if (!record) return undefined;

  if (isExpired(record, ttlMs)) {
    delete sessions[channelId];
    save();
    return undefined;
  }

  return record.sessionId;
}

export function getSessionLastUsedAt(channelId: string, ttlMs?: number): number | undefined {
  const record = sessions[channelId];
  if (!record) return undefined;

  if (isExpired(record, ttlMs)) {
    delete sessions[channelId];
    save();
    return undefined;
  }

  return record.lastUsedAt;
}

export function setSessionId(channelId: string, sessionId: string): void {
  sessions[channelId] = {
    sessionId,
    lastUsedAt: Date.now(),
  };
  save();
}

export function touchSession(channelId: string): void {
  const record = sessions[channelId];
  if (!record) return;
  record.lastUsedAt = Date.now();
  save();
}

export function clearSession(channelId: string): void {
  delete sessions[channelId];
  save();
}
