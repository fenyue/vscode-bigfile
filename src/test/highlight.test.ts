import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectLanguage, highlightLine } from '../webview/highlight.js';
import type { Token } from '../webview/highlight.js';

function spans(text: string, language: string): { s: string; cls: string }[] {
  return highlightLine(text, language).map((t) => ({ s: text.slice(t.start, t.end), cls: t.cls }));
}

function has(text: string, language: string, s: string, cls: string): boolean {
  return spans(text, language).some((t) => t.s === s && t.cls === cls);
}

test('detectLanguage: extension matrix', () => {
  const cases: [string, string][] = [
    ['a.js', 'javascript'], ['a.mjs', 'javascript'], ['a.cjs', 'javascript'],
    ['a.ts', 'typescript'], ['a.tsx', 'typescript'],
    ['a.json', 'json'],
    ['a.c', 'cpp'], ['a.cpp', 'cpp'], ['a.cc', 'cpp'], ['a.h', 'cpp'], ['a.hpp', 'cpp'],
    ['a.py', 'python'],
    ['a.sh', 'shell'], ['a.bash', 'shell'],
    ['a.go', 'go'],
    ['a.rs', 'rust'],
    ['a.java', 'java'],
    ['a.sql', 'sql'],
    ['a.yaml', 'yaml'], ['a.yml', 'yaml'],
    ['a.ini', 'ini'], ['a.conf', 'ini'], ['a.cfg', 'ini'],
    ['a.html', 'markup'], ['a.htm', 'markup'], ['a.xml', 'markup'], ['a.svg', 'markup'],
    ['a.css', 'css'], ['a.scss', 'css'],
    ['a.md', 'markdown'], ['a.markdown', 'markdown'],
    ['a.log', 'log'], ['a.txt', 'plain'], ['Makefile', 'plain'], ['dir\\x\\b.py', 'python'], ['UP.PY', 'python'],
  ];
  for (const [name, expected] of cases) assert.equal(detectLanguage(name), expected, name);
});

test('javascript / typescript: comments, strings, numbers, keywords, types', () => {
  const js = 'const s = "hi" + 42; // done';
  assert.deepEqual(spans(js, 'javascript'), [
    { s: 'const', cls: 'tok-keyword' },
    { s: '"hi"', cls: 'tok-string' },
    { s: '42', cls: 'tok-number' },
    { s: '// done', cls: 'tok-comment' },
  ]);
  assert.ok(has('if (a === null) b()', 'javascript', 'if', 'tok-keyword'));
  assert.ok(has('if (a === null) b()', 'javascript', 'null', 'tok-literal'));
  assert.ok(has('interface A { x: number }', 'typescript', 'interface', 'tok-keyword'));
  assert.ok(has('interface A { x: number }', 'typescript', 'number', 'tok-type'));
  // same-line block comment wins over the keyword after it
  assert.ok(has('a /* const */ b', 'javascript', '/* const */', 'tok-comment'));
});

test('python: keywords, literals, comment', () => {
  const line = 'def f(x): return True  # note';
  assert.ok(has(line, 'python', 'def', 'tok-keyword'));
  assert.ok(has(line, 'python', 'return', 'tok-keyword'));
  assert.ok(has(line, 'python', 'True', 'tok-literal'));
  assert.ok(has(line, 'python', '# note', 'tok-comment'));
  assert.ok(has('x = "text"', 'python', '"text"', 'tok-string'));
});

test('go / rust: keywords, types, numbers', () => {
  const go = 'func main() { var n int = 3 }';
  assert.ok(has(go, 'go', 'func', 'tok-keyword'));
  assert.ok(has(go, 'go', 'int', 'tok-type'));
  assert.ok(has(go, 'go', '3', 'tok-number'));

  const rs = 'let mut x: u32 = 0xFF;';
  assert.ok(has(rs, 'rust', 'let', 'tok-keyword'));
  assert.ok(has(rs, 'rust', 'mut', 'tok-keyword'));
  assert.ok(has(rs, 'rust', 'u32', 'tok-type'));
  assert.ok(has(rs, 'rust', '0xFF', 'tok-number'));
});

test('json / yaml / ini: property keys', () => {
  const json = '{"key": "value", "n": 1, "ok": true}';
  assert.ok(has(json, 'json', '"key"', 'tok-prop'));
  assert.ok(has(json, 'json', '"value"', 'tok-string'));
  assert.ok(has(json, 'json', '1', 'tok-number'));
  assert.ok(has(json, 'json', 'true', 'tok-literal'));

  const yaml = 'name: demo  # c';
  assert.ok(has(yaml, 'yaml', 'name', 'tok-prop'));
  assert.ok(has(yaml, 'yaml', '# c', 'tok-comment'));

  assert.ok(has('[main]', 'ini', '[main]', 'tok-type'));
  assert.ok(has('key=value', 'ini', 'key', 'tok-prop'));
});

test('markup / css / markdown / sql', () => {
  const html = '<div class="a">x</div>';
  assert.ok(has(html, 'markup', '<div', 'tok-keyword'));
  assert.ok(has(html, 'markup', 'class', 'tok-prop'));
  assert.ok(has(html, 'markup', '"a"', 'tok-string'));
  assert.ok(has(html, 'markup', '</div', 'tok-keyword'));

  const css = '.a { color: #fff; margin: 4px; }';
  assert.ok(has(css, 'css', '#fff', 'tok-number'));
  assert.ok(has(css, 'css', 'color', 'tok-prop'));

  assert.ok(has('# Title', 'markdown', '# Title', 'tok-keyword'));
  assert.ok(has('a `code` b', 'markdown', '`code`', 'tok-string'));
  assert.ok(has('see [a](b)', 'markdown', '[a](b)', 'tok-prop'));

  assert.ok(has('SELECT id FROM t WHERE x = 1', 'sql', 'SELECT', 'tok-keyword'));
  assert.ok(has('SELECT id FROM t WHERE x = 1', 'sql', 'FROM', 'tok-keyword'));
  assert.ok(has('SELECT id FROM t WHERE x = 1', 'sql', '1', 'tok-number'));
});

test('log: timestamps, levels, IP', () => {
  const line = '2024-05-01 12:34:56 ERROR [net] 10.0.0.1 failed';
  assert.ok(has(line, 'log', '2024-05-01 12:34:56', 'tok-time'));
  assert.ok(has(line, 'log', 'ERROR', 'tok-log-error'));
  assert.ok(has(line, 'log', '10.0.0.1', 'tok-number'));
  assert.ok(has('x warning y', 'log', 'warning', 'tok-log-warn'));
  assert.ok(has('x debug y', 'log', 'debug', 'tok-log-debug'));
  assert.ok(has('x INFO y', 'log', 'INFO', 'tok-log-info'));
  assert.ok(has('12:00:01.500 hello', 'log', '12:00:01.500', 'tok-time'));
});

test('empty input, plain text and unknown languages yield no tokens', () => {
  assert.deepEqual(highlightLine('', 'javascript'), []);
  assert.deepEqual(highlightLine('', 'log'), []);
  assert.deepEqual(highlightLine('123 abc', 'plain'), []);
  assert.deepEqual(highlightLine('hello world', 'javascript'), []);
  assert.deepEqual(highlightLine('hello world', 'no-such-language'), []);
});

test('tokens are ascending, non-overlapping and inside the line (all languages)', () => {
  const samples: [string, string][] = [
    ['const a = "x"; /* c */ return 1', 'javascript'],
    ['def f(): return "s"  # c', 'python'],
    ['func f() { return 1 }', 'go'],
    ['let x: u32 = 1; // c', 'rust'],
    ['{"a": 1, "b": "c"}', 'json'],
    ['key: 1  # c', 'yaml'],
    ['[s]\nk=1', 'ini'],
    ['<p a="b">t</p>', 'markup'],
    ['.x { y: 1px; }', 'css'],
    ['# h\n`c` [a](b)', 'markdown'],
    ['SELECT 1 FROM t', 'sql'],
    ['2024-01-01 00:00:00 WARN 1.2.3.4', 'log'],
    ['public static void main(String[] a) {}', 'java'],
    ['int main() { return 0; }', 'cpp'],
    ['echo $HOME # c', 'shell'],
  ];
  for (const [text, lang] of samples) {
    const toks: Token[] = highlightLine(text, lang);
    let prev = -1;
    for (const t of toks) {
      assert.ok(t.start >= prev, `${lang}: start ordering (${t.start} >= ${prev}) for ${text}`);
      assert.ok(t.end > t.start, `${lang}: non-empty token for ${text}`);
      assert.ok(t.end <= text.length, `${lang}: token inside line for ${text}`);
      prev = t.end;
    }
  }
});
