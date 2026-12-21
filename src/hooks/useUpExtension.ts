'use client';

import { useCallback, useEffect, useState } from 'react';
import { findUpExtensionProvider, type Eip1193Provider } from '@/lib/wallet/upExtension';

export type UpExtensionStatus = 'detecting' | 'found' | 'missing';

/**
 * Detects the UP Browser Extension (EIP-6963 rdns `cloud.universalprofile`, else `window.lukso`).
 * Works without any wallet connection, so it also finds a blank extension without a profile.
 */
export function useUpExtension() {
  const [provider, setProvider] = useState<Eip1193Provider | null>(null);
  const [status, setStatus] = useState<UpExtensionStatus>('detecting');

  const detect = useCallback(async (): Promise<Eip1193Provider | null> => {
    const found = await findUpExtensionProvider();
    setProvider(found);
    setStatus(found ? 'found' : 'missing');
    return found;
  }, []);

  useEffect(() => {
    let active = true;
    findUpExtensionProvider().then((found) => {
      if (!active) return;
      setProvider(found);
      setStatus(found ? 'found' : 'missing');
    });
    return () => {
      active = false;
    };
  }, []);

  return { provider, status, detect };
}
