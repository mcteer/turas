import { defineAgent } from 'eve';
import { mockModel } from 'eve/evals';
import { createMaxStepsHarness } from 'eve/experimental/harness';
import { childReply } from '../../../src/server/run-children.ts';

export default defineAgent({
  description: 'Best Practices controlled coverage fixture. No research or external access.',
  defaultTools: false,
  tool: false,
  experimental: { harness: createMaxStepsHarness(2) },
  model: mockModel(async ({ lastUserMessage, tools, toolResults }) => {
    if (
      tools.length !== 1 ||
      tools[0].name !== 'eve__skill' ||
      lastUserMessage !== 'Inspect synthetic coverage.'
    )
      return 'blocked';
    if (!toolResults.length)
      return { toolCalls: [{ name: 'eve__skill', input: { name: 'governed-learning' } }] };
    if (toolResults.length !== 1 || toolResults[0].isError || toolResults[0].name !== 'eve__skill')
      return 'blocked';
    return childReply('best-practices', lastUserMessage);
  }),
});
