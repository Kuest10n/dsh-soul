import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'

export const name = 'dsh-soul-m0-better'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, 'better-result.json')
const result = { when: new Date().toISOString(), node: process.versions.node, electron: process.versions.electron, modules: process.versions.modules }

function errInfo(e) {
  return { name: e?.name, message: String(e?.message ?? e), code: e?.code, stack: String(e?.stack ?? '').split('\n').slice(0, 6) }
}

export function apply() {
  try {
    const require = createRequire(import.meta.url)
    const resolved = require.resolve('better-sqlite3')
    result.resolved = resolved
    const Database = require('better-sqlite3')
    result.loaded = true
    const db = new Database(':memory:')
    result.sqliteVersion = db.prepare('select sqlite_version() as v').get().v
    db.exec('create table t(id integer primary key, body text)')
    db.prepare('insert into t(body) values (?)').run('喜欢猫和安静的地方')
    result.rows = db.prepare('select * from t').all()
    db.exec("create virtual table f using fts5(body, tokenize='trigram')")
    db.prepare('insert into f(body) values (?)').run('喜欢猫和安静的地方')
    result.fts5 = db.prepare("select body, bm25(f) as score from f where f match '猫和安'").all()
    db.close()
  } catch (e) {
    result.loaded = false
    result.error = errInfo(e)
  }
  writeFileSync(out, JSON.stringify(result, null, 2), 'utf8')
}
