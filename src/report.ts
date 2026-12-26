import { z } from 'zod'

const item = z.string().trim().min(1)
const reportSchema = z.strictObject({
  outcome: z.enum(['done', 'partial', 'blocked']),
  summary: item,
  changedFiles: z.array(item),
  checks: z.array(z.strictObject({
    name: item,
    status: z.enum(['passed', 'failed', 'not-run']),
    detail: item.optional()
  })),
  issues: z.array(item),
  evidence: z.array(item)
})

export const reportInstructions = `

本轮最终答复只返回一个 JSON 对象，控制在 12000 字符以内。按任务语言填写，以下字段全部必填。
{"outcome":"done","summary":"执行结论","changedFiles":[],"checks":[],"issues":[],"evidence":[]}
outcome 选 done、partial 或 blocked。summary 用一两句话说明结果、关键限制和未完成项，明细放到对应字段。changedFiles 列出实际改动的文件路径。checks 每项包含 name、status（passed、failed 或 not-run），可用 detail 简述依据。issues 和 evidence 分别列出遗留问题及可复核的证据位置，元素均为字符串。没有内容的数组留空。不得虚构验证结果或代替主 Agent 验收。此格式不增加任何操作权限。`

// Parse only a complete, attributed final answer. Do not salvage fragments
// from prose, tool output, or a truncated JSON document.
export function executionReport(text: string, truncated: boolean) {
  const review = 'pending' as const
  if (truncated) return { review, reportStatus: 'truncated' as const }
  const body = text.trim()
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(body)
  let raw: unknown
  try { raw = JSON.parse(fenced?.[1] ?? body) }
  catch { return { review, reportStatus: 'invalid' as const } }
  const parsed = reportSchema.safeParse(raw)
  if (!parsed.success) return { review, reportStatus: 'invalid' as const }
  return { review, reportStatus: 'valid' as const, report: parsed.data }
}

// Project only the already-attributed final answer. Never consult raw events,
// run a command from the report or read a file on the executor's behalf.
export const waitDetail = z.enum(['full', 'summary', 'changedFiles', 'checks', 'issues', 'evidence'])

function preview(value: string) {
  const text = value.slice(0, 800).replace(/[\uD800-\uDBFF]$/, '')
  return { text, previewTruncated: text.length < value.length }
}

export function waitView<T extends { status: string; text?: string; report?: z.infer<typeof reportSchema> }>(
  answer: T, detail: z.infer<typeof waitDetail> = 'full'
) {
  if (detail === 'full' || answer.status !== 'completed') return answer
  const { report, text, ...metadata } = answer
  if (detail !== 'summary') {
    return report ? { ...metadata, [detail]: report[detail] } : { ...metadata, detailUnavailable: true }
  }
  if (!report) return text === undefined ? answer : { ...metadata, ...preview(text) }
  const counts = { passed: 0, failed: 0, 'not-run': 0 }
  for (const check of report.checks) counts[check.status]++
  return {
    ...metadata, ...preview(report.summary), outcome: report.outcome,
    counts: { changedFiles: report.changedFiles.length, checks: counts,
      issues: report.issues.length, evidence: report.evidence.length }
  }
}
