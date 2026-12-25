# 管理面板界面资料（docs/ui）

这个目录放的是**界面层**的资料，全部是离线可打开的静态页面，不参与插件运行时。

| 文件 | 是什么 | 怎么打开 |
| --- | --- | --- |
| `mock-panel.html` | 改版设计小样（纯静态，独立写死样式，用来定稿视觉），支持 `?w=420/600/720` | 直接双击 |
| `legacy-panel.html` | 改版**前**的交付样子（真实旧样式与结构的快照，合成数据） | 直接双击 |
| `panel-live.html` | 用 `lib/client.js` **真实产物**渲染的面板：样式、结构、文案、星标、计数、折叠全部走线上代码，只有 React 用本地 preact 顶替 | 直接双击；`?w=` 宽度、`?focus=folds` 只看折叠区、`?open=modes\|settings\|maint` 展开某一折 |
| `vendor/preact.umd.js`、`vendor/preact-hooks.umd.js` | `panel-live.html` 用的 preact 10.24.3（UMD，离线） | — |
| `shots/` | 验收截图：小样 420/600/720、改版前对照、真实渲染 420/720 与折叠区 | — |

## 小样与真实实现的差异（以真实实现为准）

小样是设计稿，落地时有三处必须写清楚的偏差：

1. **选中标签的文字色**：小样写的是 `color-mix(in srgb, accent 62%, white)`。真实实现改为同色系的 `--ds-accent-text`，在 27 个宿主主题的组合里实测对比度都 ≥4.5:1；纯 `white` 在浅色主题下只有 2.9:1。
2. **顶部模式条只表达项目级与全局默认**：服务端的优先级是「会话级临时切换 > 项目设置 > 全局默认」，但管理页拿不到「当前会话」，所以模式条显示项目级/全局默认，会话级切换在「模式设置（R1）」折叠里改。小样没有体现这一点，实现里在折叠内补了说明。
3. **折叠区位置**：小样把折叠画在列表下方；真实实现同样是三段折叠（设置 / 模式设置 / 导入导出与维护），默认全部收起，展开后仍居列表之后。

## 真实渲染页怎么工作

`panel-live.html` 先加载 `vendor/preact*.umd.js`，再加载 `../../lib/client.js`，然后用页面内的合成快照替换 `window.fetch`，最后 `render(Panel)`。因此：

- 改完 `lib/client/*.js` 后要先 `node scripts/build-client.mjs` 重建 `lib/client.js`，真实渲染页才会跟着变（否则看到的是上一次产物的缓存样子，记得给 URL 加个 `?r=` 参数强制刷新）。
- 页面里的示例条目用的是**服务端行结构**（`content`、`updated_at`、`source_session`、`archived`），不是驼峰命名；这与 `/api/dsh-soul/panel` 的真实返回一致。
- preact 只是渲染器替身，`createElement` / `useState` / `useRef` / `useEffect` / `useCallback` 语义一致；宿主侧的 slot、样式注入、`/api` 请求都不在这里跑。

## 验收截图对应关系

- `shots/panel-{420,600,720}.png`：设计小样三个宽度。
- `shots/panel-legacy-720.png`：改版前的交付样子。
- `shots/panel-live-{420,720}.png`：真实产物在 420 / 720 下的列表页。
- `shots/panel-live-folds.png`：真实产物折叠区（展开「模式设置（R1）」）。
