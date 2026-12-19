export type GenTicket = {
  id: string
  label: string
  status: 'processing' | 'pending'
}

type GenItem = {
  id: string
  label: string
  controller: AbortController
}

/** One generation at a time. Later clicks wait. */
export class GenQueue {
  items: GenItem[] = []
  onChange: () => void = () => {}
  private tail: Promise<void> = Promise.resolve()

  tickets(): GenTicket[] {
    return this.items.map((item, index) => ({
      id: item.id,
      label: item.label,
      status: index === 0 ? 'processing' : 'pending',
    }))
  }

  push(label: string, run: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const id = crypto.randomUUID()
    const controller = new AbortController()
    this.items.push({ id, label, controller })
    this.onChange()
    const job = this.tail.then(() => {
      if (controller.signal.aborted) {
        return Promise.reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }))
      }
      return run(controller.signal)
    })
    this.tail = job.then(
      () => this.finish(id),
      () => this.finish(id),
    )
    return job
  }

  /** Processing: abort that job's request. Pending: drop it so it never starts. */
  cancel(id: string) {
    const index = this.items.findIndex((item) => item.id === id)
    if (index < 0) return
    this.items[index].controller.abort()
    if (index > 0) {
      this.items = this.items.filter((item) => item.id !== id)
      this.onChange()
    }
  }

  private finish(id: string) {
    this.items = this.items.filter((item) => item.id !== id)
    this.onChange()
  }
}
