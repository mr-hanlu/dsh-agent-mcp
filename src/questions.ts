import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

// Only accept the shape emitted by ask_user_question. In particular, never
// forward approval or plan-review intents carried on this same waterfall.
const questionsSchema = z.array(z.strictObject({
  id: z.string().min(1).max(256),
  question: z.string().min(1).max(8000),
  header: z.string().max(500).optional(),
  multiSelect: z.boolean().optional(),
  options: z.array(z.strictObject({
    label: z.string().min(1).max(500),
    description: z.string().max(2000).optional()
  })).max(32).optional()
})).min(1).max(16)

// In DSH's legacy mode the waterfall has no wait.callId. Match the
// still-open tool invocation to the exact batch before exposing it.
export function matchesLegacyQuestion(raw: string, questions: unknown) {
  try {
    const args = JSON.parse(raw)
    const normalized = args.questions.map(({ id, question, header, options, multi_select }: {
      id: string; question: string; header?: string; options?: unknown; multi_select?: boolean
    }) => ({
      id, question, ...(header === undefined ? {} : { header }),
      ...(options === undefined ? {} : { options }),
      ...(multi_select === undefined ? {} : { multiSelect: multi_select })
    }))
    return isDeepStrictEqual(normalized, questions)
  } catch { return false }
}

export const answersSchema = z.array(z.strictObject({
  id: z.string().min(1).max(256),
  selected: z.array(z.string().min(1).max(500)).max(32),
  custom: z.string().trim().min(1).max(8000).optional()
})).min(1).max(16)
export type Answers = z.infer<typeof answersSchema>
type QuestionBatch = z.infer<typeof questionsSchema>
type Pending = {
  requestId: string
  questions: QuestionBatch
  current: () => boolean
  answer: (answers: Answers) => void
  owner: 'unclaimed' | 'agent' | 'user'
}

export class Questions {
  private pending = new Map<string, Set<Pending>>()

  // Keep the original desktop responder in the chain. The additional signal
  // cancels only its card, never the tool execution or the parent turn.
  handle(taskId: string, request: { signal?: AbortSignal; questions: unknown; wait?: { callId?: string } },
    current: () => boolean, next: () => Promise<unknown>) {
    const parsed = questionsSchema.safeParse(request.questions)
    if (!parsed.success || !current() || request.signal?.aborted ||
        new Set(parsed.data.map(q => q.id)).size !== parsed.data.length ||
        !Object.getOwnPropertyDescriptor(request, 'signal')?.writable) return next()
    const controller = new AbortController()
    const original = request.signal
    request.signal = original ? AbortSignal.any([original, controller.signal]) : controller.signal
    const set = this.pending.get(taskId) ?? new Set<Pending>()
    this.pending.set(taskId, set)
    return new Promise<unknown>((resolve, reject) => {
      const remove = () => {
        if (!set.delete(entry)) return false
        if (!set.size) this.pending.delete(taskId)
        original?.removeEventListener('abort', abort)
        return true
      }
      const abort = () => { if (remove()) reject(original?.reason) }
      const entry: Pending = {
        requestId: randomUUID(), questions: parsed.data, current, owner: 'unclaimed',
        answer(answers) {
          if (!remove()) throw new Error('Question already settled')
          resolve({ answers })
          controller.abort()
        }
      }
      set.add(entry)
      original?.addEventListener('abort', abort, { once: true })
      try {
        Promise.resolve(next()).then(value => { if (remove()) resolve(value) },
          error => { if (remove()) reject(error) })
      } catch (error) { remove(); reject(error) }
    })
  }

  private available(taskId: string) {
    const set = this.pending.get(taskId)
    if (set?.size !== 1) return
    const [entry] = set
    if (entry.owner !== 'user' && entry.current()) return entry
  }

  awaitingAgent(taskId: string) {
    return this.available(taskId)?.owner === 'agent'
  }

  prompt(taskId: string, claim = false) {
    const entry = this.available(taskId)
    if (entry && claim) entry.owner = 'agent'
    if (entry) return { requestId: entry.requestId, questions: entry.questions }
  }

  respond(taskId: string, requestId: string, answers?: Answers) {
    const entry = this.available(taskId)
    if (!entry || entry.requestId !== requestId) throw new Error('Question unavailable. Wait again.')
    if (!answers) {
      entry.owner = 'user'
      return { status: 'handed-off' }
    }
    const batch = answersSchema.parse(answers)
    const byId = new Map(batch.map(a => [a.id, a]))
    if (batch.length !== entry.questions.length || entry.questions.some(q => {
      const a = byId.get(q.id)
      return !a || (!a.selected.length && !a.custom) ||
        (!q.multiSelect && a.selected.length > 1) || new Set(a.selected).size !== a.selected.length ||
        a.selected.some(label => !q.options?.some(o => o.label === label))
    })) throw new Error('Answer every question once using offered labels or custom text')
    entry.answer(batch)
    return { status: 'answered' }
  }
}
