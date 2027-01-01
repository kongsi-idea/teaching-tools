import { readFileSync, readdirSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';

const tool = process.argv[2];
if (process.argv.length !== 3 || !tool) {
  console.error('用法：node scripts/check-chinese.mjs <工具资料夹路径>');
  process.exit(2);
}

const root = resolve(tool);
if (!/^tahun[1-6](?:to[1-6])?-(?:bi|bm)-.+$/.test(basename(root))) {
  console.log(`跳过 ${basename(root)}（非英文或马来文工具）`);
  process.exit(0);
}

const sourceTypes = new Set(['.html', '.htm', '.svg', '.css', '.js', '.mjs', '.cjs',
  '.ts', '.tsx', '.jsx', '.json']);
const excludedDirs = new Set(['node_modules', 'dist', 'build', 'coverage', 'docs', 'api',
  'scripts', 'tools', 'test', 'tests', '__tests__']);
const configFiles = /^(?:chinese-allowlist|package(?:-lock)?|vercel|tsconfig(?:\..+)?)\.json$|\.config\.[cm]?[jt]s$|\.(?:test|spec)\.[cm]?[jt]sx?$|\.d\.ts$/;
const han = /\p{Script=Han}+(?:[、，。！？；：．·「」『』（）\s]*\p{Script=Han}+)*/gu;
const visibleAttrs = /^(?:title|alt|placeholder|label|value|aria-label|aria-description)$/i;
const markupToken = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<\/?[a-z][\w:-]*(?:"[^"]*"|'[^']*'|[^'">])*?>|<![^>]*>/gi;
const attribute = /([^\s=/"'<>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !excludedDirs.has(entry.name)) yield* sourceFiles(path);
    if (entry.isFile() && sourceTypes.has(extname(path)) && !configFiles.test(entry.name)) yield path;
  }
}

function codePoint(hex, radix) {
  const value = Number.parseInt(hex, radix);
  return value <= 0x10ffff ? String.fromCodePoint(value) : '';
}

function decodeHtml(text) {
  return text.replace(/&#(?:x([\da-f]+)|(\d+));?/gi, (_, hex, dec) =>
    hex ? codePoint(hex, 16) : codePoint(dec, 10));
}

function decodeJs(text) {
  return text.replace(/\\(?:u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})|([\s\S]))/gi,
    (_, point, unit, byte, escaped) => escaped ?? codePoint(point ?? unit ?? byte, 16));
}

// Walk literals and comments without executing project code. Template expressions
// re-enter JS, so their comments and nested literals use the same rules.
function scanCode(source, emit, kind = 'js') {
  const token = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|=>|\+\+|--|\?\.|[\w$]+|[^\s]/gy;
  const regexLiteral = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\[\\\r\n])+\/[a-z]*/gy;
  const whitespace = /\s*/gy;
  const templateToken = /\\[\s\S]|\x60|\$\{/g;
  const expressionPrefix = /^(?:[([{:;,=!?&|+*%~^<>/-]|return|throw|case|yield|await|typeof|void|delete|new|in|instanceof|=>)$/;
  const controlHead = /^(?:if|while|for|with|switch|catch)$/;
  const javascript = kind === 'js' || kind === 'jsx';
  let pos = 0;

  function template() {
    let start = pos;
    while (pos < source.length) {
      templateToken.lastIndex = pos;
      const match = templateToken.exec(source);
      if (!match) break;
      pos = templateToken.lastIndex;
      if (match[0].startsWith('\\')) continue;
      emit(source.slice(start, match.index), start, text => decodeHtml(decodeJs(text)));
      if (match[0] === '`') return;
      code(true);
      start = pos;
    }
    emit(source.slice(start), start, decodeJs);
    pos = source.length;
  }

  function code(inExpression = false) {
    const parens = [];
    const braces = [];
    let previous = '';
    let previousWasProperty = false;
    let regexAllowed = true;
    let statementStart = !inExpression;
    let functionHead;
    let bodyAfterParen;
    let asyncDeclaration = false;
    while (pos < source.length) {
      whitespace.lastIndex = pos;
      whitespace.exec(source);
      pos = whitespace.lastIndex;
      token.lastIndex = pos;
      const match = token.exec(source);
      if (!match) break;
      const value = match[0];
      const start = pos;
      pos = token.lastIndex;

      if (value.startsWith('/*') || (kind !== 'css' && value.startsWith('//'))) continue;
      if (kind === 'css' && value.startsWith('//')) {
        pos = start + 2;
        continue;
      }
      const property = previous === '.' || previous === '?.';
      const startsStatement = statementStart;
      const body = bodyAfterParen;
      bodyAfterParen = undefined;
      statementStart = false;
      let nextRegex = !property && expressionPrefix.test(value);

      if (value[0] === '"' || value[0] === "'") {
        const decode = kind === 'css'
          ? text => text.replace(/\\([\da-f]{1,6})[ \t]?/gi, (_, hex) => codePoint(hex, 16))
          : text => decodeHtml(decodeJs(text));
        if (value.length > 1) emit(value.slice(1, -1), start + 1, decode);
      } else if (javascript && value === '`') {
        template();
      } else if (javascript && value === '/' && regexAllowed && source[start - 1] !== '<') {
        regexLiteral.lastIndex = start;
        if (regexLiteral.exec(source)) {
          pos = regexLiteral.lastIndex;
          nextRegex = false;
        }
      } else if (javascript && (value === '++' || value === '--')) {
        // Postfix operators still end an operand. A following slash is division.
        nextRegex = regexAllowed;
      } else if (javascript && value === 'function' && !property) {
        functionHead = startsStatement || previous === 'default' || previous === 'export' ||
          (previous === 'async' && asyncDeclaration);
      } else if (javascript && value === '(') {
        parens.push(functionHead !== undefined
          ? { body: functionHead }
          : { control: !previousWasProperty && controlHead.test(previous) });
        functionHead = undefined;
      } else if (javascript && value === ')') {
        const frame = parens.pop();
        bodyAfterParen = frame?.body;
        nextRegex = statementStart = Boolean(frame?.control);
      } else if (javascript && value === '{') {
        const block = body ?? (startsStatement || /^(?:else|do|try|finally|catch)$/.test(previous));
        braces.push(block);
        statementStart = block || body !== undefined || previous === '=>';
      } else if (javascript && value === '}') {
        if (inExpression && !braces.length) return;
        nextRegex = statementStart = Boolean(braces.pop());
      } else if (javascript && (value === ';' || (!property && (value === 'else' || value === 'do')))) {
        nextRegex = statementStart = true;
      } else if (kind === 'jsx' && value === '>') {
        const text = /^[^<>{}]+(?=[<{])/.exec(source.slice(pos));
        if (text && /\p{Script=Han}|&#/u.test(text[0])) {
          emit(text[0], pos, decodeHtml);
          pos += text[0].length;
        }
      }
      asyncDeclaration = value === 'async' && startsStatement;
      previousWasProperty = property;
      previous = value;
      regexAllowed = nextRegex;
    }
  }

  code();
}

function scanMarkup(source, emit) {
  let pos = 0;
  let tag;
  while ((tag = markupToken.exec(source))) {
    emit(source.slice(pos, tag.index), pos, decodeHtml);
    pos = markupToken.lastIndex;
    const raw = tag[0];
    if (raw.startsWith('<!')) continue;
    const name = /^<([\w:-]+)/.exec(raw)?.[1].toLowerCase();
    if (!name) continue;

    for (const match of raw.matchAll(attribute)) {
      const attr = match[1].toLowerCase();
      const value = match[2] ?? match[3] ?? match[4];
      const offset = tag.index + match.index + match[0].length - value.length - (match[4] === undefined ? 1 : 0);
      if (visibleAttrs.test(attr)) {
        if (attr !== 'value' || name === 'input') emit(value, offset, decodeHtml);
      } else if (attr === 'style' || attr.startsWith('on')) {
        scanCode(value, (text, start, decode) => emit(text, offset + start, decode), attr === 'style' ? 'css' : 'js');
      }
    }
    if (name !== 'script' && name !== 'style') continue;
    const end = new RegExp(`</${name}\\s*>`, 'gi');
    end.lastIndex = pos;
    const closing = end.exec(source);
    const body = source.slice(pos, closing?.index ?? source.length);
    const kind = name === 'style' ? 'css' : /\btype\s*=\s*["']?application\/(?:ld\+)?json\b/i.test(raw) ? 'json' : 'js';
    if (kind !== 'json' || !/application\/ld\+json\b/i.test(raw)) {
      scanCode(body, (value, offset, decode) => emit(value, pos + offset, decode), kind);
    }
    pos = closing ? end.lastIndex : source.length;
    markupToken.lastIndex = pos;
  }
  emit(source.slice(pos), pos, decodeHtml);
}

function readAllowlist() {
  // Tool-root chinese-allowlist.json: [{ "file": "app.js", "text": "中文", "reason": "中文提示按钮" }]
  let raw;
  try {
    raw = readFileSync(join(root, 'chinese-allowlist.json'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return new Set();
    throw error;
  }
  const entries = JSON.parse(raw);
  if (!Array.isArray(entries)) throw new Error('chinese-allowlist.json 必须是数组');
  return new Set(entries.map(entry => {
    if (!entry || !['file', 'text', 'reason'].every(key => typeof entry[key] === 'string' && entry[key].trim())) {
      throw new Error('chinese-allowlist.json 每条须有 file、text、reason');
    }
    return JSON.stringify([entry.file, entry.text]);
  }));
}

function checkFile(path, allowed) {
  const file = relative(root, path);
  const source = readFileSync(path, 'utf8');
  const ext = extname(path);
  const hits = new Map();
  const starts = [0, ...Array.from(source.matchAll(/\r\n|[\r\n]/g), match => match.index + match[0].length)];

  function emit(text, offset, decode) {
    for (const line of text.matchAll(/[^\r\n]+/g)) {
      const value = decode(line[0]);
      for (const match of value.matchAll(han)) {
        const chinese = match[0];
        if (allowed.has(JSON.stringify([file, chinese]))) continue;
        const location = offset + line.index;
        let low = 0;
        let high = starts.length;
        while (low + 1 < high) {
          const middle = Math.floor((low + high) / 2);
          if (starts[middle] <= location) low = middle;
          else high = middle;
        }
        if (!hits.has(low + 1)) hits.set(low + 1, new Set());
        hits.get(low + 1).add(chinese);
      }
    }
  }

  if (['.html', '.htm', '.svg'].includes(ext)) scanMarkup(source, emit);
  else scanCode(source, emit, ext === '.css' ? 'css' : ext === '.json' ? 'json' :
    ['.jsx', '.tsx'].includes(ext) ? 'jsx' : 'js');
  for (const [line, texts] of hits) {
    for (const text of texts) console.error(`${file}:${line}: ${text}`);
  }
  return [...hits.values()].reduce((count, texts) => count + texts.size, 0);
}

try {
  const allowed = readAllowlist();
  let count = 0;
  for (const file of sourceFiles(root)) count += checkFile(file, allowed);
  console.log(`${basename(root)}：${count ? `${count} 处中文待确认` : '通过'}`);
  process.exitCode = count ? 1 : 0;
} catch (error) {
  console.error(`${basename(root)}：检查失败，${error.message}`);
  process.exitCode = 2;
}
