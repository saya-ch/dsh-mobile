import { appendLogEntry, ClientLogEntry, formatLogEntries } from '../security/ClientLogPolicy'

/**
 * In-memory bounded diagnostic log with mandatory secret redaction.
 * No disk persistence and zero network egress.
 */
export class ClientLog {
  private static items: ClientLogEntry[] = []

  static info(category: string, message: string): void {
    ClientLog.record('INFO', category, message)
  }

  static warn(category: string, message: string): void {
    ClientLog.record('WARN', category, message)
  }

  static error(category: string, message: string): void {
    ClientLog.record('ERROR', category, message)
  }

  static entries(): ClientLogEntry[] {
    return ClientLog.items.slice()
  }

  static exportText(): string {
    return formatLogEntries(ClientLog.items)
  }

  static clear(): void {
    ClientLog.items = []
  }

  private static record(level: string, category: string, message: string): void {
    const entry: ClientLogEntry = {
      timestamp: Date.now(),
      level,
      category,
      message,
    }
    ClientLog.items = appendLogEntry(ClientLog.items, entry)
  }
}
