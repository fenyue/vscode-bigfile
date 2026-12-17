/**
 * Runtime UI strings (dialogs + webview labels). Pure module — no vscode
 * import (unit-testable). Selection rule mirrors fileinfo: display language
 * starting with "zh" gets Chinese, everything else falls back to English.
 */
import type { WebviewStrings } from './protocol.js';

/** Host-side strings with function templates (dialogs); `webview` is the
 * plain-string subset shipped to the webview via postMessage. */
export interface BigFileStrings extends WebviewStrings {
  bigFilePrompt(mb: string): string;
  readonly openInViewer: string;
  readonly editWarnTitle: string;
  readonly editWarnDetail: string;
  readonly editEnable: string;
  readonly gotoPlaceholder: string;
  readonly gotoInvalid: string;
  readonly fileChangedOnDisk: string;
  readonly editDisabled: string;
  readonly noFile: string;
  readonly utf16CaseInsensitive: string;
  readonly encodingLabel: string;
  readonly encodingSwitchDirty: string;
  caseInsensitiveUnsupported(enc: string): string;
  editEncodingUnsupported(enc: string): string;
  encodingChanged(name: string): string;
  openFailed(err: string): string;
  editFailed(err: string): string;
  searchFailed(err: string): string;
  readonly editSliced: string;
  copyFailed(err: string): string;
  copyTruncated(max: number): string;
  /** Shown when a live selection is wider than one slice window can cover:
   * requests stop and the far end of the selection stays out of the DOM. */
  readonly sliceSelTooLarge: string;
  /** Shown when save/replace collides with a running replace-all. */
  readonly replaceInProgress: string;
  /** Shown when a replace or a second save lands while a save (its backup
   * prompt included) is still running. */
  readonly saveInProgress: string;
  replaceAllDone(n: number): string;
  /** Matches on lines the user edited by hand are left untouched. */
  replaceSkipped(n: number): string;
  replaceFailed(err: string): string;
  readonly backupAskTitle: string;
  readonly backupAndSave: string;
  readonly saveWithoutBackup: string;
  readonly cancel: string;
  backupFailed(err: string): string;
  // replace-dialog labels (webview subset; shipped via webviewStrings extras)
  readonly replace: string;
  readonly replaceAll: string;
  readonly replacePlaceholder: string;
  // binary (hex) mode (T5b)
  /** Status-bar mode badge for binary views. */
  readonly binaryLabel: string;
  /** Find dialog placeholder in binary mode: text by default; the Hex bytes
   * checkbox switches the input to hex byte strings. */
  readonly hexSearchPlaceholder: string;
  /** Go-to dialog title/placeholder in binary mode (offset, not line). */
  readonly gotoOffsetTitle: string;
  /** Binary edit hint (nibble / ascii overwrite + clipboard keys). */
  readonly editHintBinary: string;
  readonly noSelection: string;
  readonly pasteEmpty: string;
  readonly selectAllWarnBinary: string;
  /** Status bar row count: "{n} rows". */
  readonly rowsFmt: string;
  cutDoneFmt(n: number): string;
  pasteDoneFmt(n: number): string;
  /** Refused paste: `need` bytes wanted, `avail` left until EOF at the target. */
  pasteTooLong(need: number, avail: number): string;
  /** Copy/cut refused: the selection exceeds the byte cap. */
  selectionTooLargeFmt(max: number): string;
  /** Search needle can be neither parsed as hex nor encoded with the panel encoding. */
  binarySearchUnsupported(enc: string): string;
  /** Clipboard content cannot be encoded with the panel encoding (paste). */
  pasteUnsupportedFmt(enc: string): string;
  // T8a binary UI parity with hexfile
  readonly copyHex: string;
  readonly copyText: string;
  readonly size: string;
  readonly offset: string;
  readonly selection: string;
  readonly bytes: string;
  readonly row: string;
  readonly hexBytes: string;
  readonly gotoOffsetPlaceholder: string;
  /** Empty binary search input warning (host toast). */
  readonly emptySearch: string;
  binaryTitle(fileName: string): string;
  invalidHex(input: string): string;
  // T8b binary interaction parity
  /** Context menu labels (binary mode; shipped via webviewStrings). */
  readonly copyContent: string;
  readonly copyByteString: string;
  readonly cut: string;
  readonly paste: string;
  /** Binary-mode overwrite edit confirmation (host prompt only). */
  readonly editWarnTitleBinary: string;
  readonly editWarnDetailBinary: string;
  // T12a: mode-switch button labels (webview) + dirty confirmation (host)
  readonly switchToHex: string;
  readonly switchToText: string;
  readonly switchToHexTitle: string;
  readonly switchToTextTitle: string;
  readonly modeSwitchLocating: string;
  readonly modeSwitchIndexEstimate: string;
  readonly modeSwitchLocateFailed: string;
  readonly modeSwitchDirtyTitle: string;
  readonly modeSwitchDirtyDetail: string;
  readonly modeSwitchSave: string;
  readonly modeSwitchDiscard: string;
  readonly modeSwitchOpenFailed: (err: string) => string;
}

const en: BigFileStrings = {
  bigFilePrompt: (mb) => `This file is about ${mb} MB — too large for the built-in editor to open comfortably. Open it in Big File Viewer instead?`,
  openInViewer: 'Open in Big File Viewer',
  editWarnTitle: 'Enable edit mode?',
  editWarnDetail:
    'Editing replaces whole lines. On save, lines whose byte length changed rewrite the entire file; unchanged-length lines are patched in place. Save is rejected if the file changed on disk.',
  editEnable: 'Enable editing',
  gotoPlaceholder: 'Go to line number (1-based)',
  gotoInvalid: 'Enter a positive integer line number',
  fileChangedOnDisk: 'The file changed on disk (size or mtime) after it was opened — save cancelled. Reopen the file and retry.',
  editDisabled: 'Edit mode is not enabled',
  noFile: 'No file to open',
  utf16CaseInsensitive: 'UTF-16 files only support case-sensitive search',
  encodingLabel: 'Encoding',
  encodingSwitchDirty: 'Save or discard your changes before switching encoding',
  caseInsensitiveUnsupported: (enc) => `Case-insensitive search is not supported for ${enc}`,
  editEncodingUnsupported: (enc) => `Editing lines is not supported for ${enc} (only ASCII can be written back)`,
  encodingChanged: (name) => `Encoding: ${name}`,
  openFailed: (err) => `Open failed: ${err}`,
  editFailed: (err) => `Edit failed: ${err}`,
  searchFailed: (err) => `Search failed: ${err}`,
  replaceInProgress: 'A replace is still running — try again once it finishes',
  saveInProgress: 'A save is already running — try again once it finishes',
  replaceAllDone: (n) => `Replaced ${n} match${n === 1 ? '' : 'es'}`,
  replaceSkipped: (n) => `skipped ${n} on lines edited by hand`,
  replaceFailed: (err) => `Replace failed: ${err}`,
  backupAskTitle: 'Create a backup of the original file before saving?',
  backupAndSave: 'Backup and Save',
  saveWithoutBackup: 'Save without Backup',
  cancel: 'Cancel',
  backupFailed: (err) => `Backup failed, save cancelled: ${err}`,
  // webview subset
  search: 'Search',
  replace: 'Replace',
  replaceAll: 'Replace All',
  replacePlaceholder: 'Replace with…',
  caseSensitive: 'Match case',
  nextHit: 'Next match',
  prevHit: 'Previous match',
  close: 'Close',
  edit: 'Edit',
  save: 'Save',
  unsaved: 'Unsaved changes',
  editing: 'Editing',
  readOnly: 'Read-only',
  saved: 'Saved',
  noHits: 'No matches',
  hitsSuffix: 'matches',
  hitsOfFmt: '{i}/{n}',
  searchPlaceholder: 'Search…',
  moreFmt: '…(+{n} more)',
  linesFmt: '{n} lines',
  indexingFmt: 'indexing {p}%',
  searchingFmt: 'searching {p}%',
  editHint: 'Click a line to edit it. Enter commits and moves down, Esc cancels.',
  editTruncated: 'This line is display-truncated — editing it would drop the rest. Increase viewbigfile.maxLineDisplayChars or edit it in the built-in editor.',
  editSliced: 'This line is shown in slices — editing it here would drop the rest. Use the built-in editor to change it.',
  copyFailed: (err) => `Copy failed: ${err}`,
  copyTruncated: (max) => `Selection exceeds the ${max}-character copy cap — copied the first ${max} characters`,
  sliceSelTooLarge: 'Selection spans more than one display window (262,144 chars) — its far end is not rendered.',
  goto: 'Go to',
  gotoTitle: 'Go to line',
  go: 'Go',
  encoding: 'Encoding',
  auto: 'Auto',
  wrap: 'Wrap',
  selectAllWarn: 'Virtualized view: Ctrl+A selects rendered lines only',
  // binary (hex) mode
  binaryLabel: 'HEX',
  hexSearchPlaceholder: 'Search text; check Hex bytes for DE AD…',
  emptySearch: 'Enter text or hex bytes to find',
  gotoOffsetTitle: 'Go to offset',
  editHintBinary:
    'Click a byte, then type hex digits (hex zone) or printable characters (ASCII zone) to overwrite bytes. Ctrl+C/X/V act on the selection.',
  noSelection: 'No bytes selected',
  pasteEmpty: 'Clipboard is empty',
  selectAllWarnBinary: 'Virtualized view: Ctrl+A selects rendered bytes only',
  rowsFmt: '{n} rows',
  cutDoneFmt: (n) => `Cut ${n} byte(s) (overwritten with 0x00)`,
  pasteDoneFmt: (n) => `Pasted ${n} byte(s)`,
  pasteTooLong: (need, avail) => `Paste of ${need} byte(s) crosses EOF (${avail} available at the target)`,
  selectionTooLargeFmt: (max) => `Selection exceeds the ${max}-byte copy/cut cap — shrink it and retry`,
  binarySearchUnsupported: (enc) => `This needle cannot be encoded as ${enc}`,
  pasteUnsupportedFmt: (enc) => `The clipboard content cannot be encoded as ${enc}`,
  copyHex: 'Copy Hex',
  copyText: 'Copy Text',
  size: 'Size',
  offset: 'Offset',
  selection: 'Sel',
  bytes: 'bytes',
  row: 'Row',
  hexBytes: 'Hex bytes',
  gotoOffsetPlaceholder: '0x20 / 32 / 1KB',
  binaryTitle: (fileName) => `HEX — ${fileName}`,
  invalidHex: (input) => `Invalid hex byte string: "${input}"`,
  copyContent: 'Copy content',
  copyByteString: 'Copy byte string',
  cut: 'Cut',
  paste: 'Paste',
  editWarnTitleBinary: 'Enable overwrite edit mode?',
  editWarnDetailBinary:
    'Overwrite editing replaces bytes in place. Type hex digits (hex zone) or printable characters (ASCII zone) to overwrite the current byte; Ctrl+Z undoes pending edits. Save patches modified bytes in place — the file size never changes.',
  switchToHex: 'Hex view',
  switchToText: 'Text view',
  switchToHexTitle: 'Switch to hex view',
  switchToTextTitle: 'Switch to text view',
  modeSwitchLocating: 'Locating…',
  modeSwitchIndexEstimate: 'indexing — position is estimated',
  modeSwitchLocateFailed: 'Could not locate the current position — scroll a moment and try again',
  modeSwitchDirtyTitle: 'Unsaved changes — switch view mode?',
  modeSwitchDirtyDetail:
    'Switching opens this file in the other view mode. Save your changes first, or discard them to switch.',
  modeSwitchSave: 'Save and Switch',
  modeSwitchDiscard: 'Discard Changes and Switch',
  modeSwitchOpenFailed: (err) => `Mode switch failed — could not open the other view: ${err}`,
};

const zh: BigFileStrings = {
  bigFilePrompt: (mb) => `此文件约 ${mb} MB，内置编辑器打开可能非常卡顿。改用 Big File Viewer 打开？`,
  openInViewer: '用 Big File Viewer 打开',
  editWarnTitle: '开启编辑模式？',
  editWarnDetail:
    '编辑为整行替换：保存时字节长度变化的行会重写整个文件，长度不变的行走就地补丁；若文件在磁盘上被修改过则拒绝保存。',
  editEnable: '开启编辑',
  gotoPlaceholder: '跳转到行号（从 1 开始）',
  gotoInvalid: '请输入正整数行号',
  fileChangedOnDisk: '文件在打开后被磁盘修改（大小或修改时间变化），已取消保存。请重新打开后再试。',
  editDisabled: '编辑模式未开启',
  noFile: '没有可打开的文件',
  utf16CaseInsensitive: 'UTF-16 文件仅支持区分大小写的搜索',
  encodingLabel: '编码',
  encodingSwitchDirty: '切换编码前请先保存或撤销当前修改',
  caseInsensitiveUnsupported: (enc) => `该编码（${enc}）仅支持区分大小写的搜索`,
  editEncodingUnsupported: (enc) => `不支持以 ${enc} 编码写回行内容（仅 ASCII 可安全写回）`,
  encodingChanged: (name) => `编码: ${name}`,
  openFailed: (err) => `打开失败: ${err}`,
  editFailed: (err) => `编辑失败: ${err}`,
  searchFailed: (err) => `搜索失败: ${err}`,
  replaceInProgress: '替换仍在进行中，请等待完成后再试',
  saveInProgress: '保存正在进行中，请等待完成后再试',
  replaceAllDone: (n) => `已替换 ${n} 处`,
  replaceSkipped: (n) => `手工编辑过的行上跳过 ${n} 处`,
  replaceFailed: (err) => `替换失败: ${err}`,
  backupAskTitle: '保存前是否备份原文件？',
  backupAndSave: '备份并保存',
  saveWithoutBackup: '直接保存',
  cancel: '取消',
  backupFailed: (err) => `备份失败，已取消保存: ${err}`,
  // webview subset
  search: '搜索',
  replace: '替换',
  replaceAll: '全部替换',
  replacePlaceholder: '替换为…',
  caseSensitive: '区分大小写',
  nextHit: '下一个匹配',
  prevHit: '上一个匹配',
  close: '关闭',
  edit: '编辑',
  save: '保存',
  unsaved: '有未保存的修改',
  editing: '编辑中',
  readOnly: '只读',
  saved: '已保存',
  noHits: '无匹配',
  hitsSuffix: '个匹配',
  hitsOfFmt: '{i}/{n}',
  searchPlaceholder: '搜索…',
  moreFmt: '…（还有 {n} 字符）',
  linesFmt: '{n} 行',
  indexingFmt: '索引中 {p}%',
  searchingFmt: '搜索中 {p}%',
  editHint: '点击行即可编辑。Enter 提交并下移，Esc 取消。',
  editTruncated: '该行已按显示上限截断，编辑会丢失剩余内容。请调大 viewbigfile.maxLineDisplayChars，或改用内置编辑器。',
  editSliced: '该行当前按切片显示，在此编辑会丢失剩余内容。请改用内置编辑器修改。',
  copyFailed: (err) => `复制失败: ${err}`,
  copyTruncated: (max) => `选区超过复制上限（${max} 字符），已只复制前 ${max} 个字符`,
  sliceSelTooLarge: '选区跨度超过单个显示窗口（262,144 字符），远端内容未渲染。',
  goto: '跳转',
  gotoTitle: '跳转到行',
  go: '跳转',
  encoding: '编码',
  auto: '自动',
  wrap: '自动换行',
  selectAllWarn: '大文件模式：Ctrl+A 只能选中已渲染的可见行',
  // 十六进制模式
  binaryLabel: 'HEX',
  hexSearchPlaceholder: '搜索文本；勾选“十六进制字节”可按 DE AD 查找…',
  emptySearch: '请输入要查找的文本或十六进制字节',
  gotoOffsetTitle: '跳转到偏移',
  editHintBinary:
    '点击字节后，在十六进制区输入 hex 位（0-9a-f）或在 ASCII 区输入可见字符即可覆写字节；Ctrl+C/X/V 作用于选区。',
  noSelection: '未选中任何字节',
  pasteEmpty: '剪贴板为空',
  selectAllWarnBinary: '大文件模式：Ctrl+A 只能选中已渲染的可见字节',
  rowsFmt: '{n} 行',
  cutDoneFmt: (n) => `已剪切 ${n} 字节（覆写为 0x00）`,
  pasteDoneFmt: (n) => `已粘贴 ${n} 字节`,
  pasteTooLong: (need, avail) => `粘贴 ${need} 字节超出文件尾（目标处仅剩 ${avail} 字节）`,
  selectionTooLargeFmt: (max) => `选区超过复制/剪切上限（${max} 字节），请缩小选区后重试`,
  binarySearchUnsupported: (enc) => `当前编码（${enc}）无法表示该搜索内容`,
  pasteUnsupportedFmt: (enc) => `剪贴板内容无法以当前编码（${enc}）编码`,
  copyHex: '复制十六进制',
  copyText: '复制文本',
  size: '大小',
  offset: '偏移',
  selection: '选区',
  bytes: '字节',
  row: '行',
  hexBytes: '十六进制字节',
  gotoOffsetPlaceholder: '0x20 / 32 / 1KB',
  binaryTitle: (fileName) => `HEX — ${fileName}`,
  invalidHex: (input) => `无效的十六进制字节串："${input}"`,
  copyContent: '复制内容',
  copyByteString: '复制字节字符串',
  cut: '剪切',
  paste: '粘贴',
  editWarnTitleBinary: '开启覆盖式编辑？',
  editWarnDetailBinary:
    '覆盖式编辑：直接就地替换字节。在十六进制区输入 hex 位或在 ASCII 区输入可见字符即可覆写当前字节；Ctrl+Z 撤销待保存的修改。保存时就地写回修改的字节，文件大小不会改变。',
  switchToHex: '十六进制视图',
  switchToText: '文本视图',
  switchToHexTitle: '切换到十六进制视图',
  switchToTextTitle: '切换到文本视图',
  modeSwitchLocating: '定位中…',
  modeSwitchIndexEstimate: '索引中，位置为估算',
  modeSwitchLocateFailed: '无法定位当前位置——请先滚动一下再试',
  modeSwitchDirtyTitle: '有未保存的修改，切换视图模式？',
  modeSwitchDirtyDetail:
    '切换会以另一种视图模式重新打开该文件。请先保存修改，或放弃修改后切换。',
  modeSwitchSave: '保存并切换',
  modeSwitchDiscard: '放弃修改并切换',
  modeSwitchOpenFailed: (err) => `切换视图失败——无法打开另一种视图：${err}`,
};

export function loadStrings(language: string): BigFileStrings {
  return language.toLowerCase().startsWith('zh') ? zh : en;
}

/**
 * The plain-string subset safe to send through postMessage. The replace-dialog
 * labels (T2) and the binary-mode labels (T5b) ride along as extra properties:
 * protocol.ts is frozen, so the webview reads them through a local
 * intersection type instead.
 */
export function webviewStrings(
  s: BigFileStrings,
): WebviewStrings & {
  readonly replace: string;
  readonly replaceAll: string;
  readonly replacePlaceholder: string;
  readonly binaryLabel: string;
  readonly hexSearchPlaceholder: string;
  readonly gotoOffsetTitle: string;
  readonly editHintBinary: string;
  readonly noSelection: string;
  readonly pasteEmpty: string;
  readonly selectAllWarnBinary: string;
  readonly rowsFmt: string;
  readonly copyHex: string;
  readonly copyText: string;
  readonly size: string;
  readonly offset: string;
  readonly selection: string;
  readonly bytes: string;
  readonly row: string;
  readonly hexBytes: string;
  readonly gotoOffsetPlaceholder: string;
  readonly copyContent: string;
  readonly copyByteString: string;
  readonly cut: string;
  readonly paste: string;
  readonly switchToHex: string;
  readonly switchToText: string;
  readonly switchToHexTitle: string;
  readonly switchToTextTitle: string;
  readonly modeSwitchLocating: string;
  readonly modeSwitchIndexEstimate: string;
  readonly modeSwitchLocateFailed: string;
  readonly sliceSelTooLarge: string;
} {
  return {
    search: s.search,
    replace: s.replace,
    replaceAll: s.replaceAll,
    replacePlaceholder: s.replacePlaceholder,
    caseSensitive: s.caseSensitive,
    nextHit: s.nextHit,
    prevHit: s.prevHit,
    close: s.close,
    edit: s.edit,
    save: s.save,
    unsaved: s.unsaved,
    editing: s.editing,
    readOnly: s.readOnly,
    saved: s.saved,
    noHits: s.noHits,
    hitsSuffix: s.hitsSuffix,
    hitsOfFmt: s.hitsOfFmt,
    searchPlaceholder: s.searchPlaceholder,
    moreFmt: s.moreFmt,
    linesFmt: s.linesFmt,
    indexingFmt: s.indexingFmt,
    searchingFmt: s.searchingFmt,
    editHint: s.editHint,
    editTruncated: s.editTruncated,
    editSliced: s.editSliced,
    goto: s.goto,
    gotoTitle: s.gotoTitle,
    go: s.go,
    encoding: s.encoding,
    auto: s.auto,
    wrap: s.wrap,
    selectAllWarn: s.selectAllWarn,
    binaryLabel: s.binaryLabel,
    hexSearchPlaceholder: s.hexSearchPlaceholder,
    gotoOffsetTitle: s.gotoOffsetTitle,
    editHintBinary: s.editHintBinary,
    noSelection: s.noSelection,
    pasteEmpty: s.pasteEmpty,
    selectAllWarnBinary: s.selectAllWarnBinary,
    rowsFmt: s.rowsFmt,
    copyHex: s.copyHex,
    copyText: s.copyText,
    size: s.size,
    offset: s.offset,
    selection: s.selection,
    bytes: s.bytes,
    row: s.row,
    hexBytes: s.hexBytes,
    gotoOffsetPlaceholder: s.gotoOffsetPlaceholder,
    copyContent: s.copyContent,
    copyByteString: s.copyByteString,
    cut: s.cut,
    paste: s.paste,
    switchToHex: s.switchToHex,
    switchToText: s.switchToText,
    switchToHexTitle: s.switchToHexTitle,
    switchToTextTitle: s.switchToTextTitle,
    modeSwitchLocating: s.modeSwitchLocating,
    modeSwitchIndexEstimate: s.modeSwitchIndexEstimate,
    modeSwitchLocateFailed: s.modeSwitchLocateFailed,
    sliceSelTooLarge: s.sliceSelTooLarge,
  };
}
