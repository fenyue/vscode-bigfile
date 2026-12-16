import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadStrings, webviewStrings } from '../i18n.js';

test('zh* languages select the Chinese table', () => {
  for (const lang of ['zh', 'zh-cn', 'zh-tw', 'ZH-CN', 'zh_CN']) {
    const s = loadStrings(lang);
    assert.equal(s.readOnly, '只读', `language=${lang}`);
    assert.ok(s.bigFilePrompt('100').includes('Big File Viewer'), `language=${lang}`);
  }
});

test('everything else falls back to English', () => {
  for (const lang of ['en', 'en-US', 'fr', 'de', 'ja', '']) {
    const s = loadStrings(lang);
    assert.equal(s.readOnly, 'Read-only', `language=${lang}`);
    assert.ok(s.bigFilePrompt('100').includes('100 MB'), `language=${lang}`);
  }
});

test('function templates render distinct output per table', () => {
  assert.equal(loadStrings('zh-cn').openFailed('X'), '打开失败: X');
  assert.equal(loadStrings('en').openFailed('X'), 'Open failed: X');
});

test('webview subset is plain strings only (postMessage-safe)', () => {
  for (const lang of ['zh-cn', 'en']) {
    const { webviewStrings } = require('../i18n.js') as typeof import('../i18n.js');
    const sub = webviewStrings(loadStrings(lang));
    for (const value of Object.values(sub)) {
      assert.equal(typeof value, 'string');
    }
    assert.ok(sub.linesFmt.includes('{n}'));
    JSON.stringify(sub); // must be serializable
  }
});

test('en and zh tables expose the same keys and T8a binary labels', () => {
  const en = loadStrings('en');
  const zh = loadStrings('zh-cn');
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const key of [
    'size',
    'offset',
    'selection',
    'bytes',
    'copyHex',
    'copyText',
    'hexBytes',
    'gotoOffsetPlaceholder',
    'encoding',
    'editing',
    'readOnly',
    'row',
  ] as const) {
    assert.equal(typeof en[key], 'string', `en.${key}`);
    assert.equal(typeof zh[key], 'string', `zh.${key}`);
    assert.ok(en[key].length > 0 && zh[key].length > 0, key);
  }
  assert.match(en.gotoOffsetPlaceholder, /0x20/);
  assert.match(en.hexSearchPlaceholder, /Hex bytes/i);
  assert.match(zh.hexSearchPlaceholder, /十六进制字节/);
  assert.ok(en.emptySearch.length > 0 && zh.emptySearch.length > 0, 'emptySearch warning present in both tables');
  assert.equal(en.binaryTitle('x.bin'), 'HEX — x.bin');
  assert.equal(zh.binaryTitle('x.bin'), 'HEX — x.bin');
  assert.match(en.invalidHex('ZZ'), /ZZ/);
  assert.match(zh.invalidHex('ZZ'), /ZZ/);
});

test('T8b i18n: context-menu labels + binary edit confirmation in both tables', () => {
  const en = loadStrings('en');
  const zh = loadStrings('zh-cn');
  const enWeb = webviewStrings(en);
  const zhWeb = webviewStrings(zh);
  assert.equal(enWeb.copyContent, 'Copy content');
  assert.equal(zhWeb.copyContent, '复制内容');
  assert.equal(enWeb.copyByteString, 'Copy byte string');
  assert.equal(zhWeb.copyByteString, '复制字节字符串');
  assert.equal(enWeb.cut, 'Cut');
  assert.equal(zhWeb.cut, '剪切');
  assert.equal(enWeb.paste, 'Paste');
  assert.equal(zhWeb.paste, '粘贴');
  for (const s of [en, zh]) {
    assert.ok(s.editWarnTitleBinary.length > 0);
    assert.ok(s.editWarnDetailBinary.length > 0);
  }
  assert.match(en.editWarnDetailBinary, /overwrite/i);
  assert.match(zh.editWarnDetailBinary, /覆盖/);
  assert.doesNotMatch(en.editWarnDetailBinary, /whole lines/i);
  assert.doesNotMatch(zh.editWarnDetailBinary, /整行/);
  assert.notEqual(en.editWarnDetailBinary, en.editWarnDetail);
  assert.notEqual(zh.editWarnDetailBinary, zh.editWarnDetail);
});
