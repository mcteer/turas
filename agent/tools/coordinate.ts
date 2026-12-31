import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { requestCoverage } from '../../src/server/run-children.ts';

export default defineTool({
  description:
    'Verify the parent-approved synthetic work order. Return verification status only. No search or link access.',
  inputSchema: z.strictObject({}),
  async execute(_input, { session }) {
    return requestCoverage(session.id);
  },
});
