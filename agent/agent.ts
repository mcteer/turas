import { defineAgent } from 'eve';
import { mockModel } from 'eve/evals';
import { createMaxStepsHarness } from 'eve/experimental/harness';
import { controlledCall } from '../src/server/run-inference.ts';

// Controlled routing fixture only. No fallback to a network provider. Mount
// the step ceiling around eve's loader so the declared skills remain usable.
export default defineAgent({
  defaultTools: false,
  tool: false,
  experimental: { harness: createMaxStepsHarness(4) },
  model: mockModel(({ lastUserMessage, tools, toolResults }) =>
    controlledCall(lastUserMessage, toolResults.length, () => {
      if (
        !lastUserMessage ||
        tools.length !== 3 ||
        !tools.every((t) => ['eve__skill', 'posture', 'coordinate'].includes(t.name)) ||
        toolResults.some((r) => r.isError)
      )
        return 'blocked';
      if (lastUserMessage === 'Evaluate the controlled expansion.') {
        if (!toolResults.length)
          return { toolCalls: [{ name: 'eve__skill', input: { name: 'product-expansion' } }] };
        if (toolResults[0].name !== 'eve__skill') return 'blocked';
        if (toolResults.length === 1) return { toolCalls: [{ name: 'coordinate', input: {} }] };
        return toolResults.length === 2 &&
          toolResults[1].name === 'coordinate' &&
          toolResults[1].output === 'verified'
          ? 'verified'
          : 'blocked';
      }
      if (lastUserMessage === 'Check the controlled work order.') {
        if (!toolResults.length) return { toolCalls: [{ name: 'coordinate', input: {} }] };
        return toolResults.length === 1 &&
          toolResults[0].name === 'coordinate' &&
          toolResults[0].output === 'verified'
          ? 'verified'
          : 'blocked';
      }
      const skills: string[] = [];
      if (/\b(brief|changed|owner|runs|what about)\b/i.test(lastUserMessage))
        skills.push('customer-posture');
      if (/\b(maturity|proof|missing)\b/i.test(lastUserMessage))
        skills.push('customer-maturity-journey');
      if (!skills.length)
        return /^what is (?:a )?rollback\??$|^explain HTTP caching\.?$/i.test(lastUserMessage)
          ? 'general'
          : 'blocked';
      const name = skills[toolResults.length];
      if (name) return { toolCalls: [{ name: 'eve__skill', input: { name } }] };
      if (toolResults.length === skills.length)
        return { toolCalls: [{ name: 'posture', input: {} }] };
      const last = toolResults.at(-1);
      return last?.name === 'posture' && last.output === 'verified' ? 'verified' : 'blocked';
    }),
  ),
});
