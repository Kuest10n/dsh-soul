# dsh-soul M8 发布准备契约

时间：2026-12-25 08:40（目标轮 7）。执行：lead（首个 m8-release 子代理在限流前已完成 package.json 修改与 LICENSE 创建，余下验证与文档由 lead 补齐）。

## 1. 包元数据

| 项 | 值 | 说明 |
|---|---|---|
| name | `@local/dsh-soul` | 本地作用域包名，不发布到 npm；`private: true` 保留 |
| version | `0.1.0` | 计划书 M8 要求 |
| license | `MIT` | SPDX 标识，与 `LICENSE` 文件一致 |
| type | `module` | ESM |
| main / exports | `index.js`、`./client → ./lib/client.js` 等 | 未改语义；`./client` 指向经典脚本打包产物 `lib/client.js` |

`LICENSE`：MIT 全文，`Copyright (c) 2026 dsh-soul contributors`。

## 2. files 设计

原 `files` 为 `index.js, lib, cordis.patch.yml, locale/*.json, docs, icon.svg, README.md`。改动仅一项：`docs` → `docs/DETAIL.md`。

- **纳入**：`index.js`、`lib`（含 `lib/client.js` 打包产物与 `lib/client/*.js` 源码、`lib/store/*`）、`cordis.patch.yml`、`locale/*.json`（`locale/zh.json`、`locale/en.json`）、`icon.svg`、`docs/DETAIL.md`（DSH 插件详情页展示文档，计划书要求包含）、`README.md`、`LICENSE`、`package.json`（npm 自动包含）。
- **排除**：`test/`、`bench/`、`spike/`、`scripts/`、`docs/api-found.md`、`docs/recon-*.md`、`docs/m*-contract.md`、`docs/backups/`、`docs/verify/`。
- `lib/billion.js`（M6 正在新增）位于 `lib/` 下，落地后自动纳入。其余 `lib/**` 全部属于运行期文件，保留 `lib/client/*.js` 源码无碍（体积小、便于排障）。

## 3. 实测验证

命令（`<workspace>\dsh-soul`）：

```bash
npm pack --dry-run --json --ignore-scripts
```

结果（M6 落地前，2026-12-25 08:40）：
- `@local/dsh-soul@0.1.0`，entryCount 35，size 219028，unpackedSize 785559。
- 文件清单：`LICENSE`、`README.md`、`cordis.patch.yml`、`docs/DETAIL.md`、`icon.svg`、`index.js`、`package.json`、`lib/*`（admin/capture/client.js/client/*/config/db/http/inject/llm/normalize/runtime/scope/store/*/tools/wiring）、`locale/en.json`、`locale/zh.json`。
- 未出现任何 `test/ bench/ spike/ scripts/ docs/backups/ docs/verify/` 路径；`docs/` 下仅 `DETAIL.md`。
- 脚本生成 `docs/verify/.pack-tmp.json` 并已删除；仓库内未留下 tgz。

说明：本机 git bash 下 npm 打印 `bash.exe: warning: could not find /tmp` 到 stderr，不影响 `--dry-run --json` 输出。

## 4. 未完成项与待办

- **干净 DSH 安装冒烟**：需在干净 profile/机器按 README 安装并验证 7 个工具、便签注入、管理页；当前仅在已安装的开发 profile 验证过（见 docs/verify 其它记录）。本轮未执行（无法在本机安全重置用户 profile），列为发布前人工验收步骤。
- **README 安装章节**由 M6 子代理重写；M8 验收时需复核其安装步骤与 `package.json` 一致。
- 若 M5-D 改动 `lib/client/*`，发布前必须重建 `lib/client.js`（子代理负责）并重跑 `npm pack --dry-run` 复核清单。

## 5. M6/M5-D 落地后的复核（2026-12-25 08:57–09:01）

- `lib/billion.js` 已随 `lib/` 自动入包：entryCount 35 → **36**，size 251555，unpackedSize 900393；docs 下仍仅 `DETAIL.md`，无 test/bench/spike/scripts/备份/verify。
- `README.md`（16328 字节）与 `docs/DETAIL.md`（17997 字节）已由 M6 重写为正式版本，`package.json` 的 `files` 已含 `docs/DETAIL.md` 与 `LICENSE`。
- `locale/*.json` 的 `meta.description` 已由 lead 从 M0 脚手架文案更新为已实现能力说明。
- 交付状态：代码、测试（302/302）、README/DETAIL/契约/验证记录齐备；**未做**：干净 DSH profile/机器按 README 的完整安装冒烟、真实 GUI 目视验收（CUA 桌面访问审批超时）。

> 后续更新（2026-12-25，审计加固后）：全量 `node --test test/*.test.js` 349/349 通过；开发 profile 已完成真实桌面 GUI 基础验收（页面加载、语言切换、设置展开、待审列表、搜索无结果/命中/清除），并修复搜索草稿未提交的问题；干净 profile/机器安装冒烟与写操作 GUI 验收仍待人工。详见 `docs/verify/verify-audit-20261225-1305.md`。
