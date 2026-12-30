// The supervisor starts this process only in the network-isolated VIEW
// container. Deny even the optional catalog fetch during eve compilation.
globalThis.fetch = async () => {
  throw Error('offline rehearsal');
};
const { withSkillServer } = await import('./run-channel.ts');
await withSkillServer(
  3002,
  () =>
    new Promise<void>((resolve) => {
      process.once('SIGTERM', () => resolve());
    }),
);

export {};
