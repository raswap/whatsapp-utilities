import { eq } from 'drizzle-orm'
import pino from 'pino'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ManualClock } from '../clock.js'
import { AccountConfigSchema } from '../config/schema.js'
import { FakeConnector, textMessage } from '../connectors/fake.js'
import { provisionAccount } from '../db/provision.js'
import { tablesFor } from '../db/schema/account.js'
import { operatorRules, operatorRuleVersions } from '../db/schema/operator.js'
import type { RawEvent, StoredEvent } from '../events/types.js'
import { MemorySender, OperatorChannel } from '../operator/channel.js'
import { type AccountRuntime, createAccountRuntime } from '../runtime.js'
import { plainCodec } from '../store/codec.js'
import { createTestDatabase, type TestDatabase } from '../testing/index.js'
import { NOT_MATCHED_SUMMARY_ID, RuleRunner } from './runner.js'
import { MAX_ATTEMPTS, nextCronRun, RETRY_DELAY_MS, STALE_CLAIM_MS, zoneOffsetMs } from './scheduler.js'
import { RuleStore } from './store.js'

const log = pino({ level: 'silent' })
let tdb: TestDatabase
let n = 0
const CHAT = 'cust@s.whatsapp.net'
const ME = 'me@s.whatsapp.net'

/** A runtime over an account schema; `boot()` makes another one over the same schema (a restart or a second process). */
async function rig(timezone = 'UTC') {
  const id = `sc${++n}`
  const cfg = AccountConfigSchema.parse({
    id,
    type: 'web',
    display_name: 'Rig',
    timezone,
    business_hours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
  })
  await provisionAccount(tdb.handle, cfg)
  const clock = new ManualClock(new Date('2026-06-01T10:00:00Z')) // Monday, in business hours
  const memory = new MemorySender()
  const operator = new OperatorChannel({
    config: {
      numbers: [],
      channels: [],
      rate_limit_per_minute: 100,
      digest_after: 10,
      digest_window_minutes: 1,
    },
    env: {},
    log,
    clock,
    extraSenders: [memory],
  })
  const globalRules = new RuleStore(
    tdb.handle.db,
    { rules: operatorRules, ruleVersions: operatorRuleVersions },
    { accountId: null, clock },
  )
  for (const g of await globalRules.list()) if (g.enabled) await globalRules.disable(g.id)
  const boot = async () => {
    const connector = new FakeConnector(id)
    const rt: AccountRuntime = createAccountRuntime({
      handle: tdb.handle,
      config: cfg,
      connector,
      codec: plainCodec,
      clock,
      log,
      operator,
      globalRules,
      sleep: async () => undefined,
      schedulerPollMs: 0,
    })
    await rt.start()
    const emit = async (raw: RawEvent) => {
      await connector.emit(raw)
      await rt.pipeline.drained()
      return (await rt.pipeline.events.listAfter(0, 1000)).find(
        (e) => e.providerId === raw.providerId,
      ) as StoredEvent
    }
    let k = 0
    const say = (body: string, over: Partial<RawEvent> = {}) =>
      emit(
        textMessage({
          chatId: CHAT,
          senderJid: CHAT,
          providerId: `${id}-${Date.now()}-${k++}`,
          body,
          occurredAt: clock.now(),
          identityHints: [{ jid: CHAT, kind: 'phone', pushName: 'Asha' }],
          ...over,
        }),
      )
    const reply = (body: string) => say(body, { type: 'message.sent', senderJid: ME, isFromMe: true })
    const edit = (e: StoredEvent, body: string) =>
      emit({
        type: 'message.edited',
        chatId: e.chatId as string,
        senderJid: CHAT,
        providerId: e.providerId as string,
        occurredAt: clock.now(),
        isFromMe: false,
        source: 'live',
        payload: { body },
      })
    const del = (e: StoredEvent) =>
      emit({
        type: 'message.deleted',
        chatId: e.chatId as string,
        senderJid: CHAT,
        providerId: e.providerId as string,
        occurredAt: clock.now(),
        isFromMe: false,
        source: 'live',
        payload: {},
      })
    return { rt, connector, say, reply, edit, del }
  }
  const first = await boot()
  const tables = tablesFor(first.rt.schemaName)
  const jobs = () => tdb.handle.db.select().from(tables.scheduledJobs).orderBy(tables.scheduledJobs.runAt)
  const traces = (eventId: string) =>
    tdb.handle.db.select().from(tables.ruleTraces).where(eq(tables.ruleTraces.eventId, eventId))
  const save = (ruleId: string, body: string, scope = '') =>
    first.rt.rules.save(
      ruleId,
      `id: ${ruleId}\nenabled: true\nscope:\n  account: ${id}\n${scope}${body}`,
      'test',
    )
  return { id, cfg, clock, memory, globalRules, tables, jobs, traces, save, boot, ...first }
}

beforeAll(async () => {
  tdb = await createTestDatabase()
})
afterAll(() => tdb.drop())

describe('cron in an IANA zone (PRD §13 Timezone)', () => {
  const berlin = (p: string, from: string) => nextCronRun(p, 'Europe/Berlin', new Date(from))?.toISOString()

  it('fires a DST gap time at the next valid instant (Europe/Berlin 2026-03-29)', () => {
    // 02:30 does not exist on 2026-03-29; clocks jump 02:00 → 03:00 CEST at 01:00Z.
    expect(berlin('30 2 * * *', '2026-03-28T12:00:00Z')).toBe('2026-03-29T01:00:00.000Z')
    expect(berlin('30 2 * * *', '2026-03-29T01:00:00Z')).toBe('2026-03-30T00:30:00.000Z')
    expect(berlin('0 2 * * *', '2026-03-28T12:00:00Z')).toBe('2026-03-29T01:00:00.000Z')
    // Hourly: the missing 02:00 collapses onto 03:00 CEST, which fires once, not twice.
    expect(berlin('0 * * * *', '2026-03-29T00:00:00Z')).toBe('2026-03-29T01:00:00.000Z')
    expect(berlin('0 * * * *', '2026-03-29T01:00:00Z')).toBe('2026-03-29T02:00:00.000Z')
  })

  it('fires a repeated hour at both occurrences (Europe/Berlin 2026-10-25)', () => {
    // 02:30 happens twice: 02:30 CEST (00:30Z) and 02:30 CET (01:30Z).
    expect(berlin('30 2 * * *', '2026-10-24T12:00:00Z')).toBe('2026-10-25T00:30:00.000Z')
    expect(berlin('30 2 * * *', '2026-10-25T00:30:00Z')).toBe('2026-10-25T01:30:00.000Z')
    expect(berlin('30 2 * * *', '2026-10-25T01:30:00Z')).toBe('2026-10-26T01:30:00.000Z')
    const hourly: string[] = []
    let from = '2026-10-24T23:30:00Z'
    for (let i = 0; i < 4; i++) {
      from = berlin('0 * * * *', from) as string
      hourly.push(from)
    }
    expect(hourly).toEqual([
      '2026-10-25T00:00:00.000Z',
      '2026-10-25T01:00:00.000Z',
      '2026-10-25T02:00:00.000Z',
      '2026-10-25T03:00:00.000Z',
    ])
  })

  it('is strictly after `from`, honours the zone, and returns null for a pattern with no run', () => {
    expect(nextCronRun('0 9 * * *', 'UTC', new Date('2026-06-01T09:00:00Z'))?.toISOString()).toBe(
      '2026-06-02T09:00:00.000Z',
    )
    expect(nextCronRun('0 9 * * *', 'Asia/Tokyo', new Date('2026-06-01T09:00:00Z'))?.toISOString()).toBe(
      '2026-06-02T00:00:00.000Z',
    )
    expect(nextCronRun('0 0 30 2 *', 'UTC', new Date('2026-06-01T00:00:00Z'))).toBeNull()
    expect(zoneOffsetMs(new Date('2026-06-01T00:00:00Z'), 'Asia/Kolkata')).toBe(19_800_000)
    expect(zoneOffsetMs(new Date('2026-06-01T00:00:00Z'), 'America/New_York')).toBe(-4 * 3_600_000)
  })
})

describe('scheduler (design §8 PR 3)', () => {
  it('FR-X4: a delayed action survives a restart at 2 min and fires at 5 min; editing the trigger at 3 min cancels it', async () => {
    const r = await rig()
    await r.save(
      'later',
      'when:\n  event: message.received\nactions:\n  - schedule:\n      after: 5m\n      action:\n        send_message:\n          text: "Still there, {{contact.display_name}}?"\npolicy:\n  approval: auto\n',
    )
    const e = await r.say('hello?')
    expect(await r.jobs()).toMatchObject([{ kind: 'delayed_action', eventId: e.id, claimedAt: null }])
    r.clock.advance(2 * 60_000)
    await r.rt.stop()
    const second = await r.boot() // restart over the same schema
    expect(await second.rt.scheduler.tick()).toBe(0)
    r.clock.advance(3 * 60_000)
    expect(await second.rt.scheduler.tick()).toBe(1)
    expect(second.connector.sends.map((s) => s.cmd.kind)).toEqual(['send_message'])
    expect(await r.rt.executor.actions.list({ state: 'sent' })).toMatchObject([
      { kind: 'send_message', idempotencyKey: `rule:later:${e.id}:0`, eventId: e.id },
    ])
    const [job] = await r.jobs()
    expect(job).toBeUndefined()
    const fired = (await tdb.handle.db.select().from(r.tables.ruleTraces)).find(
      (t) => t.ruleId === 'later' && t.eventId !== e.id,
    )
    expect(fired).toMatchObject({
      outcome: 'matched',
      trace: {
        reason: 'delayed action fired',
        actions: [{ index: 0, kind: 'send_message', status: 'planned' }],
      },
      stateSnapshot: { job: { kind: 'delayed_action', eventId: e.id, chatId: CHAT } },
    })

    // Edit at 3 min: the job goes; nothing fires at 5 min.
    r.clock.advance(60_000)
    const e2 = await second.say('second question')
    expect(await r.jobs()).toHaveLength(1)
    r.clock.advance(3 * 60_000)
    await second.edit(e2, 'second question, edited')
    expect(await r.jobs()).toEqual([])
    r.clock.advance(2 * 60_000)
    expect(await second.rt.scheduler.tick()).toBe(0)
    expect(second.connector.sends).toHaveLength(1)

    // Fire-time check: a job whose body hash no longer matches, or whose message was deleted, is cancelled and traced.
    r.clock.advance(60_000)
    const e3 = await second.say('third')
    const [j3] = await r.jobs()
    await tdb.handle.db
      .update(r.tables.scheduledJobs)
      .set({ bodyHash: 'stale' })
      .where(eq(r.tables.scheduledJobs.id, j3?.id as string))
    r.clock.advance(5 * 60_000)
    expect(await second.rt.scheduler.tick()).toBe(1)
    expect(await r.traces(j3?.id as string)).toMatchObject([
      { outcome: 'not_matched', trace: { reason: 'cancelled: trigger message edited or deleted' } },
    ])
    expect(await r.traces(e3.id)).toMatchObject([{ ruleId: 'later', outcome: 'matched' }])
    const e4 = await second.say('fourth')
    const [j4] = await r.jobs()
    await second.rt.rules.disable('later')
    await tdb.handle.db
      .update(r.tables.messages)
      .set({ deletedAt: r.clock.now() })
      .where(eq(r.tables.messages.eventId, e4.id))
    r.clock.advance(5 * 60_000)
    await second.rt.scheduler.tick()
    expect(await r.traces(j4?.id as string)).toMatchObject([
      { trace: { reason: 'cancelled: rule inactive' } },
    ])
    expect(second.connector.sends).toHaveLength(1)
    await second.rt.stop()
  })

  it('fires a delayed remember_fact and ignores a job with nothing to run after three attempts', async () => {
    const r = await rig()
    await r.save(
      'memo',
      'when:\n  event: message.received\nactions:\n  - schedule:\n      after: 1m\n      action:\n        remember_fact: { key: nudged, value: "yes", ttl: 1h, subject: chat }\n',
    )
    const e = await r.say('hi')
    const [job] = await r.jobs()
    expect(job?.payload).toMatchObject({ index: 0, effect: { kind: 'remember_fact', key: 'nudged' } })
    // A second job for the same rule with an empty payload: the scheduler cannot run it.
    await tdb.handle.db.insert(r.tables.scheduledJobs).values({
      id: 'broken',
      ruleId: 'memo',
      kind: 'delayed_action',
      runAt: r.clock.now(),
      chatId: CHAT,
      eventId: e.id,
      payload: { index: 1 },
      createdAt: r.clock.now(),
    })
    r.clock.advance(60_000)
    expect(await r.rt.scheduler.tick()).toBe(2)
    const facts = await tdb.handle.db.select().from(r.tables.facts)
    expect(facts).toMatchObject([
      {
        subjectType: 'chat',
        key: 'nudged',
        value: 'yes',
        expiresAt: new Date(e.occurredAt.getTime() + 3_600_000),
      },
    ])
    // Attempt 1 released the claim 60 s out and counted an error on the rule.
    let [broken] = await r.jobs()
    expect(broken).toMatchObject({
      id: 'broken',
      claimedAt: null,
      runAt: new Date(r.clock.now().getTime() + RETRY_DELAY_MS),
      payload: { index: 1, attempts: 1 },
    })
    expect((await r.rt.rules.get('memo'))?.errorCount).toBe(1)
    expect(await r.rt.scheduler.tick()).toBe(0) // not due yet
    for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
      r.clock.advance(RETRY_DELAY_MS)
      expect(await r.rt.scheduler.tick()).toBe(1)
    }
    ;[broken] = await r.jobs()
    expect(broken).toBeUndefined()
    expect((await r.rt.rules.get('memo'))?.errorCount).toBe(MAX_ATTEMPTS)
    expect(await r.traces('broken')).toMatchObject([
      {
        ruleId: 'memo',
        outcome: 'error',
        trace: {
          reason: `gave up after ${MAX_ATTEMPTS} attempts: delayed_action job without an action`,
          actions: [{ index: 1, kind: 'remember_fact', status: 'denied' }],
        },
      },
    ])
    // A job of a rule that no longer exists fails quietly: no store to mark, and an unknown kind is an error too.
    await tdb.handle.db.insert(r.tables.scheduledJobs).values({
      id: 'ghostly',
      ruleId: 'ghost',
      kind: 'weird',
      runAt: r.clock.now(),
      payload: {},
      createdAt: r.clock.now(),
    })
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      expect(await r.rt.scheduler.tick()).toBe(1)
      r.clock.advance(RETRY_DELAY_MS)
    }
    expect(await r.jobs()).toEqual([])
    expect(await r.traces('ghostly')).toMatchObject([{ outcome: 'error', trace: { actions: [] } }])
    // A claim older than STALE_CLAIM_MS belongs to a dead runtime: the job is released and fires.
    await tdb.handle.db.insert(r.tables.scheduledJobs).values({
      id: 'stale',
      ruleId: 'memo',
      kind: 'delayed_action',
      runAt: new Date(r.clock.now().getTime() - STALE_CLAIM_MS - 120_000),
      claimedAt: new Date(r.clock.now().getTime() - STALE_CLAIM_MS - 60_000),
      chatId: CHAT,
      eventId: e.id,
      payload: { index: 0, effect: (job?.payload as { effect: unknown } | undefined)?.effect },
      createdAt: r.clock.now(),
    })
    expect(await r.rt.scheduler.tick()).toBe(1)
    expect(await r.traces('stale')).toMatchObject([{ outcome: 'matched' }])
    await r.rt.stop()
  })

  it('no_reply_within arms on an inbound message, is cancelled by the next inbound one but not by our reply, and fires with the original event', async () => {
    const r = await rig()
    await r.save(
      'unanswered',
      'when:\n  event: schedule.no_reply_within\n  no_reply_within: 10m\n  keywords: [help]\nactions:\n  - set_label: unanswered\n  - send_message:\n      text: "Re: {{message.body}}"\n      reply: true\npolicy:\n  approval: auto\n',
    )
    const first = await r.say('I need help')
    expect(await r.jobs()).toMatchObject([
      {
        kind: 'no_reply_within',
        ruleId: 'unanswered',
        chatId: CHAT,
        eventId: first.id,
        runAt: new Date(first.occurredAt.getTime() + 600_000),
      },
    ])
    expect((await r.jobs())[0]?.bodyHash).toMatch(/^[0-9a-f]{64}$/)
    // Our own reply does not cancel (FR-X4 names the counterparty), a later counterparty message does.
    r.clock.advance(60_000)
    await r.reply('one moment')
    expect((await r.jobs()).map((j) => j.eventId)).toEqual([first.id])
    r.clock.advance(60_000)
    const second = await r.say('still waiting, help!')
    expect((await r.jobs()).map((j) => j.eventId)).toEqual([second.id])
    // A replayed event (restart before the dispatch watermark moved) keeps its own job and adds no second one.
    await new RuleRunner({
      db: tdb.handle.db,
      tables: r.tables,
      account: r.cfg,
      chats: r.rt.pipeline.chats,
      messages: r.rt.pipeline.messages,
      identities: r.rt.pipeline.identities,
      executor: r.rt.executor,
      rules: r.rt.rules,
      clock: r.clock,
      log,
    }).handle(second)
    expect((await r.jobs()).map((j) => j.eventId)).toEqual([second.id])
    const [armed] = await r.jobs()
    r.clock.advance(10 * 60_000)
    expect(await r.rt.scheduler.tick()).toBe(1)
    expect(await r.jobs()).toEqual([])
    // The firing is traced under the job id (FR-X1 synthetic event) and points back at the message.
    expect(await r.traces(second.id)).toMatchObject([{ ruleId: NOT_MATCHED_SUMMARY_ID }])
    const ts = await r.traces(armed?.id as string)
    expect(ts.map((t) => [t.ruleId, t.outcome])).toEqual([['unanswered', 'matched']])
    expect(ts[0]?.stateSnapshot).toMatchObject({ triggerEventId: second.id })
    expect(ts[0]?.trace).toMatchObject({
      conditions: [{ name: 'keywords', passed: true, detail: 'help' }],
      actions: [
        { index: 0, kind: 'set_label', status: 'planned' },
        { index: 1, kind: 'send_message', status: 'planned' },
      ],
    })
    const sent = await r.rt.executor.actions.list({ state: 'sent' })
    // Keys use the firing's id; the action row binds to the message so an edit still cancels it (FR-X4).
    expect(sent.map((a) => [a.idempotencyKey, a.eventId]).sort()).toEqual([
      [`rule:unanswered:${armed?.id}:0`, second.id],
      [`rule:unanswered:${armed?.id}:1`, second.id],
    ])
    expect(sent.find((a) => a.kind === 'send_message')?.payload).toMatchObject({
      text: 'Re: still waiting, help!',
      quotedProviderId: second.providerId,
    })
    // Conditions are evaluated when the job fires: a message without the keyword arms a job that then does not match.
    r.clock.advance(60_000)
    const third = await r.say('thanks anyway')
    const [quiet] = await r.jobs()
    expect(quiet?.eventId).toBe(third.id)
    r.clock.advance(10 * 60_000)
    expect(await r.rt.scheduler.tick()).toBe(1)
    expect(await r.rt.executor.actions.list()).toHaveLength(2)
    // explain_event (PR 4) can answer "why didn't it fire": the miss is traced under the job id.
    expect(await r.traces(quiet?.id as string)).toMatchObject([
      { ruleId: NOT_MATCHED_SUMMARY_ID, trace: { rules: [{ ruleId: 'unanswered', reason: 'conditions' }] } },
    ])
    // Deleting the trigger cancels its job before it fires; a job whose event is gone is traced and dropped.
    r.clock.advance(60_000)
    const fourth = await r.say('help again')
    await r.del(fourth)
    expect(await r.jobs()).toEqual([])
    expect(third.id).not.toBe(fourth.id)
    await tdb.handle.db.insert(r.tables.scheduledJobs).values([
      {
        id: 'orphan',
        ruleId: 'unanswered',
        kind: 'no_reply_within',
        runAt: r.clock.now(),
        chatId: CHAT,
        eventId: 'gone',
        payload: {},
        createdAt: r.clock.now(),
      },
      {
        id: 'edited',
        ruleId: 'unanswered',
        kind: 'no_reply_within',
        runAt: r.clock.now(),
        chatId: CHAT,
        eventId: fourth.id,
        bodyHash: 'other',
        payload: {},
        createdAt: r.clock.now(),
      },
    ])
    expect(await r.rt.scheduler.tick()).toBe(2)
    expect(await r.traces('orphan')).toMatchObject([
      { trace: { reason: 'cancelled: trigger event missing' } },
    ])
    expect(await r.traces('edited')).toMatchObject([
      { trace: { reason: 'cancelled: trigger message edited or deleted' } },
    ])
    await r.rt.rules.disable('unanswered')
    await tdb.handle.db.insert(r.tables.scheduledJobs).values({
      id: 'off',
      ruleId: 'unanswered',
      kind: 'no_reply_within',
      runAt: r.clock.now(),
      chatId: CHAT,
      eventId: third.id,
      payload: {},
      createdAt: r.clock.now(),
    })
    await r.rt.scheduler.tick()
    expect(await r.traces('off')).toMatchObject([{ trace: { reason: 'cancelled: rule inactive' } }])
    await r.rt.stop()
  })

  it('cron: reconciles rows on enable, disable and edit, fires in the account zone with a rule override, and inserts the next run', async () => {
    const r = await rig('Europe/Berlin')
    await r.save(
      'digest',
      'when:\n  event: schedule.cron\n  cron: "0 9 * * *"\nactions:\n  - notify_operator:\n      title: "Digest"\n      text: "{{now.date}} {{now.time}} {{event.type}}"\n',
    )
    await r.rt.scheduler.tick()
    const [row] = await r.jobs()
    expect(row).toMatchObject({
      kind: 'cron',
      ruleId: 'digest',
      runAt: new Date('2026-06-02T07:00:00Z'), // 09:00 CEST
      payload: { cron: '0 9 * * *', timezone: 'Europe/Berlin' },
      chatId: null,
      eventId: null,
    })
    await r.rt.rules.disable('digest')
    await r.rt.scheduler.tick()
    expect(await r.jobs()).toEqual([])
    await r.rt.rules.enable('digest')
    await r.rt.scheduler.tick()
    expect(await r.jobs()).toHaveLength(1)
    // Editing the rule replaces the row; a rule-level zone wins over the account's.
    r.clock.advance(1000) // the store stamp is max(updated_at): a manual clock must move for the edit to show
    await r.save(
      'digest',
      'when:\n  event: schedule.cron\n  cron: "0 9 * * *"\n  timezone: Asia/Tokyo\nactions:\n  - notify_operator:\n      title: "Digest"\n      text: "{{now.date}} {{now.time}} {{event.type}}"\n',
    )
    await r.rt.scheduler.tick()
    expect(await r.jobs()).toMatchObject([
      { runAt: new Date('2026-06-02T00:00:00Z'), payload: { timezone: 'Asia/Tokyo' } },
    ])
    // A pattern with no run leaves no row (and no crash).
    await r.save(
      'never',
      'when:\n  event: schedule.cron\n  cron: "0 0 30 2 *"\nactions:\n  - set_label: never\n',
    )
    await r.rt.scheduler.tick()
    expect((await r.jobs()).map((j) => j.ruleId)).toEqual(['digest'])
    await r.rt.rules.remove('never')

    r.clock.set(new Date('2026-06-02T00:00:00Z'))
    const [due] = await r.jobs()
    expect(await r.rt.scheduler.tick()).toBe(1)
    expect(r.memory.messages.at(-1)).toMatchObject({
      title: 'Digest',
      body: '2026\\-06\\-02 02:00 schedule\\.cron', // 00:00Z is 02:00 in Berlin; Markdown-escaped for the operator channel
    })
    const ts = await r.traces(due?.id as string)
    expect(ts).toMatchObject([{ ruleId: 'digest', outcome: 'matched' }])
    const sent = await r.rt.executor.actions.list({ state: 'sent' })
    expect(sent).toMatchObject([{ kind: 'notify_operator', idempotencyKey: `rule:digest:${due?.id}:0` }])
    expect(await r.jobs()).toMatchObject([{ ruleId: 'digest', runAt: new Date('2026-06-03T00:00:00Z') }])
    expect((await r.jobs())[0]?.id).not.toBe(due?.id)
    // FR-X1: replaying the firing (the row comes back as if the delete had failed) reuses the idempotency keys.
    await tdb.handle.db
      .insert(r.tables.scheduledJobs)
      .values({ ...(due as NonNullable<typeof due>), claimedAt: null })
    expect(await r.rt.scheduler.tick()).toBe(1)
    expect(await r.rt.executor.actions.list()).toHaveLength(1)
    expect(await r.jobs()).toHaveLength(1)
    await r.rt.stop()
  })

  it('cron: a repeated hour fires twice in Europe/Berlin, scope.chat names the chat, and two schedulers never fire one job twice', async () => {
    const r = await rig('Europe/Berlin')
    r.clock.set(new Date('2026-10-24T12:00:00Z'))
    await r.say('warm up') // the chat exists and has written first
    await r.save(
      'night',
      'when:\n  event: schedule.cron\n  cron: "30 2 * * *"\nactions:\n  - send_message:\n      text: "night check {{now.time}}"\npolicy:\n  approval: auto\n  quiet_hours_override: true\n',
      `  chat: ${CHAT}\n`,
    )
    const other = await r.boot()
    await r.rt.scheduler.tick()
    expect(await r.jobs()).toMatchObject([{ runAt: new Date('2026-10-25T00:30:00Z') }])
    r.clock.set(new Date('2026-10-25T00:30:00Z'))
    const fired = await Promise.all([r.rt.scheduler.tick(), other.rt.scheduler.tick()])
    expect(fired.reduce((a, b) => a + b, 0)).toBe(1)
    expect(await r.jobs()).toMatchObject([{ runAt: new Date('2026-10-25T01:30:00Z') }])
    r.clock.set(new Date('2026-10-25T01:30:00Z'))
    expect(
      (await Promise.all([other.rt.scheduler.tick(), r.rt.scheduler.tick()])).reduce((a, b) => a + b),
    ).toBe(1)
    expect(await r.jobs()).toMatchObject([{ runAt: new Date('2026-10-26T01:30:00Z') }])
    const sends = [...r.connector.sends, ...other.connector.sends].filter(
      (s) => s.cmd.kind === 'send_message',
    )
    expect(sends).toHaveLength(2)
    const actions = await r.rt.executor.actions.list({ state: 'sent' })
    expect(actions.filter((a) => a.kind === 'send_message').map((a) => a.chatId)).toEqual([CHAT, CHAT])
    const providerIds = (await tdb.handle.db.select().from(r.tables.ruleTraces))
      .filter((t) => t.ruleId === 'night')
      .map((t) => (t.stateSnapshot as { now: string }).now)
      .sort()
    expect(providerIds).toEqual(['2026-10-25T00:30:00.000Z', '2026-10-25T01:30:00.000Z'])
    await other.rt.stop()
    await r.rt.stop()
  })

  it('manual trigger through the runtime: synthetic event, optional chat and base event; unknown rule or event rejects', async () => {
    const r = await rig()
    await r.save(
      'ping',
      'when:\n  event: manual\nactions:\n  - send_message:\n      text: "ping {{message.body}}"\n  - set_label: pinged\npolicy:\n  approval: auto\n',
    )
    const base = await r.say('hello')
    const bare = await r.rt.trigger('ping', { chatId: CHAT })
    expect(bare.traces).toMatchObject([{ ruleId: 'ping', outcome: 'matched' }])
    expect(await r.traces(bare.eventId)).toHaveLength(1)
    r.clock.advance(60_000) // past the per-chat send interval
    const based = await r.rt.trigger('ping', { eventId: base.id })
    expect(based.eventId).not.toBe(bare.eventId)
    const sent = await r.rt.executor.actions.list({ state: 'sent' })
    expect(
      sent
        .filter((a) => a.kind === 'send_message')
        .map((a) => [a.chatId, (a.payload as { text: string }).text]),
    ).toEqual([
      [CHAT, 'ping '],
      [CHAT, 'ping hello'],
    ])
    expect(sent.map((a) => a.idempotencyKey)).toContain(`rule:ping:${based.eventId}:0`)
    // Scope-skipped: a chat-less firing of a chat-scoped rule is traced as skipped, not matched.
    await r.save('scoped', 'when:\n  event: manual\nactions:\n  - set_label: x\n', `  chat: ${CHAT}\n`)
    const skipped = await r.rt.trigger('scoped')
    expect(skipped.traces).toEqual([])
    expect(await r.traces(skipped.eventId)).toMatchObject([
      { ruleId: NOT_MATCHED_SUMMARY_ID, trace: { rules: [{ ruleId: 'scoped', reason: 'scope' }] } },
    ])
    await expect(r.rt.trigger('nope')).rejects.toThrow('rule nope is not enabled')
    await expect(r.rt.trigger('ping', { eventId: 'missing' })).rejects.toThrow('no event missing')
    await r.rt.stop()
  })

  it('runs its poll loop on a timer and stops cleanly', async () => {
    const r = await rig()
    const polling = createAccountRuntime({
      handle: tdb.handle,
      config: r.cfg,
      connector: new FakeConnector(r.id),
      codec: plainCodec,
      clock: r.clock,
      log,
      operator: new OperatorChannel({
        config: {
          numbers: [],
          channels: [],
          rate_limit_per_minute: 100,
          digest_after: 10,
          digest_window_minutes: 1,
        },
        env: {},
        log,
        clock: r.clock,
      }),
      schedulerPollMs: 5,
    })
    await r.save('m', 'when:\n  event: manual\nactions:\n  - set_label: x\n')
    await polling.start()
    await tdb.handle.db.insert(r.tables.scheduledJobs).values({
      id: 'loop',
      ruleId: 'm',
      kind: 'delayed_action',
      runAt: r.clock.now(),
      payload: {
        index: 0,
        planned: {
          kind: 'set_label',
          source: 'rule:m',
          actor: 'rule:m',
          idempotencyKey: 'rule:m:loop:0',
          chatId: CHAT,
          payload: { label: 'x' },
          approval: 'auto',
        },
      },
      createdAt: r.clock.now(),
    })
    for (let i = 0; i < 200 && (await r.jobs()).length; i++) await new Promise((res) => setTimeout(res, 5))
    expect(await r.jobs()).toEqual([])
    await polling.stop()
    await polling.stop() // idempotent
    await r.rt.stop()
  })
})
