// dsh-soul R0 新增验证用例：带附件引用的用户消息经过 agent/pre-step 后引用是否完整。
// 运行：node --test test/r0-attachment-pre-step.test.js
//
// 背景：DSH 0.3.0-rc.5 的 UserMessage.content 是 AdmittedPromptContentPart[]：
//   { type:'text', text } | { type:'image', attachment: ImageAttachmentRef } | { type:'file', attachment: FileAttachmentRef }
//   ImageAttachmentRef：{ attachmentId:'sha256:<64 hex>', mediaType:'image/png'|'image/jpeg'|'image/webp'|'image/gif', bytes, width, height, name? }
//   FileAttachmentRef ：{ attachmentId, name, bytes }
// 规则（R0 验证，先测后写实现）：pre-step 只允许在 decision.messages 末尾追加 dsh-soul 合成消息；
// 原消息对象、顺序、content 块（含 image/file 附件引用）必须原样保留，不得被提前投影/改写为文本。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/db.js';
import { loadConfig } from '../lib/config.js';
import { createSoulStore } from '../lib/store/index.js';
import { createMemoryRuntime, extractUserTexts, SOURCE_KIND } from '../lib/runtime.js';

const IMAGE_HEX = 'a'.repeat(64);
const FILE_HEX = 'b'.repeat(64);
const IMAGE_REF = Object.freeze({
  attachmentId: `sha256:${IMAGE_HEX}`,
  mediaType: 'image/png',
  bytes: 123456,
  width: 1280,
  height: 720,
  name: '截图 2026-12-25.png',
});
const FILE_REF = Object.freeze({
  attachmentId: `sha256:${FILE_HEX}`,
  name: '需求说明.pdf',
  bytes: 654321,
});

const clock = () => new Date('2026-12-25T00:00:00.000Z');

function makeRuntime(rawConfig = {}) {
  const config = loadConfig(rawConfig);
  const db = openDatabase({ path: ':memory:' });
  const store = createSoulStore({ db, config, clock, log: () => {} });
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const runtime = createMemoryRuntime({ rawConfig, store, now: clock, mode: 'work', locale: 'zh', log });
  return { runtime, store, db };
}

function userMessage(id, content, extra = {}) {
  return { id, role: 'user', content, source: { kind: 'user' }, ...extra };
}

const payloadFor = (messages) => ({ agent: { session: { header: { cwd: '/tmp/r0-attachment' } } }, messages, turn: 1, step: 1 });
const nextEntering = (messages) => async () => ({ kind: 'enter', messages });

// 深拷贝快照（只用于证明 pre-step 没有改动原消息的任何一个字段）。
const snapshot = (value) => JSON.parse(JSON.stringify(value));

test('附件引用完整：image/file 块经 pre-step 后逐字段不变，只在末尾追加一条 dsh-soul 便签', async () => {
  const { runtime } = makeRuntime();
  const messages = [
    userMessage('u-text', [{ type: 'text', text: '请看看这张截图里的报错。' }]),
    userMessage('u-image', [
      { type: 'text', text: '图一' },
      { type: 'image', attachment: IMAGE_REF },
      { type: 'file', attachment: FILE_REF },
      { type: 'text', text: '图二是补充' },
      { type: 'image', attachment: { ...IMAGE_REF, attachmentId: `sha256:${'c'.repeat(64)}`, name: '第二张.webp', mediaType: 'image/webp' } },
    ]),
    userMessage('u-file-only', [{ type: 'file', attachment: { ...FILE_REF, attachmentId: `sha256:${'d'.repeat(64)}`, name: '只读表格.xlsx', bytes: 7777 } }]),
  ];
  const before = snapshot(messages);
  const decision = await runtime.preStep(payloadFor(messages), nextEntering(messages));

  // 1) 规模：3 条输入 → 4 条输出，仅末尾多 1 条。
  assert.equal(decision.kind, 'enter');
  assert.equal(decision.messages.length, messages.length + 1);

  // 2) 原消息对象引用不变、顺序不变。
  for (let i = 0; i < messages.length; i += 1) assert.equal(decision.messages[i], messages[i], `原消息 #${i} 必须是同一对象引用`);

  // 3) 深比较：原消息内容没有任何字段被改写（深冻结 refs 也未被触碰）。
  assert.deepEqual(snapshot(messages), before);

  // 4) 图像引用逐字段完整。
  const imageBlocks = decision.messages[1].content.filter((b) => b.type === 'image');
  assert.equal(imageBlocks.length, 2);
  for (const field of ['attachmentId', 'mediaType', 'bytes', 'width', 'height', 'name']) {
    assert.equal(imageBlocks[0].attachment[field], IMAGE_REF[field], `image.${field}`);
  }
  assert.deepEqual(Object.keys(imageBlocks[0].attachment).sort(), Object.keys(IMAGE_REF).sort());
  assert.equal(imageBlocks[1].attachment.mediaType, 'image/webp');

  // 5) 文件引用逐字段完整；只带附件的消息（无文本块）也原样保留。
  const fileBlocks = decision.messages[1].content.filter((b) => b.type === 'file');
  assert.equal(fileBlocks.length, 1);
  assert.deepEqual(fileBlocks[0].attachment, FILE_REF);
  assert.deepEqual(decision.messages[2].content[0].attachment, { ...FILE_REF, attachmentId: `sha256:${'d'.repeat(64)}`, name: '只读表格.xlsx', bytes: 7777 });

  // 6) 块顺序与类型序列不变，没有被提前投影成 text。
  assert.deepEqual(decision.messages[1].content.map((b) => b.type), ['text', 'image', 'file', 'text', 'image']);
  assert.deepEqual(decision.messages[2].content.map((b) => b.type), ['file']);

  // 7) 追加的便签：来源 dsh-soul、纯 text、id 不与任何原消息冲突。
  const injected = decision.messages[messages.length];
  assert.equal(injected.role, 'user');
  assert.deepEqual(injected.source, { kind: SOURCE_KIND });
  assert.equal(SOURCE_KIND, 'dsh-soul');
  assert.ok(!messages.some((m) => m.id === injected.id), '注入消息 id 必须是新 id');
  assert.equal(injected.content.length, 1);
  assert.equal(injected.content[0].type, 'text');
  assert.equal(typeof injected.content[0].text, 'string');
  assert.ok(injected.content[0].text.length > 0);
  assert.deepEqual(Object.keys(injected.content[0]).sort(), ['text', 'type']);

  // 8) 注入文本里不夹带附件内容/文件名（附件只保留在原消息引用上）。
  assert.ok(!injected.content[0].text.includes('截图 2026-12-25.png'));
  assert.ok(!injected.content[0].text.includes('需求说明.pdf'));
  assert.ok(!injected.content[0].text.includes(IMAGE_HEX));
});

test('extractUserTexts：只取 text 块并以换行连接；image/file 块不报错、不当作文本，纯附件消息不触发注入', async () => {
  const { runtime } = makeRuntime();
  const withAttachments = userMessage('u-1', [
    { type: 'text', text: '第一段' },
    { type: 'image', attachment: IMAGE_REF },
    { type: 'file', attachment: FILE_REF },
    { type: 'text', text: '第二段' },
  ]);
  assert.deepEqual(extractUserTexts([withAttachments]), ['第一段\n第二段']);

  const onlyAttachment = userMessage('u-2', [
    { type: 'image', attachment: IMAGE_REF },
    { type: 'file', attachment: FILE_REF },
  ]);
  assert.deepEqual(extractUserTexts([onlyAttachment]), []);

  // 纯附件消息：pre-step 不注入，且原样返回同一个 decision 对象。
  const decision = { kind: 'enter', messages: [onlyAttachment] };
  const same = await runtime.preStep(payloadFor([onlyAttachment]), async () => decision);
  assert.equal(same, decision);
  assert.equal(same.messages.length, 1);
  assert.equal(same.messages[0], onlyAttachment);

  // 混合批次：有文本的真实用户消息照常触发注入；纯附件的真实消息仍保留引用；合成消息里的附件也原样透传。
  const mixed = [
    onlyAttachment,
    withAttachments,
    { id: 's-1', role: 'user', content: [{ type: 'text', text: '其他插件的便签' }, { type: 'image', attachment: IMAGE_REF }], source: { kind: 'other-plugin' } },
  ];
  const mixedBefore = snapshot(mixed);
  const out = await runtime.preStep(payloadFor(mixed), nextEntering(mixed));
  assert.equal(out.messages.length, mixed.length + 1);
  for (let i = 0; i < mixed.length; i += 1) assert.equal(out.messages[i], mixed[i]);
  assert.deepEqual(snapshot(mixed), mixedBefore);
  assert.equal(out.messages[0].content[0].type, 'image');
  assert.deepEqual(out.messages[0].content[0].attachment, IMAGE_REF);
  assert.equal(out.messages[2].content[1].type, 'image');
  assert.deepEqual(out.messages[2].content[1].attachment, IMAGE_REF);
  assert.deepEqual(extractUserTexts(mixed), ['第一段\n第二段']);
});
