import type { SandboxLaunchConfig, EtwConfig } from '@/lib/sandbox';
import { guestIdentity, type LinuxGuest } from '@/lib/linuxGuest';
import type { DebugSession } from '@/contexts/SessionContext';

export interface SessionConfig {
  id: string;
  name: string;
  server_url: string;
  launch_command: string;
  working_directory?: string | null;
  environment?: [string, string][] | null;
  is_local_run: boolean;
  /** Windows Sandbox config for sandbox sessions; null/absent otherwise. */
  sandbox?: SandboxLaunchConfig | null;
  linux_guest?: LinuxGuest | null;
  /** Session-level (host) ETW config; null/absent when not collecting host ETW. */
  etw?: EtwConfig | null;
  created_at: string;
  last_used_at?: string | null;
}

const SESSIONS_KEY = 'joybug-debug-sessions';

// A managed launch is a distinct record even when its selector, command,
// cwd and environment are identical to another one's. Its backend ID is
// replaced explicitly on restore. Keep legacy content matching unchanged.
export function sessionRestoreKey(s: Pick<SessionConfig, 'id' | 'name' | 'launch_command' | 'is_local_run' | 'sandbox' | 'linux_guest'>): string {
  if (s.linux_guest) return JSON.stringify([guestIdentity(s.linux_guest), s.id]);
  return `${s.name}\0${s.launch_command}\0${s.is_local_run}\0${s.sandbox ? '1' : '0'}`;
}

export function saveSessionsToStorage(sessions: SessionConfig[]) {
  localStorage.setItem(SESSIONS_KEY, JSON.stringify(sessions));
}

export function loadSessionsFromStorage(): SessionConfig[] {
  try {
    const data = localStorage.getItem(SESSIONS_KEY);
    return data ? JSON.parse(data) : [];
  } catch (error) {
    console.error('Failed to load sessions from storage:', error);
    return [];
  }
}

export function addSessionToStorage(session: SessionConfig) {
  const sessions = loadSessionsFromStorage();
  // Remove any existing session with the same ID to avoid duplicates
  const filtered = sessions.filter(s => s.id !== session.id);
  filtered.push(session);
  saveSessionsToStorage(filtered);
}

export function updateSessionInStorage(updatedSession: SessionConfig) {
  const sessions = loadSessionsFromStorage();
  const index = sessions.findIndex(s => s.id === updatedSession.id);
  if (index !== -1) {
    sessions[index] = {
      ...updatedSession,
      last_used_at: updatedSession.last_used_at ?? sessions[index].last_used_at,
    };
    saveSessionsToStorage(sessions);
  }
}

// Record that a session was just started/viewed, for most-recently-used ordering.
export function touchSessionInStorage(sessionId: string) {
  const sessions = loadSessionsFromStorage();
  const session = sessions.find(s => s.id === sessionId);
  if (session) {
    session.last_used_at = new Date().toISOString();
    saveSessionsToStorage(sessions);
  }
}

export function removeSessionFromStorage(sessionId: string) {
  const sessions = loadSessionsFromStorage();
  const filtered = sessions.filter(s => s.id !== sessionId);
  saveSessionsToStorage(filtered);
}

// Helper to convert DebugSession to SessionConfig
export function sessionToConfig(session: DebugSession): SessionConfig {
  return {
    id: session.id,
    name: session.name,
    server_url: session.server_url,
    launch_command: session.launch_command,
    working_directory: session.working_directory ?? null,
    environment: session.environment ?? null,
    is_local_run: session.is_local_run ?? false,
    sandbox: session.sandbox ?? null,
    linux_guest: session.linux_guest ?? null,
    etw: session.etw ?? null,
    created_at: session.created_at,
  };
}

// The create response tells us exactly which guest record got the new ID;
// unlike guessing by content this preserves even duplicate records' own MRU.
export function syncSessionsToStorage(sessions: SessionConfig[], restoredGuestIds: ReadonlyMap<string, string>) {
  const existing = loadSessionsFromStorage();
  const byId = new Map(existing.map(s => [s.id, s]));
  const byContent = new Map(existing.filter(s => !s.linux_guest).map(s => [sessionRestoreKey(s), s]));
  const merged = sessions.map(s => {
    const prev = byId.get(restoredGuestIds.get(s.id) ?? s.id) ?? (!s.linux_guest ? byContent.get(sessionRestoreKey(s)) : undefined);
    if (!prev) return s;
    // Keep the previously-stored created_at: addSessionToStorage records it at
    // millisecond precision, whereas the backend's created_at is only
    // second-granular, so preserving it keeps same-second creations orderable.
    return {
      ...s,
      created_at: prev.created_at ?? s.created_at,
      last_used_at: s.last_used_at ?? prev.last_used_at,
    };
  });
  saveSessionsToStorage(merged);
} 