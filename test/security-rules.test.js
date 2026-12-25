// 安全规则回归：敏感信息增强检测（token 家族 / 零宽 / 自然语言口令 / Bearer / 编码 secret / 跨 content-data 边界）与 LLM baseUrl 校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectSensitive, scanSensitive, maskPreview } from '../lib/store/checks.js';
import { Config } from '../lib/config.js';
import {
  LLMError, isLLMError, validateBaseUrl, isAllowedBaseUrl, resolveLlmRoute, createOpenAiAdapter, createLlmClient,
} from '../lib/llm.js';

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const hex = (text) => Buffer.from(text, 'utf8').toString('hex');
const okBody = (content) => JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
const fakeRes = (status, text) => ({ ok: status >= 200 && status < 300, status, text: async () => text });
const codeOf = async (promise) => {
  try { await promise; } catch (err) { assert.equal(isLLMError(err), true, '应抛 LLMError'); return err; }
  assert.fail('应当抛错');
};
const llmCfg = (over = {}) => {
  const base = { baseUrl: 'http://llm.local/v1/', apiKey: 'sk-super-secret-key', model: 'fake-model' };
  return { ...Config.llm, provider: 'openai', ...over, openai: { ...base, ...(over.openai ?? {}) } };
};

// ───────────────────────── 敏感检测：token 家族与零宽 ─────────────────────────

test('token 家族新前缀：glpat/github/npm/hf/pypi/stripe/slack 命中且保留原 token 规则', () => {
  const samples = [
    ['glpat-xxxxxxxx', 'token:glpat'],
    ['glpat-1234567890abcdef', 'token:glpat'],
    ['npm_xxxxxxxx', 'token:npm'],
    ['npm_1234567890abcdef', 'token:npm'],
    ['hf_xxxxxxxx', 'token:hf'],
    ['hf_1234567890abcdef', 'token:hf'],
    ['pypi-xxxxxxxx', 'token:pypi'],
    ['pypi-AgEIcHlwaS5vcmc', 'token:pypi'],
    ['sk_live_xxxxxxxx', 'token:stripe'],
    ['sk_test_1234567890abcdef', 'token:stripe'],
    ['pk_live_1234567890abcdef', 'token:stripe'],
    ['rk_live_1234567890abcdef', 'token:stripe'],
    ['gho_1234567890abcdef', 'token:github'],
    ['ghu_1234567890abcdef', 'token:github'],
    ['ghs_1234567890abcdef', 'token:github'],
    ['ghr_1234567890abcdef', 'token:github'],
    ['xoxa-1234567890abcdef', 'token:slack'],
    ['xoxr-1234567890abcdef', 'token:slack'],
  ];
  for (const [token, rule] of samples) {
    const r = detectSensitive(`配置里写着 ${token} 请处理`);
    assert.equal(r.hit, true, token);
    assert.ok(r.rules.includes(rule), `${token} → ${r.rules.join(',')}`);
    assert.equal(r.preview, '配置*', token);
  }
  // 原规则保持：短样例不命中
  for (const short of ['glpat-1234567', 'npm_1234567', 'hf_1234567', 'pypi-1234567', 'sk_live_1234567', 'gho_1234567', 'xoxa-1234567']) {
    assert.equal(detectSensitive(short).hit, false, short);
  }
  // 原 token 家族仍归入 'token'，不追加新规则名
  for (const token of ['sk-abcdefghijklmnop123456', 'ghp_0123456789abcdef0123456789abcdef', 'AKIAIOSFODNN7EXAMPLE']) {
    assert.deepEqual(detectSensitive(`我的凭据是 ${token}`).rules, ['token'], token);
  }
});

test('普通带连字符/下划线的英文词不因包含 sk-/pk- 等片段误报', () => {
  for (const text of [
    'task-management-system', 'risk-assessment-framework', 'desk-lamp-holder-2026', 'the sk-short word',
    'npm package name task-runner', 'a glpat without dash', 'sk_live_ is a prefix',
    'mask-based-detection-pipeline', 'disk-usage-report-2026', 'Ask-me-anything-session-notes',
  ]) {
    const r = detectSensitive(text);
    assert.equal(r.hit, false, `${text} → ${r.rules.join(',')}`);
    assert.deepEqual(r.rules, [], text);
  }
});

test('零宽字符插入的 token / 口令去除后仍命中', () => {
  const zeroWidth = ['\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u2060', '\ufeff'];
  for (const zw of zeroWidth) {
    const t = detectSensitive(`sk${zw}-abcdefghijklmnop123456`);
    assert.ok(t.rules.includes('token'), `zw=${zw.charCodeAt(0).toString(16)}`);
    const nl = detectSensitive(`my pass${zw}word is hunter2`);
    assert.ok(nl.rules.includes('nl:password'), `zw=${zw.charCodeAt(0).toString(16)}`);
  }
  assert.ok(detectSensitive('gl\u200bpat-xxxxxxxx').rules.includes('token:glpat'));
  assert.ok(detectSensitive('npm\u200c_xxxxxxxx').rules.includes('token:npm'));
  // 预览仍取原文前 2 码点（不因去零宽改变掩码行为）
  assert.equal(detectSensitive('sk\u200b-abcdefghijklmnop123456').preview, 'sk*');
});

// ───────────────────────── 敏感检测：自然语言口令 / Bearer ─────────────────────────

test('自然语言口令：password is / set to / 密码是 / 密钥为 / api key is 命中；原有 keyword_secret 行为保留', () => {
  const cases = [
    ['my password is hunter2', 'nl:password'],
    ['Password is hunter2', 'nl:password'],
    ['password was abc12345', 'nl:password'],
    ['password is set to "hunter2"', 'nl:password'],
    ['my password was changed to hunter2', 'nl:password'],
    ['密码设置为 abc12345', 'nl:password'],
    ['密码改成 hunter2', 'nl:password'],
    ['口令设置为 hunter2', 'nl:password'],
    ['my api key is abc12345', 'nl:secret'],
    ['API key is abc12345', 'nl:secret'],
    ['apikey is abc12345', 'nl:secret'],
    ['secret is hunter2', 'nl:secret'],
    ['the token is abc12345', 'nl:secret'],
    ['credential is abc12345', 'nl:secret'],
    ['密钥是 hunter2', 'nl:secret'],
    ['令牌设置为 abc12345', 'nl:secret'],
  ];
  for (const [text, rule] of cases) {
    const r = detectSensitive(text);
    assert.equal(r.hit, true, text);
    assert.ok(r.rules.includes(rule), `${text} → ${r.rules.join(',')}`);
  }
  // 原有 KEYWORD_SECRET（冒号/等号/是/为 + 非空值）不受影响
  for (const text of ['password: hunter2', 'PASSWORD = abc123', '密码：hunter2', '我的密码是 hunter2', 'token: abc123']) {
    const r = detectSensitive(text);
    assert.ok(r.rules.includes('keyword_secret'), text);
  }
  // PoC：密码是 abc12345 / 密码为 abc12345 由原有 KEYWORD_SECRET 命中，且规则列表不因新增 nl:* 变化（兼容既有审计断言）
  for (const text of ['密码是 abc12345', '密码为 abc12345', '口令是 hunter2', '我的 token 是 abc12345']) {
    const r = detectSensitive(text);
    assert.equal(r.hit, true, text);
    assert.deepEqual(r.rules, ['keyword_secret'], text);
  }
  assert.deepEqual(detectSensitive('password: hunter2').rules, ['keyword_secret']);
});

test('占位符与教学文本不误报自然语言口令规则', () => {
  for (const text of [
    'password is required', 'password is not needed here', 'Password is optional', 'password is a placeholder',
    'password is placeholder', 'password is "xxxx"', 'password is ****', 'password is <your-password>', 'password is {{secret}}',
    'password is stored encrypted', 'password is now set', '请把 token 用起来', 'secret 是', '这是密码学入门课', '我的密码很简单',
    '密码是必填项', '密码是必须的', '密码是非常重要的', '密码是安全关键', '密码是多少', '密码为必填项', '密码设置为 12345678 是示例',
    'token is generated', 'secret is hidden', 'api key is missing', 'the password is unknown', 'password is invalid',
  ]) {
    const r = detectSensitive(text);
    assert.equal(r.rules.includes('nl:password') || r.rules.includes('nl:secret'), false, `${text} → ${r.rules.join(',')}`);
  }
  // 但真实口令仍然命中
  assert.equal(detectSensitive('密码是 abc12345').hit, true);
  assert.ok(detectSensitive('密码设置为 abc12345').rules.includes('nl:password'));
  assert.ok(detectSensitive('my password is hunter2').rules.includes('nl:password'));
});

test('Authorization Bearer：头部形式 8+ 位、裸 Bearer 20+ 位命中，普通文本不误报', () => {
  const hits = [
    'Authorization: Bearer abcdefgh12345678',
    'authorization: bearer abcdefgh',
    'Authorization = Bearer s3cr3t-t0ken',
    '{"Authorization":"Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig"}',
    `Authorization: Bearer ${'a'.repeat(8)}`,
    `Bearer ${'a'.repeat(20)}`,
    `curl -H "Authorization: Bearer ${'tok'.repeat(6)}" https://api.example.com`,
  ];
  for (const text of hits) {
    const r = detectSensitive(text);
    assert.equal(r.hit, true, text);
    assert.ok(r.rules.includes('auth:bearer'), `${text} → ${r.rules.join(',')}`);
  }
  for (const text of ['Bearer token', 'Bearer short', 'the bearer of bad news', 'Authorization: Basic dXNlcjpwYXNz', 'Bearer']) {
    assert.equal(detectSensitive(text).rules.includes('auth:bearer'), false, text);
  }
});

// ───────────────────────── 敏感检测：编码 secret ─────────────────────────

test('base64/hex 编码的 secret：显式标签与裸编码串均能解码后命中', () => {
  const token = 'sk-abcdefghijklmnop123456';
  const pw = 'my password is hunter2';
  const tokenB64 = b64(token);
  const pwB64 = b64(pw);
  const tokenHex = hex(token);
  const pwHex = hex(pw);
  // 显式标签
  for (const text of [`base64: ${tokenB64}`, `base64: ${pwB64}`, `b64=${tokenB64}`, `base64: "${pwB64}"`]) {
    const r = detectSensitive(text);
    assert.equal(r.hit, true, text);
    assert.ok(r.rules.includes('encoded:base64'), `${text} → ${r.rules.join(',')}`);
  }
  for (const text of [`hex: ${tokenHex}`, `hex: ${pwHex}`, `hex=${tokenHex}`]) {
    const r = detectSensitive(text);
    assert.equal(r.hit, true, text);
    assert.ok(r.rules.includes('encoded:hex'), `${text} → ${r.rules.join(',')}`);
  }
  // 无标签的裸编码串
  for (const text of [`配置 ${tokenB64} 如下`, `配置 ${pwB64} 如下`]) {
    const r = detectSensitive(text);
    assert.ok(r.rules.includes('encoded:base64'), `${text.slice(0, 20)} → ${r.rules.join(',')}`);
  }
  for (const text of [`配置 ${tokenHex} 如下`, `配置 ${pwHex} 如下`]) {
    const r = detectSensitive(text);
    assert.ok(r.rules.includes('encoded:hex'), `${text.slice(0, 20)} → ${r.rules.join(',')}`);
  }
  // 显式标签 + 解码含 secret 词（自审样例 secret123）
  assert.ok(detectSensitive('base64: c2VjcmV0MTIz').rules.includes('encoded:base64'));
  // 预览仍为原文前 2 码点
  assert.equal(detectSensitive(`base64: ${tokenB64}`).preview, 'ba*');
});

test('普通文本、长英文句、普通 base64/hex（非 secret）不误报 encoded 规则', () => {
  const benign = [
    'Hello world, this is a test.',
    'The quick brown fox jumps over the lazy dog.',
    '这是一段普通的记忆内容，没有任何凭据。',
    `base64: ${b64('Hello world, this is a test.')}`,
    `hex: ${hex('Hello world, this is a test.')}`,
    b64('Hello world, this is a test.'),
    hex('Hello world, this is a test.'),
    'd41d8cd98f00b204e9800998ecf8427e',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  ];
  for (const text of benign) {
    const r = detectSensitive(text);
    assert.equal(r.rules.includes('encoded:base64') || r.rules.includes('encoded:hex'), false, `${text} → ${r.rules.join(',')}`);
  }
  // 用 UTF-8 可打印的普通文本也不误报
  for (const text of ['配置说明 base64: aGVsbG8gd29ybGQ=', '订单号 20260101，预算 100 万']) {
    const r = detectSensitive(text);
    assert.equal(r.hit, false, `${text} → ${r.rules.join(',')}`);
  }
});

// ───────────────────────── 敏感检测：跨 content / data 边界 ─────────────────────────

test('scanSensitive：secret 拆在 content 与 data 字符串值两半时命中 split:boundary', () => {
  const token = 'sk-abcdefghijklmnop123456';
  const split = scanSensitive('请记住 sk-', '{"tail":"abcdefghijklmnop123456"}');
  assert.equal(split.hit, true);
  assert.ok(split.rules.includes('token'), split.rules.join(','));
  assert.ok(split.rules.includes('split:boundary'), split.rules.join(','));
  assert.equal(split.preview, '请记*');

  // glpat 前缀 + 8 位尾部
  const gl = scanSensitive('凭据 glpat-', '{"tail":"xxxxxxxx"}');
  assert.equal(gl.hit, true);
  assert.ok(gl.rules.includes('token:glpat'), gl.rules.join(','));
  assert.ok(gl.rules.includes('split:boundary'));

  // 自然语言口令跨边界
  const nl = scanSensitive('my password is ', '{"pwd":"hunter2"}');
  assert.equal(nl.hit, true);
  assert.ok(nl.rules.includes('nl:password'), nl.rules.join(','));
  assert.ok(nl.rules.includes('split:boundary'), nl.rules.join(','));

  // JSON Unicode 转义：raw data 看不到完整 token，解码值拼接后命中
  const escaped = scanSensitive('sk-', '{"tail":"\\u0061bcdefghijklmnop123456"}');
  assert.equal(escaped.hit, true);
  assert.ok(escaped.rules.includes('token') && escaped.rules.includes('split:boundary'), escaped.rules.join(','));

  // 嵌套 data 的字符串值
  const nested = scanSensitive('sk-', '{"nested":{"a":["abcdefghijklmnop123456"],"n":3}}');
  assert.equal(nested.hit, true);
  assert.ok(nested.rules.includes('split:boundary'), nested.rules.join(','));

  // 非 JSON 的 data 原文兜底
  const raw = scanSensitive('sk-', 'abcdefghijklmnop123456');
  assert.equal(raw.hit, true);
  assert.ok(raw.rules.includes('split:boundary'), raw.rules.join(','));

  // 反向：data 里是前缀、content 里是尾部
  const rev = scanSensitive('abcdefghijklmnop123456', '{"head":"sk-"}');
  // content 本身无前缀不命中；data 单独无尾巴不命中；但 data 值 + content 拼接命中
  assert.equal(rev.hit, true, rev.rules.join(','));
  assert.ok(rev.rules.includes('split:boundary'), rev.rules.join(','));
});

test('scanSensitive：无拆分时规则/预览与原来一致，普通内容不因拼接误报', () => {
  assert.deepEqual(scanSensitive('普通内容', '{"note":"api key: abcdef"}'), { hit: true, rules: ['keyword_secret'], preview: '{"*' });
  assert.deepEqual(scanSensitive('普通内容', '{}'), { hit: false, rules: [], preview: '' });
  assert.deepEqual(scanSensitive('我的密码是 hunter2', '{"note":"token: xyz"}'), {
    hit: true, rules: ['keyword_secret'], preview: '我的*',
  });
  for (const [content, data] of [
    ['今天天气不错', '{"mood":"happy"}'],
    ['hello', '{"x":"world"}'],
    ['task', '{"x":"management-system"}'],
    ['用户的偏好', '{"note":"喜欢喝咖啡"}'],
    ['普通内容', '{"a":"普通数据","b":"更多数据"}'],
  ]) {
    const r = scanSensitive(content, data);
    assert.deepEqual(r, { hit: false, rules: [], preview: '' }, `${content} + ${data}`);
  }
  // detectSensitive 单参结构不变：preview 恒为原文前 2 码点 + 星号
  assert.deepEqual(detectSensitive('glpat-xxxxxxxx'), { hit: true, rules: ['token:glpat'], preview: 'gl*' });
  assert.equal(maskPreview('glpat-xxxxxxxx'), 'gl*');
});

// ───────────────────────── LLM baseUrl 校验 ─────────────────────────

test('validateBaseUrl / isAllowedBaseUrl：只允许无凭据的 http(s) URL，允许本机与 IPv6', () => {
  const valid = [
    'http://llm.local/v1', 'https://api.openai.com/v1/', 'http://127.0.0.1:11434/v1', 'http://[::1]:11434/v1',
    'https://[2001:db8::1]/v1', 'http://localhost:8080', '  https://example.com/v1  ', 'https://example.com:8443/api',
  ];
  for (const url of valid) {
    const r = validateBaseUrl(url);
    assert.equal(r.ok, true, `${url} → ${JSON.stringify(r)}`);
    assert.equal(isAllowedBaseUrl(url), true, url);
  }
  const missing = ['', '   ', undefined, null];
  for (const url of missing) {
    const r = validateBaseUrl(url);
    assert.equal(r.ok, false, String(url));
    assert.equal(r.reason, 'missing_base_url', String(url));
    assert.equal(isAllowedBaseUrl(url), false, String(url));
  }
  const invalid = [
    'ftp://evil.example/v1', 'http://[::1', 'https://user:pass@host/v1', 'https://user@host/v1', 'http://:pass@host/v1',
    'javascript:alert(1)', 'file:///etc/passwd', 'data:text/plain,hello', 'not a url', '//example.com/v1', 'http://', 'https://',
    'ws://host/v1', 'wss://host/v1', 'https://host/v1 with space', 'gopher://host', 'http://exa mple.com/',
  ];
  for (const url of invalid) {
    const r = validateBaseUrl(url);
    assert.equal(r.ok, false, `${url} → ${JSON.stringify(r)}`);
    assert.equal(r.reason, 'invalid_base_url', url);
    assert.equal(isAllowedBaseUrl(url), false, url);
  }
});

test('resolveLlmRoute：无效 baseUrl 配置为未配置（invalid_base_url），DSH 内部路由不受影响', () => {
  const bad = 'ftp://evil.example/v1';
  const o = resolveLlmRoute(llmCfg({ openai: { baseUrl: bad } }), { hasDsh: false });
  assert.equal(o.provider, 'openai');
  assert.equal(o.configured, false);
  assert.equal(o.reason, 'invalid_base_url');
  assert.equal(o.baseUrl, bad);

  const a = resolveLlmRoute(llmCfg({ provider: 'auto', openai: { baseUrl: bad } }), { hasDsh: false });
  assert.equal(a.provider, 'none');
  assert.equal(a.configured, false);
  assert.equal(a.reason, 'invalid_base_url');

  for (const url of ['http://[::1', 'https://user:pass@host/v1', 'javascript:alert(1)', 'https://user@host/v1']) {
    assert.equal(resolveLlmRoute(llmCfg({ openai: { baseUrl: url } }), { hasDsh: false }).reason, 'invalid_base_url', url);
    assert.equal(resolveLlmRoute(llmCfg({ provider: 'auto', openai: { baseUrl: url } }), { hasDsh: false }).configured, false, url);
  }

  // DSH 可用时仍走 DSH（不因第三方 baseUrl 无效而失去内部通道）
  const dsh = resolveLlmRoute(llmCfg({ provider: 'auto', openai: { baseUrl: bad } }), { hasDsh: true });
  assert.equal(dsh.provider, 'dsh');
  assert.equal(dsh.configured, true);
  assert.equal(dsh.reason, 'dsh_internal');
  // provider=none 语义不变
  assert.equal(resolveLlmRoute(llmCfg({ provider: 'none', openai: { baseUrl: bad } }), { hasDsh: true }).reason, 'provider_none');
  // 有效 URL 行为不变
  assert.equal(resolveLlmRoute(llmCfg({ provider: 'auto', openai: { baseUrl: 'http://[::1]:11434/v1' } }), { hasDsh: false }).reason, 'openai_fallback');
  assert.equal(resolveLlmRoute(llmCfg({ openai: { baseUrl: 'http://127.0.0.1:11434/v1' } }), { hasDsh: false }).configured, true);
});

test('createOpenAiAdapter：无效 baseUrl 抛 BAD_CONFIG 且绝不调用 fetch；合法本机/IPv6 http 仍可请求', async () => {
  for (const baseUrl of ['ftp://evil.example/v1', 'http://[::1', 'https://user:pass@host/v1', 'https://user@host/v1', 'javascript:alert(1)', 'http://', 'not a url']) {
    let called = 0;
    const adapter = createOpenAiAdapter({ baseUrl, apiKey: 'sk-super-secret-key', model: 'm', fetchImpl: async () => { called += 1; return fakeRes(200, okBody('x')); } });
    const err = await codeOf(adapter.complete({ user: 'u', json: true }));
    assert.equal(err.code, 'BAD_CONFIG', baseUrl);
    assert.equal(err.retryable, false, baseUrl);
    assert.ok(err.message.includes('http(s)'), baseUrl);
    assert.equal(err.message.includes('user:pass'), false, '错误消息不得回显凭据');
    assert.equal(called, 0, `无效 baseUrl 不应触达 fetch：${baseUrl}`);
  }
  // 合法：IPv6 回环与本机地址继续支持
  const calls = [];
  const fetchOk = async (url, init) => { calls.push(url); return fakeRes(200, okBody('ok')); };
  assert.equal(await createOpenAiAdapter({ baseUrl: 'http://[::1]:11434/v1/', apiKey: 'k', model: 'm', fetchImpl: fetchOk }).complete({ user: 'u' }), 'ok');
  assert.equal(await createOpenAiAdapter({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'k', model: 'm', fetchImpl: fetchOk }).complete({ user: 'u' }), 'ok');
  assert.equal(await createOpenAiAdapter({ baseUrl: 'https://api.example.com/v1', apiKey: 'k', model: 'm', fetchImpl: fetchOk }).complete({ user: 'u' }), 'ok');
  assert.deepEqual(calls, ['http://[::1]:11434/v1/chat/completions', 'http://127.0.0.1:11434/v1/chat/completions', 'https://api.example.com/v1/chat/completions']);
  // 空 baseUrl 仍走 NOT_CONFIGURED（与无效 URL 区分）
  const empty = await codeOf(createOpenAiAdapter({ baseUrl: '', apiKey: 'k', model: 'm', fetchImpl: fetchOk }).complete({ user: 'u' }));
  assert.equal(empty.code, 'NOT_CONFIGURED');
});

test('createLlmClient：无效 baseUrl 不认领任务、complete 抛 BAD_CONFIG 且不请求 fetch；合法 URL 正常', async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return fakeRes(200, okBody('nope')); };
  const client = createLlmClient({ llmConfig: llmCfg({ openai: { baseUrl: 'https://user:pass@host/v1' } }), fetchImpl, sleep: async () => {} });
  assert.equal(client.configured, false);
  assert.equal(client.route.reason, 'invalid_base_url');
  assert.equal(client.status().configured, false);
  assert.equal(client.status().reason, 'invalid_base_url');
  const err = await codeOf(client.complete({ user: 'u' }));
  assert.equal(err.code, 'BAD_CONFIG');
  assert.equal(fetched, 0);

  const auto = createLlmClient({ llmConfig: llmCfg({ provider: 'auto', openai: { baseUrl: 'ftp://evil.example/v1' } }), fetchImpl, sleep: async () => {} });
  assert.equal(auto.configured, false);
  assert.equal(auto.route.provider, 'none');
  assert.equal(auto.route.reason, 'invalid_base_url');
  assert.equal((await codeOf(auto.complete({ user: 'u' }))).code, 'BAD_CONFIG');
  assert.equal(fetched, 0);

  // auto + DSH 可用 + 第三方 baseUrl 无效：DSH 正常；DSH NOT_CONFIGURED 时也不回落无效第三方
  const svc = {
    prepareCall: async () => ({
      config: { provider: 'p', model: 'm' },
      stream: async function* () { yield { type: 'text-delta', text: 'dsh' }; yield { type: 'finish', reason: { kind: 'stop' } }; },
    }),
  };
  const withDsh = createLlmClient({ llmConfig: llmCfg({ provider: 'auto', openai: { baseUrl: 'ftp://evil.example/v1' } }), dshService: svc, dshSelection: { provider: 'p', model: 'm' }, fetchImpl, sleep: async () => {} });
  assert.equal(withDsh.route.provider, 'dsh');
  assert.equal(await withDsh.complete({ user: 'u' }), 'dsh');
  assert.equal(fetched, 0);
  const dshMissing = createLlmClient({ llmConfig: llmCfg({ provider: 'auto', openai: { baseUrl: 'ftp://evil.example/v1' } }), dshService: svc, dshSelection: {}, fetchImpl, sleep: async () => {} });
  assert.equal((await codeOf(dshMissing.complete({ user: 'u' }))).code, 'NOT_CONFIGURED');
  assert.equal(fetched, 0);

  // 合法 URL 正常请求
  let calls = 0;
  const good = createLlmClient({ llmConfig: llmCfg(), fetchImpl: async () => { calls += 1; return fakeRes(200, okBody('fine')); }, sleep: async () => {} });
  assert.equal(good.configured, true);
  assert.equal(await good.complete({ user: 'u' }), 'fine');
  assert.equal(calls, 1);
  assert.equal(err instanceof LLMError, true);
});

test('自然语言口令：is:/was:/is =/set to: 带冒号等号分隔仍命中（回归 P2）', () => {
  const cases = [
    ['password is: hunter2', 'nl:password'],
    ['password is = hunter2', 'nl:password'],
    ['the token is: abcd1234', 'nl:secret'],
    ['pwd is: qwerty99', 'nl:password'],
    ['secret set to: s3cr3tValue', 'nl:secret'],
    ['secret was: topsecret42', 'nl:secret'],
    ['credential is: Zx9!kLm2Qw', 'nl:secret'],
    ['密码是：hunter2', 'keyword_secret'],
  ];
  for (const [text, rule] of cases) {
    const r = detectSensitive(text);
    assert.equal(r.hit, true, text);
    assert.ok(r.rules.includes(rule), `${text} → ${r.rules.join(',')}`);
  }
});

test('scanSensitive 第三参 extraText（keys）命中时返回 hit/rules/preview 且不泄漏原文', () => {
  const r = scanSensitive('普通记忆正文', '{}', 'my password is hunter2');
  assert.equal(r.hit, true);
  assert.ok(r.rules.includes('nl:password'));
  assert.equal(r.preview, 'my*');
  assert.equal(JSON.stringify(r).includes('hunter2'), false);
  assert.deepEqual(scanSensitive('普通记忆正文', '{}', '普通,触发词'), { hit: false, rules: [], preview: '' });
});

test('scanSensitive：keys 与 content/data 的跨边界分裂命中 split:boundary', () => {
  const content = 'alpha prefix sk-1234567890';
  const keys = 'abcdefghijklmnop beta suffix';
  assert.equal(detectSensitive(content).hit, false);
  assert.equal(detectSensitive(keys).hit, false);
  const ck = scanSensitive(content, '{}', keys);
  assert.equal(ck.hit, true);
  assert.ok(ck.rules.includes('token'), ck.rules.join(','));
  assert.ok(ck.rules.includes('split:boundary'), ck.rules.join(','));
  assert.equal(ck.preview, 'al*');
  assert.equal(JSON.stringify(ck).includes('1234567890'), false);

  const dk = scanSensitive('ordinary content', '{"t":"abcdefghijklmnop beta suffix"}', 'alpha prefix sk-1234567890');
  assert.equal(dk.hit, true);
  assert.ok(dk.rules.includes('token') && dk.rules.includes('split:boundary'), dk.rules.join(','));

  const three = scanSensitive('alpha prefix sk-', '{"m":"1234567890"}', 'abcdefghijklmnop');
  assert.equal(three.hit, true);
  assert.ok(three.rules.includes('token') && three.rules.includes('split:boundary'), three.rules.join(','));

  const commaKeys = scanSensitive('ordinary content', '{}', 'sk-1234567890,abcdefghijklmnop');
  assert.equal(commaKeys.hit, true);
  assert.ok(commaKeys.rules.includes('token'), commaKeys.rules.join(','));
});
