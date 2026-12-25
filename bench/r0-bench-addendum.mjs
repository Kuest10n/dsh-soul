// R0 裁决补记基准：复现 bench/m1-bench.js 的 10,000 条记忆 + 100,000 条原话语料与查询集，
// 额外记录建库各阶段耗时、峰值内存、数据库文件大小、显式 FTS rebuild 耗时，以及 1–2 字短查询子集命中率。
// 不改动 bench/m1-bench.js。运行：cd dsh-soul && node bench/r0-bench-addendum.mjs
// 临时库 bench/.tmp-r0-bench-addendum-<pid>.db，结束（含异常）关闭并删除 .db / -wal / -shm。
import { existsSync, statSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { openDatabase } from '../lib/db.js';
import { Config } from '../lib/config.js';
import { normalizeScope } from '../lib/scope.js';
import { tokenize } from '../lib/normalize.js';
import { attachSearch } from '../lib/store/search.js';
import { attachRaw } from '../lib/store/raw.js';
import { seedVisibleMemories } from '../lib/store/seed.js';
import { buildCorpus } from '../test/fixtures/quality-corpus.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PID = process.pid;
const DB_PATH = path.join(ROOT, `.tmp-r0-bench-addendum-${PID}.db`);
const SEED = 20261225;
const BASE_MS = Date.parse('2026-12-25T00:00:00.000Z');
const MEM_TOTAL = 10000;
const RAW_SESSIONS = 500;
const RAW_PER_SESSION = 200;
const RAW_TOTAL = RAW_SESSIONS * RAW_PER_SESSION;

const VOCAB = Object.freeze([
  '咖啡', '乌龙茶', '机器学习', '数据库', '插件', '检索', '预算', '旅行', '杭州', '摄影',
  '跑步', '记账', '猫咪', '电影', '音乐', '会议', '项目', '计划', '复盘', '阅读',
  '睡眠', '饮食', '编程', '测试', '性能', '优化', '部署', '服务器', '网络', '安全',
  '隐私', '备份', '迁移', '文档', '设计', '评审', '发布', '监控', '日志', '缓存',
  '索引', '查询', '向量', '模型', '训练', '数据', '用户', '偏好', '习惯', '周末',
  '早晨', '晚上', '家人', '朋友', '同事', '工作', '学习', '读书', '写作', '笔记',
  '路线', '餐厅', '菜谱', '运动', '游泳', '骑行', '插件开发', '知识管理',
]);

// 与 bench/m1-bench.js 完全相同的确定性 PRNG（mulberry32）。
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const randInt = (min, max) => min + Math.floor(rand() * (max - min + 1));
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const isoDaysAgo = (days, extraMs = 0) => new Date(BASE_MS - days * 86400000 - extraMs).toISOString();
const PROJECT = normalizeScope('D:/bench/soul-proj');

function buildMemories() {
  const records = [
    { kind: 'profile', keys: 'user', scope: 'global', content: '用户是测试工程师，喜欢简洁直接的沟通方式，不喜欢客套话', importance: 5, updated_at: isoDaysAgo(40) },
    { kind: 'profile', keys: 'persona', scope: 'global', content: '助手是温和克制的记忆助手，回答先给结论再给理由', importance: 4, updated_at: isoDaysAgo(40) },
    { kind: 'profile', keys: 'user', scope: PROJECT, content: '项目用户画像：正在开发 dsh-soul 记忆插件，关注检索性能与数据安全', importance: 4, updated_at: isoDaysAgo(5) },
  ];
  const loreTriggers = [];
  for (let i = 0; i < 240; i += 1) {
    const v1 = pick(VOCAB);
    let v2 = pick(VOCAB);
    if (v2 === v1) v2 = VOCAB[(VOCAB.indexOf(v1) + 7) % VOCAB.length];
    const ascii = i % 5 === 0 ? pick(['Rust', 'API', 'dsh-soul', 'SQLite']) : null;
    const keys = ascii ? `${v1},${v2},${ascii}` : `${v1},${v2}`;
    loreTriggers.push({ keys, v1, v2, ascii });
    records.push({
      kind: 'lore', keys, scope: i % 10 < 3 ? PROJECT : 'global',
      content: `世界书条目 W${i}：关于${v1}与${v2}的设定，${ascii ? `提到 ${ascii} 的用法，` : ''}需要结合上下文理解。`,
      importance: 1 + (i % 5), pinned: i % 37 === 0 ? 1 : 0, updated_at: isoDaysAgo(rand() * 200),
    });
  }
  for (let i = 0; i < 300; i += 1) {
    const v1 = pick(VOCAB); const v2 = pick(VOCAB); const v3 = pick(VOCAB);
    records.push({
      kind: 'episode', scope: i % 2 === 0 ? 'global' : PROJECT,
      content: `第 ${i} 次会话进展摘要：讨论了${v1}与${v2}的进展，下一步围绕${v3}继续。`,
      data: { summary: `第 ${i} 次进展`, decisions: [`决定推进${v1}`, `采用${v2}方案`], open_loops: [`继续跟进${v3}`] },
      importance: 2 + (i % 3), pinned: i % 11 === 0 ? 1 : 0,
      updated_at: new Date(BASE_MS - (300 - i) * 3600000).toISOString(),
    });
  }
  const corpus = buildCorpus().memories;
  const facts = [];
  corpus.forEach((m, i) => {
    facts.push({
      kind: 'fact', scope: 'global', content: m.content, importance: m.importance ?? 3, updated_at: isoDaysAgo(rand() * 150, randInt(0, 1440) * 60000),
      pinned: i % 97 === 0 ? 1 : 0,
    });
  });
  const need = MEM_TOTAL - records.length - facts.length;
  for (let i = 0; i < need; i += 1) {
    const words = [];
    const count = 2 + Math.floor(rand() * 3);
    for (let k = 0; k < count; k += 1) words.push(pick(VOCAB));
    const pinned = i % 97 === 0 ? 1 : 0;
    facts.push({
      kind: 'fact', scope: rand() < 0.2 ? PROJECT : 'global',
      content: `日常记录 F${i}：${words.join('，')}相关的事项与备注，编号 ${i}。`,
      importance: 1 + Math.floor(rand() * 5), pinned,
      stale: i % 53 === 0 ? 1 : 0,
      updated_at: isoDaysAgo(rand() * 150, randInt(0, 1440) * 60000),
    });
  }
  for (let i = facts.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [facts[i], facts[j]] = [facts[j], facts[i]];
  }
  return { records: [...records, ...facts], loreTriggers };
}

function makeQueries(loreTriggers) {
  const word = () => pick(VOCAB);
  const phrase = (k) => Array.from({ length: k }, () => word()).join(' ');
  const tool = [];
  for (let i = 0; i < 70; i += 1) {
    const q = i < 4
      ? ['咖啡', '机器学习 检索', '插件 部署 性能', '项目 复盘 计划 预算'][i]
      : phrase(randInt(1, 3));
    tool.push({ q, scope: i % 2 === 0 ? 'global' : 'D:/bench/soul-proj', limit: 5 });
  }
  const inject = [];
  for (let i = 0; i < 60; i += 1) {
    const q = i < 3 ? ['咖啡 乌龙茶 偏好', '检索 性能 优化 缓存', '项目 计划 复盘 预算'][i] : phrase(randInt(2, 4));
    inject.push({ q, scope: i % 2 === 0 ? 'global' : 'D:/bench/soul-proj', limit: 8 });
  }
  const raw = [];
  for (let i = 0; i < 50; i += 1) {
    const q = i < 3 ? ['咖啡 乌龙茶', '性能 优化', '数据 模型 训练'][i] : phrase(randInt(1, 3));
    raw.push({ q, limit: 5 });
  }
  const profiles = Array.from({ length: 8 }, (_, i) => ({ scope: i % 2 === 0 ? 'global' : 'D:/bench/soul-proj' }));
  const episodes = Array.from({ length: 6 }, (_, i) => ({ scope: i % 2 === 0 ? 'global' : 'D:/bench/soul-proj' }));
  const lore = [];
  for (let i = 0; i < 6; i += 1) {
    const t = loreTriggers[(i * 37 + 3) % loreTriggers.length];
    const text = i % 3 === 0
      ? `今天开会聊到${t.v1}和${t.v2}，之后再看看${word()}。${t.ascii ? `另外 ${t.ascii} 这块也要确认。` : ''}`
      : `随便说说${t.v1}，顺便提一下${t.v2}和${word()}。`;
    lore.push({ text, scope: i % 2 === 0 ? 'global' : 'D:/bench/soul-proj' });
  }
  return { tool, inject, raw, profiles, episode: episodes, lore };
}

function stats(samples) {
  const arr = [...samples].sort((a, b) => a - b);
  const n = arr.length;
  const pct = (p) => (n === 0 ? 0 : arr[Math.min(n - 1, Math.ceil(p * n) - 1)]);
  const mean = n === 0 ? 0 : arr.reduce((s, v) => s + v, 0) / n;
  return { n, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), mean, max: arr[n - 1] ?? 0 };
}
const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;
function fileSizes() {
  const size = (p) => (existsSync(p) ? statSync(p).size : 0);
  return { db: size(DB_PATH), wal: size(`${DB_PATH}-wal`), shm: size(`${DB_PATH}-shm`) };
}
const mem = () => {
  const m = process.memoryUsage();
  return {
    rss: m.rss,
    heapUsed: m.heapUsed,
    external: m.external,
    residentPeakBytes: process.resourceUsage().maxRSS * 1024,
  };
};
const fmtMem = (m) => ({ rssMB: +(m.rss / 1048576).toFixed(1), heapUsedMB: +(m.heapUsed / 1048576).toFixed(1), residentPeakMB: +(m.residentPeakBytes / 1048576).toFixed(1) });

// 1–2 字短查询子集（固定，确定性）：
// - 单字：选自语料词表的常见字；
// - 双字：VOCAB 中所有长度恰为 2 的词，按原顺序稳定交替用 global / 项目 scope。
const ONE_CHAR = ['茶', '猫', '书', '跑', '咖', '影', '乐', '会', '写', '游', '骑', '杭'];
const TWO_CHAR = VOCAB.filter((w) => [...w].length === 2);

async function main() {
  const phaseMem = {};
  console.log('== dsh-soul R0 addendum bench ==');
  console.log(JSON.stringify({ date: new Date().toISOString(), node: process.version, platform: `${process.platform} ${process.arch}`, os: `${os.type()} ${os.release()}`, cpu: os.cpus()?.[0]?.model ?? 'unknown', cpuCount: os.cpus()?.length ?? 0, memGB: (os.totalmem() / 1073741824).toFixed(1), seed: SEED }, null, 2));

  const tSchema = performance.now();
  const db = openDatabase({ path: DB_PATH, clock: () => new Date(BASE_MS) });
  const schemaMs = performance.now() - tSchema;
  const store = { db, config: Config, clock: () => new Date(BASE_MS), log: () => {} };
  attachSearch(store);
  attachRaw(store);
  let closed = false;
  try {
    phaseMem.afterOpen = fmtMem(mem());
    const sqliteVersion = db.prepare('SELECT sqlite_version() AS v').get().v;
    console.log(`sqlite: ${sqliteVersion}; schema/DDL open: ${schemaMs.toFixed(2)} ms`);

    const tGen = performance.now();
    const { records, loreTriggers } = buildMemories();
    const genMemMs = performance.now() - tGen;
    phaseMem.afterGenerateCorpus = fmtMem(mem());
    console.log(`生成记忆语料: ${genMemMs.toFixed(2)} ms；records=${records.length}`);

    // ---- 灌记忆：seedVisibleMemories 内含 tokenize(index_body) 与 FTS 触发器维护 ----
    let t0 = performance.now();
    const seeded = seedVisibleMemories(store, records, { now: BASE_MS });
    const seedMemMs = performance.now() - t0;
    phaseMem.afterSeedMemories = fmtMem(mem());
    console.log(`seed memories: ${seeded.inserted} 条，耗时 ${seedMemMs.toFixed(2)} ms（含分词与 memories_fts 索引构建）`);

    // ---- 灌原话：每条 tokenize(index_body)，raw_fts 由触发器维护 ----
    const insRaw = db.prepare(`INSERT INTO raw_messages (session_id, msg_index, role, text, index_body, deleted, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)`);
    t0 = performance.now();
    db.transaction(() => {
      for (let s = 0; s < RAW_SESSIONS; s += 1) {
        const sessionId = `bench-s-${s}`;
        for (let m = 0; m < RAW_PER_SESSION; m += 1) {
          const a = pick(VOCAB); const b = pick(VOCAB); const c = pick(VOCAB);
          const extra = m % 5 === 0 ? `，顺便记一下${pick(VOCAB)}和${pick(VOCAB)}` : '';
          const text = `我们聊到${a}、${b}和${c}${extra}，这是第 ${m} 条消息。`;
          const createdAt = new Date(BASE_MS - (s * 1000 + (RAW_PER_SESSION - m)) * 60000).toISOString();
          insRaw.run(sessionId, m, m % 2 === 0 ? 'user' : 'assistant', text, tokenize(text).indexBody, createdAt, createdAt);
        }
      }
    });
    const seedRawMs = performance.now() - t0;
    phaseMem.afterSeedRaw = fmtMem(mem());
    console.log(`seed raw_messages: ${RAW_TOTAL} 条，耗时 ${seedRawMs.toFixed(2)} ms（含分词与 raw_fts 索引构建）`);
    console.log(`库内计数: memories=${db.prepare('SELECT count(*) AS n FROM memories').get().n} raw=${db.prepare('SELECT count(*) AS n FROM raw_messages').get().n}`);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const sizes = fileSizes();
    console.log(`库大小: db=${mb(sizes.db)} wal=${(sizes.wal / 1048576).toFixed(2)} MB shm=${(sizes.shm / 1048576).toFixed(2)} MB`);

    // 查询集必须与原基准在同一点生成：原脚本先 buildMemories → seed → 生成 raw（消耗 rand）→ makeQueries。
    const tQ = performance.now();
    const Q = makeQueries(loreTriggers);
    const queryGenMs = performance.now() - tQ;
    console.log(`生成查询集: ${queryGenMs.toFixed(2)} ms`);

    // ---- 原查询集复跑（与 m1-bench.js 相同，便于确认语料/查询确定性）----
    const runners = {
      tool: (x) => store.searchMemories(x.q, { scope: x.scope, limit: x.limit, forInjection: false }),
      inject: (x) => store.searchMemories(x.q, { scope: x.scope, limit: x.limit, forInjection: true }),
      raw: (x) => store.searchRaw(x.q, { limit: x.limit }),
      profiles: (x) => store.getProfiles(x.scope),
      episode: (x) => store.getLatestEpisode(x.scope),
      lore: (x) => store.matchLore(x.text, x.scope),
    };
    for (const cat of Object.keys(runners)) for (const x of Q[cat].slice(0, 6)) runners[cat](x);
    const perCategory = {};
    const all = [];
    for (const cat of Object.keys(runners)) {
      const samples = []; let nonEmpty = 0; let errors = 0;
      for (const x of Q[cat]) {
        const s = performance.now();
        try {
          const r = runners[cat](x);
          if (!(r == null || (Array.isArray(r) && r.length === 0))) nonEmpty += 1;
        } catch (e) { errors += 1; console.error(`[${cat}] 失败:`, e?.message ?? e); }
        const dt = performance.now() - s;
        samples.push(dt); all.push(dt);
      }
      perCategory[cat] = { ...stats(samples), nonEmpty, errors, count: Q[cat].length };
    }
    const overall = stats(all);

    // ---- 短查询子集：1 字与 2 字 ----
    const shortGroup = (queries, kind) => {
      const rows = []; const samples = []; let nonEmpty = 0; let substringTop = 0; let errors = 0;
      for (const item of queries) {
        const s = performance.now();
        let r = []; let err = null;
        try { r = store.searchMemories(item.q, { scope: item.scope, limit: 5, forInjection: false }); } catch (e) { errors += 1; err = String(e?.message ?? e); }
        const dt = performance.now() - s;
        samples.push(dt);
        const hit = Array.isArray(r) && r.length > 0;
        if (hit) nonEmpty += 1;
        const topContains = hit && r.some((x) => typeof x?.content === 'string' && x.content.includes(item.q));
        if (topContains) substringTop += 1;
        rows.push({ q: item.q, chars: [...item.q].length, scope: item.scope, nonEmpty: hit, returned: Array.isArray(r) ? r.length : 0, top5ContainsQuery: topContains, ms: +dt.toFixed(3), error: err });
      }
      const n = queries.length;
      return {
        kind,
        definition: '命中 = searchMemories 返回非空数组；另记 top5 中任一条 content 含完整查询串的比例',
        n, hits: nonEmpty, hitRate: n === 0 ? 0 : +(nonEmpty / n).toFixed(4), top5ContainsQuery: substringTop, top5ContainsRate: n === 0 ? 0 : +(substringTop / n).toFixed(4), errors,
        latencyMs: stats(samples),
        detail: rows,
      };
    };
    const short1 = shortGroup(ONE_CHAR.map((q, i) => ({ q, scope: i % 2 === 0 ? 'global' : 'D:/bench/soul-proj' })), 'one-char');
    const short2 = shortGroup(TWO_CHAR.map((q, i) => ({ q, scope: i % 2 === 0 ? 'global' : 'D:/bench/soul-proj' })), 'two-char');
    phaseMem.afterQueries = fmtMem(mem());

    // ---- 显式 FTS rebuild：测量从已存 index_body 重新构建两张 FTS 索引的耗时 ----
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const tRebuildMem = performance.now();
    db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
    const rebuildMemMs = performance.now() - tRebuildMem;
    const tRebuildRaw = performance.now();
    db.exec("INSERT INTO raw_fts(raw_fts) VALUES('rebuild')");
    const rebuildRawMs = performance.now() - tRebuildRaw;
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const sizesAfterRebuild = fileSizes();

    const peak = mem();
    const summary = {
      env: { node: process.version, platform: `${process.platform} ${process.arch}`, cpu: os.cpus()?.[0]?.model ?? 'unknown', cpuCount: os.cpus()?.length ?? 0, memGB: +(os.totalmem() / 1073741824).toFixed(1), sqliteVersion, seed: SEED },
      corpus: { memories: records.length, raw: RAW_TOTAL, rawSessions: RAW_SESSIONS, rawPerSession: RAW_PER_SESSION, seed: SEED, prng: 'mulberry32' },
      phasesMs: { schemaOpenMs: +schemaMs.toFixed(2), generateMemoriesMs: +genMemMs.toFixed(2), generateQueriesMs: +queryGenMs.toFixed(2), generateCorpusAndQueriesMs: +(genMemMs + queryGenMs).toFixed(2), seedMemoriesMs: +seedMemMs.toFixed(2), seedRawMessagesMs: +seedRawMs.toFixed(2), indexBuildIncludingInsertMs: +(seedMemMs + seedRawMs).toFixed(2), explicitMemoriesFtsRebuildMs: +rebuildMemMs.toFixed(2), explicitRawFtsRebuildMs: +rebuildRawMs.toFixed(2), explicitFtsRebuildTotalMs: +(rebuildMemMs + rebuildRawMs).toFixed(2) },
      memory: { unit: 'MB (MiB = 1048576 bytes)', peakSource: 'process.resourceUsage().maxRSS（Windows：进程峰值工作集，KB→×1024）', phases: phaseMem, final: fmtMem(peak) },
      sizes: { dbBytes: sizes.db, walBytes: sizes.wal, shmBytes: sizes.shm, dbMB: +(sizes.db / 1048576).toFixed(2), walMB: +(sizes.wal / 1048576).toFixed(2), shmMB: +(sizes.shm / 1048576).toFixed(2), afterRebuild: { dbBytes: sizesAfterRebuild.db, walBytes: sizesAfterRebuild.wal, shmBytes: sizesAfterRebuild.shm } },
      originalQuerySet: { overall, perCategory },
      shortQueries: { oneChar: short1, twoChar: short2, oneCharQueries: ONE_CHAR, twoCharVocabCount: TWO_CHAR.length },
      cleanup: null,
    };

    console.log('\n== 阶段耗时 ==');
    console.log(JSON.stringify(summary.phasesMs, null, 2));
    console.log('\n== 内存 ==');
    console.log(JSON.stringify(summary.memory, null, 2));
    console.log('\n== 库大小 ==');
    console.log(JSON.stringify(summary.sizes, null, 2));
    console.log('\n== 原查询集（复跑）==');
    console.log(JSON.stringify({ overall, perCategory }, null, 2));
    console.log('\n== 短查询子集 ==');
    console.log(JSON.stringify({ oneChar: { ...short1, detail: undefined }, twoChar: { ...short2, detail: undefined }, twoCharQueries: TWO_CHAR }, null, 2));
    console.log('\n== JSON ==');
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    try { db.close(); closed = true; } catch { /* ignore */ }
    for (const p of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) { try { if (existsSync(p)) rmSync(p, { force: true }); } catch { /* ignore */ } }
    const left = [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`].filter((p) => existsSync(p));
    console.log(`cleanup: closed=${closed} left=${left.length === 0 ? 'none' : left.join(',')}`);
  }
}

await main();
