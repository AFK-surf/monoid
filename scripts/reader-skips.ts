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
import type { BindingName, CallExpression, CommentRange, Expression, Identifier, Node, ObjectLiteralExpression, PropertyName } from "typescript";

type Ts = typeof import("typescript");
let tsLoaded: Ts | undefined;
const typescript = (): Ts => (tsLoaded ??= createRequire(import.meta.url)("typescript") as Ts);

/// A condition that says the reader (or a native binary) is missing.
export const READER = /\b(pionBinary|pinnedPion|nativeReaderBinary|readerBinary|sessionsBinaryAvailable|mbStationBinary)\s*\(|\b\w*(binary|Binary|BINARY|Bin|reader|Reader|READER|PION|Pion)\s*[!=]==?\s*(null|undefined)\b|\b(null|undefined)\s*[!=]==?\s*\w*(binary|Binary|BINARY|Bin|reader|Reader|READER|PION|Pion)\b|!\s*\w*(binary|Binary|BINARY|Bin)\b/;
/// What the reader is: it is given to every station job, so only `readerSkip`/`missing` take it.
const THE_READER = /\b(pionBinary|pinnedPion|nativeReaderBinary|readerBinary|sessionsBinaryAvailable)\s*\(/;
const OPT_IN = /\bopt-in:\s*\S/;

export type Hit = { file: string; line: number; text: string };

export function readerSkips(file: string, raw: string): Hit[] {
  const ts = typescript();
  const sf = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const unwrap = (e: Expression): Expression => {
    let cur = e;
    while (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isSatisfiesExpression(cur)
    ) {
      cur = cur.expression;
    }
    return cur;
  };

  const bindingContains = (name: BindingName, target: string): boolean => {
    if (ts.isIdentifier(name)) return name.text === target;
    if (ts.isObjectBindingPattern(name)) return name.elements.some((el) => bindingContains(el.name, target));
    return name.elements.some((el) => ts.isBindingElement(el) && bindingContains(el.name, target));
  };

  const optInLines = new Set<number>();
  {
    const seen = new Set<number>();
    const record = (ranges: readonly CommentRange[] | undefined) => {
      if (!ranges) return;
      for (const r of ranges) {
        if (seen.has(r.pos)) continue;
        seen.add(r.pos);
        if (!OPT_IN.test(raw.slice(r.pos, r.end))) continue;
        const from = sf.getLineAndCharacterOfPosition(r.pos).line;
        const to = sf.getLineAndCharacterOfPosition(r.end).line;
        for (let l = from; l <= to; l++) optInLines.add(l);
      }
    };
    const walkComments = (node: Node): void => {
      const children = node.getChildren(sf);
      if (children.length === 0) {
        record(ts.getLeadingCommentRanges(raw, node.pos));
        record(ts.getTrailingCommentRanges(raw, node.end));
        return;
      }
      for (const child of children) walkComments(child);
    };
    walkComments(sf);
  }

  /// The const a name means where it is read: the nearest binding in scope, stopping at shadowing params or let/var.
  const constOf = (id: Identifier): Expression | undefined => {
    for (let p: Node | undefined = id.parent; p; p = p.parent) {
      if (ts.isFunctionLike(p) && p.parameters.some((q) => bindingContains(q.name, id.text))) return undefined;
      if (ts.isCatchClause(p) && p.variableDeclaration && bindingContains(p.variableDeclaration.name, id.text)) return undefined;
      if ((ts.isForStatement(p) || ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer && ts.isVariableDeclarationList(p.initializer)) {
        if (p.initializer.declarations.some((d) => bindingContains(d.name, id.text))) return undefined;
      }
      if (!(ts.isBlock(p) || ts.isSourceFile(p) || ts.isModuleBlock(p))) continue;
      for (const st of p.statements) {
        if (ts.isVariableStatement(st)) {
          const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
          for (const d of st.declarationList.declarations) {
            if (!bindingContains(d.name, id.text)) continue;
            if (isConst && ts.isIdentifier(d.name) && d.initializer) return d.initializer;
            return undefined;
          }
        } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name?.text === id.text) {
          return undefined;
        }
      }
    }
    return undefined;
  };

  const isValueIdentifier = (id: Identifier): boolean => {
    const p = id.parent;
    if (!p) return true;
    if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
    if (ts.isPropertyAssignment(p) && p.name === id) return false;
    if ((ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) && p.name === id) return false;
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
    if ((ts.isParameter(p) || ts.isVariableDeclaration(p)) && p.name === id) return false;
    return true;
  };

  const callName = (c: CallExpression): string | undefined => {
    const callee = unwrap(c.expression);
    if (ts.isIdentifier(callee)) return callee.text;
    if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
    if (ts.isElementAccessExpression(callee) && callee.argumentExpression && ts.isStringLiteralLike(callee.argumentExpression)) {
      return callee.argumentExpression.text;
    }
    return undefined;
  };

  /// The comment-free expression text with each referenced const expanded once, isolating helper call subtrees.
  const meaning = (e: Node, seen = new Set<Expression>()): string => {
    const tokens: string[] = [];
    const extras: string[] = [];
    const walk = (n: Node): void => {
      if (ts.isCallExpression(n)) {
        const fn = callName(n);
        if (fn === "readerSkip" || fn === "missing") {
          tokens.push("__helper__");
          return;
        }
        if (fn === "givenElsewhere") {
          const takesReader = n.arguments.some((a) => THE_READER.test(meaning(a, new Set(seen))));
          if (!takesReader) {
            tokens.push("__elsewhere__");
            return;
          }
        }
      }
      if (ts.isIdentifier(n)) {
        tokens.push(n.text);
        if (isValueIdentifier(n)) {
          const init = constOf(n);
          if (init && !seen.has(init)) {
            const nextSeen = new Set(seen);
            nextSeen.add(init);
            extras.push(meaning(init, nextSeen));
          }
        }
        return;
      }
      const children = n.getChildren(sf);
      if (children.length === 0) {
        tokens.push(n.getText(sf));
        return;
      }
      for (const child of children) walk(child);
    };
    walk(e);
    return extras.length > 0 ? `${tokens.join(" ")} ${extras.join(" ")}` : tokens.join(" ");
  };

  const hits: Hit[] = [];
  const say = (n: Node, what: string, extraOptInLine?: number): boolean => {
    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
    if (optInLines.has(line) || (extraOptInLine !== undefined && optInLines.has(extraOptInLine))) return false;
    const m = meaning(n);
    if (!READER.test(m)) return false;
    hits.push({ file, line: line + 1, text: `${what}: ${n.getText(sf).replace(/\s+/g, " ").slice(0, 120)}` });
    return true;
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
    const e = unwrap(c.expression);
    if (ts.isIdentifier(e)) return TEST.test(e.text);
    return ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && TEST.test(e.expression.text) && /^(only|skip|todo)$/.test(e.name.text);
  };
  const isSkipCall = (c: CallExpression) => {
    const e = unwrap(c.expression);
    if (ts.isPropertyAccessExpression(e)) return e.name.text === "skip";
    if (ts.isElementAccessExpression(e) && e.argumentExpression && ts.isStringLiteralLike(e.argumentExpression)) {
      return e.argumentExpression.text === "skip";
    }
    return false;
  };
  /// What a name means where it is read: an object of options, a function, or neither known.
  const meant = (id: Identifier): "fn" | ObjectLiteralExpression | undefined => {
    for (let p: Node | undefined = id.parent; p; p = p.parent) {
      if (ts.isFunctionLike(p) && p.parameters.some((q) => bindingContains(q.name, id.text))) return undefined;
      if (!(ts.isBlock(p) || ts.isSourceFile(p) || ts.isModuleBlock(p))) continue;
      for (const st of p.statements) if (ts.isFunctionDeclaration(st) && st.name?.text === id.text) return "fn";
    }
    const rawInit = constOf(id);
    if (!rawInit) return undefined;
    const init = unwrap(rawInit);
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return "fn";
    if (ts.isObjectLiteralExpression(init)) return init;
    return undefined;
  };
  const visit = (n: Node): void => {
    if (ts.isCallExpression(n) && isTestCall(n)) {
      // test(name, options, fn): the options, written there or a const of the file by name; a name not read is refused
      const rawOpts = n.arguments.length >= 2 ? n.arguments[1] : undefined;
      const opts = rawOpts ? unwrap(rawOpts) : undefined;
      if (opts && ts.isObjectLiteralExpression(opts)) options(opts);
      else if (opts && ts.isIdentifier(opts)) {
        const m = meant(opts);
        if (m && m !== "fn") options(m);
        else if (m === undefined && n.arguments.length >= 3) unread(opts, "options not read here");
      } else if (opts && n.arguments.length >= 3 && !ts.isArrowFunction(opts) && !ts.isFunctionExpression(opts)) unread(rawOpts!, "options not read here");
    } else if (ts.isObjectLiteralExpression(n) && n.parent && ts.isCallExpression(n.parent) && !isTestCall(n.parent)) {
      // `{ skip: … }` given to another call (a helper that makes a test)
      for (const p of n.properties) {
        if (ts.isPropertyAssignment(p) && keyOf(p.name) === "skip") say(p.initializer, "skip");
        else if (ts.isShorthandPropertyAssignment(p) && p.name.text === "skip") say(p.name, "skip");
      }
    }
    // `t.skip(…)` under `if`/`else`, ternary, or `&&`/`||`
    if (ts.isCallExpression(n) && isSkipCall(n)) {
      const skipLine = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
      for (let p: Node = n; p.parent; p = p.parent) {
        const parent = p.parent;
        let cond: Expression | undefined;
        if (ts.isIfStatement(parent) && (parent.thenStatement === p || parent.elseStatement === p)) {
          cond = parent.expression;
        } else if (ts.isConditionalExpression(parent) && (parent.whenTrue === p || parent.whenFalse === p)) {
          cond = parent.condition;
        } else if (
          ts.isBinaryExpression(parent) &&
          parent.right === p &&
          (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
        ) {
          cond = parent.left;
        }
        if (cond && say(cond, "t.skip under", skipLine)) break;
        if (ts.isFunctionLike(parent)) break;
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
