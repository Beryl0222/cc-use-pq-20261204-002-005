# 字幕校审台

供短剧译制编辑整理单集、单目标语种的字幕。导入带时间的剧本、SRT 和市场规格后，可以检查台词覆盖、译名和字幕可读性，保存审核决定，并以随附清单的 SRT 或 WebVTT 交付。

## 运行

需要 Node.js 22。依赖版本由锁文件固定。

```sh
npm ci
npm run build
npm test
npm run acceptance
```

`npm run acceptance` 使用本地合成剧本，实际导入待修改的字幕、核对修订和放行、导出交付并在接收端复核；随后运行平台限制流程演示（登记下架通知、三类字幕处理、片段签发与范围复核、放开后的方案对比）。

查看 `node dist/cli.js --help` 可获得命令用法。输入与输出均采用 UTF-8。照 `fixtures/river-04.json` 的结构提供剧本、单一语言字幕轨、发行配置和可选的人工锚点。时间范围使用毫秒，始点包含在区间内，终点属于下一段。轨道的 `timeOffset` 会作用到全部字幕。人工锚点以剧本台词标识和 SRT 编号配对，矫正后的时间仍须落在配置的偏差以内。

## 编辑与发行

- `inspect` 计算对齐、问题和数量，无须创建工作区。场景或角色变更会切断多句共用字幕的配对。场景术语优先于用词相同的全局术语。
- `apply` 接收 `request`、`expected`、`operation` 三项。首次使用 `expected: null`，后续用命令返回的 `generation`。原样重提同一请求会得到原回执。工作区应位于支持硬链接和原子重命名的本地 Linux 文件系统。
- 传入 `{ "kind": "replace", "data": … }` 导入一份输入文件结构的材料。材料改变后建立新版本并重新开始审核。用 `compare` 比对两个版本。
- `worklist` 列出审核问题，支持按场景、字幕、问题代码、级别和处理状态筛选，可用 `offset`、`limit` 翻页。 `timeline` 可看字幕落在哪些台词上。 `suggest` 会在适用时给普通文本提供断行建议。
- 传入 `{ "kind": "decide", "decision": … }` 保存人工决定。决定含问题 ID `finding`、`outcome`（`waive` 或 `reopen`）、`reviewer` 和 `reason`。硬性阻断需要修订材料。
- 传入 `{ "kind": "deliver", "format": "vtt" }` 签发已完成审核的版本。使用返回的 `delivery` 标识执行 `export`。后续修改不会覆盖历史签发物。接收方使用 `verify` 检查文件和清单，也可以提供从独立可信渠道拿到的清单 SHA-256。

## 平台限制与可播时段

平台要求暂时下架一段台词或镜头时，通知中的限制既可以以原句为单位（`{ "id": "r1", "utterance": "u1" }`，时段取该台词的原片时钟），也可以直接给毫秒区间（`{ "id": "r2", "start": 6000, "end": 6400 }`），区间允许从一个字幕块中间开始或结束。空 `items` 表示全部放开。时间仍遵循毫秒、始点包含、终点属于下一段的约定，所有区间都按字幕偏移后的原片时钟计算。

- 通知通过 `apply` 的 `{ "kind": "notice", "notice": { "id": "…", "items": […] } }` 登记，和其他请求一样按 `request` 幂等、用 `expected` 做乐观并发。通知保存在工作区版本链中；材料 JSON 也可以带可选的 `restrictions`（或 `notice`）字段，`inspect` 会直接返回方案。
- `plan ROOT EPISODE LOCALE [NOTICE_ID]`（别名 `cut-plan`、`cutplan`、`play-plan`、`release-plan`、`cut`、`takedown`、`restriction`）返回 `allowed` 可播时间段、`holes` 允许的空洞（每条带归属的原句与字幕）、`utteranceCoverage`、`gaps` 可播却无字幕的遗漏，以及每个字幕块的处理分类：
  - `keep`（可保留）：与限制无重叠，按原片时钟直接使用；
  - `rebreak`（需要重新断句）：限制沿已对齐原句切开共享字幕块，返回按行对位的 `proposal` 片段建议；编辑据此修改 SRT 并以 `replace` 建立新版本；
  - `retranslate`（有待重译）：可播残段与禁发内容共用整句或跨字幕短语，现有译文不能直接拆分，需要重新断句并翻译后再导入；
  - `excluded`（整段禁发）：整条字幕都在限制区间内，应随空洞移除；
  - `blocked`（归属或覆盖待证）：字幕未对齐到原句、对齐重合度不足且无锚点，或切口两侧归属无法证明；证据给出具体 `interval`、候选原句与字幕，`reviewPlan` 同时产生 `coverage_unproven` 阻断问题。
- 方案级审核 `planFindings` 还包含 `rebreak_required`、`retranslate_required`、`playable_gap`（可播时段内原句缺字幕，区别于按要求存在的空洞）。跨字幕术语（如 `The inn uses` + `the waybell.`）的匹配一律以最终可播文字为准：保留字幕取当前文本，重断句项取建议片段中可保留的行；尚未解决的重译/待证片段不产生术语证据。
- 带通知的签发使用 `{ "kind": "deliver", "format": "vtt", "notice": "通知ID" }`。签发前要求方案 `ready`（所有当前字幕均为 `keep`、无缺口、无待证段），并把可由空洞解释的 `missing_cue`（整句被限）等问题从交付闸门中豁免；其余审核问题仍按原有决定规则处理。签发记录内嵌当时的方案快照，`export` 的交付目录除字幕与 `inspection.json` 外还包含 `plan.json`（字幕、覆盖范围、允许空洞一起复核），清单登记其哈希。
- 接收端 `verify OUTPUT` 会解析 `plan.json`，逐条核对交付字幕完全落在 `allowed` 内、与 `blocks` 零重叠、时间与方案记录一致、方案处于 `ready`，并按包含 `notice` 与 `plan` 的完整载荷核对交付标识；输出新增 `plan` 复核摘要。历史片段交付不会被后续通知或材料修改改写，始终按签发时确定的范围核对。
- `notices ROOT EPISODE LOCALE`（别名 `restrictions`）列出工作区中的通知与当前激活通知。平台放开后登记新通知（例如空条目）、恢复完整材料版本，再用 `cutdiff ROOT EPISODE LOCALE FROM_NOTICE TO_NOTICE`（别名 `plan-diff`、`cut-diff`、`range-diff`、`plandiff`）对比两份方案：给出新增可播时段的精确几何差集、重新可用的字幕文字（`restored[].addedLines`）以及这次新增/消失的审核项（`findingsAdded`/`findingsRemoved`）。
- 完整命令行流程见 `tests/restriction-demo.mjs`（`npm run acceptance` 会依次运行原发行演示与该限制流程），结构化行为见 `tests/restriction.test.mjs`，输入样例见 `fixtures/river-04-restriction.json`。库入口为 `dist/restriction/index.js`，导出 `buildPlan`（别名 `buildCutPlan`）、`readNotice`（别名 `readRestrictionNotice`）、`diffPlans`（别名 `diffCutPlans`）、`reviewPlan`、`planView`、`checkPlanArtifact` 等。
