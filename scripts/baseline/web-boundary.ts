import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

// A new client entry or change to its dependencies requires review of the
// complete web graph. Keep the inert BASE02 graph for rollback qualification.
const homeGraph = {
  'src/app/public-research/embedding.ts':
    '78a9da68ebfa5a0463f78f0f3b61000eb032b96f4db18374549416ab901d87e4',
  'src/app/public-research/retrieve.ts':
    '315a6b22fe584eccfcedbbf900b8b41091276700e33fa3e3894df7601f0fc83e',
  'src/app/public-research/history.ts':
    '9f890080d33bef4b53f50d0e6d5e18769c2971246c98735149f924c49244393e',
  'src/view/manage-chat.tsx': 'c78625049551234397c95ec95273314ff9266a8ac39e2750f93f539af84a8785',
  'src/app/public-research/route.ts':
    'fd5f9b81c2274f16d96942f9424ad05afb74a12e0c4c46d839a480bfeb6534d5',
  'src/app/public-research/search.ts':
    '40db506967d5f32aa8b073c91c9cda3c33d7b29caa8a5636a65236f871188df6',
  'src/view/public-companies.ts':
    'b6baa28bd85611df75b8dd38d1a159a11fb57b21e0017136b2c367afd86f2b74',
  'src/view/public-reports.tsx': '65d5f440e4d21e08cf7224e8fa6255f73e33fabd62fee2f9de4df90ac09cc515',

  'src/app/current-engagements/page.tsx':
    '779fb1568e832468a4dcb06136fa3dfc9adea3e78c91ca1d88a9da50127a1e68',
  'src/app/engagement-details/page.tsx':
    '779fb1568e832468a4dcb06136fa3dfc9adea3e78c91ca1d88a9da50127a1e68',
  'src/view/engagements.tsx': '4a685f1763d320d8f43d300f46f81493947d68e631d04e533c7524933c3dac7e',
  'src/app/login/page.tsx': '205c90451c07c7f6aeccdd6de9c624cc73a11a7280086dd15ec40136b63eb27d',
  'src/app/session/route.ts': 'fa7dc4ac01903bc384b944dbc1def48cb98ac2326a97e283dae029a433aa190d',
  'src/view/password.tsx': '7df6036d1bda7a44958b0b57a190164097abb312a0d6c0ba2a137554ee3a4503',
  'src/view/appearance.tsx': 'a5a7eddbda66d3ccb9cbc31e6ede50979733bb14225d46fb2414f5d7106b9c1d',
  'src/access.ts': '5672077012e1e34a953673608efc8225a29942a9b4eb7d1533cc9618eaf2a4a3',
  'src/proxy.ts': 'b681b0faef59b28bb208919506c423d49c7f3f9d17ae701e7d1a2dbdba72b24f',
  'src/app/page.tsx': 'b6f0f3d68ba358a4e10e76410f2fa732ee9f4cc2c4a970483ad087d05a25fd96',
  'src/app/layout.tsx': '5e55bae0309ffbf1f47e9d21e73c0e55039c36bad53f76c08372918d28cfac18',
  'src/app/shell.css': 'a54e3b9783e866ab0af3225537a097765471bfde3f48296fdb0d4cb2f9cf3047',
  'src/view/contracts.ts': '60456813291ffb49bbdc817a12bbd2fc23468473fe8609c404a2cf0e78147b4d',
  'src/view/shell.tsx': 'f5fd6e12f522b249a67ffbd62e5c6666d19e825d9e62c0232ea22361b6dca416',
  'src/view/sidebar.tsx': 'e3720e65a97ff657328148b2b4bb16c0b77178e9a7f0f9871718641113d09ef4',
  'src/app/profile.css': 'a618f71347d123e3f11972d00e8f8a26a6fc218182f3d210bd7aacac4177c416',
  'src/app/customer-profiles/page.tsx':
    '779fb1568e832468a4dcb06136fa3dfc9adea3e78c91ca1d88a9da50127a1e68',
  'src/app/customer-profile-details/page.tsx':
    '779fb1568e832468a4dcb06136fa3dfc9adea3e78c91ca1d88a9da50127a1e68',
  'src/view/profile.tsx': '729b3725deea191835340753a8491b86c3d52b2af14c87b0e7eeeb1c0f081811',
  'src/view/milestones.tsx': 'bd42ba055a90e124837534ebfbb5ad529c05f76518f71432eb7228598fe1417c',
  'src/view/conversation.tsx': 'a132d340ce762d5174d6c2f150bbaffffe898e4ba3d4452822de68a7c0fff323',
};

function verifyHome(root: string, fail: () => never) {
  for (const directory of [
    'src/app',
    'src/view',
    'src/app/public-research',
    'src/app/login',
    'src/app/session',
    'src/app/current-engagements',
    'src/app/engagement-details',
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
