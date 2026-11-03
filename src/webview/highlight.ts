/**
 * Tiny line-oriented syntax highlighter — pure functions, no vscode / fs /
 * DOM imports, so both the extension host (language detection, tests) and the
 * webview bundle can use it.
 *
 * Per-line only: block comments and multi-line strings are recognized within a
 * single line and never carry state across lines (documented limitation — a
 * big-file viewer must never scan the whole file to color one viewport row).
 *
 * Tokens are produced by an ordered sticky-regex scan that advances past every
 * match, so results are strictly ascending and never overlap.
 */

export type TokenClass =
  | 'tok-comment'
  | 'tok-string'
  | 'tok-number'
  | 'tok-keyword'
  | 'tok-type'
  | 'tok-literal'
  | 'tok-prop'
  | 'tok-log-error'
  | 'tok-log-warn'
  | 'tok-log-info'
  | 'tok-log-debug'
  | 'tok-time';

export interface Token {
  readonly start: number;
  readonly end: number;
  readonly cls: TokenClass;
}

type Rule = readonly [RegExp, TokenClass];

/** File extension → highlighter language id. */
const EXT_LANGUAGE: Readonly<Record<string, string>> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  json: 'json', jsonc: 'json',
  c: 'cpp', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', h: 'cpp', hpp: 'cpp', hxx: 'cpp',
  py: 'python', pyw: 'python',
  sh: 'shell', bash: 'shell', zsh: 'shell',
  go: 'go',
  rs: 'rust',
  java: 'java',
  sql: 'sql',
  yaml: 'yaml', yml: 'yaml',
  ini: 'ini', conf: 'ini', cfg: 'ini', toml: 'ini',
  html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup',
  css: 'css', scss: 'css',
  md: 'markdown', markdown: 'markdown',
  log: 'log',
};

export function detectLanguage(fileName: string): string {
  const base = fileName.replace(/\\/g, '/').split('/').pop() ?? fileName;
  const dot = base.lastIndexOf('.');
  if (dot < 0) return 'plain';
  const ext = base.slice(dot + 1).toLowerCase();
  return EXT_LANGUAGE[ext] ?? 'plain';
}

// ---- pattern fragments (String.raw keeps the escapes readable) ----

const STR_DQ = String.raw`"(?:[^"\\]|\\.)*(?:"|$)`;
const STR_SQ = String.raw`'(?:[^'\\]|\\.)*(?:'|$)`;
const STR_BT = String.raw`\x60(?:[^\x60\\]|\\.)*(?:\x60|$)`;
const STR_ANY = String.raw`${STR_DQ}|${STR_SQ}|${STR_BT}`;
const NUM = String.raw`\b0[xX][0-9a-fA-F]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b`;
const C_LINE = String.raw`\/\/.*`;
const C_BLOCK = String.raw`\/\*[\s\S]*?(?:\*\/|$)`;
const HASH_LINE = String.raw`#.*`;
const SEMI_LINE = String.raw`;.*`;

function words(list: string): string {
  return String.raw`\b(?:${list})\b`;
}

const IDENT = String.raw`[A-Za-z_$][\w$]*`;

function rules(list: ReadonlyArray<readonly [string, TokenClass, string?]>): Rule[] {
  return list.map(([src, cls, flags]) => [new RegExp(src, `${flags ?? ''}y`), cls] as Rule);
}

const JS_KEYWORDS = words(
  'const|let|var|function|return|if|else|for|while|do|switch|case|default|break|continue|new|class|extends|super|' +
  'import|export|from|as|async|await|of|in|typeof|instanceof|delete|void|try|catch|finally|throw|this|yield|' +
  'static|get|set|public|private|protected|readonly|declare|namespace|interface|type|enum|implements|satisfies|keyof|infer',
);
const JS_LITERALS = words('true|false|null|undefined|NaN|Infinity');
const JS_TYPES = words(
  'string|number|boolean|any|unknown|never|object|symbol|bigint|Array|Promise|Map|Set|Record|Partial|Readonly|this',
);

const CPP_KEYWORDS = words(
  'if|else|for|while|do|switch|case|default|break|continue|return|class|struct|union|enum|namespace|template|typename|' +
  'using|new|delete|this|try|catch|throw|const|constexpr|consteval|constinit|static|inline|virtual|override|final|' +
  'public|private|protected|extern|volatile|auto|decltype|noexcept|operator|sizeof|static_cast|dynamic_cast|reinterpret_cast|const_cast|mutable|friend|explicit',
);
const CPP_TYPES = words(
  'int|char|short|long|float|double|bool|void|unsigned|signed|size_t|ssize_t|wchar_t|char8_t|char16_t|char32_t|' +
  'uint8_t|uint16_t|uint32_t|uint64_t|int8_t|int16_t|int32_t|int64_t|std|string|vector',
);
const CPP_LITERALS = words('true|false|nullptr|NULL');

const PY_KEYWORDS = words(
  'def|class|import|from|as|if|elif|else|for|while|return|yield|lambda|try|except|finally|with|raise|pass|break|' +
  'continue|global|nonlocal|assert|del|not|and|or|in|is|async|await|match|case|print',
);
const PY_LITERALS = words('True|False|None');
const PY_TYPES = words('int|str|float|bool|list|dict|tuple|set|bytes|object|self|cls');

const SHELL_KEYWORDS = words(
  'if|then|else|elif|fi|for|in|do|done|while|until|case|esac|function|return|export|local|readonly|declare|source|' +
  'set|unset|shift|trap|exit|break|continue|eval|exec',
);
const SHELL_VAR = String.raw`\$\{?[A-Za-z_][\w]*\}?`;

const GO_KEYWORDS = words(
  'func|package|import|var|const|type|struct|interface|map|chan|go|defer|select|case|switch|default|if|else|for|' +
  'range|return|break|continue|fallthrough|goto',
);
const GO_TYPES = words(
  'int|int8|int16|int32|int64|uint|uint8|uint16|uint32|uint64|uintptr|float32|float64|complex64|complex128|' +
  'string|bool|byte|rune|error|any',
);
const GO_LITERALS = words('true|false|nil|iota');

const RUST_KEYWORDS = words(
  'fn|let|mut|const|static|struct|enum|union|impl|trait|pub|use|mod|match|if|else|for|while|loop|return|break|' +
  'continue|where|async|await|move|ref|dyn|unsafe|extern|crate|super|self|in',
);
const RUST_TYPES = words(
  'i8|i16|i32|i64|i128|isize|u8|u16|u32|u64|u128|usize|f32|f64|bool|char|str|String|Vec|Option|Result|Box',
);
const RUST_LITERALS = words('true|false|None|Some|Ok|Err');

const JAVA_KEYWORDS = words(
  'public|private|protected|class|interface|enum|record|extends|implements|static|final|abstract|void|new|return|' +
  'if|else|for|while|do|switch|case|default|break|continue|try|catch|finally|throw|throws|import|package|this|super|' +
  'synchronized|volatile|transient|native|instanceof|var|yield|sealed|permits',
);
const JAVA_TYPES = words(
  'int|long|short|byte|char|float|double|boolean|String|Object|List|Map|Set|Integer|Long|Double|Boolean',
);
const JAVA_LITERALS = words('true|false|null');

const SQL_KEYWORDS = words(
  'select|from|where|insert|into|values|update|set|delete|join|inner|left|right|full|outer|cross|on|group|by|order|' +
  'having|limit|offset|as|and|or|not|null|is|in|like|between|exists|create|table|index|view|drop|alter|add|primary|' +
  'key|foreign|references|distinct|union|all|case|when|then|else|end|begin|commit|rollback|with|distinct',
);

const CSS_AT = String.raw`@[A-Za-z-]+`;
const CSS_PROP = String.raw`[-A-Za-z_]+(?=\s*:)`;
const CSS_HEX = String.raw`#[0-9a-fA-F]{3,8}\b`;
const CSS_UNIT = String.raw`\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms|deg)?\b`;

const LOG_TIME =
  String.raw`\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?` +
  String.raw`|\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b` +
  String.raw`|\b\d{4}\/\d{2}\/\d{2}[ T]\d{2}:\d{2}:\d{2}\b`;
const LOG_LEVEL_ERROR = words('ERROR|ERR|SEVERE|FATAL|CRITICAL|CRIT');
const LOG_LEVEL_WARN = words('WARN|WARNING');
const LOG_LEVEL_INFO = words('INFO|NOTICE|INFORMATION');
const LOG_LEVEL_DEBUG = words('DEBUG|TRACE|VERBOSE');
const IP = String.raw`\b\d{1,3}(?:\.\d{1,3}){3}\b`;

/** Ordered rule tables per language (comments/strings before keywords). */
function buildRules(language: string): Rule[] {
  switch (language) {
    case 'javascript':
    case 'typescript':
      return rules([
        [C_BLOCK, 'tok-comment'],
        [C_LINE, 'tok-comment'],
        [STR_ANY, 'tok-string'],
        [NUM, 'tok-number'],
        [JS_KEYWORDS, 'tok-keyword'],
        [JS_LITERALS, 'tok-literal'],
        [JS_TYPES, 'tok-type'],
      ]);
    case 'json':
      return rules([
        [String.raw`"(?:[^"\\]|\\.)*"(?=\s*:)`, 'tok-prop'],
        [STR_DQ, 'tok-string'],
        [NUM, 'tok-number'],
        [words('true|false|null'), 'tok-literal'],
      ]);
    case 'cpp':
      return rules([
        [C_BLOCK, 'tok-comment'],
        [C_LINE, 'tok-comment'],
        [String.raw`^\s*#[A-Za-z_]+`, 'tok-keyword'],
        [STR_ANY, 'tok-string'],
        [String.raw`'(?:[^'\\]|\\.)'`, 'tok-string'],
        [NUM, 'tok-number'],
        [CPP_KEYWORDS, 'tok-keyword'],
        [CPP_TYPES, 'tok-type'],
        [CPP_LITERALS, 'tok-literal'],
      ]);
    case 'python':
      return rules([
        [String.raw`'''(?:[^']|'(?!''))*(?:'''|$)`, 'tok-string'],
        [String.raw`"""(?:[^"]|"(?!""))*(?:"""|$)`, 'tok-string'],
        [HASH_LINE, 'tok-comment'],
        [STR_ANY, 'tok-string'],
        [NUM, 'tok-number'],
        [PY_KEYWORDS, 'tok-keyword'],
        [PY_LITERALS, 'tok-literal'],
        [PY_TYPES, 'tok-type'],
      ]);
    case 'shell':
      return rules([
        [HASH_LINE, 'tok-comment'],
        [STR_ANY, 'tok-string'],
        [SHELL_VAR, 'tok-prop'],
        [NUM, 'tok-number'],
        [SHELL_KEYWORDS, 'tok-keyword'],
      ]);
    case 'go':
      return rules([
        [C_BLOCK, 'tok-comment'],
        [C_LINE, 'tok-comment'],
        [STR_ANY, 'tok-string'],
        [NUM, 'tok-number'],
        [GO_KEYWORDS, 'tok-keyword'],
        [GO_TYPES, 'tok-type'],
        [GO_LITERALS, 'tok-literal'],
      ]);
    case 'rust':
      return rules([
        [C_BLOCK, 'tok-comment'],
        [C_LINE, 'tok-comment'],
        [String.raw`'(?:[^'\\]|\\.)'`, 'tok-string'],
        [STR_DQ, 'tok-string'],
        [NUM, 'tok-number'],
        [RUST_KEYWORDS, 'tok-keyword'],
        [RUST_TYPES, 'tok-type'],
        [RUST_LITERALS, 'tok-literal'],
      ]);
    case 'java':
      return rules([
        [C_BLOCK, 'tok-comment'],
        [C_LINE, 'tok-comment'],
        [STR_ANY, 'tok-string'],
        [NUM, 'tok-number'],
        [JAVA_KEYWORDS, 'tok-keyword'],
        [JAVA_TYPES, 'tok-type'],
        [JAVA_LITERALS, 'tok-literal'],
        [String.raw`@[A-Za-z_]\w*`, 'tok-type'],
      ]);
    case 'sql':
      return rules([
        [C_BLOCK, 'tok-comment'],
        [String.raw`--.*`, 'tok-comment'],
        [STR_SQ, 'tok-string'],
        [NUM, 'tok-number'],
        [SQL_KEYWORDS, 'tok-keyword', 'i'],
      ]);
    case 'yaml':
      return rules([
        [HASH_LINE, 'tok-comment'],
        [String.raw`^[ \t-]*[A-Za-z0-9_.\-"]+(?=\s*:)`, 'tok-prop'],
        [String.raw`^[ \t]*-[ \t]`, 'tok-keyword'],
        [STR_ANY, 'tok-string'],
        [NUM, 'tok-number'],
        [words('true|false|null|yes|no'), 'tok-literal', 'i'],
      ]);
    case 'ini':
      return rules([
        [String.raw`^[ \t]*\[[^\]\n]*\]`, 'tok-type'],
        [String.raw`[;#].*`, 'tok-comment'],
        [String.raw`^[ \t]*[^=:\s][^=:\n]*(?=[ \t]*[=:])`, 'tok-prop'],
        [STR_ANY, 'tok-string'],
        [NUM, 'tok-number'],
      ]);
    case 'markup':
      return rules([
        [String.raw`<!--[\s\S]*?(?:-->|$)`, 'tok-comment'],
        [String.raw`<\/?[A-Za-z][\w:.-]*`, 'tok-keyword'],
        [STR_ANY, 'tok-string'],
        [String.raw`(?<=\s)[A-Za-z_:][\w:.-]*(?=\s*=)`, 'tok-prop'],
        [NUM, 'tok-number'],
      ]);
    case 'css':
      return rules([
        [C_BLOCK, 'tok-comment'],
        [STR_ANY, 'tok-string'],
        [CSS_AT, 'tok-keyword'],
        [CSS_HEX, 'tok-number'],
        [CSS_PROP, 'tok-prop'],
        [CSS_UNIT, 'tok-number'],
      ]);
    case 'markdown':
      return rules([
        [String.raw`^#{1,6}\s.*`, 'tok-keyword'],
        [String.raw`\x60[^\x60\n]*\x60`, 'tok-string'],
        [String.raw`\[[^\]\n]*\]\([^)\n]*\)`, 'tok-prop'],
        [String.raw`\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_`, 'tok-literal'],
      ]);
    case 'log':
      return rules([
        [LOG_TIME, 'tok-time'],
        [LOG_LEVEL_ERROR, 'tok-log-error', 'i'],
        [LOG_LEVEL_WARN, 'tok-log-warn', 'i'],
        [LOG_LEVEL_INFO, 'tok-log-info', 'i'],
        [LOG_LEVEL_DEBUG, 'tok-log-debug', 'i'],
        [IP, 'tok-number'],
        [NUM, 'tok-number'],
      ]);
    default:
      return []; // 'plain': no rules — the webview keeps the textContent fast path
  }
}

const ruleCache = new Map<string, Rule[]>();

function rulesFor(language: string): Rule[] {
  let r = ruleCache.get(language);
  if (!r) {
    r = buildRules(language);
    ruleCache.set(language, r);
  }
  return r;
}

/**
 * Highlights one line. Returns tokens in ascending, non-overlapping order.
 * Same-line block comments are matched literally; a `/*` without a closing
 * marker colors the rest of the line.
 */
export function highlightLine(text: string, language: string): Token[] {
  if (text.length === 0) return [];
  const rules = rulesFor(language);
  if (rules.length === 0) return [];
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    let advanced = false;
    for (const [re, cls] of rules) {
      re.lastIndex = i;
      const m = re.exec(text);
      if (m && m.index === i && m[0].length > 0) {
        out.push({ start: i, end: i + m[0].length, cls });
        i += m[0].length;
        advanced = true;
        break;
      }
    }
    if (!advanced) i++; // untokenized text: plain
  }
  return out;
}
