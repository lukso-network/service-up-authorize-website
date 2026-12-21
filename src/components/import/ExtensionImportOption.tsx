'use client';

import { Button } from '@/components/ui/button';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { UP_EXTENSION_INSTALL_URL } from '@/lib/wallet/upExtension';
import type { UpExtensionStatus } from '@/hooks/useUpExtension';

interface ExtensionImportOptionProps {
  status: UpExtensionStatus;
  onStart: () => void;
  /** Highlight the option (e.g. the extension refused to connect because it has no profile) */
  highlight?: boolean;
}

/**
 * Primary action on /target: create a new key in the UP Browser Extension.
 * Needs no wallet connection, so it works with a freshly installed extension that has no profile.
 */
export function ExtensionImportOption({ status, onStart, highlight = false }: ExtensionImportOptionProps) {
  if (status === 'detecting') {
    return (
      <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
        <LoadingSpinner size="sm" />
        Looking for the UP Browser Extension…
      </div>
    );
  }

  if (status === 'missing') {
    return (
      <div className="w-full max-w-sm rounded-lg border border-dashed p-4 text-center space-y-2" data-testid="extension-install-hint">
        <p className="text-sm font-medium">UP Browser Extension not found</p>
        <p className="text-xs text-muted-foreground">
          Install it from{' '}
          <a
            href={UP_EXTENSION_INSTALL_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline underline-offset-4"
          >
            universalprofile.app
          </a>
          , set a password, then reload this page. You don&apos;t need to create a profile.
        </p>
      </div>
    );
  }

  return (
    <div
      className={`w-full max-w-sm space-y-2 text-center ${highlight ? 'rounded-lg ring-2 ring-primary p-3' : ''}`}
    >
      <Button onClick={onStart} size="lg" className="w-full">
        Create a new key in the UP Browser Extension
      </Button>
      <p className="text-xs text-muted-foreground">
        Works with a new extension that has no profile yet. No connection needed.
      </p>
    </div>
  );
}
