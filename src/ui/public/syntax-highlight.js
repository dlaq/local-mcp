// Zero-dependency synchronous syntax highlighter for LocalMCP Remote Chat (/remote/chat).
// Produces XSS-safe HTML spans mapped to Light/Dark CSS variables (--sh-*).

export const MAX_HIGHLIGHT_BYTES = 200 * 1024;
export const MAX_HIGHLIGHT_LINES = 5000;

export function escHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function span(cls, text) {
  if (!text) return "";
  return `<span class="${cls}">${escHtml(text)}</span>`;
}

const LANG_ALIASES = Object.freeze({
  js: "javascript",
  javascript: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  typescript: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  json: "json",
  jsonc: "json",
  json5: "json",
  py: "python",
  python: "python",
  python3: "python",
  pyw: "python",
  pyi: "python",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  shell: "shell",
  shellscript: "shell",
  ps1: "powershell",
  powershell: "powershell",
  pwsh: "powershell",
  bat: "shell",
  cmd: "shell",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  xhtml: "html",
  vue: "html",
  svelte: "html",
  css: "css",
  scss: "css",
  less: "css",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  env: "dotenv",
  dotenv: "dotenv",
  ini: "dotenv",
  conf: "dotenv",
  cfg: "dotenv",
  properties: "dotenv",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  sql: "sql",
  sqlite: "sql",
  postgres: "sql",
  postgresql: "sql",
  mysql: "sql",
  go: "go",
  golang: "go",
  rs: "rust",
  rust: "rust",
  c: "c",
  h: "c",
  cpp: "cpp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  java: "java",
  diff: "diff",
  patch: "diff",
  dockerfile: "shell",
  makefile: "shell",
});

const SPECIAL_BASENAME_LANG = Object.freeze({
  dockerfile: "shell",
  makefile: "shell",
  gnumakefile: "shell",
  ".env": "dotenv",
  ".editorconfig": "dotenv",
  ".npmrc": "dotenv",
  ".yarnrc": "dotenv",
  ".nvmrc": "dotenv",
  ".gitattributes": "dotenv",
  ".gitmodules": "dotenv",
  ".gitignore": "shell",
  ".dockerignore": "shell",
  ".npmignore": "shell",
  ".eslintignore": "shell",
  ".prettierignore": "shell",
  ".bashrc": "shell",
  ".zshrc": "shell",
  ".bash_profile": "shell",
  ".zprofile": "shell",
  ".profile": "shell",
  ".prettierrc": "json",
  ".eslintrc": "json",
  ".babelrc": "json",
  ".swcrc": "json",
});

const EXT_TO_LANG = Object.freeze({
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  json: "json",
  jsonc: "json",
  json5: "json",
  py: "python",
  pyw: "python",
  pyi: "python",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  bat: "shell",
  cmd: "shell",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  vue: "html",
  svelte: "html",
  css: "css",
  scss: "css",
  less: "css",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  env: "dotenv",
  ini: "dotenv",
  conf: "dotenv",
  cfg: "dotenv",
  properties: "dotenv",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  sql: "sql",
  go: "go",
  rs: "rust",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  java: "java",
  diff: "diff",
  patch: "diff",
});

export function normalizeLanguage(rawLang) {
  const clean = String(rawLang || "").trim().toLowerCase();
  if (!clean) return "";
  return LANG_ALIASES[clean] || "";
}

export function resolveLanguageFromPath(filePath, content = "") {
  const raw = String(filePath || "").trim();
  if (raw) {
    const slash = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\"));
    const base = raw.slice(slash + 1).trim().toLowerCase();
    if (base) {
      if (SPECIAL_BASENAME_LANG[base]) return SPECIAL_BASENAME_LANG[base];
      if (base.startsWith(".env.")) return "dotenv";
      if (base.startsWith("dockerfile.") || base.endsWith(".dockerfile")) return "shell";
      if (base.endsWith(".mk") || base.endsWith(".makefile")) return "shell";
      const dot = base.lastIndexOf(".");
      if (dot > 0) {
        const ext = base.slice(dot + 1);
        if (EXT_TO_LANG[ext]) return EXT_TO_LANG[ext];
      }
    }
  }
  const firstLine = String(content || "").slice(0, 200).split(/\r?\n/, 1)[0] || "";
  if (firstLine.startsWith("#!")) {
    if (/python/i.test(firstLine)) return "python";
    if (/pwsh|powershell/i.test(firstLine)) return "powershell";
    if (/(?:ba|z|a|da)?sh\b/i.test(firstLine)) return "shell";
    if (/\bnode\b/i.test(firstLine)) return "javascript";
  }
  return "";
}

function scanQuoted(str, pos, quoteChar, allowBackslash = true) {
  let i = pos + 1;
  while (i < str.length) {
    const ch = str[i];
    if (allowBackslash && ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quoteChar) {
      return i + 1;
    }
    if (ch === "\n" && quoteChar !== "`") {
      return i;
    }
    i += 1;
  }
  return str.length;
}

function scanTripleQuoted(str, pos, quote3) {
  let i = pos + 3;
  while (i < str.length) {
    if (str[i] === "\\") {
      i += 2;
      continue;
    }
    if (str.startsWith(quote3, i)) {
      return i + 3;
    }
    i += 1;
  }
  return str.length;
}

// Synchronous dotenv / ini tokenizer modeled on up_amz code-editor-dotenv.ts
function highlightDotenvIni(code) {
  const lines = code.split("\n");
  return lines
    .map((line) => {
      if (!line) return "";
      let out = "";
      let pos = 0;
      const len = line.length;
      const eatSpaces = () => {
        const start = pos;
        while (pos < len && (line[pos] === " " || line[pos] === "\t")) pos += 1;
        if (pos > start) out += escHtml(line.slice(start, pos));
      };

      eatSpaces();
      if (pos >= len) return out;

      const ch = line[pos];
      if (ch === "#" || ch === ";") {
        return out + span("sh-cmt", line.slice(pos));
      }
      if (ch === "[") {
        const secMatch = line.slice(pos).match(/^\[[^\]\r\n]+\]/);
        if (secMatch) {
          out += span("sh-head", secMatch[0]);
          pos += secMatch[0].length;
          eatSpaces();
          if (pos < len && (line[pos] === "#" || line[pos] === ";")) {
            out += span("sh-cmt", line.slice(pos));
          } else if (pos < len) {
            out += escHtml(line.slice(pos));
          }
          return out;
        }
      }

      const expMatch = line.slice(pos).match(/^export(?=\s+)/);
      if (expMatch) {
        out += span("sh-kw", expMatch[0]);
        pos += expMatch[0].length;
        eatSpaces();
      }

      const keyMatch = line.slice(pos).match(/^[^=:#;\r\n]+?(?=\s*[=:])/);
      if (!keyMatch) {
        return out + escHtml(line.slice(pos));
      }
      out += span("sh-prop", keyMatch[0]);
      pos += keyMatch[0].length;
      eatSpaces();

      if (pos >= len || (line[pos] !== "=" && line[pos] !== ":")) {
        return out + escHtml(line.slice(pos));
      }
      out += span("sh-op", line[pos]);
      pos += 1;

      // Value phase
      while (pos < len) {
        eatSpaces();
        if (pos >= len) break;
        const vch = line[pos];
        if (vch === "#" || vch === ";") {
          out += span("sh-cmt", line.slice(pos));
          break;
        }
        if (vch === '"' || vch === "'") {
          const end = scanQuoted(line, pos, vch, vch === '"');
          out += span("sh-str", line.slice(pos, end));
          pos = end;
          continue;
        }
        const rest = line.slice(pos);
        const numMatch = rest.match(/^[+-]?(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)(?=\s*(?:[#;]|$))/);
        if (numMatch) {
          out += span("sh-num", numMatch[0]);
          pos += numMatch[0].length;
          continue;
        }
        const boolMatch = rest.match(/^(?:true|false|yes|no|on|off)(?=\s*(?:[#;]|$))/i);
        if (boolMatch) {
          out += span("sh-bool", boolMatch[0]);
          pos += boolMatch[0].length;
          continue;
        }
        const commentIdx = rest.search(/\s+[#;]/);
        if (commentIdx > 0) {
          out += span("sh-str", rest.slice(0, commentIdx));
          pos += commentIdx;
        } else {
          out += span("sh-str", rest);
          pos = len;
        }
      }
      return out;
    })
    .join("\n");
}

function highlightJson(code) {
  let out = "";
  let i = 0;
  const len = code.length;
  while (i < len) {
    const ch = code[i];
    if (ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? len : nl;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const close = code.indexOf("*/", i + 2);
      const end = close === -1 ? len : close + 2;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuoted(code, i, ch, true);
      let j = end;
      while (j < len && (code[j] === " " || code[j] === "\t")) j += 1;
      const isKey = code[j] === ":";
      out += span(isKey ? "sh-prop" : "sh-str", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const m = code.slice(i).match(/^-?(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
      if (m) {
        out += span("sh-num", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const m = code.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
      if (m) {
        const word = m[0];
        if (word === "true" || word === "false" || word === "null") {
          out += span("sh-bool", word);
        } else {
          out += escHtml(word);
        }
        i += word.length;
        continue;
      }
    }
    if ("{}[]:,".includes(ch)) {
      out += span("sh-punc", ch);
      i += 1;
      continue;
    }
    out += escHtml(ch);
    i += 1;
  }
  return out;
}

const C_LIKE_SPECS = {
  javascript: {
    keywords: new Set([
      "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
      "default", "delete", "do", "else", "export", "extends", "finally", "for", "from",
      "function", "if", "import", "in", "instanceof", "let", "new", "of", "return",
      "static", "switch", "throw", "try", "typeof", "var", "void", "while", "with", "yield",
    ]),
    bools: new Set(["true", "false", "null", "undefined", "NaN", "Infinity", "this", "super"]),
    types: new Set(["Promise", "Array", "Map", "Set", "WeakMap", "WeakSet", "Error", "Date", "RegExp", "Buffer", "URL", "Object", "String", "Number", "Boolean", "BigInt", "Symbol"]),
    allowRegex: true,
    allowBacktick: true,
  },
  typescript: {
    keywords: new Set([
      "abstract", "as", "asserts", "async", "await", "break", "case", "catch", "class",
      "const", "continue", "debugger", "declare", "default", "delete", "do", "else", "enum",
      "export", "extends", "finally", "for", "from", "function", "if", "implements", "import",
      "in", "infer", "instanceof", "interface", "is", "keyof", "let", "module", "namespace",
      "new", "of", "override", "private", "protected", "public", "readonly", "return",
      "satisfies", "static", "switch", "throw", "try", "type", "typeof", "var", "void",
      "while", "with", "yield",
    ]),
    bools: new Set(["true", "false", "null", "undefined", "NaN", "Infinity", "this", "super"]),
    types: new Set([
      "any", "unknown", "never", "void", "string", "number", "boolean", "bigint", "symbol",
      "object", "Record", "Partial", "Required", "Readonly", "Pick", "Omit", "Promise",
      "Array", "Map", "Set", "Error", "URL", "Buffer",
    ]),
    allowRegex: true,
    allowBacktick: true,
  },
  go: {
    keywords: new Set([
      "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
      "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range",
      "return", "select", "struct", "switch", "type", "var",
    ]),
    bools: new Set(["true", "false", "nil", "iota"]),
    types: new Set([
      "bool", "byte", "complex64", "complex128", "error", "float32", "float64", "int",
      "int8", "int16", "int32", "int64", "rune", "string", "uint", "uint8", "uint16",
      "uint32", "uint64", "uintptr", "any", "comparable",
    ]),
    allowRegex: false,
    allowBacktick: true,
  },
  rust: {
    keywords: new Set([
      "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
      "extern", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move",
      "mut", "pub", "ref", "return", "static", "struct", "super", "trait", "type", "unsafe",
      "use", "where", "while",
    ]),
    bools: new Set(["true", "false", "self", "Self", "None", "Some", "Ok", "Err"]),
    types: new Set([
      "bool", "char", "str", "i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16", "u32",
      "u64", "u128", "usize", "f32", "f64", "String", "Vec", "Option", "Result", "Box", "Arc", "Rc",
    ]),
    allowRegex: false,
    allowBacktick: false,
  },
  c: {
    keywords: new Set([
      "auto", "break", "case", "const", "continue", "default", "do", "else", "enum", "extern",
      "for", "goto", "if", "inline", "register", "restrict", "return", "sizeof", "static",
      "struct", "switch", "typedef", "union", "volatile", "while",
    ]),
    bools: new Set(["true", "false", "NULL", "nullptr"]),
    types: new Set(["void", "char", "short", "int", "long", "float", "double", "signed", "unsigned", "bool", "size_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t", "int32_t", "int64_t"]),
    allowRegex: false,
    allowBacktick: false,
    preprocessor: true,
  },
  cpp: {
    keywords: new Set([
      "alignas", "alignof", "auto", "break", "case", "catch", "class", "co_await", "co_return",
      "co_yield", "concept", "const", "consteval", "constexpr", "constinit", "continue",
      "default", "delete", "do", "else", "enum", "explicit", "export", "extern", "final",
      "for", "friend", "goto", "if", "inline", "mutable", "namespace", "new", "noexcept",
      "operator", "override", "private", "protected", "public", "requires", "return", "sizeof",
      "static", "static_cast", "dynamic_cast", "reinterpret_cast", "struct", "switch",
      "template", "throw", "try", "typedef", "typename", "union", "using", "virtual",
      "volatile", "while",
    ]),
    bools: new Set(["true", "false", "nullptr", "NULL", "this"]),
    types: new Set(["void", "bool", "char", "short", "int", "long", "float", "double", "size_t", "std", "string", "vector", "map", "unique_ptr", "shared_ptr"]),
    allowRegex: false,
    allowBacktick: false,
    preprocessor: true,
  },
  java: {
    keywords: new Set([
      "abstract", "assert", "break", "case", "catch", "class", "continue", "default", "do",
      "else", "enum", "extends", "final", "finally", "for", "if", "implements", "import",
      "instanceof", "interface", "native", "new", "package", "private", "protected", "public",
      "record", "return", "sealed", "static", "strictfp", "switch", "synchronized", "throw",
      "throws", "transient", "try", "var", "volatile", "while",
    ]),
    bools: new Set(["true", "false", "null", "this", "super"]),
    types: new Set(["void", "boolean", "byte", "char", "short", "int", "long", "float", "double", "String", "Object", "List", "Map", "Set", "Optional"]),
    allowRegex: false,
    allowBacktick: false,
  },
};

function highlightCLike(code, lang) {
  const spec = C_LIKE_SPECS[lang] || C_LIKE_SPECS.javascript;
  let out = "";
  let i = 0;
  const len = code.length;
  let prevSignificant = "";

  while (i < len) {
    const ch = code[i];

    if (ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? len : nl;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const close = code.indexOf("*/", i + 2);
      const end = close === -1 ? len : close + 2;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }

    if (spec.preprocessor && ch === "#" && (i === 0 || code[i - 1] === "\n" || /[ \t]/.test(code[i - 1]))) {
      const m = code.slice(i).match(/^#[a-zA-Z_]+/);
      if (m) {
        out += span("sh-kw", m[0]);
        i += m[0].length;
        prevSignificant = "kw";
        continue;
      }
    }

    if (lang === "rust" && ch === "#" && (code[i + 1] === "[" || (code[i + 1] === "!" && code[i + 2] === "["))) {
      const close = code.indexOf("]", i);
      if (close !== -1 && !code.slice(i, close).includes("\n")) {
        out += span("sh-type", code.slice(i, close + 1));
        i = close + 1;
        prevSignificant = "]";
        continue;
      }
    }

    if (ch === "@") {
      const m = code.slice(i).match(/^@[a-zA-Z_$][a-zA-Z0-9_$.]*/);
      if (m) {
        out += span("sh-type", m[0]);
        i += m[0].length;
        prevSignificant = "@";
        continue;
      }
    }

    if (ch === '"' || ch === "'" || (spec.allowBacktick && ch === "`")) {
      const allowEsc = !(lang === "go" && ch === "`");
      const end = scanQuoted(code, i, ch, allowEsc);
      out += span("sh-str", code.slice(i, end));
      i = end;
      prevSignificant = "str";
      continue;
    }

    if (
      spec.allowRegex &&
      ch === "/" &&
      code[i + 1] !== "/" &&
      code[i + 1] !== "*" &&
      (prevSignificant === "" || "=(,:!&|?{};[~^+-*%".includes(prevSignificant) || prevSignificant === "kw")
    ) {
      let j = i + 1;
      let inClass = false;
      let valid = false;
      while (j < len) {
        const rc = code[j];
        if (rc === "\n") break;
        if (rc === "\\") {
          j += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]" && inClass) inClass = false;
        else if (rc === "/" && !inClass) {
          valid = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (valid) {
        while (j < len && /[a-z]/i.test(code[j])) j += 1;
        out += span("sh-rx", code.slice(i, j));
        i = j;
        prevSignificant = "rx";
        continue;
      }
    }

    if ((ch >= "0" && ch <= "9") || (ch === "." && code[i + 1] >= "0" && code[i + 1] <= "9")) {
      const m = code
        .slice(i)
        .match(/^(?:0x[0-9a-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)(?:n|[iu](?:8|16|32|64|128|size)|f(?:32|64)|[uUlLfF]+)?/);
      if (m) {
        out += span("sh-num", m[0]);
        i += m[0].length;
        prevSignificant = "num";
        continue;
      }
    }

    if (/[a-zA-Z_$]/.test(ch)) {
      const m = code.slice(i).match(/^[a-zA-Z_$][a-zA-Z0-9_$]*/);
      if (m) {
        const word = m[0];
        let j = i + word.length;
        while (j < len && (code[j] === " " || code[j] === "\t")) j += 1;
        const nextCh = code[j] || "";
        const isMember = prevSignificant === ".";

        if (spec.keywords.has(word)) {
          out += span("sh-kw", word);
          prevSignificant = "kw";
        } else if (spec.bools.has(word)) {
          out += span("sh-bool", word);
          prevSignificant = "bool";
        } else if (nextCh === "(") {
          out += span("sh-fn", word);
          prevSignificant = "fn";
        } else if (isMember) {
          out += span("sh-prop", word);
          prevSignificant = "prop";
        } else if (spec.types.has(word) || (/^[A-Z][a-zA-Z0-9_]*$/.test(word) && /[a-z]/.test(word))) {
          out += span("sh-type", word);
          prevSignificant = "type";
        } else if (nextCh === ":" && code[j + 1] !== ":" && prevSignificant !== "?") {
          out += span("sh-prop", word);
          prevSignificant = "prop";
        } else {
          out += escHtml(word);
          prevSignificant = "id";
        }
        i += word.length;
        continue;
      }
    }

    if ("=+-*/%<>!&|^~?:".includes(ch)) {
      out += span("sh-op", ch);
      prevSignificant = ch;
      i += 1;
      continue;
    }

    if ("{}[]().,;".includes(ch)) {
      out += span("sh-punc", ch);
      prevSignificant = ch;
      i += 1;
      continue;
    }

    out += escHtml(ch);
    i += 1;
  }
  return out;
}

const PY_KEYWORDS = new Set([
  "and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def",
  "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import",
  "in", "is", "lambda", "match", "nonlocal", "not", "or", "pass", "raise", "return",
  "try", "while", "with", "yield",
]);
const PY_BOOLS = new Set(["True", "False", "None", "self", "cls"]);
const PY_TYPES = new Set([
  "int", "float", "str", "bool", "bytes", "list", "dict", "set", "tuple", "object",
  "Exception", "ValueError", "TypeError", "KeyError", "RuntimeError", "Any", "Optional",
  "Union", "Sequence", "Mapping", "Iterable", "Callable", "Path",
]);

function highlightPython(code) {
  let out = "";
  let i = 0;
  const len = code.length;
  let expectDef = false;

  while (i < len) {
    const ch = code[i];
    if (ch === "#") {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? len : nl;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "@") {
      const m = code.slice(i).match(/^@[a-zA-Z_][a-zA-Z0-9_.]*/);
      if (m) {
        out += span("sh-type", m[0]);
        i += m[0].length;
        continue;
      }
    }
    const strPrefix = code.slice(i).match(/^(?:[fFrRbBuU]{1,2})?(?="""|'''|"|')/);
    if (strPrefix) {
      const qStart = i + strPrefix[0].length;
      if (code.startsWith('"""', qStart) || code.startsWith("'''", qStart)) {
        const end = scanTripleQuoted(code, qStart, code.slice(qStart, qStart + 3));
        out += span("sh-str", code.slice(i, end));
        i = end;
        continue;
      }
      const end = scanQuoted(code, qStart, code[qStart], true);
      out += span("sh-str", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      const m = code.slice(i).match(/^(?:0x[0-9a-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?j?)/);
      if (m) {
        out += span("sh-num", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const m = code.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
      if (m) {
        const word = m[0];
        let j = i + word.length;
        while (j < len && (code[j] === " " || code[j] === "\t")) j += 1;
        if (PY_KEYWORDS.has(word)) {
          out += span("sh-kw", word);
          expectDef = word === "def" || word === "class";
        } else if (PY_BOOLS.has(word)) {
          out += span("sh-bool", word);
          expectDef = false;
        } else if (expectDef || code[j] === "(") {
          out += span(expectDef && /^[A-Z]/.test(word) ? "sh-type" : "sh-fn", word);
          expectDef = false;
        } else if (PY_TYPES.has(word) || (/^[A-Z][a-zA-Z0-9_]*$/.test(word) && /[a-z]/.test(word))) {
          out += span("sh-type", word);
        } else {
          out += escHtml(word);
        }
        i += word.length;
        continue;
      }
    }
    if ("=+-*/%<>!&|^~:".includes(ch)) {
      out += span("sh-op", ch);
      i += 1;
      continue;
    }
    if ("{}[]().,;".includes(ch)) {
      out += span("sh-punc", ch);
      i += 1;
      continue;
    }
    out += escHtml(ch);
    i += 1;
  }
  return out;
}

const SHELL_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "case", "esac",
  "while", "until", "function", "return", "local", "export", "readonly", "unset",
  "source", "select", "param", "begin", "process", "end", "try", "catch", "finally",
  "throw", "foreach", "switch", "break", "continue", "exit", "FROM", "RUN", "CMD",
  "COPY", "ADD", "ENV", "WORKDIR", "EXPOSE", "ENTRYPOINT", "ARG", "LABEL",
]);

function highlightShell(code, isPowerShell = false) {
  let out = "";
  let i = 0;
  const len = code.length;
  while (i < len) {
    const ch = code[i];
    if (isPowerShell && ch === "<" && code[i + 1] === "#") {
      const close = code.indexOf("#>", i + 2);
      const end = close === -1 ? len : close + 2;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(code[i - 1]))) {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? len : nl;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const allowEsc = isPowerShell ? false : ch === '"';
      const end = scanQuoted(code, i, ch, allowEsc);
      out += span("sh-str", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "$") {
      const m = code.slice(i).match(/^\$(?:\{[^}\n]+\}|[a-zA-Z_][a-zA-Z0-9_:]*|[?!@$#*_0-9])/);
      if (m) {
        const isBoolVar = isPowerShell && /^\$(?:true|false|null)$/i.test(m[0]);
        out += span(isBoolVar ? "sh-bool" : "sh-var", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (ch === "-" && (i === 0 || /\s/.test(code[i - 1]))) {
      const m = code.slice(i).match(/^--?[a-zA-Z0-9][a-zA-Z0-9_-]*/);
      if (m) {
        const isPsOp = isPowerShell && /^-(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|in|notin|and|or|not|replace|split|join)$/i.test(m[0]);
        out += span(isPsOp ? "sh-op" : "sh-prop", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (ch >= "0" && ch <= "9" && (i === 0 || /[\s=:,(\[]/.test(code[i - 1]))) {
      const m = code.slice(i).match(/^\d+(?:\.\d+)?(?=\b)/);
      if (m) {
        out += span("sh-num", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const m = code.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_-]*/);
      if (m) {
        const word = m[0];
        if (SHELL_KEYWORDS.has(word) || (isPowerShell && SHELL_KEYWORDS.has(word.toLowerCase()))) {
          out += span("sh-kw", word);
        } else if (word === "true" || word === "false") {
          out += span("sh-bool", word);
        } else {
          out += escHtml(word);
        }
        i += word.length;
        continue;
      }
    }
    if ("|&><;".includes(ch)) {
      out += span("sh-op", ch);
      i += 1;
      continue;
    }
    out += escHtml(ch);
    i += 1;
  }
  return out;
}

function highlightMarkup(code) {
  let out = "";
  let i = 0;
  const len = code.length;
  while (i < len) {
    if (code.startsWith("<!--", i)) {
      const close = code.indexOf("-->", i + 4);
      const end = close === -1 ? len : close + 3;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }
    if (code.startsWith("<!", i) || code.startsWith("<?", i)) {
      const close = code.indexOf(">", i + 2);
      const end = close === -1 ? len : close + 1;
      out += span("sh-kw", code.slice(i, end));
      i = end;
      continue;
    }
    if (code[i] === "<") {
      const tagStart = code.slice(i).match(/^<\/?([a-zA-Z_][a-zA-Z0-9_.:-]*)/);
      if (tagStart) {
        const bracket = code[i + 1] === "/" ? "</" : "<";
        out += span("sh-punc", bracket) + span("sh-type", tagStart[1]);
        i += tagStart[0].length;
        while (i < len) {
          if (code.startsWith("/>", i)) {
            out += span("sh-punc", "/>");
            i += 2;
            break;
          }
          if (code[i] === ">") {
            out += span("sh-punc", ">");
            i += 1;
            break;
          }
          if (code[i] === '"' || code[i] === "'") {
            const end = scanQuoted(code, i, code[i], true);
            out += span("sh-str", code.slice(i, end));
            i = end;
            continue;
          }
          if (code[i] === "=") {
            out += span("sh-op", "=");
            i += 1;
            continue;
          }
          const attr = code.slice(i).match(/^[a-zA-Z_:@.#][a-zA-Z0-9_.:-]*/);
          if (attr) {
            out += span("sh-prop", attr[0]);
            i += attr[0].length;
            continue;
          }
          out += escHtml(code[i]);
          i += 1;
        }
        continue;
      }
    }
    out += escHtml(code[i]);
    i += 1;
  }
  return out;
}

function highlightCss(code) {
  let out = "";
  let i = 0;
  const len = code.length;
  let inBlock = false;
  while (i < len) {
    const ch = code[i];
    if (ch === "/" && code[i + 1] === "*") {
      const close = code.indexOf("*/", i + 2);
      const end = close === -1 ? len : close + 2;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? len : nl;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuoted(code, i, ch, true);
      out += span("sh-str", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "@") {
      const m = code.slice(i).match(/^@[a-zA-Z-]+/);
      if (m) {
        out += span("sh-kw", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (ch === "{") {
      inBlock = true;
      out += span("sh-punc", "{");
      i += 1;
      continue;
    }
    if (ch === "}") {
      inBlock = false;
      out += span("sh-punc", "}");
      i += 1;
      continue;
    }
    if (inBlock && ch === "-" && code[i + 1] === "-") {
      const m = code.slice(i).match(/^--[a-zA-Z0-9_-]+/);
      if (m) {
        out += span("sh-var", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (inBlock && /[a-zA-Z-]/.test(ch)) {
      const propMatch = code.slice(i).match(/^([a-zA-Z-]+)(\s*:)/);
      if (propMatch) {
        out += span("sh-prop", propMatch[1]) + span("sh-punc", propMatch[2]);
        i += propMatch[0].length;
        continue;
      }
    }
    if (ch === "#" && /^#[0-9a-fA-F]{3,8}\b/.test(code.slice(i))) {
      const m = code.slice(i).match(/^#[0-9a-fA-F]{3,8}/);
      out += span("sh-num", m[0]);
      i += m[0].length;
      continue;
    }
    if (!inBlock && (ch === "." || ch === "#")) {
      const m = code.slice(i).match(/^[.#][a-zA-Z_-][a-zA-Z0-9_-]*/);
      if (m) {
        out += span("sh-type", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (inBlock && ((ch >= "0" && ch <= "9") || (ch === "." && code[i + 1] >= "0" && code[i + 1] <= "9"))) {
      const m = code.slice(i).match(/^\d*(?:\.\d+)?(?:px|rem|em|dvh|vh|vw|%|ms|s|deg|fr)?/);
      if (m && m[0]) {
        out += span("sh-num", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (ch === "!" && code.slice(i).startsWith("!important")) {
      out += span("sh-kw", "!important");
      i += 10;
      continue;
    }
    out += escHtml(ch);
    i += 1;
  }
  return out;
}

function highlightYaml(code) {
  return code
    .split("\n")
    .map((line) => {
      if (!line) return "";
      if (/^(?:---|\.\.\.)\s*$/.test(line)) return span("sh-head", line);
      const cmtOnly = line.match(/^(\s*)(#.*)$/);
      if (cmtOnly) return escHtml(cmtOnly[1]) + span("sh-cmt", cmtOnly[2]);
      const kv = line.match(/^(\s*(?:-\s+)?)([^:#\n]+?)(:\s*)(.*)$/);
      if (!kv) {
        const listOnly = line.match(/^(\s*-\s+)(.*)$/);
        if (listOnly) return span("sh-op", listOnly[1]) + highlightYamlVal(listOnly[2]);
        return escHtml(line);
      }
      const [, lead, key, colon, val] = kv;
      const dashMatch = lead.match(/^(\s*)(-\s+)$/);
      const leadHtml = dashMatch ? escHtml(dashMatch[1]) + span("sh-op", dashMatch[2]) : escHtml(lead);
      return `${leadHtml}${span("sh-prop", key)}${span("sh-punc", colon)}${highlightYamlVal(val)}`;
    })
    .join("\n");
}

function highlightYamlVal(val) {
  if (!val) return "";
  let out = "";
  let rest = val;
  const cmtIdx = rest.search(/\s+#/);
  let cmt = "";
  if (cmtIdx >= 0) {
    cmt = rest.slice(cmtIdx);
    rest = rest.slice(0, cmtIdx);
  }
  const trimmed = rest.trim();
  const lead = rest.slice(0, rest.length - rest.trimStart().length);
  const trail = rest.slice(rest.trimEnd().length);
  if (!trimmed) return escHtml(val);
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    out = span("sh-str", trimmed);
  } else if (/^(?:true|false|yes|no|on|off|null|~)$/i.test(trimmed)) {
    out = span("sh-bool", trimmed);
  } else if (/^[+-]?(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)$/.test(trimmed)) {
    out = span("sh-num", trimmed);
  } else if (trimmed.startsWith("&") || trimmed.startsWith("*") || trimmed.startsWith("!!")) {
    out = span("sh-type", trimmed);
  } else {
    out = span("sh-str", trimmed);
  }
  return escHtml(lead) + out + escHtml(trail) + (cmt ? span("sh-cmt", cmt) : "");
}

function highlightToml(code) {
  return code
    .split("\n")
    .map((line) => {
      if (!line) return "";
      const cmtOnly = line.match(/^(\s*)(#.*)$/);
      if (cmtOnly) return escHtml(cmtOnly[1]) + span("sh-cmt", cmtOnly[2]);
      const sec = line.match(/^(\s*)(\[\[?[^\]\n]+\]\]?)(.*)$/);
      if (sec) return escHtml(sec[1]) + span("sh-head", sec[2]) + (sec[3] ? escHtml(sec[3]) : "");
      const kv = line.match(/^(\s*)([^=#\n]+?)(\s*=\s*)(.*)$/);
      if (kv) {
        return escHtml(kv[1]) + span("sh-prop", kv[2]) + span("sh-op", kv[3]) + highlightYamlVal(kv[4]);
      }
      return escHtml(line);
    })
    .join("\n");
}

function highlightMarkdown(code) {
  let inFence = false;
  return code
    .split("\n")
    .map((line) => {
      if (/^\s*(?:```|~~~)/.test(line)) {
        inFence = !inFence;
        return span("sh-cmt", line);
      }
      if (inFence) return span("sh-str", line);
      if (/^\s*#{1,6}\s+/.test(line)) return span("sh-head", line);
      if (/^\s*>\s?/.test(line)) return span("sh-cmt", line);
      const listMatch = line.match(/^(\s*(?:[-*+]|\d+\.)\s+)([\s\S]*)$/);
      if (listMatch) {
        return span("sh-op", listMatch[1]) + highlightMdInline(listMatch[2]);
      }
      return highlightMdInline(line);
    })
    .join("\n");
}

function highlightMdInline(line) {
  let out = "";
  let i = 0;
  const len = line.length;
  while (i < len) {
    if (line[i] === "`") {
      const end = line.indexOf("`", i + 1);
      if (end !== -1) {
        out += span("sh-str", line.slice(i, end + 1));
        i = end + 1;
        continue;
      }
    }
    if (line.startsWith("**", i)) {
      const end = line.indexOf("**", i + 2);
      if (end !== -1) {
        out += span("sh-strong", line.slice(i, end + 2));
        i = end + 2;
        continue;
      }
    }
    if (line[i] === "[") {
      const m = line.slice(i).match(/^\[[^\]]+\]\([^)]+\)/);
      if (m) {
        out += span("sh-rx", m[0]);
        i += m[0].length;
        continue;
      }
    }
    out += escHtml(line[i]);
    i += 1;
  }
  return out;
}

const SQL_KEYWORDS = new Set([
  "SELECT", "DISTINCT", "FROM", "WHERE", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER",
  "ON", "GROUP", "BY", "HAVING", "ORDER", "ASC", "DESC", "LIMIT", "OFFSET", "INSERT",
  "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "ALTER", "DROP", "TABLE",
  "INDEX", "VIEW", "IF", "EXISTS", "NOT", "AND", "OR", "IN", "IS", "AS", "PRIMARY",
  "KEY", "FOREIGN", "REFERENCES", "UNIQUE", "DEFAULT", "BEGIN", "COMMIT", "ROLLBACK",
  "PRAGMA", "UNION", "ALL", "CASE", "WHEN", "THEN", "ELSE", "END", "LIKE", "BETWEEN",
]);

function highlightSql(code) {
  let out = "";
  let i = 0;
  const len = code.length;
  while (i < len) {
    const ch = code[i];
    if (ch === "-" && code[i + 1] === "-") {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? len : nl;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const close = code.indexOf("*/", i + 2);
      const end = close === -1 ? len : close + 2;
      out += span("sh-cmt", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "'") {
      const end = scanQuoted(code, i, "'", false);
      out += span("sh-str", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "`") {
      const end = scanQuoted(code, i, ch, false);
      out += span("sh-prop", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      const m = code.slice(i).match(/^\d+(?:\.\d+)?/);
      if (m) {
        out += span("sh-num", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const m = code.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
      if (m) {
        const up = m[0].toUpperCase();
        if (up === "NULL" || up === "TRUE" || up === "FALSE") out += span("sh-bool", m[0]);
        else if (SQL_KEYWORDS.has(up)) out += span("sh-kw", m[0]);
        else out += escHtml(m[0]);
        i += m[0].length;
        continue;
      }
    }
    if ("=<>!+-*/%".includes(ch)) {
      out += span("sh-op", ch);
      i += 1;
      continue;
    }
    out += escHtml(ch);
    i += 1;
  }
  return out;
}

function highlightDiffText(code) {
  return code
    .split("\n")
    .map((line) => {
      const safe = escHtml(line);
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) {
        return `<span class="diff-ln diff-meta">${safe}</span>`;
      }
      if (line.startsWith("@@")) return `<span class="diff-ln diff-hunk">${safe}</span>`;
      if (line.startsWith("+")) return `<span class="diff-ln diff-add">${safe}</span>`;
      if (line.startsWith("-")) return `<span class="diff-ln diff-del">${safe}</span>`;
      return `<span class="diff-ln">${safe}</span>`;
    })
    .join("\n");
}

export function highlightCode(code, { lang = "", filePath = "" } = {}) {
  const raw = String(code ?? "").replace(/\r\n?/g, "\n");
  if (!raw) return "";

  if (raw.length > MAX_HIGHLIGHT_BYTES) {
    return escHtml(raw);
  }
  let lineCount = 1;
  for (let idx = 0; idx < raw.length; idx++) {
    if (raw.charCodeAt(idx) === 10) {
      lineCount += 1;
      if (lineCount > MAX_HIGHLIGHT_LINES) {
        return escHtml(raw);
      }
    }
  }

  const resolved = normalizeLanguage(lang) || resolveLanguageFromPath(filePath, raw);
  if (!resolved) return escHtml(raw);

  switch (resolved) {
    case "dotenv":
      return highlightDotenvIni(raw);
    case "json":
      return highlightJson(raw);
    case "javascript":
    case "typescript":
    case "go":
    case "rust":
    case "c":
    case "cpp":
    case "java":
      return highlightCLike(raw, resolved);
    case "python":
      return highlightPython(raw);
    case "shell":
      return highlightShell(raw, false);
    case "powershell":
      return highlightShell(raw, true);
    case "html":
    case "xml":
      return highlightMarkup(raw);
    case "css":
      return highlightCss(raw);
    case "yaml":
      return highlightYaml(raw);
    case "toml":
      return highlightToml(raw);
    case "markdown":
      return highlightMarkdown(raw);
    case "sql":
      return highlightSql(raw);
    case "diff":
      return highlightDiffText(raw);
    default:
      return escHtml(raw);
  }
}
