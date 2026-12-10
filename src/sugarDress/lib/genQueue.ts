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
      if (controller.signal.aborted) return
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

const isDirectRun = String(
  (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? '',
).includes('genQueue')
if (isDirectRun) {
  const queue = new GenQueue()
  let started = 0 as number
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const first = queue.push('A', async () => {
    started += 1
    await gate
  })
  const second = queue.push('B', async () => {
    if (started !== 1) throw new Error('overlap')
    started += 1
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  const tickets = queue.tickets()
  if (
    tickets.length !== 2 ||
    tickets[0]?.status !== 'processing' ||
    tickets[0]?.label !== 'A' ||
    tickets[1]?.status !== 'pending' ||
    started !== 1
  ) {
    throw new Error('queue')
  }
  release()
  await first
  await second
  const failed = new GenQueue()
  let ran = 0
  const bad = failed.push('bad', async () => {
    ran += 1
    throw new Error('x')
  })
  const next = failed.push('next', async () => {
    ran += 1
  })
  await bad.catch(() => undefined)
  await next
  if ((started as number) !== 2 || queue.tickets().length !== 0 || (ran as number) !== 2 || failed.tickets().length !== 0) {
    throw new Error('queue done')
  }

  const skipped = new GenQueue()
  let releaseHold = () => {}
  const holdGate = new Promise<void>((resolve) => {
    releaseHold = resolve
  })
  let pendingRan = false
  const hold = skipped.push('hold', async () => {
    await holdGate
  })
  const pend = skipped.push('pend', async () => {
    pendingRan = true
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  const pendId = skipped.tickets().find((ticket) => ticket.label === 'pend')?.id
  if (!pendId || skipped.tickets()[0]?.label !== 'hold') throw new Error('pend id')
  skipped.cancel(pendId)
  if (skipped.tickets().some((ticket) => ticket.id === pendId)) throw new Error('pend stayed')
  releaseHold()
  await hold
  await pend
  if (pendingRan || skipped.tickets().length !== 0) throw new Error('pend ran')

  const live = new GenQueue()
  let sawAbort = false
  const running = live.push(
    'run',
    (signal) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          sawAbort = true
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      }),
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  const runId = live.tickets()[0]?.id
  if (!runId || live.tickets()[0]?.status !== 'processing') throw new Error('run ticket')
  const other = live.push('other', async () => {
    if (!sawAbort) throw new Error('other started first')
  })
  live.cancel(runId)
  if (live.tickets().some((ticket) => ticket.id !== runId && ticket.status === 'processing' && !sawAbort)) {
    throw new Error('wrong job')
  }
  await running.catch(() => undefined)
  await other
  if (!sawAbort || live.tickets().length !== 0) throw new Error('abort')
  console.log('genQueue ok')
}
