import { openDatabase } from '../../lib/db.js';
import { Config } from '../../lib/config.js';
import { createSoulStore } from '../../lib/store/index.js';

const T0 = '2026-06-01T00:00:00.000Z';
const config = { ...Config, capture: { ...Config.capture, turnsPerJob: 10, strictReview: true }, llm: { ...Config.llm, openai: { baseUrl: 'http://llm.local/v1', apiKey: 'k', model: 'm' } } };
const db = openDatabase({ clock: () => new Date(T0) });
const store = createSoulStore({ db, config, clock: () => new Date(T0), log: () => {} });
for (let i = 0; i < 10; i++) store.addRawMessage({ sessionId: 'strict', msgIndex: i, role: 'user', text: 'u' + i, createdAt: T0 });
const enq = store.enqueueJobs('strict', [{ from: 0, to: 9 }], T0);
console.log('enq', JSON.stringify(enq));
const { createRunner } = await import('../../lib/capture.js');
const runner = createRunner({ store, config, workerId: 'w', route: 'openai', complete: async () => JSON.stringify({ ops: [{ op: 'add', kind: 'fact', content: 'f1', importance: 3 }], episode: { summary: 's', decisions: [], open_loops: [] } }) });
const r = await runner.processNext(T0);
console.log(JSON.stringify(r, null, 1));
