import test from 'node:test';
import { inspectChildren } from '../integration/run-children.ts';

test('only the parent dispatches current, distinct and bounded child work', inspectChildren);
