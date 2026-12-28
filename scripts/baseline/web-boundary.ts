import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

/** BASE02 has no runtime imports, routes or assets. Revisit this allowlist before the first product UI. */
export function verifyWeb(root: string) {
  // The baseline page has no client code. Header values are part of its
  // security boundary, so a changed value needs an explicit policy update.
  const expectedHeaders = new Map([
    [
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    ],
    ['Strict-Transport-Security', 'max-age=63072000; includeSubDomains'],
    ['Referrer-Policy', 'strict-origin-when-cross-origin'],
    ['Permissions-Policy', 'camera=(), microphone=(), geolocation=()'],
    ['X-Content-Type-Options', 'nosniff'],
  ]);
  const src = join(root, 'src');
  const app = join(src, 'app');
  const fail = (): never => {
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
    const seenHeaders = new Set<string>();
    let seenSource = false;
    const path = join(root, file);
    if (!lstatSync(path).isFile()) fail();
    const source = ts.createSourceFile(
      file,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    // The empty baseline permits only inert markup and reviewed header keys.
    // A built-page smoke check cannot stand in for source-level redirect denial.
    function inspect(node: ts.Node) {
      if (
        (ts.isJsxOpeningElement(node) ||
          ts.isJsxClosingElement(node) ||
          ts.isJsxSelfClosingElement(node)) &&
        !['html', 'body', 'main'].includes(node.tagName.getText(source))
      )
        fail();
      if (ts.isJsxAttribute(node)) {
        const parent = node.parent.parent;
        if (
          !ts.isJsxOpeningElement(parent) ||
          parent.tagName.getText(source) !== 'html' ||
          node.name.getText(source) !== 'lang' ||
          !node.initializer ||
          !ts.isStringLiteral(node.initializer) ||
          node.initializer.text !== 'en'
        )
          fail();
      }
      if (ts.isJsxSpreadAttribute(node) || (ts.isJsxText(node) && node.text.trim())) fail();
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      )
        fail();
      if (
        ts.isJsxExpression(node) &&
        !(
          file === 'src/app/layout.tsx' &&
          node.expression &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'children' &&
          ts.isJsxElement(node.parent) &&
          node.parent.openingElement.tagName.getText(source) === 'body'
        )
      )
        fail();
      if (file === 'next.config.ts') {
        if (
          ts.isMethodDeclaration(node) &&
          (!ts.isIdentifier(node.name) || node.name.text !== 'headers')
        )
          fail();
        if (ts.isSpreadAssignment(node) || ts.isComputedPropertyName(node)) fail();
        if (ts.isPropertyAssignment(node)) {
          const name = node.name.getText(source);
          if (
            !['poweredByHeader', 'turbopack', 'root', 'source', 'headers', 'key', 'value'].includes(
              name,
            )
          )
            fail();
          if (name === 'source') {
            if (
              seenSource ||
              !ts.isStringLiteral(node.initializer) ||
              node.initializer.text !== '/:path*'
            )
              fail();
            seenSource = true;
          }
          if (name === 'key') {
            const keyNode = node.initializer;
            if (!ts.isStringLiteral(keyNode)) return fail();
            const key = keyNode.text;
            if (!expectedHeaders.has(key) || seenHeaders.has(key)) fail();
            if (!ts.isObjectLiteralExpression(node.parent)) fail();
            const value = node.parent.properties.find(
              (property) =>
                ts.isPropertyAssignment(property) && property.name.getText(source) === 'value',
            );
            if (
              !value ||
              !ts.isPropertyAssignment(value) ||
              !ts.isStringLiteral(value.initializer) ||
              value.initializer.text !== expectedHeaders.get(key)
            )
              fail();
            seenHeaders.add(key);
          }
        }
      }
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
        [
          'require',
          'eval',
          'globalThis',
          'window',
          'location',
          'navigator',
          'self',
          'top',
          'parent',
          'frames',
          'fetch',
          'document',
          'Function',
          'XMLHttpRequest',
          'WebSocket',
          'EventSource',
          'Image',
        ].includes(node.text)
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
    if (file === 'next.config.ts' && (!seenSource || seenHeaders.size !== expectedHeaders.size))
      fail();
  }
}
