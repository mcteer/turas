export const tabs = [
  'Overview',
  'Products',
  'Maturity',
  'Engagements',
  'Sentiment',
  'Timeline',
] as const;
export type ViewRequest = { version: 1 } & (
  | { action: 'directory'; cursor?: string }
  | {
      action: 'profile';
      selection: string;
      tab: (typeof tabs)[number];
      period: { from: string; to: string };
    }
  | { action: 'turn'; chat: string; turn: string; text: string; hint?: string }
);
export type DeliveryFact = {
  status: 'recovery-open' | 'recovery-closed';
  observedAt: string;
  proofNeeded: string;
};
export type ViewResult =
  | { status: 'invalid' | 'unavailable' | 'needs_detail' | 'blocked' }
  | {
      status: 'complete' | 'partial';
      items: readonly { selection: string; label: string }[];
      cursor?: string;
    }
  | { status: 'complete' | 'partial'; delivery: readonly DeliveryFact[] }
  | { status: 'complete'; general: string };
export type ViewAdapter = (request: ViewRequest, signal: AbortSignal) => Promise<ViewResult>;
