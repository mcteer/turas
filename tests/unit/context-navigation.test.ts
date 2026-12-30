import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { Navigation } from '../../src/view/sidebar.tsx';

test('only an authorized Admin sees the current pending count', async (t) => {
  const path = new URL('../../src/view/sidebar.tsx', import.meta.url);
  const hook = registerHooks({
    load(url, context, next) {
      if (url !== path.href) return next(url, context);
      return {
        format: 'module',
        shortCircuit: true,
        source: ts.transpileModule(readFileSync(path, 'utf8'), {
          compilerOptions: {
            jsx: ts.JsxEmit.ReactJSX,
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ESNext,
          },
        }).outputText,
      };
    },
  });
  t.after(() => hook.deregister());
  const { Sidebar } = await import('../../src/view/sidebar.tsx');
  function render(role: string, pendingContext?: number, allowed = true) {
    const navigation: Navigation = {
      account: { role, name: 'Reviewer', initials: 'R' },
      items: allowed ? ['Context Management', 'Staffing'] : ['Staffing'],
      threads: [],
      pendingContext,
      select() {},
      open() {},
      archive() {},
      settings() {},
    };
    return renderToStaticMarkup(createElement(Sidebar, { navigation, query: '' }));
  }
  for (const html of [render('User', 4), render('Partner', 4), render('Admin', 4, false)]) {
    assert.doesNotMatch(html, /Context Management|cmPendingCount|pending review/);
    assert.match(html, /Staffing/);
  }
  for (const count of [undefined, 0, -1, 1.2, Infinity]) {
    const html = render('Admin', count);
    assert.match(html, /Context Management/);
    assert.doesNotMatch(html, /cmPendingCount|pending review/);
  }
  assert.match(render('Admin', 1), /Context Management, 1 submission pending review/);
  assert.match(render('Admin', 7), /Context Management, 7 submissions pending review/);
  assert.match(render('Admin', 7), /id="cmPendingCount">7<\/span>/);
});
