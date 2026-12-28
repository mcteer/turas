import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

/** BASE02 has no runtime imports, routes or assets. Revisit this allowlist before the first product UI. */
export function verifyWeb(root: string) {
  const src = join(root, 'src');
  const app = join(src, 'app');
  const fail = () => {
    throw Error('unexpected entry or runtime dependency in baseline web graph');
  };
  // Next can load these from the project root without an import from app/.
  // The source inventory also rejects them, but this guard must stand alone.
  if (
    readdirSync(root).some(
      (name) =>
        ['app', 'pages', 'public'].includes(name) ||
        (name.startsWith('next.config.') && name !== 'next.config.ts') ||
        /^(?:middleware|proxy|instrumentation(?:-client)?)\./.test(name),
    )
  )
    fail();
  // Eve discovers the package root. A nested package changes discovery and
  // resolution independently of the inspected Next entry points.
  if (readdirSync(root).includes('agent')) {
    const agent = join(root, 'agent');
    if (!lstatSync(agent).isDirectory()) fail();
    function inspectAgent(directory: string) {
      for (const name of readdirSync(directory)) {
        if (name === 'package.json') fail();
        const entry = join(directory, name);
        const kind = lstatSync(entry);
        if (kind.isDirectory()) inspectAgent(entry);
        else if (!kind.isFile()) fail();
      }
    }
    inspectAgent(agent);
  }
  // Next also discovers Pages Router, proxy and instrumentation files outside app/.
  if (
    !lstatSync(src).isDirectory() ||
    readdirSync(src).some((name) => !['app', 'server', 'worker'].includes(name))
  )
    fail();
  if (!lstatSync(app).isDirectory() || readdirSync(app).sort().join() !== 'layout.tsx,page.tsx')
    fail();
  for (const file of ['next.config.ts', 'src/app/layout.tsx', 'src/app/page.tsx']) {
    const path = join(root, file);
    if (!lstatSync(path).isFile()) fail();
    const source = ts.createSourceFile(
      file,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    function inspect(node: ts.Node) {
      if (ts.isImportDeclaration(node)) {
        if (
          !node.importClause?.isTypeOnly ||
          !ts.isStringLiteral(node.moduleSpecifier) ||
          !['next', 'react'].includes(node.moduleSpecifier.text)
        )
          fail();
        return;
      }
      if (
        ts.isExportDeclaration(node) ||
        ts.isImportEqualsDeclaration(node) ||
        ts.isImportTypeNode(node) ||
        ts.isNewExpression(node) ||
        ts.isTaggedTemplateExpression(node)
      )
        fail();
      if (
        ts.isIdentifier(node) &&
        ['require', 'eval', 'globalThis', 'window', 'fetch', 'document', 'Function'].includes(
          node.text,
        )
      )
        fail();
      if (
        ts.isIdentifier(node) &&
        node.text === 'process' &&
        !(
          file === 'next.config.ts' &&
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.getText(source) === 'process.cwd'
        )
      )
        fail();
      if (
        ts.isCallExpression(node) &&
        !(
          file === 'next.config.ts' &&
          node.expression.getText(source) === 'process.cwd' &&
          node.arguments.length === 0
        )
      )
        fail();
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }
}
