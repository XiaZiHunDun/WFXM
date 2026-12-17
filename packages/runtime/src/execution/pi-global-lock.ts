/**
 * Process-wide turn scheduler: turns of the same project run FIFO, and at most
 * `maxConcurrent` turns run across projects. User-facing admission already
 * rejects over-limit tasks; waiting here only covers internal callers such as
 * task-layer subagents that share their parent's project.
 */
export class GlobalAgentLock {
  private readonly tails = new Map<string, Promise<void>>()
  private readonly slotQueue: (() => void)[] = []
  private readonly activeTasks = new Set<string>()
  private activeCount = 0

  constructor(
    public readonly name = "pi-agent-global",
    private readonly maxConcurrent = 1,
  ) {}

  get activeTaskId(): string | null {
    let last: string | null = null
    for (const taskId of this.activeTasks) last = taskId
    return last
  }

  get queueLength(): number {
    return this.slotQueue.length
  }

  async run<T>(taskId: string, fn: () => Promise<T>, projectId = ""): Promise<T> {
    const key = projectId || "__global__"
    const previous = this.tails.get(key) ?? Promise.resolve()
    let releaseProject: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      releaseProject = resolve
    })
    const tail = previous.then(() => gate)
    this.tails.set(key, tail)
    await previous
    const waitingForSlot = this.acquireSlot()
    if (waitingForSlot !== null) await waitingForSlot
    this.activeTasks.add(taskId)
    try {
      return await fn()
    } finally {
      this.activeTasks.delete(taskId)
      this.releaseSlot()
      releaseProject()
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }

  private acquireSlot(): Promise<void> | null {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1
      return null
    }
    return new Promise<void>((resolve) => {
      this.slotQueue.push(resolve)
    })
  }

  private releaseSlot(): void {
    const next = this.slotQueue.shift()
    if (next) next()
    else this.activeCount -= 1
  }
}
