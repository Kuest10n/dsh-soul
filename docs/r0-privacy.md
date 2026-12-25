# R0 证据 9：仓库隐私清理（本地已完成；裁决后已强推并迁出备份）

- 执行日期：2026-12-25（Asia/Shanghai）。
- 依据：计划书 v2.0.1 §12.4「仓库隐私清理」。
- 结论：**本地仓库的工作树与 git 历史已清理并重建为单一初始提交；对 HEAD 全对象（132 blob + 18 tree + 1 commit）复扫，邮箱、本机路径命中均为 0。R0 裁决后（2026-12-25 18:55 +08）已在 forks=0 的前提下用显式旧 SHA 的 `--force-with-lease` 强推 main 与 v0.1.0，远端两引用均指向 `426e214…`；旧历史备份已迁出工作区，详见 `docs/r0-addendum.md` §1–§2。**

## 1. 清理前状态

- 清理前 `main` @ `77d0d4a4dd7d09341d8d0c17b76d4f7247a3ac05`（工作树干净）；本地另有 `backup-pre-scrub` @ `a02bf87…`、远端跟踪引用 `origin/main` 与 `origin/HEAD` @ `77d0d4a…`、轻量 tag `v0.1.0` @ `4602bea…`。
- 清理前先做了仓库外备份（不入仓库、不含在本次提交里）：仓库上级目录 `.tmp/r0-privacy-backup/` 下的旧 `.git` 完整副本 `dsh-soul.git/` 与 `git bundle`（`--all`，`git bundle verify` 通过、complete history）。旧历史与旧文件只保留在这两个本机备份中，供回滚。
- 旧历史对象（对备份扫描）：18 commits / 177 blobs / 50 trees / 2 tags；其中 **4 个提交**的作者或提交者为个人 QQ 邮箱；字面命中：QQ 邮箱域名出现在 10 个 blob、工作区真实目录名出现在 22 个 blob、含本机用户目录/安装目录/下载目录的绝对路径在 9 个 blob、`file:///` 盘符 URL 在 4 个 blob、旧下载目录路径 2 个 blob、另一工作区名 1 个 blob。
- 旧工作树（清理前 HEAD 的已跟踪文件）：邮箱正则 0 命中；真实本机路径命中 **10 个已跟踪文件、约 17 行**（下表）。另有 3 个 spike 结果里「盘符 + `<workspace>`」形式的占位符，顺手统一为 `<workspace>`。

| 文件 | 原内容类别 | 改写为 |
| --- | --- | --- |
| `docs/api-found.md` | Windows 安装目录绝对路径（asar 只读解包来源） | `<DSH_INSTALL>/resources/app.asar` |
| `docs/m1-store-contract.md` | 旧计划书在下载目录的绝对路径 | `dsh-soul 计划书 v1`（历史档案） |
| `docs/recon-events.md` | 安装目录绝对路径；旧会话目录名含本机用户目录短名与会话 UUID | `<DSH_INSTALL>`；`--<cwd 编码>--/session-<uuid>` |
| `docs/recon-llm-billion.md` | 安装目录绝对路径 | `<DSH_INSTALL>/resources/app.asar` |
| `docs/verify/migrate-raw-scope.mjs.txt` | DB、sessions、输出文件的本机绝对路径 | `<DSH_HOME>/...`、`<workspace>/.tmp/...`，并加 Redacted 注释 |
| `docs/verify/raw-scope-migration-20261225.md` | 真实工作区名、本机用户目录路径、另一工作区名 | `<workspace>`、`<DSH_HOME>`、`<other-workspace>` |
| `docs/verify/verify-m6-wire-20261225-0901.md` | 安装目录路径 | `<DSH_INSTALL>` |
| `spike/m0-probe/probe-result.json` | `execPath`、运行时安装路径、用户 Temp 短名 | `<DSH_INSTALL>`、`<TEMP>` |
| `spike/m0-better/better-result.json` | `file:///` URL 含安装目录 | `file:///<DSH_INSTALL>/...` |
| `spike/m1-review/testlog-final.txt` | 5 处 `file:///` URL 含工作区名 | `file:///<workspace>/dsh-soul/...` |

- 带盘符占位符清理：`spike/m0-better/better-result.json` 2 处、`spike/m0-extra/extra-result.json` 4 处、`spike/m0-probe/probe-result.json` 3 处（统一去掉盘符前缀，改为 `<workspace>`）。
- 保留的公开身份：GitHub 用户名 `Kuest10n`、仓库公开 URL、GitHub noreply 邮箱（`<用户名>@users.noreply.github.com` 形式）；`LICENSE`/`README`/`package.json` 中的项目公开信息不在清理范围。
- 保留的占位符与合成示例：`C:\Users\<user>`、`<DSH_INSTALL>`、`<DSH_HOME>`、`<workspace>`、`E:/work/...`、`E:/proj/...`、`E:\demo`、`D:/bench/soul-proj` 等，不指向本机真实路径。

## 2. 本地历史重建步骤

1. 先备份（见 §1）。
2. `git add -A` 暂存 11 个改写文件 + 9 个新增 R0 文件（8 个证据文档 + 1 个测试）。
3. `git checkout --orphan r0-root` → `git commit` 生成**无父提交的全新根提交**（作者/提交者均为 `Kuest10n` + GitHub noreply 邮箱；提交信息说明本次重建）。
4. `git branch -M main`；删除 `backup-pre-scrub`；删除远端跟踪引用 `origin/main`、`origin/HEAD`；`git tag -f v0.1.0 HEAD` 把轻量 tag 重指向新根；保留 `origin` 的公开 GitHub URL 以便确认后推送。
5. 清空全部 reflog，删除 `.git/REBASE_HEAD`、`FETCH_HEAD`、空的远程跟踪引用文件，执行 `git gc --prune=now --aggressive`。
6. 将本文件加入并 `git commit --amend --no-edit`，保持**单根提交**；再次 `git reflog expire … --all` + `git gc --prune=now --aggressive`，清除 amend 前的旧根对象。
7. 收尾 `git fsck --full --strict --unreachable --no-reflogs`：0 输出、exit 0；`git cat-file --batch-all-objects` 统计 151 个对象 = 132 blob + 18 tree + 1 commit，且 `git rev-list --all --objects` 恰为 151 行，说明对象库中**没有不可达的旧对象**。
8. Git 身份：本地仓库原已是 `Kuest10n` + noreply；把**全局** `user.name` / `user.email` 从个人昵称 / QQ 邮箱改为 `Kuest10n` / GitHub noreply 邮箱（`<用户名>@users.noreply.github.com` 形式），之后的 Agent 提交不再产生个人邮箱。

## 3. 清理后扫描结果（最终状态，工作树干净）

| 检查 | 规则 | 命中 |
| --- | --- | ---: |
| 已跟踪文件数 | `git ls-files` | 132 |
| 邮箱（工作树） | `[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}` 扫描已跟踪文件 | 0 |
| 个人 QQ 邮箱 / 两个 QQ 号 | 字面扫描已跟踪文件 | 0 |
| 真实工作区名 / 另一工作区名 / 旧下载目录路径 | 字面扫描已跟踪文件 | 0 |
| 本机用户目录名、8.3 短名、用户 Temp 短名 | 字面扫描已跟踪文件 | 0 |
| 指向安装目录的盘符路径与 `file:///` 盘符 URL | 字面 + 正则扫描已跟踪文件 | 0 |
| 全对象（blob + commit） | `git cat-file --batch-all-objects` 遍历 132 blob + 1 commit，按上述全部类别及大小写不敏感扫描 | **0** |
| 可达性 | `git fsck --full --strict --unreachable --no-reflogs` | 0 异常 / 0 不可达 |

- `git rev-list --all --count` = **1**；`git for-each-ref` 仅 `refs/heads/main` 与 `refs/tags/v0.1.0`，二者指向同一新根提交；不存在其他本地分支、远端跟踪引用、reflog 文件。
- 唯一提交的作者与提交者均为 `Kuest10n`（GitHub noreply 邮箱）。

## 4. 远端状态（裁决后更新）

- 清理完成时（19:00 前）远端仍为旧 `HEAD`/`main` = `77d0d4a…`、`refs/tags/v0.1.0` = `4602bea…`；当时未执行任何远端写操作，等待负责人确认。
- **裁决后已执行强推（2026-12-25 18:55 +08）**：公开 API 查得 `forks_count = 0` 后，因建库时删除了远端跟踪引用、字面 `--force-with-lease` 命令被拒，改用显式旧 SHA 的 `--force-with-lease` 分两步更新 main 与 tag；推送后 `git ls-remote origin` 核对 `HEAD`、`refs/heads/main`、`refs/tags/v0.1.0` 全部指向 `426e214cee85e1a9dcc780080ef47bdc598f80c1`。命令与前后原文见 `docs/r0-addendum.md` §1。
- 旧提交可达性实测：强推后 18:56:59 +08 访问旧 main `77d0d4a…` 与旧 tag `4602bea…` 的 GitHub 网页均返回 HTTP 200；仅记录、未处理。
- 仓库外备份已从 `<workspace>/.tmp/r0-privacy-backup/` 迁到工作区外 `E:\_backups\dsh-soul-old-history-2026-12-25\`；在仓库内 `git bundle verify` 通过后删除了旧 `.git` 副本，只保留 `dsh-soul-before-scrub.bundle`（850,632 字节）。

## 5. 回滚办法

- 旧状态仅保存在工作区外 `E:\_backups\dsh-soul-old-history-2026-12-25\dsh-soul-before-scrub.bundle`（`git bundle verify` 通过，complete history；旧 `.git` 副本已删）。需要回滚时从该 bundle 克隆即可回到旧 `main` @ `77d0d4a…`；远端已于 18:55 +08 强推为 `426e214…`，回滚远端需另行评估。

## 6. 收尾对比：desktop / web 配置与仓库运行文件哈希

基线（`docs/r0-baseline.md` §2）记录于 18:35；R0 全部实验结束后于 18:43 重新按 SHA-256 与字节数逐项对比，**14/14 完全一致**：

| 文件 | 结果 |
| --- | --- |
| `~/.dsh/profiles/desktop/cordis.patch.yml`、`cordis.yml`、`package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`node_modules/.modules.yaml` | 6/6 一致 |
| `~/.dsh/profiles/web/package.json` | 一致 |
| 仓库 `package.json`、`README.md`、`index.js`、`cordis.patch.yml`、`.gitignore`、`docs/DETAIL.md`、`lib/admin.js` | 7/7 一致 |

- 所有 R0 运行实验均使用独立配置：`~/.dsh/profiles/r0probe`（默认 `DSH_HOME` 下**新增**的独立 profile，未改 desktop 文件）与工作区外 `.tmp/r0home/profiles/r0extract`（`DSH_HOME` 指向工作区外副本）。desktop 配置未被写入、未启用/禁用任何内置插件、未调用插件管理器写操作。
- 说明：基线只记录了哈希与字节数，没有记录 mtime，因此不对 desktop 目录 mtime 作结论；以哈希一致为准。

## 7. 与硬规矩的冲突 / 例外

- 硬规矩 3「单次提交不超过 5 个文件」与计划 §12.4「隐私清理用全新初始提交重建历史」在本项冲突：重建后的单根提交包含全部 **132** 个跟踪文件，必然超过 5 个。本次按计划书优先执行新根提交，并已在 R0 裁决中被追认为“每次提交 ≤5 文件”的唯一例外；R1 起恢复「每次提交 ≤5 个文件、一个提交一个回滚点」。
