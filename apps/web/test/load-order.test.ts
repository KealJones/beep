// The page's files import each other in circles, which is fine while they use each other only inside functions. Code
// that runs as a file loads must not use a value from a file that loads later: the dev server would throw, but the built
// app, where top-level consts become vars, would carry on with undefined.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

type Read = (file: string) => string;

function usedTooEarly(entry: string, read: Read): string[] {
  const files = new Map<string, { source: ts.SourceFile; imports: { from: string; names: [local: string, name: string][] }[] }>();
  const order: string[] = [];
  const visit = (file: string) => {
    if (files.has(file)) return;
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    const imports = source.statements.filter(ts.isImportDeclaration).flatMap((st) => {
      const to = (st.moduleSpecifier as ts.StringLiteral).text;
      if (!to.startsWith(".") || !to.endsWith(".ts") || st.importClause?.isTypeOnly) return [];
      const named = st.importClause?.namedBindings;
      const names = named && ts.isNamedImports(named) ? named.elements.filter((e) => !e.isTypeOnly).map((e): [string, string] => [e.name.text, (e.propertyName ?? e.name).text]) : [];
      return [{ from: resolve(dirname(file), to), names }];
    });
    files.set(file, { source, imports });
    for (const i of imports) visit(i.from);
    order.push(file);
  };
  visit(entry);

  const isFunction = (file: string, name: string) => files.get(file)!.source.statements.some((st) => ts.isFunctionDeclaration(st) && st.name?.text === name);
  const found: string[] = [];
  order.forEach((file, at) => {
    const { source, imports } = files.get(file)!;
    const later = new Map(imports.filter((i) => order.indexOf(i.from) > at).flatMap((i) => i.names.filter(([, name]) => !isFunction(i.from, name)).map(([local]) => [local, i.from] as const)));
    const walk = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isTypeNode(node)) return;
      // A function's body runs later, unless it's called on the spot or handed to something like map.
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) {
        const outer = ts.isParenthesizedExpression(node.parent) ? node.parent.parent : node.parent;
        const now = ts.isCallExpression(outer) && (!outer.arguments.includes(node as ts.Expression) || (ts.isPropertyAccessExpression(outer.expression) && /^(map|filter|forEach|some|every|reduce|find|flatMap|sort)$/.test(outer.expression.name.text)));
        if (!now) return;
      }
      const isName = (ts.isPropertyAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent)) && node.parent.name === node;
      if (ts.isIdentifier(node) && later.has(node.text) && !isName) found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} uses ${node.text} from ${later.get(node.text)}, which loads later`);
      ts.forEachChild(node, walk);
    };
    source.statements.forEach(walk);
  });
  return found;
}

test("no file of the page uses another one's values before that one has loaded", () => {
  assert.deepEqual(usedTooEarly(fileURLToPath(new URL("../src/main.ts", import.meta.url)), (f) => readFileSync(f, "utf8")), []);
  // The check itself: b loads first, and only its first line runs too early.
  const pretend: Record<string, string> = {
    "/a.ts": `import { b } from "./b.ts";\nexport const a = 1;\nexport function f() {}\nb();`,
    "/b.ts": `import { a, f } from "./a.ts";\nconst early = [1].map((n) => n + a);\nexport const b = () => a;\nf();\nconst o = { a: 1 };`,
  };
  assert.deepEqual(usedTooEarly("/a.ts", (f) => pretend[f]!), ["/b.ts:2 uses a from /a.ts, which loads later"]);
});
