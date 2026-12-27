// Validating the shape of an owner binding does not admit a target or confer authority.
export function settings(operation: 'idle' | 'storage' = 'idle', storageGrant?: unknown) {
  if (operation === 'idle') return { operation } as const;
  const grant = storageGrant && typeof storageGrant === 'object' ? storageGrant : null;
  // Read own data properties only. Prototype values and getters are not owner grants.
  const run = grant && Object.getOwnPropertyDescriptor(grant, 'run')?.value;
  const expires = grant && Object.getOwnPropertyDescriptor(grant, 'expires')?.value;
  if (
    operation !== 'storage' ||
    typeof run !== 'string' ||
    !/^[a-z0-9][-a-z0-9]{0,63}$/.test(run) ||
    typeof expires !== 'number' ||
    !Number.isSafeInteger(expires) ||
    expires <= Date.now()
  )
    throw Error('owner: supply current storageGrant for this operation');
  return { operation, run, expires } as const;
}
