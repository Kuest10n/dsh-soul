// M0 extra probe for dsh-soul. Read-only wrt DSH; writes only its own result file and a test file under ~/.dsh/state/dsh-soul-probe.
import { writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import os from 'node:os'

export const name = 'dsh-soul-m0-extra'
export const inject = ['tools']

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, 'extra-result.json')

function errInfo(e) {
  return { name: e?.name, message: String(e?.message ?? e).slice(0, 400), code: e?.code }
}

function makeTool(toolName, tag) {
  return {
    name: toolName,
    description: 'M0 diagnostic tool, not for normal use.',
    parameters: { type: 'object', properties: {}, additionalProperties: true },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute() { return { tag } },
  }
}

export function apply(ctx, config) {
  const report = { when: new Date().toISOString(), node: process.version, platform: process.platform, config }
  report.imports = {}
  for (const spec of ['zod', 'schemastery', '@deepseek-ai/cordis', 'yaml']) {
    try { report.imports[spec] = { ok: true } } catch (e) { report.imports[spec] = { ok: false, error: errInfo(e) } }
  }
  // duplicate registration semantics on dummy names only (never real tool names)
  report.dup = {}
  try {
    const d1 = ctx.tools.register(makeTool('soul_probe_dup_x', 'first'))
    report.dup.first = { ok: true, disposeType: typeof d1 }
    try {
      const d2 = ctx.tools.register(makeTool('soul_probe_dup_x', 'second'))
      report.dup.second = { ok: true, disposeType: typeof d2 }
      const all = ctx.tools.getAll()
      report.dup.afterSecond = all.filter?.(t => t.name === 'soul_probe_dup_x').map(t => ({ name: t.name, description: t.description }))
      if (report.dup.afterSecond === undefined) report.dup.allKind = typeof all + '/' + Array.isArray(all)
      try { d2?.(); report.dup.secondDispose = 'ok' } catch (e) { report.dup.secondDispose = errInfo(e) }
      try { d1?.(); report.dup.firstDispose = 'ok' } catch (e) { report.dup.firstDispose = errInfo(e) }
      const after = ctx.tools.getAll()
      const still = after.filter?.(t => t.name === 'soul_probe_dup_x') ?? []
      report.dup.leftAfterDispose = still.length
    } catch (e) {
      report.dup.second = { ok: false, error: errInfo(e) }
      try { d1?.(); report.dup.firstDispose = 'ok' } catch (e2) { report.dup.firstDispose = errInfo(e2) }
    }
  } catch (e) {
    report.dup.first = { ok: false, error: errInfo(e) }
  }

  // own data directory writability
  report.dataDir = {}
  try {
    const dir = join(os.homedir(), '.dsh', 'state', 'dsh-soul-probe')
    mkdirSync(dir, { recursive: true })
    const f = join(dir, 'write-test.txt')
    writeFileSync(f, 'dsh-soul m0 extra probe ' + report.when, 'utf8')
    report.dataDir = { ok: true, dir, file: f }
    // leave a tiny file; no cleanup of dir, only remove the test file after it has been verified below? Keep as evidence.
  } catch (e) {
    report.dataDir = { ok: false, error: errInfo(e) }
  }

  // inspect context surface, without invoking unknown services
  try {
    report.ctxOwnPropKeys = Object.keys(ctx).slice(0, 80)
    report.ctxProtoKeys = Object.getOwnPropertyNames(Object.getPrototypeOf(ctx)).slice(0, 80)
  } catch (e) { report.ctxKeysError = errInfo(e) }

  // probe whether config-editor/credentials exist (presence only)
  try {
    report.presence = {}
    for (const s of ['configEditor', 'credentials', 'workingDirectory', 'webServer', 'storageDomain', 'sessionQuery', 'pluginManager']) {
      report.presence[s] = typeof ctx.get(s)
    }
  } catch (e) { report.presenceError = errInfo(e) }

  try { writeFileSync(out, JSON.stringify(report, null, 2), 'utf8') } catch (e) { try { writeFileSync(join(os.tmpdir(), 'dsh-soul-m0-extra-result.json'), JSON.stringify({ ...report, writeError: errInfo(e) }), 'utf8') } catch {} }

  // async import probes ('zod' etc. may be ESM/CJS)
  Promise.all(['zod', 'schemastery', '@deepseek-ai/cordis', 'yaml'].map(async (spec) => {
    try { const m = await import(spec); return [spec, { ok: true, keys: Object.keys(m).slice(0, 12) }] } catch (e) { return [spec, { ok: false, error: errInfo(e) }] }
  })).then((pairs) => {
    report.imports = Object.fromEntries(pairs)
    try { writeFileSync(out, JSON.stringify(report, null, 2), 'utf8') } catch {}
  }).catch(() => {})
}
