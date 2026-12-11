import { Cron } from 'croner'
import { and, eq, inArray, isNull, lt, lte } from 'drizzle-orm'
import type { Logger } from 'pino'
import type { Clock } from '../clock.js'
import type { AccountConfig } from '../config/schema.js'
import type { Db } from '../db/client.js'
import type { AccountTables } from '../db/schema/account.js'
import type { RuleEvent } from '../events/types.js'
import type { Executor } from '../executor/executor.js'
import type { PlannedAction } from '../gate/types.js'
import { newId } from '../ids.js'
import type { EventStore } from '../store/events.js'
import type { CompiledRule, Outcome, RememberFactEffect, RuleTrace } from './engine.js'
import { type RuleRunner, syntheticEvent } from './runner.js'

export type JobRow = AccountTables['scheduledJobs']['$inferSelect']

export interface SchedulerDeps {
  db: Db
  tables: AccountTables
  account: AccountConfig
  runner: RuleRunner
  executor: Executor
  events: EventStore
  clock: Clock
  log: Logger
  /** Poll interval; 0 runs no loop, so tests drive `tick()` themselves. */
  pollMs?: number
}

export const DEFAULT_POLL_MS = 2000
export const CLAIM_BATCH = 50
export const RETRY_DELAY_MS = 60_000
export const MAX_ATTEMPTS = 3
/** A claim older than this belongs to a runtime that died mid-firing; the job goes back to pending. */
export const STALE_CLAIM_MS = 5 * 60_000

// ---------------------------------------------------------------------------------------------
// Cron in an IANA zone with the PRD §13 DST rules

/** UTC offset of `zone` at instant `d`, in milliseconds. */
export function zoneOffsetMs(d: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(d)
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value)
  const wall = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'))
  return wall - Math.floor(d.getTime() / 1000) * 1000
}

/** The UTC instants whose wall clock in `zone` reads `nominal` (a wall-clock time encoded as a UTC date): one, two in a repeated hour, none in a gap. */
function instantsOf(nominal: Date, zone: string): Date[] {
  const day = 86_400_000
  const offsets = [
    ...new Set([
      zoneOffsetMs(new Date(nominal.getTime() - day), zone),
      zoneOffsetMs(new Date(nominal.getTime() + day), zone),
    ]),
  ]
  return offsets
    .map((o) => new Date(nominal.getTime() - o))
    .filter((u, i) => zoneOffsetMs(u, zone) === offsets[i])
    .sort((a, b) => a.getTime() - b.getTime())
}

/** First instant at or after a DST gap: where the zone's offset becomes the post-transition one (minute resolution). */
function gapEnd(nominal: Date, zone: string): Date {
  const day = 86_400_000
  const before = zoneOffsetMs(new Date(nominal.getTime() - day), zone)
  const after = zoneOffsetMs(new Date(nominal.getTime() + day), zone)
  let lo = nominal.getTime() - after // still on the old offset
  let hi = nominal.getTime() - before // already on the new offset
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 2 / 60_000) * 60_000
    if (zoneOffsetMs(new Date(mid), zone) === after) hi = mid
    else lo = mid
  }
  return new Date(hi)
}

/**
 * Next run of a 5-field cron strictly after `from`, in `zone`. Croner iterates the pattern in nominal
 * (zone-less) time; converting each nominal hit here gives the PRD §13 rules: a wall-clock time inside
 * a DST gap fires at the first valid instant, one in a repeated hour fires at both occurrences.
 * Null when the pattern has no further run.
 */
export function nextCronRun(pattern: string, zone: string, from: Date): Date | null {
  const cron = new Cron(pattern, { timezone: 'UTC' })
  const fromNominal = new Date(from.getTime() + zoneOffsetMs(from, zone))
  let nominal = cron.nextRun(new Date(fromNominal.getTime() - 1))
  for (let i = 0; nominal && i < 1000; i++) {
    const hits = instantsOf(nominal, zone)
    const hit = (hits.length ? hits : [gapEnd(nominal, zone)]).find((u) => u > from)
    if (hit) return hit
    nominal = cron.nextRun(nominal)
  }
  return null
}

// ---------------------------------------------------------------------------------------------

type CronPayload = { cron: string; timezone: string; attempts?: number }
type DelayedPayload = {
  index: number
  attempts?: number
  planned?: PlannedAction
  effect?: RememberFactEffect
}

/**
 * Per-account driver of `scheduled_jobs` (design §3, T29): keeps one pending `cron` row per active
 * cron rule, claims due rows with `for update skip locked` so several runtimes never fire one job
 * twice, and fires each kind through the rule runner or the executor.
 */
export class Scheduler {
  private readonly log: Logger
  private readonly pollMs: number
  private stopped = true
  private loop: Promise<void> | null = null
  private timer: NodeJS.Timeout | null = null
  private wake: (() => void) | null = null
  private seen: CompiledRule[] | null = null

  constructor(private readonly d: SchedulerDeps) {
    this.log = d.log.child({ component: 'scheduler', account: d.account.id })
    this.pollMs = d.pollMs ?? DEFAULT_POLL_MS
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.reconcile()
    if (this.pollMs > 0) this.loop = this.runLoop()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.wake?.()
    await this.loop
    this.loop = null
  }

  private async runLoop() {
    while (!this.stopped) {
      try {
        await this.tick()
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'scheduler tick failed')
      }
      if (!this.stopped)
        await new Promise<void>((resolve) => {
          this.wake = resolve
          this.timer = setTimeout(resolve, this.pollMs)
          this.timer.unref()
        })
    }
  }

  /** One poll: reconcile cron rows when the rule set changed, release stale claims, claim and fire due jobs. */
  async tick(): Promise<number> {
    await this.reconcile()
    const { scheduledJobs } = this.d.tables
    const now = this.d.clock.now()
    await this.d.db
      .update(scheduledJobs)
      .set({ claimedAt: null })
      .where(lt(scheduledJobs.claimedAt, new Date(now.getTime() - STALE_CLAIM_MS)))
    const due = this.d.db
      .select({ id: scheduledJobs.id })
      .from(scheduledJobs)
      .where(and(lte(scheduledJobs.runAt, now), isNull(scheduledJobs.claimedAt)))
      .orderBy(scheduledJobs.runAt)
      .limit(CLAIM_BATCH)
      .for('update', { skipLocked: true })
    const jobs = await this.d.db
      .update(scheduledJobs)
      .set({ claimedAt: now })
      .where(inArray(scheduledJobs.id, due))
      .returning()
    for (const job of jobs) await this.fire(job)
    return jobs.length
  }

  /** One pending cron row per active `schedule.cron` rule; rows of disabled, suspended or edited rules go. */
  async reconcile(): Promise<void> {
    const rules = await this.d.runner.loadRules()
    if (rules === this.seen) return
    this.seen = rules
    const { scheduledJobs } = this.d.tables
    const want = new Map<string, CronPayload>()
    for (const r of rules) {
      const w = r.definition.when
      if (w.event === 'schedule.cron' && w.cron !== undefined)
        want.set(r.id, { cron: w.cron, timezone: w.timezone ?? this.d.account.timezone })
    }
    const pending = await this.d.db
      .select()
      .from(scheduledJobs)
      .where(and(eq(scheduledJobs.kind, 'cron'), isNull(scheduledJobs.claimedAt)))
    for (const row of pending) {
      const w = want.get(row.ruleId)
      const p = row.payload as CronPayload
      if (w && p.cron === w.cron && p.timezone === w.timezone) {
        want.delete(row.ruleId)
        continue
      }
      await this.d.db.delete(scheduledJobs).where(eq(scheduledJobs.id, row.id))
      this.log.info({ rule: row.ruleId }, 'dropped cron job of a changed or inactive rule')
    }
    const now = this.d.clock.now()
    for (const [ruleId, w] of want) await this.insertCron(ruleId, w, now)
  }

  /** Idempotent on (rule, run_at): a replayed firing must not queue the next run twice. */
  private async insertCron(ruleId: string, w: CronPayload, after: Date) {
    const { scheduledJobs } = this.d.tables
    const runAt = nextCronRun(w.cron, w.timezone, after)
    if (!runAt) {
      this.log.warn({ rule: ruleId, cron: w.cron }, 'cron has no further run')
      return
    }
    const [dup] = await this.d.db
      .select({ id: scheduledJobs.id })
      .from(scheduledJobs)
      .where(
        and(eq(scheduledJobs.ruleId, ruleId), eq(scheduledJobs.kind, 'cron'), eq(scheduledJobs.runAt, runAt)),
      )
    if (dup) return
    await this.d.db.insert(scheduledJobs).values({
      id: newId(),
      ruleId,
      kind: 'cron',
      runAt,
      payload: { cron: w.cron, timezone: w.timezone },
      createdAt: this.d.clock.now(),
    })
  }

  private async fire(job: JobRow) {
    try {
      if (job.kind === 'cron') await this.fireCron(job)
      else if (job.kind === 'no_reply_within') await this.fireNoReply(job)
      else if (job.kind === 'delayed_action') await this.fireDelayed(job)
      else throw new Error(`unknown job kind ${job.kind}`)
      await this.d.db.delete(this.d.tables.scheduledJobs).where(eq(this.d.tables.scheduledJobs.id, job.id))
    } catch (err) {
      await this.failed(job, (err as Error).message)
    }
  }

  private async activeRule(ruleId: string): Promise<CompiledRule | undefined> {
    return (await this.d.runner.loadRules()).find((r) => r.id === ruleId)
  }

  /** FR-X1: the firing's synthetic event id is the job id, so a retried firing reuses its idempotency keys. */
  private async fireCron(job: JobRow) {
    const rule = await this.activeRule(job.ruleId)
    if (!rule) return // reconcile already dropped the rule's pending rows; this one was in flight
    const p = job.payload as CronPayload
    const e = syntheticEvent('schedule.cron', {
      id: job.id,
      accountId: this.d.account.id,
      now: job.runAt,
      chatId: rule.definition.scope.chat ?? rule.definition.scope.group ?? null,
      providerId: `cron:${job.ruleId}:${job.runAt.toISOString()}`,
    })
    await this.d.runner.fire(e, job.ruleId)
    const now = this.d.clock.now()
    await this.insertCron(job.ruleId, p, now > job.runAt ? now : job.runAt)
  }

  /** The synthetic event has the job id (FR-X1) and carries the original message's chat, sender, payload and, as `triggerEventId`, its event id, so conditions, `reply` and edit/delete cancellation see the message. */
  private async fireNoReply(job: JobRow) {
    const base = job.eventId ? await this.d.events.getById(job.eventId) : null
    if (!base) return this.trace(job, 'not_matched', 'cancelled: trigger event missing')
    if (!(await this.activeRule(job.ruleId)))
      return this.trace(job, 'not_matched', 'cancelled: rule inactive')
    if (!(await this.triggerIntact(job)))
      return this.trace(job, 'not_matched', 'cancelled: trigger message edited or deleted')
    const now = this.d.clock.now()
    const e: RuleEvent = {
      ...base,
      id: job.id,
      triggerEventId: base.id,
      type: 'schedule.no_reply_within',
      occurredAt: now,
      receivedAt: now,
      isBackfill: false,
    }
    await this.d.runner.fire(e, job.ruleId)
  }

  /** FR-X4: the stored action runs only while its trigger message is unchanged. */
  private async fireDelayed(job: JobRow) {
    const p = job.payload as DelayedPayload
    if (!(await this.activeRule(job.ruleId)))
      return this.trace(job, 'not_matched', 'cancelled: rule inactive')
    if (!(await this.triggerIntact(job)))
      return this.trace(job, 'not_matched', 'cancelled: trigger message edited or deleted')
    if (p.planned) await this.d.executor.submit(p.planned)
    else if (p.effect)
      await this.d.runner.rememberFact({
        ...p.effect,
        expiresAt: p.effect.expiresAt ? new Date(p.effect.expiresAt) : null,
      })
    else throw new Error('delayed_action job without an action')
    await this.trace(job, 'matched', 'delayed action fired')
  }

  private async triggerIntact(job: JobRow): Promise<boolean> {
    if (!job.eventId) return true
    const { messages } = this.d.tables
    const [msg] = await this.d.db
      .select({ bodyHash: messages.bodyHash, deletedAt: messages.deletedAt })
      .from(messages)
      .where(eq(messages.eventId, job.eventId))
    if (!msg) return true // not a message trigger: nothing to compare
    return msg.deletedAt === null && (job.bodyHash === null || msg.bodyHash === job.bodyHash)
  }

  /** Delayed actions have no evaluation of their own; their firing or cancellation is traced under the job id. */
  private async trace(job: JobRow, outcome: Outcome, reason: string) {
    const p = job.payload as DelayedPayload
    const planned = p.planned
    const trace: RuleTrace = {
      ruleId: job.ruleId,
      outcome,
      reason,
      specificity: 0,
      conditions: [],
      actions:
        p.index !== undefined
          ? [
              {
                index: p.index,
                kind: planned ? planned.kind : 'remember_fact',
                status: outcome === 'matched' ? 'planned' : 'denied',
                reason,
              },
            ]
          : [],
    }
    await this.d.db
      .insert(this.d.tables.ruleTraces)
      .values({
        eventId: job.id,
        ruleId: job.ruleId,
        outcome,
        trace,
        stateSnapshot: {
          job: { kind: job.kind, runAt: job.runAt.toISOString(), chatId: job.chatId, eventId: job.eventId },
        },
        createdAt: this.d.clock.now(),
      })
      .onConflictDoNothing()
  }

  /** Marks the rule, then releases the claim 60 s out; the third failure deletes the job and traces `error`. */
  private async failed(job: JobRow, reason: string) {
    const { scheduledJobs } = this.d.tables
    const attempts = ((job.payload as { attempts?: number }).attempts ?? 0) + 1
    this.log.error({ job: job.id, rule: job.ruleId, kind: job.kind, attempts, err: reason }, 'job failed')
    await this.d.runner.markError(job.ruleId, reason)
    if (attempts >= MAX_ATTEMPTS) {
      await this.trace(job, 'error', `gave up after ${attempts} attempts: ${reason}`)
      await this.d.db.delete(scheduledJobs).where(eq(scheduledJobs.id, job.id))
      return
    }
    await this.d.db
      .update(scheduledJobs)
      .set({
        claimedAt: null,
        runAt: new Date(this.d.clock.now().getTime() + RETRY_DELAY_MS),
        payload: { ...(job.payload as object), attempts },
      })
      .where(eq(scheduledJobs.id, job.id))
  }
}
