import { openDatabase } from "../../lib/db.js";
import { createSoulStore } from "../../lib/store/index.js";
import { seedVisibleMemories } from "../../lib/store/seed.js";
const db = openDatabase({ path: ":memory:", clock: () => new Date("2026-12-20T00:00:00.000Z") });
const store = createSoulStore({ db });
const recs = [];
for (let i = 0; i < 10000; i++) recs.push({ kind: "fact", content: `用户在第 ${i} 次对话里聊到项目编号 P${i} 与团队协作流程的细节。` });
const t0 = Date.now();
seedVisibleMemories(store, recs, { now: "2026-12-20T00:00:00.000Z" });
console.log("seed ms", Date.now() - t0);
const times = [];
for (let k = 0; k < 5; k++) {
  const t = Date.now();
  const r = store.addMemory({ kind: "fact", content: `用户在第 ${k} 次对话里聊到项目编号 Q${k} 与团队协作流程的细节以及补充。` }, "llm");
  times.push(Date.now() - t);
}
console.log("addMemory dedup-gate ms (10k docs, common words):", times.join(","));
let asyncRejected = false;
try { db.transaction(async () => 1); } catch (e) { asyncRejected = true; console.log("async rejected:", e.message); }
console.log("asyncRejected", asyncRejected, "isTransactionProp", typeof db.raw.isTransaction);
db.close();
