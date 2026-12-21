export interface SessionRegistryEntry {
  nativeSessionId: string;
  appDataDir: string;
  cwd: string;
  providerId: string;
}

export class SessionRegistry {
  private readonly entries = new Map<string, SessionRegistryEntry>();
  private readonly defaultAppDataDirs = new Map<string, string>();

  register(sessionId: string, entry: SessionRegistryEntry): void {
    this.entries.set(sessionId, { ...entry });
  }

  unregister(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  get(sessionId: string): SessionRegistryEntry | undefined {
    const entry = this.entries.get(sessionId);
    return entry ? { ...entry } : undefined;
  }

  setDefaultAppDataDir(providerId: string, appDataDir: string): void {
    this.defaultAppDataDirs.set(providerId, appDataDir);
  }

  getDefaultAppDataDir(providerId: string): string | undefined {
    return this.defaultAppDataDirs.get(providerId);
  }

  clear(): void {
    this.entries.clear();
    this.defaultAppDataDirs.clear();
  }
}
