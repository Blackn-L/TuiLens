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

/**
 * 分层规则。`core` 是最底层，改为白名单而不是黑名单：新增的 src 根目录文件
 * （doctor.ts、index.ts 等）默认也不允许被 core 依赖。
 */
const CORE_ALLOWED = new Set(["core", "version.js"]);
const LAYER_FORBIDDEN = {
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
 * 直接按语法上下文捕获模块 specifier，而不是对源码文本跑正则：
 * - 只有 `from "..."`、`import "..."`、`import("...")`、`require("...")`、静态模板形式
 *   才会被记录，普通字符串、注释、模板文本中的 import 示例不会误报。
 * - 注释不重置前一 token，因此 `foo(/* c *\/ /[`"']/)` 这类正则仍能被识别并跳过；
 *   正则/注释未闭合也不会吞掉后续真实 import。
 * - 模板字面量的 `${...}` 表达式会回到代码模式继续扫描，内部的动态 import 不会漏检。
 */
function collectModuleSpecs(source) {
  const specs = new Set();
  /** 模板字面量 / `${...}` 表达式栈；栈空表示顶层代码。 */
  const stack = [];
  let lastSignificant = "";
  let word = "";
  let lastWord = "";
  let wordIsMember = false;
  let lastWordIsMember = false;
  let callName = "";
  let callIsMember = false;

  const finalizeWord = () => {
    if (!word) return;
    lastWord = word;
    lastWordIsMember = wordIsMember;
    word = "";
  };
  const resetWords = () => {
    word = "";
    lastWord = "";
    wordIsMember = false;
    lastWordIsMember = false;
  };
  const resetCall = () => {
    callName = "";
    callIsMember = false;
  };

  for (let i = 0; i < source.length; i += 1) {
    const top = stack[stack.length - 1];
    const ch = source[i];
    const next = source[i + 1];

    if (top?.kind === "template") {
      if (ch === "\\") {
        top.invalid = true;
        i += 1;
        continue;
      }
      if (ch === "`") {
        stack.pop();
        if (top.capture && !top.invalid) specs.add(top.buffer);
        lastSignificant = "`";
        resetWords();
        resetCall();
        continue;
      }
      if (ch === "$" && next === "{") {
        top.invalid = true;
        stack.push({ kind: "expr", depth: 0 });
        lastSignificant = "{";
        resetWords();
        resetCall();
        i += 1;
        continue;
      }
      if (top.capture) top.buffer += ch;
      continue;
    }

    // 顶层代码与 `${...}` 表达式共享词法上下文。
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      i -= 1; // 让循环继续处理换行（用于结束前一个标识符）
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 1; // 停在结尾 '/', 循环再前进一位
      continue;
    }

    if (top?.kind === "expr") {
      if (ch === "{") {
        top.depth += 1;
        resetWords();
        resetCall();
        lastSignificant = "{";
        continue;
      }
      if (ch === "}") {
        if (top.depth === 0) stack.pop();
        else top.depth -= 1;
        resetWords();
        resetCall();
        lastSignificant = "}";
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      const start = i + 1;
      i += 1;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === "\\") i += 1;
        i += 1;
      }
      const value = source.slice(start, i);
      const name = word || lastWord;
      const member = word ? wordIsMember : lastWordIsMember;
      if (lastSignificant === "(") {
        if ((callName === "import" || callName === "require") && !callIsMember) specs.add(value);
      } else if (!member && name === "from") {
        specs.add(value);
      } else if (!member && name === "import") {
        specs.add(value);
      }
      lastSignificant = ch;
      resetWords();
      resetCall();
      continue;
    }

    if (ch === "`") {
      const capture = lastSignificant === "(" && (callName === "import" || callName === "require") && !callIsMember;
      stack.push({ kind: "template", capture, buffer: "", invalid: false });
      lastSignificant = "`";
      resetWords();
      resetCall();
      continue;
    }

    if (ch === "/" && (REGEX_PRECEDING_PUNCT.has(lastSignificant) || REGEX_PRECEDING_WORDS.has(word || lastWord))) {
      i += 1;
      let inClass = false;
      let closed = false;
      while (i < source.length) {
        const current = source[i];
        if (current === "\\") {
          i += 2;
          continue;
        }
        if (current === "\n") break;
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) {
          closed = true;
          break;
        }
        i += 1;
      }
      if (closed) {
        i += 1;
        while (i < source.length && /[A-Za-z]/u.test(source[i])) i += 1;
        i -= 1;
      }
      lastSignificant = "r";
      resetWords();
      resetCall();
      continue;
    }

    if (/[A-Za-z0-9_$]/u.test(ch)) {
      if (!word) wordIsMember = lastSignificant === ".";
      word += ch;
      lastSignificant = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      finalizeWord();
      continue;
    }
    if (ch === "(") {
      callName = word || lastWord;
      callIsMember = word ? wordIsMember : lastWordIsMember;
      resetWords();
      lastSignificant = ch;
      continue;
    }
    if (ch === ")") {
      resetCall();
      resetWords();
      lastSignificant = ch;
      continue;
    }
    if (ch === ".") {
      resetWords();
      lastSignificant = ch;
      continue;
    }
    resetWords();
    resetCall();
    lastSignificant = ch;
  }

  return specs;
}

for (const file of await walk(srcRoot, ".ts")) {
  const rel = relative(srcRoot, file).replace(/\\/gu, "/");
  const layer = rel.includes("/") ? rel.split("/")[0] : rel;
  for (const spec of collectModuleSpecs(await readFile(file, "utf8"))) {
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
    if (layer === "core") {
      if (!CORE_ALLOWED.has(targetLayer)) {
        failures.push(`Layer violation: src/${rel} (core) must not import src/${resolved} (${targetLayer})`);
      }
      continue;
    }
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
