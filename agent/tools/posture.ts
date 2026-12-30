import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { boundPosture } from '../../src/server/run-binding.ts';

/** Accept no target or caller from the model. The isolated host owns both. */
export default defineTool({
  description: 'Request the current authorized posture. Only the server may release evidence.',
  inputSchema: z.strictObject({}),
  async execute(_input, { session }) {
    return boundPosture(session.id);
  },
});
