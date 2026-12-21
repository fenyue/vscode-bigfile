# Big File Viewer

**简体中文** | [English](#english)

![Big File Viewer — text mode](assets/screenshot-text.png)

## 简体中文

打开超大文本和日志文件（GB 级）不卡、不占内存。内置编辑器打不开或一开就卡死的大日志、数据导出文件，用它来开。

### 功能

| 功能 | 说明 |
| --- | --- |
| 秒开 | 只读取屏幕上要显示的那部分内容，不把文件整体读进内存；GB 级日志 2.4 毫秒打开 |
| 流畅滚动 | 4000 万行的文件照样顺畅滚动，只有看得见的行会画出来 |
| 后台建索引 | 一边显示内容一边在后台数行，索引建好前就能看、能滚 |
| 文本 / 十六进制双模式 | 工具栏一个按钮切换，同一个标签页原地切换，位置按字节偏移保留；十六进制模式可看、可搜、可改字节 |
| 全文件搜索替换 | `Ctrl+F` 流式搜索整个文件，带进度，`F3` / `Shift+F3` 跳到下一处 / 上一处；可单处或全部替换 |
| 跳转到行 | `Ctrl+G`；十六进制模式下改为跳转到字节偏移（支持十进制、`0x` 十六进制、`K` / `M` / `G` 后缀） |
| 编码支持 | 自动识别，或手动选 UTF-8、UTF-16LE/BE、GBK、GB18030、Big5、Shift-JIS、EUC-KR、Windows-1252、ISO-8859-1、ASCII |
| 语法高亮 | JavaScript/TypeScript、JSON、C/C++、Python、Shell、Go、Rust、Java、SQL、YAML、INI、HTML/XML、CSS、Markdown；`.log` 文件里的时间戳和日志级别会着色 |
| 自动换行或横向滚动 | 默认自动换行；关掉后出现横向滚动条，行号固定在左边 |
| 超长行完整显示 | 默认每行显示完整内容、不截断；很长的行只渲染看得见的那一段，复制时得到整行 |
| 行级编辑 | 默认只读；手动开启后可逐行修改，`Ctrl+S` 保存，保存前可自动备份原文件 |
| 大文件提醒 | 用内置编辑器打开超过 100 MB 的文本文件时，提示改用 Big File Viewer 打开 |
| 中英文界面 | 跟随 VSCode 显示语言 |

![Big File Viewer — hex mode](assets/screenshot-hex.png)

### 怎么打开

- 在资源管理器里**右键文件 → 大文件查看器：打开文件**（或「以十六进制打开」）
- 编辑器右上角的标题栏按钮
- 命令面板（`Ctrl+Shift+P`）输入 "Big File Viewer"

### 快捷键

| 按键 | 作用 |
| --- | --- |
| `Ctrl` + 滚轮、`Ctrl+=` / `Ctrl+-` | 放大 / 缩小（只影响本查看器） |
| `Ctrl+0` | 恢复编辑器默认字号 |
| `↑` `↓`、`PageUp` / `PageDown`、`Home` / `End` | 逐行滚动、翻屏、跳到首行 / 末行（先点一下文本区域） |
| `←` `→` | 十六进制模式下移动光标 |
| `Ctrl+G` | 跳转到行（十六进制模式：跳转到偏移） |
| `Ctrl+F`、`F3`、`Shift+F3` | 搜索、下一处、上一处 |
| `Ctrl+S` | 保存（仅编辑模式） |

### 设置

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `viewbigfile.autoOpenThresholdMB` | `100` | 超过这个大小（MB）就弹「用 Big File Viewer 打开？」的提醒；`0` 关闭提醒 |
| `viewbigfile.maxLineDisplayChars` | `0` | `0` = 每行完整显示；填正数则每行最多显示这么多字符并加省略号（只影响显示，不改文件） |
| `viewbigfile.encoding` | `auto` | 文本编码；`auto` = 先看 BOM，再用 64 KB 采样识别 |
| `viewbigfile.syntaxHighlight` | `true` | 语法高亮 |
| `viewbigfile.wordWrap` | `true` | 自动换行；关掉用横向滚动条 |
| `viewbigfile.wrapLines` | `0` | 大文件里一行换行后最多占几行：`0` = 自动，`1`–`100` = 固定 |
| `viewbigfile.saveBackup` | `ask` | 保存时是否备份原文件：`ask` 每次询问、`always` 总是（生成 `.bak`）、`never` 从不 |
| `viewbigfile.binary.bytesPerRow` | `16` | 十六进制模式每行字节数：`8` / `16` / `32` |
| `viewbigfile.binary.bytesPerGroup` | `1` | 十六进制列每 `1` / `2` / `4` / `8` 字节一组 |

### 性能（实测）

环境：Windows 11、AMD Ryzen 7 7840HS、NVMe 固态硬盘、Node 26.4.0、VSCode 1.144.0。1 GiB 是合成日志；12.4 GB 和 53.3 GB 两个文件是拿来做压力测试的虚拟机磁盘镜像。

| 文件 | 大小 | 打开 | 首屏 | 建完整行索引 | 随机跳 100 次 | 全文件搜索 |
| --- | --- | --- | --- | --- | --- | --- |
| 合成日志 | 1.0 GiB（8,460,120 行） | 2.4 ms | 0.6 ms | 2.97 s | 86 ms | 0.46 s（120 处命中） |
| 虚拟机磁盘镜像 | 12.4 GB（100.5 M 行） | 2.8 ms | 53 ms | 106.2 s | 122 ms | 16.8 s（0 处命中） |
| 虚拟机磁盘镜像 | 53.3 GB（425.9 M 行） | 4.0 ms | 155 ms | 427.3 s | 241 ms | 265.0 s（0 处命中） |

"随机跳 100 次" = 随机跳到 100 个位置、每次显示 60 行的总耗时。更细的量测（超长行、UTF-16、已知限制、实现原理）见 [PERFORMANCE.md](PERFORMANCE.md)。

### 编辑说明

- 编辑是**按行**的：点一行、输入、回车确认、`Esc` 取消；不是自由编辑。
- 某行字节数变了才会重写整个文件，否则就地修改。
- 文件被别的程序改过时拒绝保存，不会自动刷新。
- GBK / Big5 / Shift-JIS / EUC-KR 编码只能输入 ASCII 字符，其它字符会被拒绝而不是写成乱码。
- 语法高亮只看单行，不追踪跨行的块注释。

### 从源码安装

```bash
cd bigfile
npm install
npm run typecheck
npm run compile
npm test                    # 单元 + 冒烟测试（不需要 VSCode）
npm run test:integration    # 在真实 VSCode 里跑
npx vsce package --allow-missing-repository
code --install-extension viewbigfile-<版本号>.vsix --force
```

---

## English

Open huge text and log files (gigabytes) without loading them into memory. Built for the files the built-in editor chokes on: multi-gigabyte logs, exports and data dumps.

### Features

| Feature | What it does |
| --- | --- |
| Instant open | Reads only the bytes it renders, never the whole file; a gigabyte-sized log opens in 2.4 ms |
| Smooth scrolling | 40-million-line files scroll smoothly — only the visible rows exist in the DOM |
| Background line index | Lines are counted in the background while you already read and scroll |
| Text ⇄ hex in one tab | One toolbar button switches the current tab between text and hex view in place, keeping your position by byte offset; hex view can display, search and edit bytes |
| Whole-file search & replace | `Ctrl+F` streams through the entire file with progress, `F3` / `Shift+F3` step between hits; replace one or all |
| Go to line | `Ctrl+G`; in hex mode jumps to a byte offset (decimal, `0x` hex, `K` / `M` / `G` suffixes) |
| Encodings | Auto-detected, or UTF-8, UTF-16LE/BE, GBK, GB18030, Big5, Shift-JIS, EUC-KR, Windows-1252, ISO-8859-1, ASCII |
| Syntax highlighting | JavaScript/TypeScript, JSON, C/C++, Python, shell, Go, Rust, Java, SQL, YAML, INI, markup, CSS, Markdown; timestamps and log levels are colored in `.log` files |
| Wrap or horizontal scroll | Word wrap by default; turn it off for a real horizontal scrollbar with pinned line numbers |
| Long lines in full | Every line is shown in full by default; very long lines render only the visible slice, and copy gives the whole line |
| Line editing | Read-only until you opt in; edit whole lines, `Ctrl+S` saves, with an optional backup of the original file |
| Big-file prompt | Opening a text file above 100 MB in the built-in editor offers to reopen it here |
| 中文 / English UI | Follows the VSCode display language |

### How to open

- **Right-click a file in the Explorer → Big File Viewer: Open File** (or *Open as Binary (Hex)*)
- The editor title-bar button
- Command Palette (`Ctrl+Shift+P`) → "Big File Viewer"

### Keyboard shortcuts

| Key | Action |
| --- | --- |
| `Ctrl` + wheel, `Ctrl+=` / `Ctrl+-` | Zoom in / out (this viewer only) |
| `Ctrl+0` | Reset zoom to the editor font size |
| `↑` `↓`, `PageUp` / `PageDown`, `Home` / `End` | Scroll line by line, page, first / last line (click the text area first) |
| `←` `→` | Move the cursor in hex mode |
| `Ctrl+G` | Go to line (byte offset in hex mode) |
| `Ctrl+F`, `F3`, `Shift+F3` | Find, next hit, previous hit |
| `Ctrl+S` | Save (edit mode) |

### Settings

| Setting | Default | Description |
| --- | --- | --- |
| `viewbigfile.autoOpenThresholdMB` | `100` | Files above this size (MB) trigger the "open in Big File Viewer?" prompt; `0` disables it |
| `viewbigfile.maxLineDisplayChars` | `0` | `0` = show every line in full; a positive value caps each line and adds an ellipsis (display only, the file is never modified) |
| `viewbigfile.encoding` | `auto` | Text encoding; `auto` = BOM first, then a 64 KB heuristic |
| `viewbigfile.syntaxHighlight` | `true` | Syntax highlighting |
| `viewbigfile.wordWrap` | `true` | Wrap long lines; off = horizontal scrollbar |
| `viewbigfile.wrapLines` | `0` | Max visual lines per wrapped row in big files: `0` = automatic, `1`–`100` = fixed |
| `viewbigfile.saveBackup` | `ask` | Back up the original file before saving: `ask`, `always` (a `.bak` file) or `never` |
| `viewbigfile.binary.bytesPerRow` | `16` | Bytes per row in hex view: `8` / `16` / `32` |
| `viewbigfile.binary.bytesPerGroup` | `1` | Group every `1` / `2` / `4` / `8` bytes in the hex column |

### Performance (measured)

Environment: Windows 11, AMD Ryzen 7 7840HS, NVMe SSD, Node 26.4.0, VSCode 1.144.0. The 1 GiB file is a synthetic log; the 12.4 GB and 53.3 GB files are VMware disk images used as large stress files.

| File | Size | Open | First paint | Full line index | 100 random 60-line windows | Full-file search |
| --- | --- | --- | --- | --- | --- | --- |
| Synthetic log | 1.0 GiB (8,460,120 lines) | 2.4 ms | 0.6 ms | 2.97 s | 86 ms | 0.46 s (120 hits) |
| VM disk image | 12.4 GB (100.5 M lines) | 2.8 ms | 53 ms | 106.2 s | 122 ms | 16.8 s (0 hits) |
| VM disk image | 53.3 GB (425.9 M lines) | 4.0 ms | 155 ms | 427.3 s | 241 ms | 265.0 s (0 hits) |

Detailed measurements (long lines, UTF-16, known limitations, how it stays fast) are in [PERFORMANCE.md](PERFORMANCE.md).

### Editing notes

- Editing is **line-level**: click a line, type, Enter commits, `Esc` cancels — no free-form editing.
- The whole file is rewritten only when an edited line changed length; otherwise bytes are patched in place.
- A file that changed on disk is refused at save time; there is no automatic reload.
- GBK / Big5 / Shift-JIS / EUC-KR accept ASCII-only edits; anything else is refused rather than written as garbage.
- Highlighting is per line and does not track multi-line blocks.

### Build & install locally

```bash
cd bigfile
npm install
npm run typecheck
npm run compile
npm test                    # unit + smoke tests (no VSCode needed)
npm run test:integration    # real VSCode host via @vscode/test-electron
npx vsce package --allow-missing-repository
code --install-extension viewbigfile-<version>.vsix --force
```

## Support

See [SUPPORT.md](SUPPORT.md).

## License

[MIT](LICENSE)
