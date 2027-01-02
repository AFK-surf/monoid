// Tests wait on nothing real (the root AGENTS.md, Checks and compatibility: "Never add sleeps, retries, or longer
// deadlines"): they run on test clocks and simulated networks. What waits on the wall's time in the tests now is
// counted file by file and held in scripts/test-sleeps.allow.json, whose counts only fall: a file waiting more, or a
// file not in the list waiting at all, fails; one waiting less fails too until the list says so (`--write`, which only
// lowers and drops). Given the commit the change starts from (`--base <ref>`: the commit before for a commit, the
// range's start for a push or a full check), each file the change touched is counted as the base had it, by this very
// counter, and may not wait more now: raising a file's waits and its allowance together fails, and so does a change to
// the counter (or scripts/lex.ts) beside a wait it adds. With no base (`check.sh all`) the counts are held to the list.
// A call counted: setTimeout, setInterval, usleep, nanosleep, waitFor, until (a method of those names too), aliases
// imported or required from node:timers/promises, timers/promises, node:timers or timers for setTimeout/setInterval
// (including default/namespace bindings and dynamic import()), and a
// sleep, sleep_ms, sleep_us, Sleep or SleepEx that is not a method (Rust's thread::sleep, tokio's time::sleep and
// Win32's Sleep/SleepEx among them; Effect's sleep is its clock's). The code is read as code: TypeScript and JavaScript
// by TypeScript's parser, Rust, Pion and C by their tokens (scripts/lex.ts), so a call in a string or a comment is none
// and `f (x)` is a call (a C function definition whose `)` is followed by `{` is none). A line that only
// advances a test clock (a sleep on a paused tokio runtime) says so with `test-clock:`. Only pure `scripts/side.sh`
// tests (not the same every run, by design, and not in formal blocking CI manifests) are not counted.
//   node scripts/test-sleeps.ts [--base <ref>]   (prints each file off its count, and fails then)
//   node scripts/test-sleeps.ts --write          (lowers the list to what the files hold; never raises or adds)
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix } from "node:path";
import type { Node } from "typescript";
import { type Lang, lex } from "./lex.ts";
import { LISTS, PICKS, collectReachableTests, extractSuiteArrayFiles, stripJsComments } from "./orphan-tests.ts";

export const MAIN_SCOPE_SOURCE =
  "^(station/test|cloud/test|test|e2e)/|^pion/(.+/)?tests?/|^pion/station-host/host_mesh/integration/.+\\.pion$|^pion/app/scripts/(test-stillfail-web|cold-start-web|test-pdf-web|trace_test)\\.mjs$|^client/(shell|iroh-wasm)/src/.+\\.rs$|^client/shell/tests/.+\\.rs$|^libs/mesh-transport/(src|tests)/.+\\.rs$|^station/native/(mesh|rescue|screen|screen-linux)/src/.+\\.rs$|^station/native/rescue/tests/.+\\.rs$|^station/side/(claude-token-e2e\\.ts|login-peer-e2e\\.ts|pion-station-sessions-host-e2e\\.test\\.ts)$|^pion/station-main/scripts/verify-native-diff\\.test\\.ts$|^scripts/native-download-test\\.mjs$|^scripts/[^/]+\\.test\\.[cm]?[jt]s$|^web/test/prefs\\.test\\.mjs$";
export const PION_UNIT_SOURCE = "^pion/.+_test\\.(pion|c)$";
export const META_TRIGGER_SOURCE =
  "^scripts/(test-sleeps\\.(ts|allow\\.json)|side\\.sh|lex\\.ts|orphan-tests\\.ts|pion-station-e2e-gate\\.mjs|check\\.sh)$|^pion/station-host/tests/ci-tap-suites\\.json$";
export const SCOPE = new RegExp(`(?:${MAIN_SCOPE_SOURCE})|(?:${PION_UNIT_SOURCE})`);
export const PION_UNIT = new RegExp(PION_UNIT_SOURCE);
const RUST_EMBEDDED_SRC =
  /^(?:client\/(?:shell|iroh-wasm)|libs\/mesh-transport|station\/native\/(?:mesh|rescue|screen|screen-linux))\/src\/(?!tests(?:\.rs$|\/)).+\.rs$/;
const SOURCE = /\.(ts|mts|cts|js|mjs|cjs|rs|pion|c)$/;
const WAITS = new Set(["setTimeout", "setInterval", "usleep", "nanosleep", "waitFor", "until"]);
const SLEEPS = new Set(["sleep", "sleep_ms", "sleep_us", "Sleep", "SleepEx"]);
const TIMER_MODULES = new Set(["node:timers/promises", "timers/promises", "node:timers", "timers"]);
const TIMER_FNS = new Set(["setTimeout", "setInterval"]);

// An identifier can precede the arguments, type arguments, an optional chain or a comment.
// Let the parser handle Unicode escapes, non-ASCII trivia and merge conflict markers.
const callStart = new RegExp(String.raw`(?:${[...WAITS, ...SLEEPS].join("|")})\s*[(<?/\u0085\u200b]|\\u|=======|>>>>>>>|\|{7}`);
// Non-TS files (Pion, C, Rust) have no JS Unicode escapes or JSX/TS generic call syntax. A call token `word (`
// must be separated from `(` only by whitespace, comments (`//`, `/*`), or C line splices (`\`).
const nonTsCallStart = new RegExp(String.raw`\b(?:${[...WAITS, ...SLEEPS].join("|")})\b[\s\\]*(?:\(|\/\/|\/\*)`);
// Importing or requiring a timer module can alias setTimeout/setInterval to any local name.
const timerModuleStart = /["'`](?:node:)?timers(?:\/promises)?["'`]/;

type Ts = typeof import("typescript");
let tsLoaded: Ts | undefined;
const typescript = (): Ts => (tsLoaded ??= createRequire(import.meta.url)("typescript") as Ts);

const langOf = (file: string): Lang | "ts" => (file.endsWith(".rs") ? "rust" : file.endsWith(".pion") ? "pion" : file.endsWith(".c") ? "c" : "ts");

/// How many real waits a source holds (`file` says its language), a line saying `test-clock:` aside.
export function waits(text: string, file = "x.ts"): number {
  const lang = langOf(file);
  const maybeTimerModule = lang === "ts" && timerModuleStart.test(text);
  if (!/setTimeout|setInterval|usleep|nanosleep|waitFor|until|sleep|Sleep/.test(text) && !maybeTimerModule) return 0;
  if (lang === "ts" && !callStart.test(text) && !maybeTimerModule) return 0;
  if (lang !== "ts" && !nonTsCallStart.test(text)) return 0;
  const lines = text.split("\n");
  const clocked = (line: number) => (lines[line - 1] ?? "").includes("test-clock:");
  let n = 0;
  if (lang === "ts") {
    const ts = typescript();
    const kind = /\.(js|mjs|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
    type TimerBinding = "alias" | "namespace" | "shadow";
    type ScopeFrame = { map: Map<string, TimerBinding>; isFunction: boolean };
    const scopes: ScopeFrame[] = [{ map: new Map(), isFunction: true }];
    const lookup = (name: string): TimerBinding | undefined => {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const v = scopes[i]!.map.get(name);
        if (v !== undefined) return v;
      }
      return undefined;
    };
    const varTarget = (): Map<string, TimerBinding> => {
      for (let i = scopes.length - 1; i >= 0; i--) {
        if (scopes[i]!.isFunction) return scopes[i]!.map;
      }
      return scopes[0]!.map;
    };
    const isTimerModuleExpr = (expr: Node | undefined): boolean => {
      if (!expr) return false;
      if (
        ts.isParenthesizedExpression(expr) ||
        ts.isAsExpression(expr) ||
        ts.isTypeAssertionExpression(expr) ||
        ts.isNonNullExpression(expr) ||
        ts.isSatisfiesExpression(expr) ||
        ts.isAwaitExpression(expr)
      ) {
        return isTimerModuleExpr(expr.expression);
      }
      if (ts.isCallExpression(expr)) {
        const callee = expr.expression;
        const isRequire = ts.isIdentifier(callee) && callee.text === "require";
        const isDynImport = callee.kind === ts.SyntaxKind.ImportKeyword;
        if ((isRequire || isDynImport) && expr.arguments.length >= 1) {
          const arg = expr.arguments[0]!;
          return ts.isStringLiteralLike(arg) && TIMER_MODULES.has(arg.text);
        }
      }
      if (ts.isIdentifier(expr)) return lookup(expr.text) === "namespace";
      if (ts.isPropertyAccessExpression(expr) && expr.name.text === "promises") {
        return isTimerModuleExpr(expr.expression);
      }
      return false;
    };
    const isTimerFnExpr = (expr: Node | undefined): boolean => {
      if (!expr) return false;
      if (
        ts.isParenthesizedExpression(expr) ||
        ts.isAsExpression(expr) ||
        ts.isTypeAssertionExpression(expr) ||
        ts.isNonNullExpression(expr) ||
        ts.isSatisfiesExpression(expr)
      ) {
        return isTimerFnExpr(expr.expression);
      }
      if (ts.isIdentifier(expr)) return lookup(expr.text) === "alias";
      if (ts.isPropertyAccessExpression(expr)) {
        return TIMER_FNS.has(expr.name.text) && isTimerModuleExpr(expr.expression);
      }
      if (ts.isElementAccessExpression(expr) && expr.argumentExpression && ts.isStringLiteralLike(expr.argumentExpression)) {
        return TIMER_FNS.has(expr.argumentExpression.text) && isTimerModuleExpr(expr.expression);
      }
      return false;
    };
    const shadowBindingName = (name: Node, target: Map<string, TimerBinding>): void => {
      if (ts.isIdentifier(name)) {
        target.set(name.text, "shadow");
      } else if (ts.isObjectBindingPattern(name)) {
        for (const el of name.elements) shadowBindingName(el.name, target);
      } else if (ts.isArrayBindingPattern(name)) {
        for (const el of name.elements) {
          if (ts.isBindingElement(el)) shadowBindingName(el.name, target);
        }
      }
    };
    const bindTimerPattern = (name: Node, target: Map<string, TimerBinding>): void => {
      if (ts.isIdentifier(name)) {
        target.set(name.text, "namespace");
      } else if (ts.isObjectBindingPattern(name)) {
        for (const el of name.elements) {
          if (el.dotDotDotToken) {
            shadowBindingName(el.name, target);
            continue;
          }
          const propNode = el.propertyName ?? el.name;
          const exported = ts.isIdentifier(propNode) || ts.isStringLiteralLike(propNode) ? propNode.text : undefined;
          if (exported !== undefined && TIMER_FNS.has(exported) && ts.isIdentifier(el.name)) {
            target.set(el.name.text, "alias");
          } else if (exported === "promises" && ts.isObjectBindingPattern(el.name)) {
            bindTimerPattern(el.name, target);
          } else if (exported === "promises" && ts.isIdentifier(el.name)) {
            target.set(el.name.text, "namespace");
          } else {
            shadowBindingName(el.name, target);
          }
        }
      } else if (ts.isArrayBindingPattern(name)) {
        shadowBindingName(name, target);
      }
    };
    // Collect top-level module imports before walking calls so aliases used above their import line still count.
    const rootScope = scopes[0]!.map;
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
        if (!ts.isStringLiteralLike(stmt.moduleSpecifier) || !TIMER_MODULES.has(stmt.moduleSpecifier.text)) continue;
        const clause = stmt.importClause;
        if (clause.name) rootScope.set(clause.name.text, "namespace");
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) {
          rootScope.set(nb.name.text, "namespace");
        } else if (nb && ts.isNamedImports(nb)) {
          for (const spec of nb.elements) {
            if (spec.isTypeOnly) continue;
            const prop = spec.propertyName ?? spec.name;
            const exported = ts.isIdentifier(prop) || ts.isStringLiteralLike(prop) ? prop.text : undefined;
            if (exported !== undefined && TIMER_FNS.has(exported)) rootScope.set(spec.name.text, "alias");
            else if (exported === "promises" || exported === "default") rootScope.set(spec.name.text, "namespace");
          }
        }
      } else if (ts.isImportEqualsDeclaration(stmt) && !stmt.isTypeOnly && ts.isExternalModuleReference(stmt.moduleReference)) {
        const expr = stmt.moduleReference.expression;
        if (ts.isStringLiteralLike(expr) && TIMER_MODULES.has(expr.text)) {
          rootScope.set(stmt.name.text, "namespace");
        }
      }
    }
    const visit = (node: Node): void => {
      if (ts.isCallExpression(node)) {
        const e = node.expression;
        const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : undefined;
        const counted =
          (name !== undefined && (WAITS.has(name) || (ts.isIdentifier(e) && SLEEPS.has(name)))) ||
          (ts.isIdentifier(e) && lookup(e.text) === "alias") ||
          (ts.isElementAccessExpression(e) &&
            e.argumentExpression !== undefined &&
            ts.isStringLiteralLike(e.argumentExpression) &&
            TIMER_FNS.has(e.argumentExpression.text) &&
            isTimerModuleExpr(e.expression));
        if (counted && !clocked(sf.getLineAndCharacterOfPosition(e.getEnd()).line + 1)) n++;
      }
      if (ts.isVariableDeclarationList(node)) {
        const isVar = (node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0;
        for (const decl of node.declarations) {
          if (decl.initializer) visit(decl.initializer);
          visit(decl.name);
          const target = isVar ? varTarget() : scopes[scopes.length - 1]!.map;
          if (isTimerModuleExpr(decl.initializer)) {
            bindTimerPattern(decl.name, target);
          } else if (isTimerFnExpr(decl.initializer) && ts.isIdentifier(decl.name)) {
            target.set(decl.name.text, "alias");
          } else {
            shadowBindingName(decl.name, target);
          }
        }
        return;
      }
      if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) {
        scopes[scopes.length - 1]!.map.set(node.name.text, "shadow");
      }
      const isFn = ts.isFunctionLike(node);
      const isNewScope =
        isFn ||
        ts.isBlock(node) ||
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isCatchClause(node) ||
        ts.isCaseBlock(node) ||
        ts.isModuleBlock(node);
      if (isNewScope) {
        const map = new Map<string, TimerBinding>();
        scopes.push({ map, isFunction: isFn });
        if (isFn) {
          if (ts.isFunctionExpression(node) && node.name) {
            map.set(node.name.text, "shadow");
          }
          for (const param of node.parameters) shadowBindingName(param.name, map);
        } else if (ts.isCatchClause(node) && node.variableDeclaration) {
          shadowBindingName(node.variableDeclaration.name, map);
        }
        ts.forEachChild(node, visit);
        scopes.pop();
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return n;
  }
  const toks = lex(text, lang);
  const scanRanges = lang === "rust" && RUST_EMBEDDED_SRC.test(file) ? rustCfgTestRanges(toks) : [[0, toks.length - 1] as const];
  if (scanRanges.length === 0) return 0;
  const isCFnDef = (k: number): boolean => {
    if (lang !== "c") return false;
    let depth = 0;
    for (let j = k + 1; j < toks.length; j++) {
      const tok = toks[j]!.text;
      if (tok === "(") depth++;
      else if (tok === ")" && --depth === 0) return toks[j + 1]?.text === "{";
    }
    return false;
  };
  for (const [start, end] of scanRanges) {
    for (let k = start; k <= end; k++) {
      const t = toks[k]!;
      if (t.kind !== "word" || toks[k + 1]?.text !== "(" || clocked(t.line)) continue;
      const prev = toks[k - 1]?.text;
      const isFnDecl = prev === "fn" || (prev === ":" && toks[k - 2]?.text === ":" && toks[k - 4]?.text === "fn") || isCFnDef(k);
      if (isFnDecl) continue;
      if (WAITS.has(t.text) || (SLEEPS.has(t.text) && prev !== ".")) n++;
    }
  }
  return n;
}

type Token = ReturnType<typeof lex>[number];

function findMatching(toks: readonly Token[], openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let j = openIdx; j < toks.length; j++) {
    const t = toks[j]!;
    if (t.kind !== "punct") continue;
    if (t.text === open) depth++;
    else if (t.text === close && --depth === 0) return j;
  }
  return -1;
}

function isCfgTestPredicate(pred: readonly Token[]): boolean {
  if (pred.length === 0) return false;
  if (pred.length === 1) return pred[0]!.kind === "word" && pred[0]!.text === "test";
  if (
    pred[0]!.kind === "word" &&
    pred[0]!.text === "all" &&
    pred[1]?.kind === "punct" &&
    pred[1]!.text === "(" &&
    findMatching(pred, 1, "(", ")") === pred.length - 1
  ) {
    let depth = 0;
    let argStart = 2;
    for (let i = 2; i < pred.length - 1; i++) {
      const t = pred[i]!;
      if (t.kind === "punct") {
        if (t.text === "(" || t.text === "[" || t.text === "{") depth++;
        else if (t.text === ")" || t.text === "]" || t.text === "}") depth--;
        else if (t.text === "," && depth === 0) {
          if (isCfgTestPredicate(pred.slice(argStart, i))) return true;
          argStart = i + 1;
        }
      }
    }
    return isCfgTestPredicate(pred.slice(argStart, pred.length - 1));
  }
  return false;
}

function isCfgTestAttr(toks: readonly Token[], hashIdx: number): number {
  if (toks[hashIdx]?.kind !== "punct" || toks[hashIdx]?.text !== "#") return -1;
  if (toks[hashIdx + 1]?.kind !== "punct" || toks[hashIdx + 1]?.text !== "[") return -1;
  const closeIdx = findMatching(toks, hashIdx + 1, "[", "]");
  if (closeIdx < 0) return -1;
  const inner = toks.slice(hashIdx + 2, closeIdx);
  if (
    inner.length < 3 ||
    inner[0]!.kind !== "word" ||
    inner[0]!.text !== "cfg" ||
    inner[1]!.kind !== "punct" ||
    inner[1]!.text !== "(" ||
    findMatching(inner, 1, "(", ")") !== inner.length - 1
  ) {
    return -1;
  }
  return isCfgTestPredicate(inner.slice(2, -1)) ? closeIdx : -1;
}

function cfgTestItemEnd(toks: readonly Token[], start: number): number {
  let h = start;
  let sawQual = false;
  let sawUnsafeOrAsync = false;
  while (h < toks.length && toks[h]!.kind === "word") {
    const w = toks[h]!.text;
    if (w === "pub") {
      h++;
      if (toks[h]?.kind === "punct" && toks[h]?.text === "(") {
        const e = findMatching(toks, h, "(", ")");
        if (e < 0) break;
        h = e + 1;
      }
    } else if (w === "extern") {
      h++;
      if (toks[h]?.kind === "lit") h++;
    } else if (w === "default") {
      h++;
    } else if (w === "const") {
      sawQual = true;
      h++;
    } else if (w === "unsafe" || w === "async") {
      sawUnsafeOrAsync = true;
      sawQual = true;
      h++;
    } else {
      break;
    }
  }
  const lead = toks[h]?.kind === "word" ? toks[h]!.text : "";
  let m = h;
  if (toks[m]?.kind === "punct" && toks[m]?.text === ":" && toks[m + 1]?.kind === "punct" && toks[m + 1]?.text === ":") {
    m += 2;
  }
  let isMacroPath = false;
  if (toks[m]?.kind === "word") {
    m++;
    while (
      toks[m]?.kind === "punct" &&
      toks[m]?.text === ":" &&
      toks[m + 1]?.kind === "punct" &&
      toks[m + 1]?.text === ":" &&
      toks[m + 2]?.kind === "word"
    ) {
      m += 3;
    }
    if (toks[m]?.kind === "punct" && toks[m]?.text === "!") {
      isMacroPath = true;
      m++;
      if (toks[m]?.kind === "word") m++;
    }
  }
  const isMacroBlock = isMacroPath && toks[m]?.kind === "punct" && toks[m]?.text === "{";
  const hasWhere =
    lead === "fn" || lead === "impl" || lead === "trait" || lead === "struct" || lead === "enum" || lead === "union" || lead === "type";
  const semiOnly =
    !isMacroBlock &&
    (lead === "let" || lead === "use" || lead === "static" || lead === "type" || (sawQual && lead !== "fn" && lead !== "impl" && lead !== "trait" && lead !== "struct" && lead !== "enum" && lead !== "union" && lead !== "mod" && !(sawUnsafeOrAsync && toks[h]?.kind === "punct" && toks[h]?.text === "{")));
  const isBlock =
    isMacroBlock ||
    lead === "mod" ||
    lead === "fn" ||
    lead === "impl" ||
    lead === "trait" ||
    lead === "struct" ||
    lead === "enum" ||
    lead === "union" ||
    lead === "if" ||
    lead === "match" ||
    lead === "for" ||
    lead === "while" ||
    lead === "loop" ||
    (sawUnsafeOrAsync && toks[h]?.kind === "punct" && toks[h]?.text === "{") ||
    (!sawQual && toks[start]?.kind === "punct" && toks[start]?.text === "{");
  const isCtrl = lead === "if" || lead === "while" || lead === "match" || lead === "for";
  const condStartWords = new Set(["if", "while", "match", "in", "unsafe", "async", "const"]);
  const condStartPunct = new Set(["=", "!", "&", "|", "+", "-", "*", "/", "%", "^", "<", ">"]);
  let ctrlState: "pattern" | "expr" | "body" = !isCtrl
    ? "body"
    : lead === "for" || ((lead === "if" || lead === "while") && toks[h + 1]?.kind === "word" && toks[h + 1]?.text === "let")
      ? "pattern"
      : "expr";
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let inCondBlock = false;
  let lastClosedGenericIdx = -1;
  let allowElse = lead === "if";
  for (let j = start; j < toks.length; j++) {
    const t = toks[j]!;
    if (isCtrl && paren === 0 && bracket === 0 && brace === 0 && angle === 0 && t.kind === "word") {
      if (ctrlState === "pattern" && lead === "for" && t.text === "in") {
        ctrlState = "expr";
        continue;
      }
      if (ctrlState === "expr" && t.text === "let") {
        ctrlState = "pattern";
        continue;
      }
    }
    if (t.kind !== "punct") continue;
    if (t.text === "(") paren++;
    else if (t.text === ")") {
      if (paren === 0 && bracket === 0 && brace === 0) return j - 1;
      if (paren > 0) paren--;
    } else if (t.text === "[") bracket++;
    else if (t.text === "]") {
      if (paren === 0 && bracket === 0 && brace === 0) return j - 1;
      if (bracket > 0) bracket--;
    } else if (t.text === "{") {
      if (isCtrl && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
        if (ctrlState === "pattern") {
          inCondBlock = true;
        } else if (ctrlState === "expr") {
          const prev = toks[j - 1];
          const isCondStart = Boolean(
            prev &&
              ((prev.kind === "word" && condStartWords.has(prev.text)) ||
                (prev.kind === "punct" &&
                  condStartPunct.has(prev.text) &&
                  !(prev.text === ">" && lastClosedGenericIdx === j - 1))),
          );
          if (isCondStart) {
            inCondBlock = true;
          } else {
            inCondBlock = false;
            ctrlState = "body";
          }
        } else {
          inCondBlock = false;
        }
      }
      brace++;
    } else if (t.text === "}") {
      if (paren === 0 && bracket === 0 && brace === 0) return j - 1;
      if (brace > 0) {
        brace--;
        if (brace === 0 && paren === 0 && bracket === 0 && angle === 0 && isBlock) {
          if (inCondBlock) {
            inCondBlock = false;
            continue;
          }
          const next = toks[j + 1];
          if (allowElse && next?.kind === "word" && next.text === "else") {
            if (toks[j + 2]?.kind === "word" && toks[j + 2]?.text === "if") {
              allowElse = true;
              ctrlState = toks[j + 3]?.kind === "word" && toks[j + 3]?.text === "let" ? "pattern" : "expr";
              j += 2;
            } else {
              allowElse = false;
              ctrlState = "body";
              j += 1;
            }
            continue;
          }
          return j;
        }
      }
    } else if (paren === 0 && bracket === 0 && brace === 0) {
      if (t.text === "<") {
        const next = toks[j + 1]?.text;
        const prev = toks[j - 1]?.text;
        const isTurbofish = prev === ":" && toks[j - 2]?.text === ":";
        if (next !== "=" && next !== "<" && prev !== "<" && (!isCtrl || angle > 0 || isTurbofish)) angle++;
      } else if (t.text === ">") {
        const prev = toks[j - 1]?.text;
        if (angle > 0 && prev !== "-" && prev !== "=") {
          angle--;
          if (angle === 0) lastClosedGenericIdx = j;
        }
      } else if (t.text === ";") {
        return j;
      } else if (t.text === "," && angle === 0 && !hasWhere && !semiOnly) {
        return j - 1;
      } else if (isCtrl && ctrlState === "pattern" && lead !== "for" && angle === 0 && t.text === "=") {
        const prev = toks[j - 1]?.text;
        const next = toks[j + 1]?.text;
        if (prev !== "=" && prev !== "!" && prev !== "<" && (prev !== ">" || lastClosedGenericIdx === j - 1) && next !== "=" && next !== ">") {
          ctrlState = "expr";
        }
      }
    }
  }
  return toks.length - 1;
}

/// Token ranges `[start, end]` (inclusive) guarded by `#[cfg(test)]` or `#[cfg(all(test, ...))]`.
function rustCfgTestRanges(toks: readonly Token[]): Array<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  for (let i = 0; i < toks.length; i++) {
    const attrEnd = isCfgTestAttr(toks, i);
    if (attrEnd < 0) continue;
    let pos = attrEnd + 1;
    while (toks[pos]?.kind === "punct" && toks[pos]?.text === "#" && toks[pos + 1]?.kind === "punct" && toks[pos + 1]?.text === "[") {
      const nextEnd = findMatching(toks, pos + 1, "[", "]");
      if (nextEnd < 0) return ranges;
      pos = nextEnd + 1;
    }
    if (pos >= toks.length) break;
    const end = cfgTestItemEnd(toks, pos);
    if (end >= pos) ranges.push([pos, end]);
    i = Math.max(pos - 1, end);
  }
  return ranges;
}

/// A shell script's commands: each line up to a `#` that begins a word outside quotes (a comment), the rest gone.
export function shellCommands(sh: string): string {
  return sh.split("\n").map((line) => {
    let quote = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (quote) { if (c === "\\" && quote === '"') i++; else if (c === quote) quote = ""; continue; }
      if (c === "\\") { i++; continue; }
      if (c === '"' || c === "'") quote = c;
      else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
    }
    return line;
  }).join("\n");
}

/// The files `scripts/side.sh` runs: the path globs its commands name (`e2e/rigs.ts`,
/// `pion/station-host/tests/steady/*.test.ts`), never one a comment names.
export function sideFiles(sideSh: string, tracked: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const m of shellCommands(sideSh).matchAll(/(?:^|[\s"'=]|["']#)(?:\.\.\/)*((?:e2e|pion|station|test)\/[\w./*-]+\.(?:ts|mjs|rs|c))(?=$|[\s"';)|&>])/g)) {
    const re = new RegExp(`^${m[1]!.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
    for (const f of tracked) if (re.test(f)) out.add(f);
  }
  return out;
}

/// Formal blocking CI test files declared in manifests outside the default directory scopes
/// (`ci-tap-suites.json`, `pion-station-e2e-gate.mjs` `SUITES`, `scripts/check.sh` G3), plus every test
/// reachable from non-`side.yml` workflows through `scripts/orphan-tests.ts` (including `pnpm`/`npm`
/// `package.json` scripts and `scripts/check.sh`). These files are never exempted by `scripts/side.sh`.
export function formalCiFiles(
  read: (file: string) => string | undefined,
  tracked: readonly string[] = [],
  opts: { skipMissing?: boolean } = {},
): Set<string> {
  const norm = (p: string) => posix.normalize(p.replace(/\\/g, "/"));
  const readText = (file: string): string | undefined => {
    try {
      return read(file);
    } catch (err) {
      if (opts.skipMissing && (err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw err;
    }
  };
  const out = new Set<string>();
  const tapText = readText("pion/station-host/tests/ci-tap-suites.json");
  if (tapText !== undefined && tapText !== "") {
    const tap = JSON.parse(tapText) as Record<string, { files?: string[] }>;
    for (const def of Object.values(tap)) {
      for (const f of def.files ?? []) out.add(norm(f));
    }
  }
  const gateText = readText("scripts/pion-station-e2e-gate.mjs");
  if (gateText !== undefined && gateText !== "") {
    const gate = stripJsComments(gateText);
    for (const f of extractSuiteArrayFiles(gate, "SUITES")) out.add(norm(f));
  }
  const checkSh = readText("scripts/check.sh");
  if (checkSh !== undefined && checkSh !== "") {
    const g3Line = checkSh.split("\n").find((l) => l.includes('remembered "tests: Pion station sessions host (G3)"'));
    if (g3Line) {
      const base = /\bcd station\b/.test(g3Line) ? "station" : ".";
      for (const m of g3Line.matchAll(/(?:^|[\s"'=])((?:station\/)?side\/[\w./-]+\.(?:[cm]?[jt]s))(?=$|[\s"';)|&>])/g)) {
        const rel = m[1]!;
        out.add(norm(rel.startsWith("station/") ? rel : posix.join(base, rel)));
      }
    }
  }
  if (tracked.length > 0) {
    const { run } = collectReachableTests(tracked, readText, { lists: LISTS, picks: PICKS }, {
      excludeWorkflows: new Set([".github/workflows/side.yml"]),
      excludeScripts: new Set(["scripts/side.sh", "scripts/host-sessions-made-with.sh"]),
      skipMissing: opts.skipMissing,
    });
    for (const f of run) out.add(norm(f));
  }
  return out;
}

/// Whether `file` is scanned by `test-sleeps.ts`: formal CI files are never exempted by `scripts/side.sh`.
export function isScopedFile(file: string, side: ReadonlySet<string>, formal: ReadonlySet<string>): boolean {
  if (!SOURCE.test(file)) return false;
  if (formal.has(file)) return true;
  return SCOPE.test(file) && !side.has(file);
}

export type Off = { file: string; now: number; allowed: number | undefined };
export type Raised = { file: string; now: number; was: number };

/// Maps each changed path (`newPath`) to the path to read at `--base` (`oldPath` for renames `R...` when `oldPath`
/// shares the extension and was itself scoped at `--base`, `newPath` otherwise — copies `C...` and cross-scope
/// renames stay mapped to `newPath` so newly entered waits count as `was = 0`).
export function parseDiffBaseMap(
  nulOutput: string,
  isBaseScoped?: (oldPath: string) => boolean,
): Map<string, string> {
  const norm = (p: string) => posix.normalize(p.replace(/\\/g, "/"));
  const out = new Map<string, string>();
  const toks = nulOutput.split("\0");
  let i = 0;
  while (i < toks.length) {
    const status = toks[i++];
    if (!status) continue;
    if (status.startsWith("R")) {
      const oldPath = toks[i++];
      const newPath = toks[i++];
      if (oldPath && newPath) {
        const oldNorm = norm(oldPath);
        const newNorm = norm(newPath);
        const inherit =
          SOURCE.test(oldNorm) &&
          posix.extname(oldNorm) === posix.extname(newNorm) &&
          (isBaseScoped ? isBaseScoped(oldNorm) : true);
        out.set(newNorm, inherit ? oldNorm : newNorm);
      }
    } else if (status.startsWith("C")) {
      i++;
      const newPath = toks[i++];
      if (newPath) {
        const newNorm = norm(newPath);
        out.set(newNorm, newNorm);
      }
    } else {
      const path = toks[i++];
      if (path) {
        const pNorm = norm(path);
        out.set(pNorm, pNorm);
      }
    }
  }
  return out;
}

/// What each file held at the base, counted by this counter (none where it was not there): `read` gives its text then,
/// and `basePathOf` names the path at the base so renames keep the old file's language and test-file classification.
export function baseCounts(
  files: readonly string[],
  read: (file: string) => string | undefined,
  basePathOf: (file: string) => string = (f) => f,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of files) {
    const text = read(f);
    out.set(f, text === undefined ? 0 : waits(text, basePathOf(f)));
  }
  return out;
}

/// The files whose count is not what the list holds, the list as it would be lowered, and, against what the files the
/// change touched held at its base (`base`, counted by this counter), each that waits more now.
export function judge(
  counts: ReadonlyMap<string, number>,
  allow: Readonly<Record<string, number>>,
  base?: ReadonlyMap<string, number>,
): { off: Off[]; lowered: Record<string, number>; raised: Raised[] } {
  const off: Off[] = [];
  const lowered: Record<string, number> = {};
  const raised: Raised[] = [];
  const files = new Set([...counts.keys(), ...Object.keys(allow), ...(base?.keys() ?? [])]);
  for (const file of [...files].sort()) {
    const now = counts.get(file) ?? 0;
    const allowed = allow[file];
    if (now !== (allowed ?? 0)) off.push({ file, now, allowed });
    const kept = Math.min(now, allowed ?? 0);
    if (kept > 0) lowered[file] = kept;
    const was = base?.get(file);
    if (was !== undefined && now > was) raised.push({ file, now, was });
  }
  return { off, lowered, raised };
}

export type RunFilter = {
  withoutPionUnit: boolean;
  onlyPionUnit: boolean;
};

export type CliOptions = RunFilter & {
  write: boolean;
  baseRef: string | undefined;
};

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let withoutPionUnit = false;
  let onlyPionUnit = false;
  let write = false;
  let baseRef: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--without-pion-unit") {
      withoutPionUnit = true;
    } else if (a === "--only-pion-unit") {
      onlyPionUnit = true;
    } else if (a === "--write") {
      write = true;
    } else if (a === "--base") {
      const ref = argv[++i];
      if (!ref) throw new Error("--base requires a git ref");
      baseRef = ref;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (withoutPionUnit && onlyPionUnit) {
    throw new Error("--without-pion-unit and --only-pion-unit cannot be combined");
  }
  if (write && (withoutPionUnit || onlyPionUnit)) {
    throw new Error("--write cannot be combined with --without-pion-unit or --only-pion-unit");
  }
  return { withoutPionUnit, onlyPionUnit, write, baseRef };
}

export function matchesFilter(file: string, filter: RunFilter): boolean {
  if (filter.withoutPionUnit && PION_UNIT.test(file)) return false;
  if (filter.onlyPionUnit && !PION_UNIT.test(file)) return false;
  return true;
}

if (import.meta.main) {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter((f) => f !== "");
  const read = (f: string) => readFileSync(join(root, f), "utf8");
  const side = sideFiles(read("scripts/side.sh"), tracked);
  const formal = formalCiFiles(read, tracked, { skipMissing: true });
  const counts = new Map<string, number>();
  for (const f of tracked) {
    if (!isScopedFile(f, side, formal) || !matchesFilter(f, opts)) continue;
    const n = waits(read(f), f);
    if (n > 0) counts.set(f, n);
  }
  const listFile = join(root, "scripts/test-sleeps.allow.json");
  const fullAllow = JSON.parse(readFileSync(listFile, "utf8")) as Record<string, number>;
  const allow: Record<string, number> = {};
  for (const [k, v] of Object.entries(fullAllow)) {
    if (matchesFilter(k, opts)) allow[k] = v;
  }
  const baseRef = opts.baseRef;
  let base: Map<string, number> | undefined;
  if (baseRef) {
    // The files in scope the change touched, each counted again as the base had it, by this counter.
    // Follow high-similarity renames (-M90%) to their pre-rename path only when oldPath was scoped at baseRef;
    // never map copies (C) or cross-scope renames, which introduce new waits into scope.
    const diffOut = execFileSync("git", ["diff", "--name-status", "-M90%", "-z", baseRef, "--"], { cwd: root, encoding: "utf8" });
    const hasRename = /(?:^|\0)R\d*\0/.test(diffOut);
    const baseCache = new Map<string, string | undefined>();
    const readAtBase = (p: string): string | undefined => {
      const key = posix.normalize(p.replace(/\\/g, "/"));
      if (baseCache.has(key)) return baseCache.get(key);
      try {
        const text = execFileSync("git", ["show", `${baseRef}:${key}`], {
          cwd: root,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          maxBuffer: 1 << 28,
        });
        baseCache.set(key, text);
        return text;
      } catch {
        baseCache.set(key, undefined);
        return undefined;
      }
    };
    let isBaseScoped: ((oldPath: string) => boolean) | undefined;
    if (hasRename) {
      const baseTracked = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", baseRef], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 1 << 28,
      }).split("\0").filter(Boolean);
      const baseSideSh = readAtBase("scripts/side.sh");
      const baseSide = baseSideSh === undefined ? new Set<string>() : sideFiles(baseSideSh, baseTracked);
      const baseFormal = formalCiFiles(readAtBase, baseTracked, { skipMissing: true });
      isBaseScoped = (oldPath) => isScopedFile(oldPath, baseSide, baseFormal);
    }
    const diffMap = parseDiffBaseMap(diffOut, isBaseScoped);
    const touched = [...diffMap.keys()].filter((f) => f !== "" && isScopedFile(f, side, formal) && matchesFilter(f, opts));
    base = baseCounts(
      touched,
      (f) => readAtBase(diffMap.get(f) ?? f),
      (f) => diffMap.get(f) ?? f,
    );
  }
  const { off, lowered, raised } = judge(counts, allow, base);
  if (opts.write) {
    writeFileSync(listFile, `${JSON.stringify(lowered, null, 2)}\n`);
    const up = off.filter((o) => o.now > (o.allowed ?? 0));
    for (const o of up) console.log(`${o.file}: ${o.now} real waits, ${o.allowed ?? "none"} allowed: not raised`);
    process.exit(up.length > 0 ? 1 : 0);
  }
  for (const o of off) {
    if (o.now > (o.allowed ?? 0)) console.log(`${o.file}: ${o.now} real waits in the tests, ${o.allowed ?? "none"} allowed: wait on a test clock or an event (the root AGENTS.md), never the wall`);
    else console.log(`${o.file}: ${o.now} real waits, ${o.allowed} listed: lower the list (node scripts/test-sleeps.ts --write)`);
  }
  for (const r of raised) console.log(`${r.file}: ${r.now} real waits, ${r.was} at ${baseRef} (counted alike): wait on a test clock or an event (the root AGENTS.md), never the wall`);
  process.exit(off.length + raised.length > 0 ? 1 : 0);
}
