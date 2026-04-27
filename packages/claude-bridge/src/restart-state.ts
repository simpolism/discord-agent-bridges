import fs from 'fs';
import path from 'path';

const STATE_PATH = path.join(__dirname, '..', '.restart-pending.json');

export interface RestartState {
  channelId: string;
  sessionId: string;
  messageId: string;
}

export function saveRestartState(state: RestartState): void {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state));
}

export function loadRestartState(): RestartState | null {
  try {
    if (fs.existsSync(STATE_PATH)) {
      const data = JSON.parse(fs.readFileSync(STATE_PATH, 'utf-8'));
      return data as RestartState;
    }
  } catch {
    // ignore
  }
  return null;
}

export function clearRestartState(): void {
  try {
    if (fs.existsSync(STATE_PATH)) {
      fs.unlinkSync(STATE_PATH);
    }
  } catch {
    // ignore
  }
}
