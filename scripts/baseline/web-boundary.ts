import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

// A new client entry or change to its dependencies requires review of the
// complete web graph. Keep the inert BASE02 graph for rollback qualification.
const homeGraph = {
  'src/app/login/page.tsx': '205c90451c07c7f6aeccdd6de9c624cc73a11a7280086dd15ec40136b63eb27d',
  'src/app/session/route.ts': 'bd2e066877be15a0340ccae5ef905e88e14141f0773d45deebf72b5939ee9446',
  'src/view/password.tsx': '7df6036d1bda7a44958b0b57a190164097abb312a0d6c0ba2a137554ee3a4503',
  'src/view/appearance.tsx': 'a5a7eddbda66d3ccb9cbc31e6ede50979733bb14225d46fb2414f5d7106b9c1d',
  'src/access.ts': '37d2177931064dec8494d97746e9eb1fac9748f9899073ecfbba668efc08952e',
  'src/proxy.ts': '31f3d436c888236c7f0f1afec3e23ff00665654e09891d6af1ea5dbd1c21833c',
  'src/app/page.tsx': '2852be56608db965ac25b723d05aac4f0eb4928a6fd8950e52567ba4066a425c',
  'src/app/layout.tsx': '5e55bae0309ffbf1f47e9d21e73c0e55039c36bad53f76c08372918d28cfac18',
  'src/app/shell.css': '0fa3017afe6214fb4ca3ed73a307f65cefce9a5a45b14bb46787c35eb9d95f6c',
  'src/view/contracts.ts': '06596d3bd0233c644b26b5c667978bf2d723576eba0f5aedfcb879e17b84427d',
  'src/view/shell.tsx': '2ce421bbb01087bf0d048148cac7b5895bfdd76e8d3ba6356c4a5713587ad15e',
  'src/view/sidebar.tsx': '203ccb923fecc86ca350bd5c34533d9090c0e9fce6c15e6225a1fdf49184c7c2',
  'src/app/profile.css': 'a19893700b0cd50bfd4533dd3d2e969339e8979cdac5c3dbc8256f6d949871c2',
  'src/app/customer-profiles/page.tsx':
    '779fb1568e832468a4dcb06136fa3dfc9adea3e78c91ca1d88a9da50127a1e68',
  'src/app/customer-profile-details/page.tsx':
    '779fb1568e832468a4dcb06136fa3dfc9adea3e78c91ca1d88a9da50127a1e68',
  'src/view/profile.tsx': 'e3e63478b63df1b779a144adb52074bb19f54020fe680ba8be4163dfea79c8a7',
  'src/view/milestones.tsx': '0a63a1488cca62c872d91abbacf865b488f18e2e0934161217725917b34f5660',
  'src/view/conversation.tsx': 'bcdc6225af67479dadd6accd0f3d4b98651eb54058986ccc7325a971072c8416',
};

function verifyHome(root: string, fail: () => never) {
  for (const directory of [
    'src/app',
    'src/view',
    'src/app/login',
    'src/app/session',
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
    readdirSync(src).some(
      (name) => !['app', 'server', 'worker', 'view', 'proxy.ts', 'access.ts'].includes(name),
    )
  )
    fail();
  const interactive = readdirSync(src).includes('proxy.ts');
  if (interactive) verifyHome(root, fail);
  else if (readdirSync(src).includes('access.ts')) fail();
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
