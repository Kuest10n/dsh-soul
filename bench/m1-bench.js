// dsh-soul M1 基准（M1-C 交付）：10,000 条记忆 + 100,000 条原话的真实文件库，
// 预热后执行 200 次混合查询（工具式/注入式检索、原话检索、画像/进展/世界书读取），统计 P50/P95/P99。
// 运行：cd dsh-soul && node bench/m1-bench.js
// 可重复：语料与查询词全部由固定种子 mulberry32(20261225) 确定性生成；临时库 bench/.tmp-m1-bench-<pid>.db，
// 脚本结束（含异常）时关闭并删除 .db / -wal / -shm，不在仓库保留大产物。
// 注意：本脚本是「真实耗时」基准，不做任何 mock；数字随机器/磁盘/Node 版本波动，以 docs/m1-bench.md 记录的一次为准。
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
const DB_PATH = path.join(ROOT, `.tmp-m1-bench-${PID}.db`);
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

// 确定性 PRNG（mulberry32）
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

// ---------------------------------------------------------------------------
// 1) 记忆语料：10,000 条，贴近四类分布
//    - profile 3（global user/persona + 项目内 user 覆盖）
//    - lore 240（带逗号触发词；30% 项目 scope；部分含 ASCII 触发词 Rust / dsh-soul / API）
//    - episode 300（data 为 {summary,decisions,open_loops}；updated_at 每小时递增分布）
//    - fact 其余 9457 条（其中 1001 条来自 quality-corpus 语料，另生成 8456 条带词表词的备注）
// ---------------------------------------------------------------------------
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
  // 1001 条 quality-corpus 语料全部作为 fact（与 bench 自己的 3 条 profile 内容不重复）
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
  // 打散 facts 顺序（确定性）使 pinned/scope 分散；profile/lore/episode 保持在前便于读库确认
  for (let i = facts.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [facts[i], facts[j]] = [facts[j], facts[i]];
  }
  return { records: [...records, ...facts], loreTriggers };
}

// ---------------------------------------------------------------------------
// 2) 查询集：200 次测量 + 每类预热
// ---------------------------------------------------------------------------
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
    const q = i < 3 ? ['咖啡 乌龙茶 偏好', '检索 性能 优化 缓存', '项目 计划 复盘 预算'] [i] : phrase(randInt(2, 4));
    inject.push({ q, scope: i % 2 === 0 ? 'global' : 'D:/bench/soul-proj', limit: 8 });
  }
  const raw = [];
  for (let i = 0; i < 50; i += 1) {
    const q = i < 3 ? ['咖啡 乌龙茶', '性能 优化', '数据 模型 训练'] [i] : phrase(randInt(1, 3));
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
const ms = (v) => `${v.toFixed(2)} ms`;
const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

function fileSizes() {
  const size = (p) => (existsSync(p) ? statSync(p).size : 0);
  return { db: size(DB_PATH), wal: size(`${DB_PATH}-wal`), shm: size(`${DB_PATH}-shm`) };
}

async function main() {
  const env = {
    date: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    os: `${os.type()} ${os.release()}`,
    cpu: os.cpus()?.[0]?.model ?? 'unknown',
    cpuCount: os.cpus()?.length ?? 0,
    memGB: (os.totalmem() / 1073741824).toFixed(1),
    seed: SEED,
    dbPath: path.relative(process.cwd(), DB_PATH),
  };
  console.log('== dsh-soul M1-C bench ==');
  console.log(JSON.stringify(env, null, 2));

  const db = openDatabase({ path: DB_PATH, clock: () => new Date(BASE_MS) });
  const store = { db, config: Config, clock: () => new Date(BASE_MS), log: () => {} };
  attachSearch(store);
  attachRaw(store);
  let closed = false;
  try {
    const sqliteVersion = db.prepare('SELECT sqlite_version() AS v').get().v;
    console.log(`sqlite: ${sqliteVersion}  sqlite_version: ${sqliteVersion}`);

    // ---- 灌数据 ----
    const { records, loreTriggers } = buildMemories();
    console.log(`记忆语料: ${records.length} 条（profile 3 / lore 240 / episode 300 / fact ${records.length - 543}）`);
    let t0 = performance.now();
    const seeded = seedVisibleMemories(store, records, { now: BASE_MS });
    const seedMemMs = performance.now() - t0;
    console.log(`seed memories: ${seeded.inserted} 条，耗时 ${ms(seedMemMs)}`);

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
    console.log(`seed raw_messages: ${RAW_TOTAL} 条，耗时 ${ms(seedRawMs)}`);
    console.log(`库内计数: memories=${db.prepare('SELECT count(*) AS n FROM memories').get().n} raw=${db.prepare('SELECT count(*) AS n FROM raw_messages').get().n}`);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const sizes = fileSizes();
    console.log(`库大小: db=${mb(sizes.db)} wal=${(sizes.wal / 1048576).toFixed(2)} MB shm=${(sizes.shm / 1048576).toFixed(2)} MB`);

    // ---- 查询集 ----
    const Q = makeQueries(loreTriggers);
    const runners = {
      tool: (x) => store.searchMemories(x.q, { scope: x.scope, limit: x.limit, forInjection: false }),
      inject: (x) => store.searchMemories(x.q, { scope: x.scope, limit: x.limit, forInjection: true }),
      raw: (x) => store.searchRaw(x.q, { limit: x.limit }),
      profiles: (x) => store.getProfiles(x.scope),
      episode: (x) => store.getLatestEpisode(x.scope),
      lore: (x) => store.matchLore(x.text, x.scope),
    };
    const labels = {
      tool: 'searchMemories 工具式（forInjection=false, limit 5）',
      inject: 'searchMemories 注入式（forInjection=true, limit 8）',
      raw: 'searchRaw（limit 5）',
      profiles: 'getProfiles',
      episode: 'getLatestEpisode',
      lore: 'matchLore',
    };
    // 预热：每类取前 min(6, n) 条各跑一遍，不计入统计
    for (const cat of Object.keys(runners)) {
      for (const x of Q[cat].slice(0, 6)) runners[cat](x);
    }
    // 测量：每类完整跑一遍（共 70+60+50+8+6+6 = 200 次）
    const out = {};
    let total = [];
    for (const cat of Object.keys(runners)) {
      const samples = []; let nonEmpty = 0; let errors = 0;
      for (const x of Q[cat]) {
        const s = performance.now();
        try {
          const r = runners[cat](x);
          const empty = r == null || (Array.isArray(r) && r.length === 0);
          if (!empty) nonEmpty += 1;
        } catch (error) {
          errors += 1;
          console.error(`[${cat}] 查询失败:`, error?.message ?? error);
        }
        const dt = performance.now() - s;
        samples.push(dt); total.push(dt);
      }
      out[cat] = { ...stats(samples), nonEmpty, errors, count: Q[cat].length };
    }
    const overall = stats(total);
    console.log('\n== 结果（单次毫秒，越界用 nearest-rank）==');
    console.log('| 类别 | 次数 | P50 | P95 | P99 | 平均 | 最大 | 非空结果 |');
    console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const cat of Object.keys(out)) {
      const r = out[cat];
      console.log(`| ${labels[cat]} | ${r.n} | ${r.p50.toFixed(2)} | ${r.p95.toFixed(2)} | ${r.p99.toFixed(2)} | ${r.mean.toFixed(2)} | ${r.max.toFixed(2)} | ${r.nonEmpty}/${r.n} |`);
    }
    console.log(`\n总体 ${overall.n} 次：P50 ${ms(overall.p50)}，P95 ${ms(overall.p95)}，P99 ${ms(overall.p99)}，平均 ${ms(overall.mean)}，最大 ${ms(overall.max)}`);
    const target = 50;
    console.log(`目标 P95 < ${target} ms：${overall.p95 < target ? '达标 PASS' : '未达标 FAIL'}（实测 ${overall.p95.toFixed(2)} ms）`);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const finalSizes = fileSizes();
    console.log(`基准后库大小: db=${mb(finalSizes.db)} wal=${(finalSizes.wal / 1048576).toFixed(2)} MB shm=${(finalSizes.shm / 1048576).toFixed(2)} MB`);
    console.log('\n== JSON ==');
    console.log(JSON.stringify({ env, sqliteVersion, seedMemMs, seedRawMs, sizes: finalSizes, counts: { memories: seeded.inserted, raw: RAW_TOTAL }, perCategory: out, overall }, null, 2));
    if (overall.p95 >= target || Object.values(out).some((r) => r.errors > 0)) process.exitCode = 1;
  } finally {
    try { db.close(); closed = true; } catch { /* ignore */ }
    for (const p of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
      try { if (existsSync(p)) rmSync(p, { force: true }); } catch { /* ignore */ }
    }
    const left = [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`].filter((p) => existsSync(p));
    console.log(`cleanup: closed=${closed} left=${left.length === 0 ? 'none' : left.join(',')}`);
  }
}

await main();
