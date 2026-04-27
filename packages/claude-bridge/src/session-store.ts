import fs from 'fs';
import path from 'path';

interface SessionMap {
  [channelOrThreadId: string]: string; // Discord ID → Claude Code session ID
}

const STORE_PATH = path.join(__dirname, '..', 'sessions.json');

let sessions: SessionMap = {};

export function loadSessions(): void {
  try {
    if (fs.existsSync(STORE_PATH)) {
      sessions = JSON.parse(fs.readFileSync(STORE_PATH, 'utf-8'));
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

export function getSessionId(channelId: string): string | undefined {
  return sessions[channelId];
}

export function setSessionId(channelId: string, sessionId: string): void {
  sessions[channelId] = sessionId;
  save();
}

export function clearSession(channelId: string): void {
  delete sessions[channelId];
  save();
}
