import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { requestCoverage } from '../../src/server/run-children.ts';

export default defineTool({
  description:
    'Check the parent-approved synthetic work order. Only report its verification status.',
  inputSchema: z.strictObject({}),
  async execute(_input, { session }) {
    return requestCoverage(session.id);
  },
});
