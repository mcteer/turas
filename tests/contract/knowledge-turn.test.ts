import { test } from 'node:test';
import { inspectSearch } from '../integration/knowledge-search.ts';

test('exact keys, stable ties, scope reservation, revision and byte limits', inspectSearch);
