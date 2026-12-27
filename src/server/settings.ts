// Validating the shape of an owner binding does not admit a target or confer authority.
export function settings(operation: 'idle' | 'storage' = 'idle', storageGrant?: unknown) {
  if (operation === 'idle') return { operation } as const;
  if (
    operation !== 'storage' ||
    !storageGrant ||
    typeof storageGrant !== 'object' ||
    !('run' in storageGrant) ||
    typeof storageGrant.run !== 'string' ||
    !/^[a-z0-9][-a-z0-9]{0,63}$/.test(storageGrant.run) ||
    !('expires' in storageGrant) ||
    typeof storageGrant.expires !== 'number' ||
    !Number.isSafeInteger(storageGrant.expires) ||
    storageGrant.expires <= Date.now()
  )
    throw Error('owner: supply current storageGrant for this operation');
  return { operation, run: storageGrant.run, expires: storageGrant.expires } as const;
}
