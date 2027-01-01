import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createAgent, loadAgent } from 'eve/experimental/agent';
import { remotePosture, withPosture } from '../../src/server/run-binding.ts';
import { type Meter, withInference } from '../../src/server/run-inference.ts';
import { deliverySkill } from '../../src/server/run-session.ts';
import type { ViewResult } from '../../src/view/contracts.ts';
import { requireCondition as ensure } from '../integration/run.ts';

// The browser rehearsal sidecar owns the full, separately fingerprinted
// installation. The narrower DATA process never imports this adapter.
export function registeredSkills() {
  ensure(JSON.parse(readFileSync('node_modules/eve/package.json', 'utf8')).version === '1.30.0');
  const names = readdirSync('agent/skills');
  const group = ['execution-explanation', 'engagement-health-and-risk', 'tam-support-guidance'];
  if (group.some((name) => names.includes(name)))
    ensure(names.includes('product-expansion') && group.every((name) => names.includes(name)));
  return names.map((name) => {
    ensure(
      ['customer-posture', 'customer-maturity-journey', 'product-expansion', ...group].includes(
        name,
      ),
    );
    const source = readFileSync(`agent/skills/${name}/SKILL.md`, 'utf8');
    const match =
      /^---\n\ndescription: [^\n]+\nmetadata: \{ owner: ([A-Za-z]+) \}\n---\n([\s\S]+)$/.exec(
        source,
      );
    ensure(match && match[1] === 'Turi' && match[2].trim().length > 0);
    return { name, owner: match[1], body: match[2] };
  });
}

type Read = (send: (result: ViewResult) => void) => Promise<void>;

/** A disposable framework session holds only the synthetic question and a
 * verification status. Product history and grants stay outside model context. */
export async function controlledTurn(
  text: string,
  signal: AbortSignal,
  read: Read,
  send: (result: ViewResult) => void,
) {
  return withInference(
    text,
    signal,
    async () => true,
    () =>
      runProcedure(text, signal, (session, execute) =>
        withPosture(session, signal, read, execute, send),
      ),
  );
}

export function remoteTurn(
  text: string,
  signal: AbortSignal,
  read: () => Promise<'verified' | 'unavailable'>,
  meter: Meter,
) {
  return withInference(text, signal, meter, () =>
    runProcedure(text, signal, (session, execute) => remotePosture(session, signal, read, execute)),
  );
}

async function runProcedure(
  text: string,
  signal: AbortSignal,
  bind: (session: string, execute: () => Promise<boolean>) => Promise<boolean>,
) {
  const registered = registeredSkills();
  const required = deliverySkill(text);
  const sessionId = randomUUID();
  const deliveryId = randomUUID();
  const config = await loadAgent('./agent');
  const agent = createAgent(config, { capabilities: { requestInput: false } });
  const skills: string[] = [];
  let steps = 0;
  let general = false;
  try {
    const verified = await bind(sessionId, async () => {
      const result = await agent.run(text, { sessionId, deliveryId, signal });
      ensure(
        result.status === 'completed' &&
          result.sessionId === sessionId &&
          result.deliveryId === deliveryId &&
          !signal.aborted,
      );
      const { events, pending } = await agent.session(sessionId).snapshot();
      ensure(pending.length === 0);
      const calls = new Map<string, string>();
      let reads = 0;
      for (const event of events) {
        if (event.type === 'model.started') steps++;
        if (event.type === 'call.requested') {
          const { capability, callId } = event.data;
          ensure(!calls.size && reads === 0);
          if (capability.kind === 'skill')
            ensure(
              required
                ? capability.name === required
                : ['customer-posture', 'customer-maturity-journey'].includes(capability.name),
            );
          else
            ensure(
              capability.kind === 'tool' && capability.name === 'posture' && skills.length > 0,
            );
          calls.set(callId, capability.name);
        }
        if (event.type === 'call.settled') {
          const { callId, outcome, output } = event.data;
          const name = calls.get(callId);
          ensure(name && outcome === 'completed');
          calls.delete(callId);
          if (name === 'posture') {
            ensure(output === 'verified');
            reads++;
          } else {
            ensure(
              typeof output === 'string' &&
                output.trim() === registered.find((item) => item.name === name)?.body.trim() &&
                !skills.includes(name),
            );
            skills.push(name);
          }
        }
      }
      ensure(calls.size === 0 && steps === skills.length + reads + 1 && steps <= 4);
      general = result.reply === 'general' && !skills.length && !reads;
      return result.reply === 'verified' && skills.length > 0 && reads === 1;
    });
    return { verified, general, skills, steps };
  } finally {
    await agent.close();
  }
}
