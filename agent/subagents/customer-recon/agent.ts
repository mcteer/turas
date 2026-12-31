import { defineAgent } from 'eve';
import { mockModel } from 'eve/evals';
import { createMaxStepsHarness } from 'eve/experimental/harness';
import { childReply } from '../../../src/server/run-children.ts';

export default defineAgent({
  description:
    'Customer Recon checks synthetic coverage for dated workload and recording evidence. No external access.',
  defaultTools: false,
  tool: false,
  experimental: { harness: createMaxStepsHarness(1) },
  model: mockModel(async ({ lastUserMessage, tools, toolResults }) => {
    if (tools.length || toolResults.length) return 'blocked';
    return childReply('customer-recon', lastUserMessage);
  }),
});
