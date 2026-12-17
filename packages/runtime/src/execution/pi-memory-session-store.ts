import type { PiTaskSessionRecord, PiTaskSessionStore } from "@butler/ports/core/pi-task-session.js"

export class MemoryPiTaskSessionStore implements PiTaskSessionStore {
  private readonly records = new Map<string, PiTaskSessionRecord>()

  async load(taskId: string): Promise<PiTaskSessionRecord | null> {
    return this.records.get(taskId) ?? null
  }

  async save(record: PiTaskSessionRecord): Promise<void> {
    this.records.set(record.taskId, record)
  }

  async delete(taskId: string): Promise<void> {
    this.records.delete(taskId)
  }

  async list(): Promise<readonly PiTaskSessionRecord[]> {
    return [...this.records.values()]
  }
}
