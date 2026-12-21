'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { copyToClipboard } from '@/lib/utils/format';

interface ControllerAddressCardProps {
  controllerAddress: string;
  profileAddress: string;
  network: 'mainnet' | 'testnet';
}

/** The new controller key in full, with a copy button, so it can be sent exactly as it is. */
export function ControllerAddressCard({ controllerAddress, profileAddress, network }: ControllerAddressCardProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (await copyToClipboard(controllerAddress)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <Card className="w-full max-w-md mx-auto">
      <CardHeader className="text-center">
        <CardTitle>Your New Controller Key</CardTitle>
        <CardDescription>Send this address, or the link below, to whoever authorizes your new device</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-start gap-2">
          <code
            className="flex-1 break-all rounded-md bg-muted p-3 font-mono text-sm"
            data-testid="controller-address"
          >
            {controllerAddress}
          </code>
          <Button onClick={handleCopy} variant={copied ? 'default' : 'outline'} aria-label="Copy controller address">
            {copied ? 'Copied!' : 'Copy'}
          </Button>
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <dt>Profile</dt>
          <dd className="font-mono break-all">{profileAddress}</dd>
          <dt>Network</dt>
          <dd className="capitalize">{network}</dd>
        </dl>
      </CardContent>
    </Card>
  );
}
