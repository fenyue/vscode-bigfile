# Changelog

## 0.4.11 — 2026-12-21

### Changed

- **说明页（README）改为中英双语精简版**：功能、快捷键、设置项、性能数据全部改用表格，新增文本模式与十六进制模式两张真实截图。原有的大段量测记录原样移到 PERFORMANCE.md，说明页保留链接。
- 仅为文档改动，功能与 0.4.10 相同。

## 0.4.10 — 2026-12-19

### Changed

- **工具栏按钮改为方框线框样式**：不再填充背景色，统一直角透明底；按钮类别只靠边框颜色和文字颜色区分（模式切换=链接蓝、编辑/保存=警告黄、复制=绿、其余=前景色）；「已开启」用加粗加亮边框表示，「未保存」用黄色加粗表示，两者都不再有底色。文本与十六进制两种模式样式一致。

## 0.4.9 — 2026-12-18

### Fixed

- **上下方向键逐行滚动**：文本模式按一次 ↑/↓ 精确移动一行屏幕行（自动换行时跨逻辑行），不再一小次跳过几十上百行；PageUp/PageDown、Home/End 与十六进制模式行为不变。

### Changed

- **十六进制视图只读光标**：不需要进入编辑模式也能浏览定位——点击任意字节放置光标（虚线框，与编辑态实线框区分），←/→ 在十六进制区逐半字节移动（自动跨字节进位）、↑/↓ 按行宽上下移行，光标移出视口自动滚入；只读态移动光标不改数据、不标记未保存。
- **十六进制视图信息栏回到顶部**：大小/编码/行号/偏移/选区重新显示在顶部工具栏（放不下自动省略），底部状态条在十六进制模式不再出现；文本模式信息栏保持原样。
- **十六进制视图滚动不再闪屏**：内容未变化的行不再每帧整体重建（行级签名比对），未取到数据的占位单元格对比度降低，滚动时不再整片明暗跳变。
- **文本滚动微闪缓解**：行请求前后各多预取一屏，小幅滚动命中已缓存内容；滚动定位与滚动条写回统一取整，消除帧间 1px 抖动。

### Added

- **工具栏分组与配色**：按钮按「模式切换｜查看（换行）｜编辑/保存｜复制（hex/text）｜编码」分组，组间加分隔线；模式切换用主色、编辑类用警告色描边、复制类用绿色描边、编码选择用输入框配色；标签与徽标圆角胶囊化，深浅主题下均可读。

## 0.4.8 — 2026-12-18

### Fixed

- **鼠标滚轮标准改为按屏幕像素滚动，每格三分之一屏**：0.4.7 按「逻辑行」换算，在自动换行（一行可能占多行屏幕）和压缩滚动条的大文件上仍会忽小忽大，十六进制视图仍走原生滚动、一格可跳几百行。现在文本（自动换行 / 不换行）与十六进制模式统一：滚轮每格移动当前视口高度的三分之一（屏幕像素）；触控板等小数增量按比例平滑累积；文件开头、中间、末尾步长一致。实现上用「顶行 + 行内像素」记录精确滚动位置并据此定位绘制行，只把最近似的整数 `scrollTop` 写回滚动条，因此大文件压缩滚动条（1 像素对应几百行）不再造成跳跃；换行布局测量/行高修正时保留该精确位置；任何非滚轮导航（滚动条拖动、键盘、跳转）仍以 `scrollTop` 为准。实测真实 9 GB ISO（CDP 真实鼠标滚轮）：十六进制视口 645px 每格 215px（顶/中/末/末尾向上全部一致，连续 5 次小增量 -43px 累积）；文本自动换行视口 644px 每格 214.7~215px；文本不换行视口 629px 每格 209.7px。

## 0.4.7 — 2026-12-18

### Fixed

- **文本模式鼠标滚轮滚动速度**：之前文本模式走浏览器原生按像素滚动——普通文件一格约 5 行，但 9100 万行的 ISO 因滚动条被按比例压缩，一格会跳几百到上千行。现在文本模式滚轮改为固定每格 3 行（按当前换行/压缩映射换算，触控板的小数增量累积不丢步；重度压缩文件一格不足 1 个滚动像素时至少移动 1 像素保持响应），并把换行布局的滚动条高度上限从 8M 像素提高到 30M 像素（仍低于 Chromium 约 33.5M 上限），压缩文件每像素对应的行数降到约原来的四分之一。实测真实 9 GB ISO（滚动高度 31,457,280 px）：轮子向下 3 格 scrollTop 0→3，向上 1 格回到 2。十六进制视图保持原有滚动方式。

## 0.4.6 — 2026-12-18

### Fixed

- **文本模式鼠标拖选「选不动 / 很卡」**：
  - 选不动：文本模式按下鼠标时不再调用 `setPointerCapture`（它把后续鼠标事件改发到行容器而不是文字上，浏览器原生拖选在第一次移动后就不再扩大选区；真实 9 GB ISO 上实测带捕获时选区冻结在 412 字符，去掉后随鼠标持续增长）。拖出文字区（行号栏/滚动条/视口外）仍由窗口级指针移动监听钳制终点，松开、取消、失焦都会结束拖选。
  - 很卡：拖到视口边缘触发自动滚动时，选区跨越的已渲染行最多保留 256 行（两端所在行始终保留）并停放在视口外，不再每帧重新定位与填充几百行；超出后丢弃的中间行会让复制改走宿主按行读取（完整原文）。真实 9 GB ISO 拖选自动滚动 60 步实测：帧间隔中位数 8.3 ms、95 分位 16.7 ms、最大 25.1 ms，无超过 50 ms 的长任务（修复前帧间隔 33~183 ms、长任务 50~127 ms）。
  - 回归测试：集成用例断言文本模式按下不调用指针捕获且拖选仍激活；原有选区、复制、长行与换行用例全部通过。

## 0.4.5 — 2026-12-18

### Performance

- **超大文件 / ISO 与超长行（T12b，0.4.5）**：
  - 完整行显示成为默认（`viewbigfile.maxLineDisplayChars` 默认 `0`）：超过 32 KB 的行在 DOM 中只保留可见切片，其余按需向宿主请求；首批切片按视口需要计算（移除固定 2048 字符首批与 1 秒延迟扩展），滚动、换行、选区、搜索命中的窗口取并集再请求缺失区间（单次 `sliceChars` 夹在 64..262,144 字符）；无截断省略提示，Ctrl+C 通过宿主 `copyRangeText` 扩展切片端点复制完整行（上限 64M 字符，超限/写剪贴板失败 toast；仅当选择确实从行首开始时才带隐藏前缀；宿主 `copyRangeText` 捕获异常并提示；复制监听不劫持输入框/对话框内 Ctrl+C；`editSliced` 文案与 nls 描述区分切片与显式截断）。行缓存按 12M 字符预算优先淘汰最长且不可见的行。
  - 多字节超长行：UTF-8/GBK/UTF-16 切片按字节窗口读取再解码并按字符裁剪，块边界不切坏多字节字符；不整行解码常驻；稀疏 char↔byte checkpoint 给出精确总数或可校正的字节比估算（新单测覆盖 UTF-8 中英混排长行与 GBK 双字节行）。切片行保留语法高亮（`tokensFor` 处理切片文本）。
  - 布局与定位：切片行在 `wordWrap` 下按完整虚拟换行高度处理，即使设置固定 `wrapLines` 行尾仍可达（例外：全文件自然换行总高超过 8M px 的压缩区滚到底留白为已知限制，见 README）；全局一致的字符↔视觉行映射（`effectiveChars/colsPerChar`）驱动切片窗口、滚动与命中可见性，修复切片漂移导致命中偏移；关闭自动换行时横向滚动范围按整行估算宽度一次性给足，切片由 `scrollLeft` 决定并即时请求；候选窗口合并本地重叠切片回包（保留选区），仅在端点节点确实脱离 DOM 或所在行被重建时重建选区；宿主 `serveLineSlice`/`reqLines` 失败回复错误消息让 webview 清 in-flight 并重试，切片回包带 modeGen/编码代际守卫（`resetCache` 后旧回包不得覆盖）。
  - 后台索引与渲染：按字节自适应采样（约每 1 MB 或每 4096 行一个参考点），扫描同时记录前 65,536 行的精确 span（偏移/内容字节/终止符），UTF-16 换行扫描分块定位并保留 CRLF、孤立 CR、BOM 与块边界语义，跳转只读取可见前缀；首屏初始化门控（首屏只发一次 `lines` 请求，`lines:0:55`）与重叠在途请求去重；多字节/UTF-16 读取分块解码并按需取前缀。文本模式缓存视口尺寸与滚动位置（面板移动/`clientLeft/Top` 变化在指针/滚轮/尺寸变化时刷新；二进制指针路径保持零布局读取），渲染与拖选期间不触发同步布局读取（换行行高测量延迟、拖选期间跳过 Range 捕获/恢复）；扫描进度节流至 20 Hz。
  - 实测口径与夹具：集成测试在 `os.tmpdir()` 运行时生成稀疏/分段大夹具（2.14 GB ISO 类 7,600 行、512 MB UTF-16LE 1024×262144 宽字符、1MB/16MB 单行、30×40KB 切片行等）并在结束时清理，不依赖本机已有文件；所有性能断言按用户可见绘制口径（异步等待回包与绘制，双 rAF 首屏/跳转/滚动帧 + `PerformanceObserver('longtask')` 统计 >50 ms 长任务；空样本 p95 返回哨兵值使断言失败；`iso-select` 与拖选帧测量在真正切片的超长行上执行）。本轮唯一规则为「开发构建上的干净完整运行」——未压缩、带测试探针、启动参数含 `--disable-gpu`（数字因此偏保守）；日志 `T12b-FAIL|` 计数 0 且恰有 2 行 `INTEGRATION PASS`；每轮启动 2 次（#1 请求 `locale=en`、#2 请求 `locale=zh-cn`，但测试环境无语言包，两次实际都是英文界面 `vscode.env.language=en`），两者差异只代表运行间波动。范围为提交 `67cc9f6` 上最终 3 次串行运行 × 2 次启动共 6 个样本的 min–max，由 `tmp/2026-12-18/extract-ranges.py` 机械提取到 `extract-ranges.out`（例外：ISO 首屏请求数、首屏覆盖率/空白带字段不在提取指标里，直接见日志/断言）；同一提交上后续运行（如维护者复查）可能因运行间波动有个别指标略超范围，不影响通过线结论。D7 观察到的「第 1 次启动慢、第 2 次快」成因未定（进程冷/热与请求 locale 影响字体回退均未做对照实验），留给后续任务。通过线（用户 2026-12-18 裁定）：`longTasks=0` 且 frame interval p95 ≤16.7 ms（= 一个 60Hz 帧，命名常量）；frame work p95 ≤16 ms、强制布局读 0、首屏/跳转/读取量目标不变；render p95 ≤8 ms 为工程参考预算（120Hz 一帧），`iso-select PASS` 统一打印并如实带 `render p95 X ms (reference; 8ms budget met|unmet)`；长行用例额外保留更严的 `render p95 <=16 ms` 硬门槛。`frameIntervalP95` 只统计连续活动帧，切片覆盖等待单独上报并有硬上限（30 帧 / 100 ms，超限 FAIL）：16 MB 拖选注入 40 ms 切片回包延迟后全 rAF p95 膨胀到 50–50.1 ms、等待 5 帧 / 41.8–42.6 ms（总 50–51 帧 / 409.2–423.4 ms，0 超时），活动帧间隔 p95 仍 8.3–8.4 ms、frame work p95 0.4–0.8 ms。实测 frame interval p95 = 8.4 ms 是本机 120Hz 刷新周期的触底值，同一 16.7 ms 硬线在 60Hz 屏（一帧 vs 两帧 120Hz）上更严格。实测：2.14 GB ISO 首屏绘制 118–149 ms（≤200 ms）、0 长任务、100% 覆盖/0 空白、单请求 `lines:0:55`、webview 首填 50.5–76.7 ms、脚本启动延迟 68–74 ms、读取 58.37–98.37 MiB（含后台索引扫描）；ISO 12 步滚动 render p95 0.8–1 ms（参考）、frame work p95 0.9–1.1 ms、frame interval p95 8.4–8.6 ms、0 布局读取、0 长任务、覆盖 100%/空白 0；跳 50% 33–35 ms（≤100 ms）、1 次 serve、2.65 MiB（≤16 MB）、落点行 3800、0 长任务，500 ms scrollTop 采样 start/min/max/last 均 4008297、dropPx 0、frames 61；跳到末尾（行 7599）25–36 ms（≤100 ms）、1 次 serve、2.08 MiB（≤16 MB）、末行文本已绘制、0 长任务（压缩区覆盖 2.9%/1 空白为已知底部留白限制）。512 MB UTF-16LE（随机宽字符）首屏 351–657 ms（目标 ≤200 ms，**未达**；1 个 212–503 ms 长任务，打印 `utf16-load PARTIAL: ...`）、跳 50% 24–484 ms（目标 ≤150 ms，第 1 次启动样本未达）；常用字符夹具首屏 154–188 ms（0 长任务；本次 6 样本均 ≤200 ms 并打印 `utf16c PASS`，未达样本打印 `utf16c PARTIAL ... >200ms`）；随机宽字符滚动 render p95 37.6–93.2 ms、frame interval p95 16.6–91.6 ms、0–6 长任务；随机 16 位码元夹具首屏 699–887 ms（2 个长任务 479–619 ms）、滚动 render p95 295.4–348.5 ms、frame interval p95 400.1–566.3 ms、10–12 长任务（只报数）。归因只保留实测：生僻字形回退是 >50 ms 长任务停顿的主要怀疑方向之一，尚未用 CPU profile 隔离证实，且两夹具同时改变字形稀有度与不同码点数（261 对约 5660），不是单变量对照；宿主侧 ISO 探测对合成 ISO 头与最小 ISO 9660 样本均给出 `windows-1252` 单字节路径；512 MB UTF-16LE 索引扫描 64 块最大 8.99 ms、总 348.54 ms（只报数）。1 MB/16 MB 单行首屏 94–121 / 93–101 ms（≤300 ms）、DOM 切片 5660 字符；长行滚动 render p95 0.7–1 / 0.7–1 ms、frame work p95 0.4–0.5 / 0.3–0.5 ms、frame interval p95 8.4 / 8.4–8.8 ms、0 布局读取、0 长任务；切片拖选 render p95 1.6–1.8 / 1.6–1.9 ms、frame work p95 0.9–1.1 / 0.9–1.3 ms、frame interval p95 8.4 ms、0 长任务、选择 19300 字符、等待 1 MB 0 帧/0 ms、16 MB 0–4 帧/30.7 ms；完整行复制 1 MB 105–121 ms、16 MB 564–699 ms；30 行切片选区拖选 render p95 1.1–1.3 ms（参考；6 样本均达 8 ms 预算）、render max 1.3–1.8 ms、frame work p95 1.4–1.5 ms、frame interval p95 8.4 ms、0 布局读取、0 长任务，同进程第二次拖选 render p95 1.1–1.3 ms（起时 2889.6–2929.8 ms、30 行 DOM/30 缓存行、堆 80–85 MiB，无会话累积；两次启动实际都是英文界面，#1 1.1–1.3 ms 与 #2 1.2–1.3 ms 重叠）；切片阶段 p95 0.8–1 ms（均值 0.39–0.441 ms），未变行均值 15.5 对变更 0.5、保留 14、切片 16，按切片缓存列宽扫描消除重复逐字符扫描；边缘拖选每步 1 次 `getBoundingClientRect`（30 行与 1 行 DOM 相同）。口径：`renderP95` 仅含 `renderCore`，后置 `measureRenderedSlicesAndCorrect` 与滚轮 `refreshViewportMetrics` 不在样本内；0 forced layout reads 只统计 `renderCore` 内；`readMB` 为 serve 窗口前后 reader 字节差，首屏打开含并发后台索引扫描读取，跳 50%/末尾在扫描完成后仅计本次行读取。显式 `maxLineDisplayChars=2000` 集成断言：行内可见内容 2000 字符、截断标记 1 个（截断行协议 totals=-1 时显示既有省略号 `…`）、设回 0 后恢复 5660 字符切片且无标记（`line-limit PASS`）；显式上限截断行的 Ctrl+C 会带该省略号；真实 `ClipboardEvent` 复制路径（切片行 20 字符抽查 / 跨切片多行 1657 与 1672 字符 / 普通行不劫持）与 toast 只读最新一条均已实测。例外上限：≤10,000 行且 ≤256 KB 文件走自然高度全量 DOM，≤32 KB 行保留单文本节点（整行下发），overlay/compare 行整行下发。

### 已知限制

- **UTF-16 文件首屏未达 200 ms 目标（已知限制，2026-12-18 用户裁定「做不到也不影响，列出原因即可」）**：随机码元 / 生僻码点的 UTF-16 样本首屏 351–657 ms（随机 16 位码元样本 699–887 ms），常用字符样本 154–188 ms。原因（按现有实测）：① 时间不在解析上——分项计时里宿主取行约 7.5 ms、webview 脚本渲染约 1 ms，其余约 589 ms 落在浏览器的文字排版阶段；② 排版慢的主要怀疑方向是浏览器字体回退（尚未用 CPU profile 隔离证实）：编辑器字体（如 Consolas）没有这些字符的字形，浏览器要逐个到系统字体里去找，而 Windows 上的 Chromium 不按字符缓存回退结果、找不到的结果也不缓存，屏幕上不同码位越多越慢（随机样本首屏约 5,660 个不同码位，常用字符样本只有 261 个，两者不是单变量对照）；③ 这是浏览器渲染层的行为，查看器把文字原样交给浏览器，改解析不会带来提速；可选的改进方向（把缺字形的码点换成占位符、显式声明回退字体链、首屏分帧渲染）会改变显示内容或涉及复制保真，另立任务评估（T12c）。同一样本的跳 50% 与滚动同样偏慢（见上）；ISO 类文件与常用字符的 UTF-16 文本不受影响。

## 0.4.4 — 2026-12-17

### Added

- **文本 ⇄ 十六进制模式切换（T12a）**：工具栏在 Search 按钮之前新增切换按钮（文本模式显示「十六进制视图 / Hex view」，二进制模式显示「文本视图 / Text view」，悬停提示说明目标模式；等待宿主解析行偏移时按钮显示「定位中」并禁用），点击后在同一标签页内原地切换视图：不销毁面板、标签位置不变（面板对象与 `viewColumn` 保持不变），重建另一模式的 reader/indexer、重置搜索/编辑/缓存与会话状态（`teardownHost`/`attachHost` 重挂监听，监听数量不随切换次数增长），以新 nonce 重新生成 `webview.html` 并在 `init` 中携带按新模式换算的 `initialByteOffset`，同步更新面板标题（`HEX — 文件名` / `文件名`）后 reveal；任一步失败会回滚到旧模式并报错，不留半初始化状态。位置保持按字节偏移：文本行首偏移 → 十六进制行 `floor(offset / bytesPerRow)`；十六进制行首偏移 → 文本中含该偏移的行（首批行到达后按偏移二分定位；若后台索引未完成且目标偏移超出已扫描前缀，先用采样点估算行号定位并标出「索引中，位置为估算」，扫描完成后若用户尚未滚动或按键（`interactionGen` 未变，滚动条/滚轮/指针按下/按键/横向滚动均会使校正失效）再校正一次；目标已在已扫描范围内时精确落位，不做冗余校正；文本顶行偏移尚未缓存时先向宿主按行号反查，期间按钮显示「定位中」，绝不上报假 0）。行内编辑或替换导致后续行偏移变化时，webview 同步修正行缓存与行偏移表的后续条目，保存并切换按行号映射到保存后的偏移。未保存修改（文本 `session` 或二进制 `hexEdits`）切换前弹出三选确认（保存并切换 / 放弃修改并切换 / 取消，取消项 `isCloseAffordance`，快速双击只弹一次），保存失败或取消不切换；脏状态由宿主真实会话判定。命令面板新增 `viewbigfile.toggleMode`、`viewbigfile.switchToText`、`viewbigfile.switchToBinary`（非 bigfile 面板激活时忽略）。协议只增不改：新增 webview→host `toggleMode{ target, topByteOffset, topLine?, topLineInnerOffset?, topByteOffsetExact? }`、`lineOffsetRequest`、`reqLinesAtOffset.initialLocate?`，host→webview `requestModeSwitch`、`lineOffset{ exact? }`、`initialEstimate`，`init` 增加可选 `initialByteOffset` / `initialOffsetEstimated`，`scanProgress` 增加可选 `scanDone`，`reqLines` / `reqLinesAtOffset` / `lineOffsetRequest` / `reqRows` / `gotoOffsetRequest` 增加可选 `mode` 戳。新增纯函数单测（`lineForByteOffset` / `byteOffsetOfRow`、估算换算 `estimateLineForOffset`/`offsetOfLineFromSamples`、滚动交互判定 `scrollInteract`）与集成用例 `mode-switch PASS` / `mode-switch-fix` 检查。回滚路径在重新初始化的旧 webview 里重放已恢复的命中列表（结果计数与高亮恢复），但当前命中标记与选区/光标状态会随 webview 重建而重置（不保留）。

### Fixed

- **模式切换第二轮评审修复（T12a，0.4.4）**：
  - fullWrap 零高度 spacer 与逻辑 `spacerH` 脱节，小文件自动换行开→关→开后 spacer 永久停在 `0px`、滚动条消失：`updateSpacerHeight` 改为比较实际写入 DOM 的高度，`fullWrap` 写 `0px` 时同步高度（集成 `wrap-toggle-spacer-cycle`）；`updateSpacerHeight` 只在有待校正导航时才同步读 `scrollTop`（主评审 P2-3）。
  - 切换与替换互斥：`replace-all`/`replace-one` 进行中拒绝切换并提示「替换仍在进行中」；替换任务增加代际校验（每批扫描前、每处落补丁前、回调前），`applyPreparedMode` 递增代际使旧模式继续体失效；替换进行中点切换被拒且面板保持完好（集成 `replace-busy-rejects-switch`）；`switchMode` 外层捕获异常并上报、释放 busy（集成 `error-injection-reports-and-releases-busy`）；`lineOffsetInfo` await 后再等 `editChain` 并重读脏状态，避免漏判等待期间到达的行内编辑。
  - Home/End 处理器在滚动前显式使待校正失效，PageUp/PageDown/方向键沿用窗口级滚动键守卫与真实滚动事件判定（集成 `end-key-cancels-correction`）；正文内普通单击不再取消校正（恢复为落点在 `#rows` 内不失效，仅滚动条/真实滚动失效，集成 `content-click-keeps-correction`）；宽度重置/恢复/二进制网格收窄产生的横向 clamp 提前登记为程序化滚动（集成 `hscroll-clamp-keeps-correction`）。
  - 不再上报假 0 / 假精确：`lineIndex` 新增 `lineOffsetInfo` 区分精确与估算，`lineOffset` 应答带 `exact` 标志（未知行回 `-1, exact:false`），`lineUpdated` 未知偏移保持 `-1`；`initialOffsetEstimated` 让目标视图标出估算位置（集成 `lineoffset-estimated-label`、单测覆盖）；保存后行首解析失败时从保存后索引重算或按补丁字节差换算，仍不确定则标记估算（集成 `save-switch-line-start-fallback`）。
  - `initialByteOffset` 在 `init` 发出后清零（集成 `initial-offset-consumed-after-init`）；旧 webview 在途 `rows` 消息在 webview 侧按当前模式丢弃，宿主对 `reqLines`/`reqRows`/`reqLinesAtOffset`/`lineOffsetRequest`/`gotoOffsetRequest` 校验当前模式（消息仅新增可选 `mode` 字段兼容旧端）。
  - 采样点不足 2 个时 `estimateLineForOffset` 改用已扫描前缀线性外推 `(offset/scannedBytes)*completedLines`，早扫描阶段保守回退为 0（不再按 `ceil(size/100)` 假总行数估出千万行，单测覆盖）；`isOffsetScanned` 边界改为 `<=`（`offset == dataStart` 不再走估算，`getLinesAtOffset` 同步只在真正超出已扫描前缀时等扫描）；空文件不再残留 `pendingInitialLocate`；`scanProgress` 带 `scanDone=true` 时调用 `updateFullWrapMode()`；`resetReadyForNewWebview` 不再提前 resolve 旧 `readyPromise`；删除已无用的 `nextPanelForTest` 探针。
  - 文本→十六进制→文本往返幂等：面板记住离开文本模式时的精确文本偏移（仅当二进制视图仍停在同一行时沿用），非 16 字节对齐行首连续 10 次往返不再每次上漂一行（集成 `nonaligned-roundtrip-10x` 并更新 `nonaligned-line-rounding` 期望）。

## 0.4.3 — 2026-12-16

### Fixed

- **自动换行留白（T11a）**：行高估算与显示长度同口径（扣除行尾终止符；截断上限按编码换算：单字节取 `maxChars` 字节、UTF-16 按码元换算、多字节用已加载行的字节/字符比和字符列宽自适应估算）；`visLinesOf` 去掉无条件 +1，改为 `max(1, ceil(bytes/effectiveChars))`，上限按 `maxChars × 2` 显示列换算（窄窗/高缩放/UTF-16 中文不再被 100 行上限截断）；`computeEffectiveChars` 按 `.ct` 实际宽度（不含行号栏）计算，不再使用固定 0.98 系数。已渲染行在首帧绘制前实测实际可视行数与列宽并写入高度；未测行保留单向实测兜底（只增不减、重写 `rowTops` 后缀、保持顶行及行内偏移），长行跳转在目标行批次加载后按目标行重锚。
- **虚拟换行滚动与拖选（T11a）**：虚拟换行渲染新增行按行号有序插入（nowrap / 每行换行 / fullWrap 三条路径），滚动往返后 DOM 行序保持升序；每行记录渲染签名（文本、总行数、偏移、命中、编辑态、语法高亮、编码、reload），滚动帧内容未变的行跳过文本重建；非空选区的端点行保留在 DOM 中，DOM 变动后按（行号, 字符偏移）恢复原生选区，reload/config 清缓存前捕获、新行落地后恢复；拖选进行中延迟内容宽度与 `scrollLeft` 改动至指针抬起，拖到滚动条区/内容外时按最近行最近可视位置钳制终点，buttons=0/pointercancel/lostpointercapture 复位拖选，横向滚动后长行选区不塌缩、不截断。
- **二进制（十六进制）模式拖选跟手、不再漏选（T11c）**：拖选期间不再整窗重建行与 DOM；新增 `paintBinarySelection` 只对选区变化范围内的可见 hex/ASCII 单元格切换 `sel`，更新用 rAF 合并（每帧至多一次绘制与一次 `selectionChanged`，松开鼠标/取消时强制刷出），底栏分段改为只更新发生变化的 span。指针命中改按坐标换算（行按当前滚动映射定位，列按单元格 x 区间或最近中心），cell 间隙、分组间隙、ASCII 左间距与行号栏都夹到最近字节并阻止浏览器原生默认行为；未加载行可先落锚点，数据到达后补画选区；拖出内容区上下左右时夹到首/末可见字节。按下时在稳定容器捕获指针，补齐 `buttons===0`/`pointercancel`/`lostpointercapture`/`blur` 复位，丢失 `pointerup` 后移动不再改动选区。

## 0.4.2 — 2026-12-16

### Fixed

- **关闭自动换行后的滚动/缩放（T10a）**：工具栏取消/勾选自动换行（`wordWrap`/`wrapLines`/fullWrap 任一变化）都会重新布局、重写 spacer 高度并按原顶行重锚，不再停在旧的 0px/半高 spacer 导致跳转与滚动错位；非换行虚拟滚动区的行块位移改用与滚动映射同一公式 `scrollToY(first)`，大文件压缩滚动区（10 万行级别）在 50%/90%/100% 位置首行稳定贴住视口顶，无顶部空白与行偏移。
- **缩放保留横向位置**：字体缩放不再把 `scrollLeft` 清零；布局前保存横向位置、宽高重算后夹紧恢复，文本模式内容宽度改为保留历史最大值（只增不减），长时间滚动后放大不会因只量当前可见短行而丢失横向滚动范围；滚轮缩放的锚点内偏移按新旧行高比例缩放。
- **工具栏/底栏可读性（T10a）**：工具栏、对话框、提示与底栏字号改为跟随编辑器字号并设下限（工具栏/对话框 ≥13px，状态/底栏 ≥12px），按钮/输入框/下拉 `font: inherit`，去掉全部写死的 11px；状态文本按段生成 span（textContent 赋值）：标签用描述前景色、数值用前景色、偏移用数字图标色、选区/命中用信息色、未保存脏态用警告色。只读模式下不再显示 “Read-only / 只读” 标记（编辑中 / 未保存仍显示）。
- **二进制底栏补全字节信息**：底栏新增 `Row r/n`（当前行/总行数）与偏移十进制 `(dec)` 显示，与大小、编码、选区一并分段着色。
- **评审修复（T10a）**：reload 清空历史横向内容宽度，且首帧空行尚未量出宽度时不提前消费待恢复的 `scrollLeft`（等有内容的行渲染后再夹紧恢复）；fullWrap 加载中不再用空 DOM 的 0 覆盖未消费的顶部锚点；resize 在 fullWrap 下配对释放待恢复横向位置；同一会话新建面板即时使用最近一次缩放（并串行化持久化写入，避免重置后读到陈旧字号）；二进制底栏在输入未变时跳过分段重建。

## 0.4.1 — 2026-12-16

### Performance

- **文本模式打开二进制类文件（T9a）**：fullWrap 自然流渲染增加 256KB 总大小门限，1MB 以上的二进制文件改走虚拟 wrap 路径（不再一次性构建全量行 DOM）；虚拟 wrap 行高按显示列等价上限（每行最多 2×`maxLineDisplayChars` 显示列，并镜像宿主 8MB 单行读取上限）封顶，超大单行在中窄窗口下不再顶到 100 视觉行；lineIndex 增加有界 span 缓存（最近 8192 行），重复读取同一区域走 O(1) 缓存；UTF-8/单字节换行扫描改用原生 `Buffer.indexOf`（UTF-16 路径保持原语义），10MB 无换行文件的扫描与取行耗时显著下降。
- **二进制（十六进制）模式流畅度（T9b）**：`renderBinary` 不再每帧调用 `applyContentWidth`，列宽仅在字体/缩放/窗口尺寸/`bytesPerRow`/`bytesPerGroup` 等布局变化后一次性计算，横向滚动在列宽超出视口时仍可用；缺失行改按「从首个缺失行到连续缺失段末尾」增量请求（滚动一行只取一行，不连续缺口按回包逐段补齐，在途请求覆盖缺失段起点时不重复发送，保留 `bytesPerRow` 陈旧回包校验）；`rows` 回包只重绘不再刷新工具栏，底部状态栏文本缓存上次值，未变化时跳过 DOM 写入。
- **评审修复（T9c）**：长行行高上限改为显示列等价口径（见上）；`bytesPerGroup`/`bytesPerRow` 热切换保留横向滚动位置（窗口缩放/字体缩放仍按原语义回到最左），网格变窄后横向滚动范围随之缩回；二进制缺失行的在途请求按区间集合跟踪，只由覆盖该起始行的 `rows` 回包释放，快速滚动/跳转的并发请求不再互相误清导致重复发送。

## 0.4.0 — 2026-12-16

### Added

- **二进制（十六进制）视图界面向 hexfile 对齐（T8a）**：
  - 视觉：`body.binary` 模式类现在随 init/config/reload 正确切换（修复此前二进制专属 CSS 全部失效的缺陷）；偏移列灰蓝、十六进制列前景色、ASCII 列青色（`--vscode-terminal-ansiCyan`）+ 16px 左间距、单元格 2ch/1ch 居中、分组间距、修改字节红色加粗、搜索命中加描边、光标 focusBorder 描边、二进制行高 20px 兜底，工具栏按钮按 hexfile 次灰底/圆角/`.on` 描边/`.dirty` 主蓝底。
  - 新增配置 `viewbigfile.binary.bytesPerGroup`（1/2/4/8，默认 1）：十六进制列按组显示额外间距，热切换即时重绘并保持字节锚定。
  - 工具栏新增「复制十六进制 / 复制文本」按钮与命令 `viewbigfile.copyHex` / `viewbigfile.copyText`、`Encoding` 标签、`Editing` / `Read-only` 模式标签（二进制下隐藏原工具栏 `.status` 摘要，保留编辑提示）。
  - 新增底部状态栏 `#status`：显示 `Size`（<1KB 追加 bytes）、`Encoding`（auto 追加选项名）、`Offset`（焦点字节，否则光标字节）、`Sel`（选区范围与字节数），随选区/光标/编码/配置/加载更新。
  - 查找对话框在二进制模式新增 `Hex bytes` 复选框（默认不勾，对齐 hexfile）：勾选时严格按十六进制字节串解析，不勾时按当前编码编码文本；搜索消息附带显式 `hexMode` 标志，文本搜索路径不变。
  - 跳转到偏移占位符改为示例 `0x20 / 32 / 1KB`；二进制面板标题加 `HEX — ` 前缀。
- **二进制（十六进制）模式交互向 hexfile 对齐（T8b）**：
  - 右键菜单 `#ctxmenu`（二进制模式）：复制内容（`copyRequest text`）、复制字节字符串（`copyRequest hex`），编辑模式追加剪切与粘贴；按 `data-byte`/`data-zone` 映射点击字节，右键选区内保留选区、选区外折叠到该字节并重绘，空白处仅在已有选区时弹出；位置自动夹在视口内，点击菜单外/滚动/Esc 关闭，文案 en/zh 双语。
  - `Ctrl+Z` 撤销：编辑模式下逐条回退待保存的覆写修改（`HexEditorState.undo()`），同步脏标记并刷新受影响行；空撤销栈静默无副作用，不置脏。
  - 编辑键盘 parity：hex 区左右键在高低 nibble 间移动、ASCII 区按字节移动；Home/End 跳到当前行首/行尾字节；Backspace/Delete 仅移动光标（覆写模式不改文件长度）；非编辑态 Home/End/PageUp/PageDown 保持原有滚动行为。
  - 二进制模式专属编辑确认文案（覆盖式编辑说明，不再复用文本模式整行替换警告）；文本模式确认文案不变。

### Fixed (review hardening)

- 二进制模式评审修复（T8c）：编辑态键盘移动同步选区给宿主（复制/剪切/粘贴不再使用旧选区）；二进制搜索早退先递增 `searchGen` 取消在途旧搜索，空/非法输入给出提示；`body.binary` 脏保存按钮去掉残留 outline；底栏 `#status` 超长省略；二进制 Find 占位符说明 `Hex bytes` 复选框语义；Find/Go-to 切换时重置复选框；undo 与保存互斥；`BinarySearchExtras` 双端类型绑定；copy 命令从编辑器标题菜单移除（保留命令面板）；空文件 render 刷新底栏；分组配置文案统一为「每组字节数」。

## 0.3.1 — 2026-12-16

### Fixed

- Review hardening (all included in the 0.3.x line): wrap-mode prefix-sum
  row-top table no longer gets poisoned with NaN by sparse line batches from
  goto/search jumps; binary `bytesPerRow` hot-switch re-anchors the viewport by
  byte offset instead of stale row index; replace-one and save are mutexed
  against concurrent replace-all (save backup prompt no longer races edits);
  failed row requests clear the webview inflight key; stale-grid row replies
  are dropped; variable-length edits update wrap row heights; copy/cut
  selection capped at 16 MiB; same-second backups can no longer overwrite each
  other; docs wording for `binary.bytesPerRow` matches live-apply behavior;
  a rejected byte edit no longer flashes a false dirty state.

## 0.3.0 — 2026-12-15

### Added

- **二进制（十六进制）视图**：资源管理器/编辑器标题菜单「以十六进制打开」或命令面板
  `Big File Viewer: Open as Binary (Hex)`，以每行固定字节数的偏移列 + 十六进制列 +
  ASCII 列查看任意文件（`viewbigfile.binary.bytesPerRow` 可选 8/16/32，默认 16）。
  行高缩放独立于文本视图（基线 20px，最小 12px），Ctrl+滚轮/快捷键同样可用。
- **二进制搜索**：搜索框输入十六进制字节串（如 `DE AD`、`0xdead`）或普通文本
  （按当前编码编码），全文件流式字节搜索，命中字节高亮、F3/Shift+F3 循环跳转。
- **二进制编辑与保存**：编辑模式下十六进制区逐 nibble（0-9a-f）、ASCII 区整字节覆写；
  Ctrl+C/X/V 按最后聚焦区复制（字节串/内容）、剪切（覆写 0x00，不改文件长度）、
  粘贴（十六进制串优先，否则按编码编码，超文件尾拒绝）；保存走等长就地补丁，
  保存前同样经过「是否备份原文件」提示门。
- **替换**（文本视图）：搜索对话框新增替换单处/全部替换；全部替换按轮次流式扫描
  （每轮 ≤10000 命中），手工编辑过的行自动跳过。
- **保存备份设置** `viewbigfile.saveBackup`：ask（默认，保存时三选）/ always（总是
  备份为 `<文件>.bak`，已存在则追加时间戳）/ never。

### Fixed

- 状态栏文件大小改回「精确字节数 + 1024 进制自适应单位」（如 `10111 (9.9 KB)`）。
- 自动换行模式按每行实际高度占位（前缀和行高表），长短行混排不再出现大片空白；
  小文件（≤10000 行）整树自然流式渲染。
- 快速下滑不再整片白屏：缓存改渐进淘汰（不再全清）、预渲染按像素超额、
  大文件 wrap 渲染增量重建。
- 搜索计数完整可见（对话框关闭按钮固定最右）。

## 0.2.6 — 2026-11-04

### 改进（冒烟反馈）

- **命中关键字高亮改饱和橙黄**（`rgba(245,166,35,.45)`）：浅灰命中行上关键字
  一眼可辨；不再随主题高亮色变化。

## 0.2.5 — 2026-11-04

### 改进（冒烟反馈）

- **搜索对话框不再阻塞下方内容**：去掉全屏暗化黑罩，对话框层改为点击穿透
  （`pointer-events: none`，仅对话框自身接收点击）——对话框开着也能直接
  滚动、选择、复制下面的文本；位置从屏幕居中改为工具栏正下方（可拖动不变）。
- **命中行底色改中性浅灰**（`rgba(128,128,128,.16)`）：命中词仍保持较深的
  主题琥珀高亮，行浅词深更易定位。

## 0.2.4 — 2026-11-04

### 新增

- **Ctrl + 滚轮 / 触控板捏合缩放字号**：以光标所在行为锚点，缩放后不跳行。
  滚轮增量先按 `deltaMode` 归一为像素，再累积到 40 px 阈值才步进 1 px，
  触控板误触不会让字号乱跳；字号范围 8–40 px。
- **`Ctrl+=` / `Ctrl+-` / `Ctrl+0`**：放大 / 缩小 / 重置（重置 = 跟随主题编辑器字号）。
  只作用于查看器的行字号，不改工作台 `window.zoomLevel`；快捷键以
  `viewbigfileViewerFocused` 为条件注册，离开本视图即失效。
- **字号持久化**：缩放值写入 user 级 globalState（`viewbigfile.fontSize`），
  重开标签页或重启 VSCode 后保留；多个查看器标签之间同步。
- **键盘滚动**：内容区可点击聚焦（`#scroller tabindex="0"` + `:focus-visible` 焦点描边），
  方向键 / `PageUp` / `PageDown` 交原生滚动，`Home` / `End` 直接跳到首行 / 末行
  （包括 capped spacer 的超大文件）。
- **`Ctrl+A` 显式提示**：虚拟滚动下只能选中已渲染的可见行，此时弹出提示，
  不再静默产生不完整的复制内容。

### 修复

- 行高与字号同源：`.row` 的 `height` / `line-height` 与 fullwrap 的 `min-height`
  改为由 `applyRowMetrics()` 写入的 CSS 变量（`--row-h` / `--unit-row-h`），
  放大字号不再裁切文本，虚拟滚动映射也不会与视觉行高脱钩。

## 0.2.3 — 2026-11-04

### Fixed

- Wrap mode now renders every line at its **natural height** for files up to
  10,000 lines: a short line is one 18 px row, and a long line takes exactly
  the wrapped height it needs. This removes the huge blank gaps caused by the
  uniform maxLineDisplayChars row height. Larger files keep the fixed-height
  virtual model, now sized from the longest line discovered by the background
  scan (`maxLineBytes`) instead of the configured display cap.
- The Wrap toggle's active state is a filled button instead of the thick
  generic outline.

## 0.2.2 — 2026-11-03

### Fixed

- Wrap mode actually wraps now: the content cell is a flex item, so it needs
  `min-width: 0` to shrink to the row width — without it the cell expanded to
  the unbroken line width and the text stayed on one line.

### Changed

- `viewbigfile.wordWrap` defaults to `true`; the toolbar **Wrap** button turns
  wrap off and restores the horizontal scrollbar.

## 0.2.1 — 2026-11-03

### Added

- **Horizontal scrollbar**: long lines are no longer clipped; the scroll range
  grows to the widest rendered line and the line-number gutter stays pinned on
  the left.
- **Word wrap** (toolbar button, `viewbigfile.wordWrap`): wraps long lines in a
  fixed-height row derived from the viewport and `maxLineDisplayChars`;
  `viewbigfile.wrapLines` pins the visual-line budget (`0` = auto).

### Fixed

- A long line previously vanished at the right edge with no way to reach it.

## 0.2.0 — 2026-11-03

### Added

- Encoding dropdown (auto-detect + UTF-8, UTF-16LE/BE, GBK, GB18030, Big5,
  Shift-JIS, EUC-KR, Windows-1252, ISO-8859-1, ASCII). ASCII-compatible
  encodings swap the decoder in place; a newline-grid change (UTF-16 LE↔BE or
  1-byte↔2-byte) rebuilds the line index. Dirty sessions refuse the switch so
  pending patches are never re-interpreted.
- Per-line syntax highlighting for JavaScript/TypeScript, JSON, C/C++, Python,
  shell, Go, Rust, Java, SQL, YAML, INI, markup, CSS and Markdown, plus
  timestamp/log-level coloring in `.log` files (`viewbigfile.syntaxHighlight`).
- Tab width follows `editor.tabSize` via CSS `tab-size` (display only; the file
  is never rewritten with expanded spaces).
- Find and Go-to-line moved into a self-drawn, screen-centered, draggable
  dialog; transient messages use a centered draggable toast.
- Legacy encodings are searchable in the decoded domain, including CJK needles
  and case-insensitive matches.

### Fixed

- Display-truncated lines are no longer editable — committing the visible
  slice would have deleted the rest of the real line.
- `viewbigfile.encoding` changes are applied to already-open panels (no startup
  config snapshot).
- An encoding switch during a live index scan rebuilds the indexer instead of
  mutating a running scanner.

### Performance (measured)

- Synthetic 1 GiB log (8.46 M lines): open 2.4 ms, first paint 0.6 ms, full
  line index 2.97 s, 100 random 60-line windows 86 ms, full-file search
  0.46 s (120 hits).
- 12.4 GB VM disk image (100.5 M lines): index 106.2 s, random windows
  122 ms, full-file search 16.8 s (0 hits).
- 53.3 GB VM disk image (425.9 M lines): index 427.3 s, random windows
  241 ms, full-file search 265.0 s (0 hits).
Environment: Windows 11, AMD Ryzen 7 7840HS, NVMe SSD (`F:`), Node 26.4.0,
VSCode 1.144.0. Search is a cold full scan for a needle that does not occur.

## 0.1.0 — 2026-11-03

### Performance (measured: 1 GiB text, 8.46 M lines, local NVMe)

- Open to first paint <5 ms (positioned read, nothing is fully loaded);
  background full line index ~3.0 s; 100 random 60-line windows ~82 ms;
  rare-token whole-file search ~0.52 s.

### Added

- Initial release: open multi-gigabyte text/log files with positioned reads,
  a bounded LRU window cache, virtualized scrolling over a capped spacer and a
  background streaming line index (`\n`, `\r\n`, lone `\r`; UTF-8 / UTF-16LE /
  UTF-16BE with BOM detection).
- Streaming whole-file search with progress, case toggle (UTF-8), next /
  previous hit navigation and jump-to-hit.
- Go to line (Ctrl+G), search keybindings (Ctrl+F, F3, Shift+F3) scoped to the
  viewer via context keys.
- Opt-in line editing with an explicit confirmation: same-length lines patch
  in place, length-changing lines rewrite the file through a temp file +
  rename; saves are refused when the file changed on disk (size/mtime check).
- Big-file prompt when the built-in editor opens a file above
  `viewbigfile.autoOpenThresholdMB`.
- English and Chinese UI; settings `viewbigfile.autoOpenThresholdMB` and
  `viewbigfile.maxLineDisplayChars` hot-reload without a window reload.
