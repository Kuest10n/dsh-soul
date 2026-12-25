// M0 runtime probe for dsh-soul. Writes its observations next to this file.
import { writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import os from 'node:os'

export const name = 'dsh-soul-m0-probe'
export const inject = ['tools', 'systemPrompt']

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, 'probe-result.json')

function errInfo(e) {
  return { name: e?.name, message: String(e?.message ?? e), code: e?.code }
}

function sqliteProbe() {
  const report = {}
  let mod
  try {
    mod = process.getBuiltinModule?.('node:sqlite')
  } catch (e) {
    report.getBuiltinModuleError = errInfo(e)
  }
  if (!mod) {
    report.available = false
    return report
  }
  report.available = true
  report.exports = Object.keys(mod)
  try {
    const db = new mod.DatabaseSync(':memory:')
    report.sqliteVersion = db.prepare('select sqlite_version() as v').get().v
    db.exec('create table t(id integer primary key, body text)')
    const ins = db.prepare('insert into t(body) values (?)')
    ins.run('喜欢猫和安静的地方')
    ins.run('周末去看海')
    report.rows = db.prepare('select * from t order by id').all()
    report.jsonExtract = db.prepare("select json_extract('{\"a\":1}', '$.a') as v").get().v
    try {
      db.exec("create virtual table f using fts5(body, tokenize='trigram')")
      db.prepare('insert into f(body) values (?)').run('喜欢猫和安静的地方')
      report.fts5 = db.prepare("select body, bm25(f) as score from f where f match '猫和安'").all()
    } catch (e) {
      report.fts5TrigramError = errInfo(e)
    }
    try {
      db.exec("create virtual table f2 using fts5(body)")
      db.prepare('insert into f2(body) values (?)').run('喜欢猫和安静的地方')
      report.fts5Default = db.prepare("select body from f2 where f2 match '猫'").all()
    } catch (e) {
      report.fts5DefaultError = errInfo(e)
    }
    try {
      db.close()
      report.closed = true
    } catch (e) {
      report.closeError = errInfo(e)
    }
  } catch (e) {
    report.error = errInfo(e)
  }
  return report
}

async function tryImport(spec) {
  try {
    const m = await import(spec)
    return { ok: true, keys: Object.keys(m).slice(0, 20) }
  } catch (e) {
    return { ok: false, error: errInfo(e) }
  }
}

export function apply(ctx, config) {
  const result = {
    when: new Date().toISOString(),
    loadedFrom: here,
    config,
    versions: { ...process.versions },
    execPath: process.execPath,
    cwd: process.cwd(),
    platform: process.platform,
    arch: process.arch,
    dshEnv: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('DSH')).map(([k, v]) => [k, typeof v === 'string' && /TOKEN|KEY|SECRET/i.test(k) ? '<redacted>' : v])),
    os: { tmpdir: os.tmpdir(), homedir: os.homedir(), cpus: os.cpus().length },
  }

  try {
    result.sqlite = sqliteProbe()
  } catch (e) {
    result.sqlite = { fatal: errInfo(e) }
  }

  result.ctxKeys = (() => {
    try { return Object.keys(ctx).slice(0, 80) } catch (e) { return [String(e)] }
  })()

  const serviceNames = ['tools', 'systemPrompt', 'llm', 'webServer', 'sessions', 'sessionPersistence', 'sessionQuery', 'sessionProjections', 'storage', 'storageDomain', 'agent', 'agents', 'loader', 'plugins', 'pluginManager', 'timeline', 'memory', 'prompt', 'commands', 'uiConversation']
  result.services = {}
  for (const s of serviceNames) {
    try {
      const v = ctx.get(s)
      result.services[s] = v === undefined || v === null ? null : typeof v
    } catch (e) {
      result.services[s] = 'ERR ' + String(e?.message ?? e).slice(0, 120)
    }
  }

  // Tool registration contract: raw ToolDefinition object.
  try {
    const dispose = ctx.tools.register({
      name: 'soul_m0_probe',
      description: 'M0 diagnostic heartbeat tool for the dsh-soul project. Not for normal use.',
      parameters: {
        type: 'object',
        properties: {
          nonce: { type: 'string', description: 'Echoed back.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        return { ok: true, got: args?.nonce ?? null, at: new Date().toISOString() }
      },
    })
    result.toolRegister = { ok: true, disposeType: typeof dispose }
  } catch (e) {
    result.toolRegister = { ok: false, error: errInfo(e) }
  }

  try {
    const dispose = ctx.systemPrompt.section({
      name: 'dsh-soul-m0-probe',
      order: 9000,
      text: 'dsh-soul M0 diagnostic marker: ignore this line.',
    })
    result.systemPromptSection = { ok: true, disposeType: typeof dispose }
  } catch (e) {
    result.systemPromptSection = { ok: false, error: errInfo(e) }
  }

  const flush = (extra) => {
    try {
      writeFileSync(out, JSON.stringify({ ...result, ...extra }, null, 2), 'utf8')
    } catch (e) {
      try { writeFileSync(join(os.tmpdir(), 'dsh-soul-m0-probe-result.json'), JSON.stringify({ ...result, ...extra, writeError: errInfo(e) }, null, 2), 'utf8') } catch { /* ignore */ }
    }
  }
  flush({ stage: 'sync-done' })

  // Optional-dependency probe runs after the file above is already on disk.
  Promise.all([tryImport('better-sqlite3'), tryImport('node:sqlite'), tryImport('@deepseek-ai/dsh-tools')]).then(([better, nodeSqlite, dshTools]) => {
    flush({ stage: 'async-done', optionalImports: { 'better-sqlite3': better, 'node:sqlite': nodeSqlite, '@deepseek-ai/dsh-tools': dshTools }, existsAtReload: existsSync(out) })
  }).catch((e) => flush({ stage: 'async-fail', asyncError: errInfo(e) }))
}
