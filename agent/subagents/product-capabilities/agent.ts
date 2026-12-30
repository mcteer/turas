import { defineAgent } from 'eve';
import { mockModel } from 'eve/evals';
import { createMaxStepsHarness } from 'eve/experimental/harness';
import { childReply } from '../../../src/server/run-children.ts';

export default defineAgent({
  description: 'Product Capabilities controlled coverage fixture. No research or external access.',
  defaultTools: false,
  tool: false,
  experimental: { harness: createMaxStepsHarness(1) },
  model: mockModel(async ({ lastUserMessage, tools, toolResults }) => {
    if (tools.length || toolResults.length) return 'blocked';
    return childReply('product-capabilities', lastUserMessage);
  }),
});
