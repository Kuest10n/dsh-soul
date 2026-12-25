// dsh-soul store 模块对外总表：唯一写入入口 createStore/createSoulStore + 纯函数校验/去重工具。
import { createStore } from './memories.js';
import { attachSearch } from './search.js';
import { attachRaw } from './raw.js';
import { attachJobs } from './jobs.js';
import { attachTransfer } from './transfer.js';
import { attachModes } from './modes.js';

/**
 * 组装完整 store：createStore（写入/历史）+ 挂载检索、原话档案、任务队列、导出导入。
 * @param {{db: object, config?: object, clock?: Function, log?: Function}} options
 */
export function createSoulStore({ db, config, clock, log } = {}) {
  if (!db) throw new TypeError('createSoulStore: 需要 db（openDatabase() 返回的门面）');
  const store = createStore({ db, config, clock, log });
  store.db = db;
  if (config !== undefined) store.config = config;
  if (clock !== undefined) store.clock = clock;
  attachSearch(store);
  attachRaw(store);
  attachJobs(store);
  attachTransfer(store);
  attachModes(store);
  return store;
}

export { createStore, attachSearch, attachRaw, attachJobs, attachTransfer, attachModes };
export { findDedupCandidates, classifyDedup } from './dedup.js';
export {
  LENGTH, KINDS, BY_ROLES, originOf, isPlainObject, invalid, forbidden, checkContent, parseKeys,
  isValidImportance, checkData, checkDate, prepareAddFields, applyPatch, decideAdd, decideUpdate, decideArchive,
  detectInjection, detectSensitive, scanSensitive, maskPreview, normalizeForExact, numbersOf, sameNumbers, negationFlags, sameNegations,
} from './checks.js';
