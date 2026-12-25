# R0 证据 1：运行环境基线快照（变更前）

- 采样时间：2026-12-25T18:35:18+08:00（Asia/Shanghai），任何本次 R0 文件改动之前。
- 采样方式：只读。哈希由 Node `crypto.createHash('sha256')` 对磁盘文件字节计算；插件清单来自隔离副本上的 `--dump-config`（见 §3 说明），**没有**在 desktop 配置上启用/禁用任何插件，也没有调用任何插件管理器写操作。
- 隐私说明：本文件不写本机用户名/真实绝对路径；路径一律用 `%USERPROFILE%`、`~/.dsh`、仓库相对路径表示。

## 1. 运行时与主机

| 项 | 值 | 来源 |
| --- | --- | --- |
| DSH 桌面版 | 0.3.0-rc.5（`dsh-agent`、`dsh-llm`、`dsh-headless` 的 `package.json.version` 均为 0.3.0-rc.5） | 从 `app.asar` 只读解包的 `@deepseek-ai/*` 包元数据（工作区外 `.tmp/r0-ref`） |
| DSH 分发形态 | Electron 桌面应用；内置 bundle 在 `app.asar/dsh/node_modules/@deepseek-ai/*`，由桌面宿主托管 | `app.asar` 文件头目录 |
| DSH Web GUI | `http://127.0.0.1:56040` | 会话运行时上下文 |
| Node（仓库基准/测试使用） | v24.19.0（V8 13.6.233.17-node.51） | `process.version` / `process.versions.v8` |
| SQLite | 3.53.3（Node 内置 `node:sqlite`） | `select sqlite_version()` |
| 操作系统 | Windows 11 Home China 10.0.26300 x64 | `os.version()/os.release()/os.arch()` |
| CPU / 内存 | Intel(R) Core(TM) i7-9700F @ 3.00GHz，8 逻辑核 / 约 13 GB | `os.cpus()` / `os.totalmem()` |
| DSH 主进程 | 采样时 `DeepSeek Harness.exe` 可见 5 个进程（PID 11136、2604、13448、22232、20972） | `tasklist` |
| 旧全局 `dsh` CLI | 不在 R0 使用（历史版本 0.1.5-rc.2）；所有桌面运行时实验均用打包在应用内的 CLI 入口并带独立 profile | 前期侦察记录 |

> 说明：此前压缩摘要中出现过“Node 24.22.3”的写法，实际 `process.version` 为 **v24.19.0**，以本表为准。

## 2. 基线文件哈希（变更前）

| 文件 | SHA-256 | 字节 |
| --- | --- | ---: |
| `~/.dsh/profiles/desktop/cordis.patch.yml` | `fc0211520e7fce845550583352e33495c0e0f41c5866ebd3093195488b93033d` | 3825 |
| `~/.dsh/profiles/desktop/cordis.yml` | `c300dcf2ebc5f02062d6591268d29d3db6fe45e0cb138f5467276fe2ba06076e` | 223 |
| `~/.dsh/profiles/desktop/package.json` | `be28d770068503ea0c3efaac3c6888c37c13bdc9b4c8a416b20cada2cf0b0efc` | 1826 |
| `~/.dsh/profiles/desktop/pnpm-lock.yaml` | `f3a39876f8b25e9c9b2f48728c8e3a8584dc579edb334da886b3fdb204a44bcc` | 136170 |
| `~/.dsh/profiles/desktop/pnpm-workspace.yaml` | `80a7ec9755b58597647bbbf32e9be2ef7a923872078fd6fc040da39383f415cc` | 147 |
| `~/.dsh/profiles/desktop/node_modules/.modules.yaml` | `3e52759aa24abb428d67234d1032f0fedbc31d096e3ee7a05a86f07b1c8cfb08` | 35063 |
| `~/.dsh/profiles/web/package.json` | `90a63c301428715fcd3877b2710ec40443410d81bb3344ba505e98a367e8605a` | 1443 |
| 仓库 `package.json`（改动前） | `53b32a9bcd1547bd6be4375bc66251a1cdcd86790550e6c0c392f35fe10c4d7a` | 1123 |
| 仓库 `README.md`（改动前） | `99dd20d58c9b87cb0613253723f35162e2b9820770c14972fed6ea85d385b5f1` | 18525 |
| 仓库 `index.js`（改动前） | `23ebee89ac5a19d573dc952765bb063e6f03fbf3f708731807fbf12717b387af` | 7204 |
| 仓库 `cordis.patch.yml`（改动前） | `345ab85b42e148c4e74a56b3f2c4969c050aab3557f0b8c063f2eaf08646c649` | 225 |
| 仓库 `.gitignore`（改动前） | `23c5dc76a17bf8eb9c93c43af6970233cda1376ca78210bf4961becbd2913ba9` | 326 |
| 仓库 `docs/DETAIL.md`（改动前） | `7b7eec46dfde097c546af73a8c7ac96f5bf0ba6856b8174d9b07454963f6ca35` | 21436 |
| 仓库 `lib/admin.js`（改动前） | `9323cd7a5bbefbb49e2c0381357d7f8638283abe214f2e1057aca6de7d779d73` | 45740 |

早期草稿把不存在的 `lib/app.js` 也列入哈希并得到 ENOENT；本表已剔除该项，ENOENT 不是基线内容。

## 3. 已启用插件清单（桌面配置，只读推导）

**方法**：DSH CLI 拒绝在 profile 名为 `desktop` 时直接 `--dump-config`（`profile "desktop" is managed exclusively by the Electron application`）。因此把 desktop 的 `package.json`、`cordis.yml`、`cordis.patch.yml`、`pnpm-lock.yaml`、`pnpm-workspace.yaml` 只读复制到临时 `DSH_HOME` 下的 `profiles/r0baseline/`，`node_modules` 以 junction 指向原 desktop `node_modules`，再执行 `--profile r0baseline --dump-config`（exit 0，1844 行，工作区外 `.tmp/r0basehome-dump.yml`）。原 desktop 目录只做了读取与哈希，**未写入**。

**清单统计**（合成配置条目，不含其内部子配置）：

| 分类 | 数量 |
| --- | ---: |
| 合成条目总数 | 307 |
| 字面 `disabled: true` | 33 |
| 条件表达式 `disabled: !!js …` | 13 |
| 条件表达式中在 win32 下恒为关（`bash-sandbox`、`pwsh-sandbox`、`ui-cua`） | 3 |
| 条件表达式中在真实 desktop 语境下求值为开（其余 10 条，见下） | 10 |
| 折算“桌面实际启用” | **271** |
| 早期侦察记录的 259 是“未计条件表达式后取开”的粗数，不等于桌面实际 | — |

条件项说明：`plugin-manager`、`hmr`、`config-editor`、`settings`、`plugin-market` 为 `!ctx.get('profileContext')`，在真实 desktop 有 profileContext 时启用；`desktop-product-telemetry`、`product-analytics`、`workspace-dependencies`、`ui-sidebar-browser` 为 `…!== 'desktop'`，副本 dump 时为字面值关，真实 desktop 开启；`web-ui-win-bash` 为 `… !== 'win32'`，win32 下启用。三个平台恒关项：`bash-sandbox`（`=== 'win32'`）、`pwsh-sandbox`（`!== 'win32'`）、`ui-cua`（非 darwin 且非 win32 时关）。

**字面关闭的 33 项**：`tool-plugin-manager`、`tool-bash`、`tool-pwsh`、`tool-jobs`、`fs-observation-policy`、`tool-fs`、`tool-fs-search`、`agent-instructions`、`skill-filesystem`、`tool-skill`、`command-goal`、`plan-mode`、`compaction-basic`、`command-compact`、`tool-subagent-control`、`tool-subagent`、`tool-subagent-fork`、`workflow-ptc`、`tool-workflow`、`tool-result-pruner`、`tool-todo`、`tool-goal`、`tool-web`、`tool-registry-ptc`、`tool-session-control`、`experimental-inspector`、`web-ui-market`、`web-ui-agents`、`web-ui-ssh`、`web-ui-liangshen`、`web-ui-skill-explorer`、`web-ui-i18n`、`web-ui-pet`。

**明确开启清单（259 项，合成配置中无 `disabled` 字段的条目）**：

`timer, llm, deepseek-llm-api-extensions, session, session-log-deepseek, typert, typert-loader, typert-gateway, remote-access, session-title, session-title-llm, user-questions, agent, plugin-package-inventory-deepseek, agent-default-model, jobs, llm-retry, authorization, deepseek-account, deepseek-auth, credentials, llm-pi-ai, session-persistence-jsonl, session-data-persisted, attachment-local, session-query-sqlite, working-directory, working-directory-context, session-projection, storage, storage-json, storage-domain, session-projection-cache, otel, session-telemetry-otel, subprocess, cli-account, sandbox, sandbox-policy, approval, permission, shell-env, skill, upstream-skills, commands, command-feedback, goal, goal-round-driver, token-meter, subagent, agent-team, tool-agent-team, subagent-spawn-in-process, subagent-fork-in-process, ptc-runtime, timeout-policy, spill-local, spill-policy, session-checkpoint-policy, image-offload, repeat-tool-reminder, web, web-search-deepseek, web-deepseek-api, web-fetch-http, mcp-resources, tools, tool-registry-native, system-prompt, agent-loop, fs-sandbox, llm-deepseek, llm-deepseek-account, subagent-model-selection-settings, message-feedback, session-log-download, open-in-app, ui-file-actions, ui-context-menu, ui-open-in-app, shared-texture, workspace, session-reference, file-reference-local, session-stats, session-turn-outline, directory-picker, plugin-inventory, session-controller, job-controller, terminal-controller, workspace-files, schedule, ui-settings-account, ui-account-notifications, settings-controller, mcp-manager, mcp-account, workspace-controller, cordis-host-runner, web-startup, webserver, web-runtime, harness-dev-context, client-hmr, modules, script-realm, script-realm-iframe, connection, authentication-token, file-upload, api-remotes, cordis-client-runner, ui-theme, locale, shortcuts, ui-shortcuts, ui-layout, ui-responsive, ui-react, ui-slots, ui-primitives, ui-dockkit, ui-renderer, ui-session, ui-session-status, resources, ui-sidebar, ui-sidebar-right, office-kit, skill-office, ui-sidebar-documentpreview, ui-sidebar-terminal, ui-sidebar-files, ui-settings, ui-settings-general, device-hub, ui-device-info, remote-connection, ui-settings-models, ui-plugin-manager, ui-connector-account, ui-conversation, ui-approval, message-quotes, ui-chat, ui-brand-official, ui-attachment, ui-file-drag, ui-tool, ui-cordis, deliverable-file-references, ui-deliverables, workspace-changes, action-cards, client-ui-action-cards, creation-recommendations, client-ui-creation-recommendations, plugin-recommendations, client-ui-plugin-recommendations, ui-workspace, ui-directory-picker-browse, ui-directory-picker-native, ui-workflow-run, ui-input-trigger, ui-commands, ui-skill, ui-agent-team, ui-subagent, ui-reference, ui-secret-mask, ui-jobs, ui-schedule, ui-session-panel, ui-goal, ui-message-feedback, ui-model-selection, ui-permission, ui-agent-preset, entry-customization, ui-settings-session-log, deepseek-chat-import, ui-settings-shell, ui-settings-agent-loop, ui-settings-subagent, ui-settings-web-search, ui-plan, ui-user-questions, ui-trajectory, cua-runtime, preset-standard, preset-chat, preset-ptc, preset-minimal, preset-cordis, auto-review, session-inspector, client-ui-stats, slot-inspector, worktree, tool-worktree, optional-persistent-terminals, optional-session-search, optional-ralph, dsh-video-read, ui-plugin-market, worktree, tool-worktree, forge, forge-github, forge-gitlab, forge-session, forge-panel, translator, cot-translation, bili-native, bili-compaction-gate, wallpaper-engine, wallpaper-engine-about-notice, wallpaper-engine-mascot-avatar, wallpaper-engine-media-bridge, wallpaper-engine-pet-link, wallpaper-engine-fx, wallpaper-engine-parallax, wallpaper-engine-fonts, wallpaper-engine-glass, client-ui-connectors, timeline-experimental, office-preview, subagent-codex, tool-subagent-codex, subagent-claude-code, tool-subagent-claude-code, dsh-context, ds-harness-remote, web-ui-compat, web-ui-settings, web-ui-plugin-manager, web-ui-task-board, web-ui-task-board-github, web-ui-task-board-team, web-ui-dsh-agents-claude-code, web-ui-dsh-agents-codex, web-ui-dsh-agents-kimi-code, web-ui-dsh-agents-antigravity, web-ui-remote-bridge, web-ui-task-board-remote, web-ui-task-board-ssh, web-ui-usage, web-ui-session-archive, web-ui-diagrams, web-ui-browser-view, web-ui-community-plugins, web-ui-preset-center, web-ui-skin-center, exec-host, exec-host-ssh-config, tool-exec-host, client-ui-exec-host`（清单里 `worktree`/`tool-worktree` 等重复 id 来自多 bundle 注入，按合成条目计数）。

**加回桌面语境下求值为开的 10 项条件条目**：`plugin-manager`、`hmr`、`config-editor`、`settings`、`plugin-market`、`desktop-product-telemetry`、`product-analytics`、`workspace-dependencies`、`ui-sidebar-browser`、`web-ui-win-bash`。259 + 10 = 271。以上 271 项即本文件所称“桌面已启用插件清单”。

**重要发现（须负责人知晓）**：`@local/dsh-soul` **已安装但未加载**——它出现在 `~/.dsh/profiles/desktop/package.json.dependencies`（`link:` 指向工作区 `dsh-soul`）且 `node_modules/@local/dsh-soul` 存在，但 desktop 的 `dsh.profile.bundles` 不含 `@local/dsh-soul`，`cordis.patch.yml` 也没有 dsh-soul 条目；在只读合成的 1844 行配置中搜索 `dsh-soul`/`soul` 为 **0 条**。也就是说，本机 desktop 运行实例当前没有加载 dsh-soul 的运行时。另有 `dsh-soul` 独立配置文件暴露不出来的原因：其自身的 `cordis.patch.yml` 只是 bundle patch，需要 profile bundles 引用才会合并。R0 未改动这一点（规矩 2）。

**billion-context**：v0.1.219，`bili-native` 与 `bili-compaction-gate` 在合成配置中启用；`compaction-basic`/`command-compact` 字面关闭（bili bundle patch 行为）。

**运行时模型配置**：`agent-default-model` → provider `a2a`、model `a2a/sn-deepseek-v4-1-flash-1214`（实际请求体 model=`sn-deepseek-v4-1-flash-1214`）、reasoningEffort `low`；`llm-pi-ai` provider `a2a` baseURL `http://127.0.0.1:3065/v1`，apiKeyEnv `A2A_API_KEY`（解析自 `~/.dsh/.credentials.yaml` 的 refs 映射，密钥不抄录）。

## 4. 仓库基线

| 项 | 值 |
| --- | --- |
| 分支 / HEAD | `main` @ `77d0d4a4dd7d09341d8d0c17b76d4f7247a3ac05`（干净） |
| 基线可见提交数 | 5（均作者/提交者为 `Kuest10n` + GitHub noreply 邮箱；旧历史其余提交见旧备份分支，清理后统一重建，见 `docs/r0-privacy.md`） |
| 本地其他分支 | `backup-pre-scrub` @ `a02bf87…`（旧历史，含 QQ 邮箱作者与更多本机路径） |
| tag | `v0.1.0` → `4602bea…`（轻量标签，旧历史内） |
| 跟踪文件数 | 122 |
| 测试基线 | `node --test test/*.test.js`：349 tests / 349 pass / 0 fail（Node v24.19.0，约 2.2 s） |
| 基准基线 | `node bench/m1-bench.js`：10,000 记忆 + 100,000 原话，n=200，P50 19.86 ms / P95 27.96 ms / P99 35.96 ms / max 41.94 ms（详见 `docs/r0-bench10k.md`） |

## 5. 变更后对比（收尾时回填）

- 所有 R0 实验均在独立配置中进行：
  - `~/.dsh/profiles/r0probe`（DSH_HOME 默认，仅新增 profile 目录，不动 desktop 文件）；
  - 工作区外 `.tmp/r0home/profiles/r0extract`（`DSH_HOME=.tmp/r0home`，含 `.credentials.yaml` 副本，仅本机、不入仓库）。
- desktop 与 web 的 7 个关键文件在 R0 实验完成后的 SHA-256 与字节数复核与 §2 **完全一致（14/14 项）**，详见 `docs/r0-privacy.md` §6。基线未记录 mtime，故不对 mtime 作结论。
- 本次未调用任何插件管理器的写操作；未启用/禁用任何 desktop 内置插件。
