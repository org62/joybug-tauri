import { invoke } from '@tauri-apps/api/core';
import {
  addSessionToStorage, loadSessionsFromStorage, sessionRestoreKey, sessionToConfig,
  syncSessionsToStorage, touchSessionInStorage, type SessionConfig,
} from '@/lib/sessionStorage';
import type { DebugSession } from '@/contexts/SessionContext';
import { buildLaunchCommand, moduleBasename, pathDirname } from '@/lib/sessionHelpers';
import type { EnvPairs } from '@/lib/envVars';
import type { SandboxLaunchConfig, EtwConfig } from '@/lib/sandbox';
import type { LinuxGuest } from '@/lib/linuxGuest';

export interface SessionRecordConfig {
  name: string;
  serverUrl: string;
  launchCommand: string;
  workingDirectory: string | null;
  environment: EnvPairs | null;
  isLocalRun: boolean;
  /** Windows Sandbox config when this is a sandbox session; null otherwise. */
  sandbox?: SandboxLaunchConfig | null;
  linuxGuest?: LinuxGuest | null;
  /** Session-level (host) ETW config; null when not collecting host ETW. */
  etw?: EtwConfig | null;
}

/** IPC and persistent records use different casing. Keep both translations here. */
export function sessionRecordArgs(cfg: SessionRecordConfig) {
  return {
    ...cfg,
    attachPid: null,
    sandbox: cfg.sandbox ?? null,
    etw: cfg.etw ?? null,
    linuxGuest: cfg.linuxGuest ?? null,
  };
}

export function recordToConfig(id: string, cfg: SessionRecordConfig, createdAt: string): SessionConfig {
  return {
    id,
    name: cfg.name,
    server_url: cfg.serverUrl,
    launch_command: cfg.launchCommand,
    working_directory: cfg.workingDirectory,
    environment: cfg.environment,
    is_local_run: cfg.isLocalRun,
    sandbox: cfg.sandbox ?? null,
    etw: cfg.etw ?? null,
    linux_guest: cfg.linuxGuest ?? null,
    created_at: createdAt,
  };
}

function configToRecord(cfg: SessionConfig): SessionRecordConfig {
  return {
    name: cfg.name,
    serverUrl: cfg.server_url,
    launchCommand: cfg.launch_command,
    workingDirectory: cfg.working_directory ?? null,
    environment: cfg.environment ?? null,
    isLocalRun: cfg.is_local_run ?? true,
    sandbox: cfg.sandbox ?? null,
    etw: cfg.etw ?? null,
    linuxGuest: cfg.linux_guest ?? null,
  };
}

/**
 * Backend create + localStorage persistence for a debug session. Shared by the
 * Debugger page's new-session dialog and every drag-drop launch path so the
 * two can't drift. Returns the new session id.
 */
export async function createSessionRecord(cfg: SessionRecordConfig): Promise<string> {
  const sessionId = await invoke<string>('create_debug_session', sessionRecordArgs(cfg));
  addSessionToStorage(recordToConfig(sessionId, cfg, new Date().toISOString()));

  return sessionId;
}

async function restoreStoredRecords(): Promise<DebugSession[]> {
  const stored = loadSessionsFromStorage();
  const existing = await invoke<DebugSession[]>('get_debug_sessions');
  const present = new Set(existing.map(sessionRestoreKey));
  const restoredGuestIds = new Map<string, string>();
  for (const config of stored) {
    const key = sessionRestoreKey(config);
    if (present.has(key)) continue;
    try {
      const newId = await invoke<string>('create_debug_session', sessionRecordArgs(configToRecord(config)));
      present.add(key);
      if (config.linux_guest) restoredGuestIds.set(newId, config.id);
    } catch (error) {
      console.warn(`Failed to restore session ${config.name}:`, error);
    }
  }
  const sessions = await invoke<DebugSession[]>('get_debug_sessions');
  // PID-bound attach records do not survive an application restart.
  syncSessionsToStorage(sessions.filter(s => s.attach_pid == null).map(sessionToConfig), restoredGuestIds);
  return sessions;
}

// A page remount while earlier creates are pending must join the same restore,
// not create another set of records before the new IDs reach storage.
let restoring: Promise<DebugSession[]> | undefined;
export function restoreSessionRecords(): Promise<DebugSession[]> {
  return restoring ??= restoreStoredRecords().finally(() => { restoring = undefined; });
}

/**
 * Create a local-run session (embedded debug server) for an executable and
 * start it. The caller navigates to `/session/<id>` with the returned id.
 */
export async function launchExecutable(exePath: string): Promise<string> {
  const sessionId = await createSessionRecord({
    name: moduleBasename(exePath).replace(/\.exe$/i, ''),
    serverUrl: '',
    launchCommand: buildLaunchCommand(exePath),
    workingDirectory: pathDirname(exePath) || null,
    environment: null,
    isLocalRun: true,
  });
  await invoke('start_debug_session', { sessionId });
  touchSessionInStorage(sessionId);
  return sessionId;
}
