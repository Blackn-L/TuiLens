import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = resolve(root, "src");
const docsRoot = resolve(root, "docs");
const failures = [];

async function walk(dir, ext) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".vitepress") continue;
      out.push(...(await walk(full, ext)));
    } else if (entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

const LAYER_FORBIDDEN = {
  core: new Set([
    "engine",
    "session",
    "transport",
    "interfaces",
    "scenario",
    "perf",
    "reporting",
    "recording",
    "testing",
    "visual",
    "profiles",
  ]),
  visual: new Set(["engine", "session", "interfaces", "transport", "scenario", "perf"]),
  scenario: new Set(["interfaces", "transport"]),
  recording: new Set(["interfaces", "transport", "scenario", "perf"]),
  reporting: new Set(["interfaces", "transport"]),
};

const PLAYWRIGHT_ALLOWED = new Set(["engine", "doctor.ts", "probe.ts"]);

const REGEX_PRECEDING_PUNCT = new Set([
  "(",
  ",",
  "=",
  ":",
  "[",
  "!",
  "&",
  "|",
  "?",
  "{",
  "}",
  ";",
  "+",
  "-",
  "*",
  "%",
  "~",
  "^",
  "<",
  ">",
  "/",
]);
const REGEX_PRECEDING_WORDS = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "of",
  "delete",
  "void",
  "new",
  "instanceof",
  "yield",
  "await",
  "throw",
]);

/**
 * 去掉注释，清空模板/正则字面量内容，避免把示例文本当成真实依赖；普通字符串保留内容，
 * 因为模块路径就在其中。同时单独捕获 `import(` 后紧跟的静态模板字面量（内容会被清空）。
 * 正则字面量按“前一 token 是否允许表达式”判定，避免 /[`"']/ 之类的字符吞掉后续代码。
 */
function stripCommentsAndLiterals(source) {
  const templateSpecs = [];
  let out = "";
  let state = "code";
  let lastSignificant = "";
  let word = "";
  let lastWord = "";
  let inClass = false;
  let parenAfterImport = false;
  let captureTemplate = false;
  let templateBuffer = "";
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out += "  ";
        i += 1;
        lastSignificant = "";
        word = "";
        lastWord = "";
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block";
        out += "  ";
        i += 1;
        lastSignificant = "";
        word = "";
        lastWord = "";
        continue;
      }
      if (ch === "'" || ch === '"') {
        state = ch === "'" ? "single" : "double";
        out += ch;
        lastSignificant = ch;
        word = "";
        lastWord = "";
        parenAfterImport = false;
        continue;
      }
      if (ch === "`") {
        state = "template";
        captureTemplate = parenAfterImport;
        templateBuffer = "";
        parenAfterImport = false;
        out += " ";
        lastSignificant = "`";
        word = "";
        lastWord = "";
        continue;
      }
      if (ch === "(") {
        out += ch;
        parenAfterImport = (word || lastWord) === "import";
        lastSignificant = ch;
        word = "";
        lastWord = "";
        continue;
      }
      if (ch === "/" && (REGEX_PRECEDING_PUNCT.has(lastSignificant) || REGEX_PRECEDING_WORDS.has(word || lastWord))) {
        state = "regex";
        inClass = false;
        out += " ";
        lastSignificant = "r";
        word = "";
        lastWord = "";
        parenAfterImport = false;
        continue;
      }
      out += ch;
      if (/[A-Za-z0-9_$]/u.test(ch)) {
        word += ch;
      } else if (/\s/u.test(ch)) {
        if (word) {
          lastWord = word;
          word = "";
        }
      } else {
        word = "";
        lastWord = "";
        lastSignificant = ch;
      }
      if (!/\s/u.test(ch)) parenAfterImport = false;
      continue;
    }
    if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out += ch;
      } else {
        out += " ";
      }
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        out += "  ";
        i += 1;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      continue;
    }
    if (state === "template") {
      if (ch === "\\") {
        if (captureTemplate) captureTemplate = false;
        out += "  ";
        i += 1;
        continue;
      }
      if (ch === "$" && next === "{") {
        captureTemplate = false;
      }
      if (ch === "`") {
        if (captureTemplate && /^[^`$\\]+$/u.test(templateBuffer)) templateSpecs.push(templateBuffer);
        captureTemplate = false;
        state = "code";
        out += " ";
        lastSignificant = "`";
        continue;
      }
      if (captureTemplate) templateBuffer += ch;
      out += ch === "\n" ? "\n" : " ";
      continue;
    }
    if (state === "regex") {
      if (ch === "\\") {
        out += "  ";
        i += 1;
        continue;
      }
      if (ch === "\n") {
        // 未闭合的正则不应吞掉后续文件；退回代码状态继续扫描。
        state = "code";
        out += "\n";
        continue;
      }
      if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) {
        let end = i + 1;
        while (end < source.length && /[a-z]/iu.test(source[end])) end += 1;
        out += " ".repeat(end - i);
        i = end - 1;
        state = "code";
        lastSignificant = "r";
        word = "";
        continue;
      }
      out += " ";
      continue;
    }
    // single / double quoted string: keep the contents (module specifiers live here).
    out += ch;
    if (ch === "\\") {
      out += next ?? "";
      i += 1;
      continue;
    }
    if ((state === "single" && ch === "'") || (state === "double" && ch === '"')) {
      state = "code";
      lastSignificant = ch;
    }
  }
  return { code: out, templateSpecs };
}

// side-effect import 与 from 子句分开匹配：前者不会被后者的 from 吞掉，
// 后者允许 `export { "a-b" as c } from "..."` 这类带字符串的名字，但不跨分号。
const SIDE_EFFECT_IMPORT_RE = /\bimport\s+["']([^"']+)["']/gu;
const FROM_IMPORT_RE = /\b(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gu;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']/gu;
const REQUIRE_RE = /\brequire\s*\(\s*["']([^"']+)["']/gu;

function moduleSpecs(code, templateSpecs) {
  const specs = new Set(templateSpecs);
  for (const re of [SIDE_EFFECT_IMPORT_RE, FROM_IMPORT_RE, DYNAMIC_IMPORT_RE, REQUIRE_RE]) {
    for (const match of code.matchAll(re)) {
      if (match[1]) specs.add(match[1]);
    }
  }
  return specs;
}

for (const file of await walk(srcRoot, ".ts")) {
  const rel = relative(srcRoot, file).replace(/\\/gu, "/");
  const layer = rel.includes("/") ? rel.split("/")[0] : rel;
  const { code, templateSpecs } = stripCommentsAndLiterals(await readFile(file, "utf8"));
  for (const spec of moduleSpecs(code, templateSpecs)) {
    if (spec === "playwright-core" || spec.startsWith("playwright-core/")) {
      if (!PLAYWRIGHT_ALLOWED.has(layer)) {
        failures.push(`Playwright boundary violation: src/${rel} imports "${spec}"`);
      }
      continue;
    }
    if (!spec.startsWith(".")) continue;
    const resolved = posix.normalize(posix.join(posix.dirname(rel), spec));
    if (resolved === ".." || resolved.startsWith("../")) {
      failures.push(`Import escapes src/: src/${rel} imports "${spec}"`);
      continue;
    }
    const targetLayer = resolved.includes("/") ? resolved.split("/")[0] : resolved;
    const forbidden = LAYER_FORBIDDEN[layer];
    if (forbidden?.has(targetLayer)) {
      failures.push(`Layer violation: src/${rel} (${layer}) must not import src/${resolved} (${targetLayer})`);
    }
  }
}

// 2. Bilingual docs parity: every docs/*.md must have a docs/zh-CN/*.md counterpart.
const enDocs = existsSync(docsRoot) ? (await readdir(docsRoot)).filter((f) => f.endsWith(".md")).sort() : [];
const zhDocs = existsSync(resolve(docsRoot, "zh-CN"))
  ? new Set((await readdir(resolve(docsRoot, "zh-CN"))).filter((f) => f.endsWith(".md")))
  : new Set();
for (const doc of enDocs) {
  if (!zhDocs.has(doc)) {
    failures.push(`Bilingual doc parity violation: docs/${doc} is missing docs/zh-CN/${doc}`);
  }
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  console.log("Architecture layer boundaries and bilingual doc parity verified.");
}
