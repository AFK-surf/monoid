// A station test that skips for want of the reader (`stillfail-pion`) or another native part skips through
// station/test/prereq.ts (`readerSkip`, `missing`), which fails it in CI and skips it, naming what is missing, on a
// person's machine (station/AGENTS.md, Tests). A skip written by hand on such a condition shows green in CI for what never
// ran: this finds each. Read by TypeScript's parser: a test's `skip:` option, its options written at the call or a const
// they name (`const opts = { skip }`; options not read there, a parameter's or spread, fail), a name in it read through
// the nearest const of the name (`const skip = binary === null && "…"`) and each `t.skip(…)` under an `if`, whose condition names the reader
// (`pionBinary(`, `pinnedPion(`, `nativeReaderBinary`, a reader's or binary's name compared with null or undefined).
// A platform's skip (`process.platform === "win32"`) is no missing part and passes; a part only another workflow gives
// (the full Pion station, the readops harness) skips through `givenElsewhere`, never the reader; a test run only on
// asking (an environment's switch) says `opt-in: <reason>` on its skip's line.
//   node scripts/reader-skips.ts      (prints each, and fails then)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { CallExpression, Expression, Identifier, Node, ObjectLiteralExpression, PropertyName } from "typescript";

type Ts = typeof import("typescript");
let tsLoaded: Ts | undefined;
const typescript = (): Ts => (tsLoaded ??= createRequire(import.meta.url)("typescript") as Ts);

/// A condition that says the reader (or a native binary) is missing.
export const READER = /\b(pionBinary|pinnedPion|nativeReaderBinary|readerBinary|sessionsBinaryAvailable|mbStationBinary)\s*\(|\b\w*(binary|Binary|BINARY|Bin|reader|Reader|READER|PION|Pion)\s*[!=]==?\s*(null|undefined)\b|\b(null|undefined)\s*[!=]==?\s*\w*(binary|Binary|BINARY|Bin|reader|Reader|READER|PION|Pion)\b|!\s*\w*(binary|Binary|BINARY|Bin)\b/;
/// What the reader is: it is given to every station job, so only `readerSkip`/`missing` take it.
const THE_READER = /\b(pionBinary|pinnedPion|nativeReaderBinary|readerBinary|sessionsBinaryAvailable)\s*\(/;
const HELPER = /\b(readerSkip|missing)\s*\(/;
const ELSEWHERE = /\bgivenElsewhere\s*\(/;

export type Hit = { file: string; line: number; text: string };

export function readerSkips(file: string, raw: string): Hit[] {
  const ts = typescript();
  const sf = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  /// The const a name means where it is read: the nearest one declared in a block about it (or the file).
  const constOf = (id: Identifier): Expression | undefined => {
    for (let p: Node | undefined = id.parent; p; p = p.parent) {
      if (!(ts.isBlock(p) || ts.isSourceFile(p) || ts.isModuleBlock(p))) continue;
      for (const st of p.statements) {
        if (!ts.isVariableStatement(st) || (st.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
        for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === id.text && d.initializer) return d.initializer;
      }
    }
    return undefined;
  };
  /// The expression's text with each const it names read in, once.
  const meaning = (e: Node, seen = new Set<Expression>()): string => {
    let out = e.getText(sf);
    const walk = (n: Node): void => {
      if (ts.isIdentifier(n)) {
        const init = constOf(n);
        if (init && !seen.has(init)) { seen.add(init); out += ` /*${n.text}=*/ ${meaning(init, seen)}`; }
      }
      ts.forEachChild(n, walk);
    };
    walk(e);
    return out;
  };
  const hits: Hit[] = [];
  const say = (n: Node, what: string) => {
    const m = meaning(n);
    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
    if (/\/\/\s*opt-in:\s*\S/.test(raw.split("\n")[line] ?? "")) return;
    if (READER.test(m) && !HELPER.test(m) && !(ELSEWHERE.test(m) && !THE_READER.test(m))) hits.push({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text: `${what}: ${n.getText(sf).replace(/\s+/g, " ").slice(0, 120)}` });
  };
  const unread = (n: Node, why: string) =>
    hits.push({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text: `${why}: ${n.getText(sf).replace(/\s+/g, " ").slice(0, 120)}` });
  /// A test's options: each `skip` read (and a spread of others, which may hold one, refused).
  const options = (obj: ObjectLiteralExpression) => {
    for (const p of obj.properties) {
      if (ts.isPropertyAssignment(p) && keyOf(p.name) === "skip") say(p.initializer, "skip");
      else if (ts.isShorthandPropertyAssignment(p) && p.name.text === "skip") say(p.name, "skip");
      else if (ts.isSpreadAssignment(p)) unread(p, "options spread, whose skip is not read here");
    }
  };
  /// A property's name as the object has it: `skip`, `"skip"`, `['skip']` alike; a computed one not a literal is none.
  const keyOf = (k: PropertyName): string | undefined => {
    if (ts.isIdentifier(k) || ts.isStringLiteral(k) || ts.isNoSubstitutionTemplateLiteral(k) || ts.isNumericLiteral(k)) return k.text;
    if (ts.isComputedPropertyName(k) && (ts.isStringLiteral(k.expression) || ts.isNoSubstitutionTemplateLiteral(k.expression))) return k.expression.text;
    return undefined;
  };
  const TEST = /^(test|it|describe|suite)$/;
  const isTestCall = (c: CallExpression) => {
    const e = c.expression;
    if (ts.isIdentifier(e)) return TEST.test(e.text);
    return ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && TEST.test(e.expression.text) && /^(only|skip|todo)$/.test(e.name.text);
  };
  /// What a name means where it is read: an object of options, a function, or neither known.
  const meant = (id: Identifier): "fn" | ObjectLiteralExpression | undefined => {
    for (let p: Node | undefined = id.parent; p; p = p.parent) {
      if (ts.isFunctionLike(p) && p.parameters.some((q) => ts.isIdentifier(q.name) && q.name.text === id.text)) return undefined;
      if (!(ts.isBlock(p) || ts.isSourceFile(p) || ts.isModuleBlock(p))) continue;
      for (const st of p.statements) if (ts.isFunctionDeclaration(st) && st.name?.text === id.text) return "fn";
    }
    let init: Expression | undefined = constOf(id);
    while (init && (ts.isParenthesizedExpression(init) || ts.isAsExpression(init) || ts.isSatisfiesExpression(init))) init = init.expression;
    if (!init) return undefined;
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return "fn";
    if (ts.isObjectLiteralExpression(init)) return init;
    return undefined;
  };
  const visit = (n: Node): void => {
    if (ts.isCallExpression(n) && isTestCall(n)) {
      // test(name, options, fn): the options, written there or a const of the file by name; a name not read is refused
      const opts = n.arguments.length >= 3 ? n.arguments[1] : n.arguments.length === 2 ? n.arguments[1] : undefined;
      if (opts && ts.isObjectLiteralExpression(opts)) options(opts);
      else if (opts && ts.isIdentifier(opts)) {
        const m = meant(opts);
        if (m && m !== "fn") options(m);
        else if (m === undefined && n.arguments.length >= 3) unread(opts, "options not read here");
      } else if (opts && n.arguments.length >= 3 && !ts.isArrowFunction(opts) && !ts.isFunctionExpression(opts)) unread(opts, "options not read here");
    } else if (ts.isObjectLiteralExpression(n) && n.parent && ts.isCallExpression(n.parent) && !isTestCall(n.parent)) {
      // `{ skip: … }` given to another call (a helper that makes a test)
      for (const p of n.properties) {
        if (ts.isPropertyAssignment(p) && keyOf(p.name) === "skip") say(p.initializer, "skip");
        else if (ts.isShorthandPropertyAssignment(p) && p.name.text === "skip") say(p.name, "skip");
      }
    }
    // `if (…) t.skip(…)`: the condition
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "skip") {
      for (let p: Node = n; p.parent; p = p.parent) {
        if (ts.isIfStatement(p.parent) && p.parent.thenStatement === p) { say(p.parent.expression, "t.skip under"); break; }
        if (ts.isFunctionLike(p.parent)) break;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

if (import.meta.main) {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const files = execFileSync("git", ["ls-files", "-z", "--", "station/test/*.test.ts"], { cwd: root, encoding: "utf8" }).split("\0").filter((f) => f !== "");
  const hits = files.flatMap((f) => readerSkips(f, readFileSync(join(root, f), "utf8")));
  for (const h of hits) console.log(`${h.file}:${h.line}: ${h.text}`);
  if (hits.length > 0) {
    console.log("A test that wants the reader skips through station/test/prereq.ts (readerSkip, missing): it fails in CI, where the reader is given, and skips naming it elsewhere.");
    process.exit(1);
  }
}
