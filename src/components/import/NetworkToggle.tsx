'use client';

import { Button } from '@/components/ui/button';
import type { NetworkId } from '@/constants/endpoints';

interface NetworkToggleProps {
  value: NetworkId;
  onChange: (network: NetworkId) => void;
  disabled?: boolean;
}

const OPTIONS: { id: NetworkId; label: string }[] = [
  { id: 'mainnet', label: 'Mainnet' },
  { id: 'testnet', label: 'Testnet' },
];

/** Network of the profile to import, used when no wallet is connected. */
export function NetworkToggle({ value, onChange, disabled = false }: NetworkToggleProps) {
  return (
    <div className="flex items-center justify-center gap-2" role="group" aria-label="Network">
      <span className="text-sm text-muted-foreground">Network:</span>
      {OPTIONS.map((option) => (
        <Button
          key={option.id}
          type="button"
          size="sm"
          variant={value === option.id ? 'default' : 'outline'}
          aria-pressed={value === option.id}
          disabled={disabled}
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </Button>
      ))}
    </div>
  );
}
