import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

// A new client entry or change to its dependencies requires review of the
// complete web graph. Keep the inert BASE02 graph for rollback qualification.
const homeGraph = {
  'src/proxy.ts': '4f177c796053f4d023f2d798cac9adc6ca70f38ea57ac3aaff469f2514b0942e',
  'src/app/page.tsx': '5029699fea3e2cf5149d591ebb37cb77960c96d0377fd3e9f3ffffdcc36d3586',
  'src/app/layout.tsx': '5e55bae0309ffbf1f47e9d21e73c0e55039c36bad53f76c08372918d28cfac18',
  'src/app/shell.css': '0582815d75f0c517e0ab13b7bad11f9135f3091a0495999d9bd825505b43b1c4',
  'src/view/contracts.ts': '28f42ec257b65de0bdfbd9acd7b956d82bf0a33a32a5428affb8332cb507f93a',
  'src/view/shell.tsx': 'bedda66afff8b5e13e9d124b23bf7c480ad707caaaf99db5c61225278d0bf8bd',
  'src/view/sidebar.tsx': '65b5bffd10b89348e29ffbb2912cea6a71787c1bbac24758208a64581a044db7',
  'src/app/profile.css': '05d727d35538dcac909614cff3b76523404546abd7a7fe08fb9cf95151b589ef',
  'src/app/customer-profiles/page.tsx':
    '779fb1568e832468a4dcb06136fa3dfc9adea3e78c91ca1d88a9da50127a1e68',
  'src/app/customer-profile-details/page.tsx':
    '779fb1568e832468a4dcb06136fa3dfc9adea3e78c91ca1d88a9da50127a1e68',
  'src/view/profile.tsx': 'f0f821e107ca3dd1ee7a32d2af32d5aa459cdea3bb532f98b5ec3521b1f54d2c',
  'src/view/milestones.tsx': 'cf0727110527220955709410772398654d0d534c4fdcbe1b0894bbd2acc2db57',
  'src/view/conversation.tsx': 'bcdc6225af67479dadd6accd0f3d4b98651eb54058986ccc7325a971072c8416',
};

function verifyHome(root: string, fail: () => never) {
  for (const directory of [
    'src/app',
    'src/view',
    'src/app/customer-profiles',
    'src/app/customer-profile-details',
  ]) {
    const dir = join(root, directory);
    const expected = [
      ...new Set(
        Object.keys(homeGraph)
          .filter((file) => file.startsWith(`${directory}/`))
          .map((file) => directory + '/' + file.slice(directory.length + 1).split('/')[0]),
      ),
    ].sort();
    if (
      !lstatSync(dir).isDirectory() ||
      JSON.stringify(
        readdirSync(dir)
          .map((name) => `${directory}/${name}`)
          .sort(),
      ) !== JSON.stringify(expected)
    )
      fail();
  }
  for (const [name, digest] of Object.entries(homeGraph)) {
    const file = join(root, name);
    const info = lstatSync(file);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      createHash('sha256').update(readFileSync(file)).digest('hex') !== digest
    )
      fail();
  }
}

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
  function ensure(condition: unknown): asserts condition {
    if (!condition) fail();
  }
  // A property-name allowlist alone can accept an omitted setting or a valid
  // header literal in dead code. Bind the values to the exported config and
  // the return value of its sole headers method.
  function inspectConfig(source: ts.SourceFile) {
    if (source.statements.length !== 3) fail();
    const [importNode, declarationNode, exportNode] = source.statements;
    ensure(ts.isImportDeclaration(importNode));
    if (
      !importNode.importClause?.isTypeOnly ||
      !ts.isStringLiteral(importNode.moduleSpecifier) ||
      importNode.moduleSpecifier.text !== 'next'
    )
      fail();
    ensure(ts.isVariableStatement(declarationNode));
    if (declarationNode.declarationList.declarations.length !== 1) fail();
    ensure(ts.isExportAssignment(exportNode));
    if (
      exportNode.isExportEquals ||
      !ts.isIdentifier(exportNode.expression) ||
      exportNode.expression.text !== 'config'
    )
      fail();
    const declaration = declarationNode.declarationList.declarations[0];
    ensure(declaration.initializer && ts.isObjectLiteralExpression(declaration.initializer));
    if (!ts.isIdentifier(declaration.name) || declaration.name.text !== 'config') fail();
    const config = declaration.initializer;
    if (config.properties.length !== 3) fail();
    const assignment = (object: ts.ObjectLiteralExpression, name: string) => {
      const matches = object.properties.filter(
        (item): item is ts.PropertyAssignment =>
          ts.isPropertyAssignment(item) && item.name.getText(source) === name,
      );
      if (matches.length !== 1) fail();
      return matches[0];
    };
    if (assignment(config, 'poweredByHeader').initializer.kind !== ts.SyntaxKind.FalseKeyword)
      fail();
    const turbo = assignment(config, 'turbopack').initializer;
    ensure(ts.isObjectLiteralExpression(turbo));
    if (turbo.properties.length !== 1) fail();
    const root = assignment(turbo, 'root').initializer;
    if (
      !ts.isCallExpression(root) ||
      root.expression.getText(source) !== 'process.cwd' ||
      root.arguments.length !== 0
    )
      fail();
    const methods = config.properties.filter(
      (item): item is ts.MethodDeclaration =>
        ts.isMethodDeclaration(item) && item.name.getText(source) === 'headers',
    );
    if (
      methods.length !== 1 ||
      !methods[0].modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) ||
      methods[0].parameters.length !== 0 ||
      methods[0].body?.statements.length !== 1
    )
      fail();
    const body = methods[0].body;
    ensure(body);
    const statement = body.statements[0];
    ensure(ts.isReturnStatement(statement) && statement.expression);
    ensure(ts.isArrayLiteralExpression(statement.expression));
    if (statement.expression.elements.length !== 1) fail();
    const entry = statement.expression.elements[0];
    ensure(ts.isObjectLiteralExpression(entry));
    if (entry.properties.length !== 2) fail();
    const pattern = assignment(entry, 'source').initializer;
    if (!ts.isStringLiteral(pattern) || pattern.text !== '/:path*') fail();
    const headers = assignment(entry, 'headers').initializer;
    ensure(ts.isArrayLiteralExpression(headers));
    if (headers.elements.length !== expectedHeaders.size) fail();
    const seen = new Set<string>();
    for (const header of headers.elements) {
      ensure(ts.isObjectLiteralExpression(header));
      if (header.properties.length !== 2) fail();
      const key = assignment(header, 'key').initializer;
      const value = assignment(header, 'value').initializer;
      ensure(ts.isStringLiteral(key) && ts.isStringLiteral(value));
      if (seen.has(key.text) || expectedHeaders.get(key.text) !== value.text) fail();
      seen.add(key.text);
    }
  }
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
    readdirSync(src).some((name) => !['app', 'server', 'worker', 'view', 'proxy.ts'].includes(name))
  )
    fail();
  const interactive = readdirSync(src).includes('proxy.ts');
  if (interactive) verifyHome(root, fail);
  // The shared data contract is inert. Any runtime change needs a fresh review.
  if (!interactive && readdirSync(src).includes('view')) {
    const view = join(src, 'view');
    if (!lstatSync(view).isDirectory() || readdirSync(view).join() !== 'contracts.ts') fail();
    const file = join(view, 'contracts.ts');
    if (
      !lstatSync(file).isFile() ||
      createHash('sha256').update(readFileSync(file)).digest('hex') !==
        '8726cd60bd00cd2191c23b714aedd3bbe4a7ad0abdf0ae311ce43c6159874272'
    )
      fail();
  }
  if (
    !interactive &&
    (!lstatSync(app).isDirectory() || readdirSync(app).sort().join() !== 'layout.tsx,page.tsx')
  )
    fail();
  for (const file of interactive
    ? ['next.config.ts']
    : ['next.config.ts', 'src/app/layout.tsx', 'src/app/page.tsx']) {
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
    if (file === 'next.config.ts') inspectConfig(source);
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
