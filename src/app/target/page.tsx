'use client';

/**
 * Target Page - "Import to a new device"
 *
 * Creates a new controller key for an existing Universal Profile on this device
 * and produces the link/QR (and the full key address) the profile owner needs
 * to authorize it.
 *
 * Two ways in:
 * - UP Browser Extension, no connection needed (main path): works with a freshly
 *   installed extension that has no profile. The extension is found via EIP-6963,
 *   put on the profile's network, and asked for a new key with up_import.
 * - Connected wallet (connect modal): an extension that already has a profile,
 *   the UP Provider (mini-app), WalletConnect or another wallet.
 *
 * Every controller address is validated (validateControllerAddress) before a
 * link is built: never the zero address, the profile itself, a contract, or an
 * address whose check failed.
 *
 * @module app/target/page
 */

import { useState, useCallback, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { getAddress, type Address } from 'viem';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { StepIndicator } from '@/components/shared/StepIndicator';
import { ProfileCard } from '@/components/wallet/ProfileCard';
import { ProfileSearch } from '@/components/search/ProfileSearch';
import { QRGenerator } from '@/components/migration/QRGenerator';
import { WalletConnector, WalletConnectorCompact } from '@/components/wallet/WalletConnector';
import { ExtensionImportOption } from '@/components/import/ExtensionImportOption';
import { NetworkToggle } from '@/components/import/NetworkToggle';
import { ControllerAddressCard } from '@/components/import/ControllerAddressCard';
import { useWallet } from '@/contexts/WalletContext';
import { useUpExtension } from '@/hooks/useUpExtension';
import { generateAuthorizationLink } from '@/lib/auth-package/encode';
import {
  createKeyWithExtension,
  resolveConnectedController,
  validateCandidate,
  type ControllerResolution,
  type ControllerSource,
} from '@/lib/controller/resolve';
import { shortenAddress } from '@/lib/utils/format';
import { createLogger } from '@/lib/utils/debug';
import { DEFAULT_NETWORK, type NetworkId } from '@/constants/endpoints';
import type { ProfileSearchResult } from '@/types/profile';
import type { AuthorizationPackage } from '@/types/auth-package';

// ============================================================================
// DEBUG LOGGING
// ============================================================================

const logger = createLogger('[TargetPage]');

// ============================================================================
// CONSTANTS & TYPES
// ============================================================================

/** Step definitions for the progress indicator */
const STEPS = [
  { id: 'connect', title: 'Start', description: 'Extension or wallet' },
  { id: 'search', title: 'Search', description: 'Find your profile' },
  { id: 'share', title: 'Share', description: 'Send to authorize' },
];

/** 'extension': UP Browser Extension without a connection; 'wallet': connected through the connect modal */
type ImportMode = 'extension' | 'wallet';

interface ImportResult {
  mode: ImportMode;
  source: ControllerSource;
}

/** A candidate whose contract check could not be read: re-checked without asking the wallet again */
interface PendingCheck {
  candidate: string;
  source: ControllerSource;
  profileAddress: Address;
  network: NetworkId;
  mode: ImportMode;
}

const ERROR_UNSUPPORTED_NETWORK =
  'Your wallet is on a network this page does not support. Switch it to LUKSO or LUKSO Testnet and try again.';

// ============================================================================
// COMPONENT
// ============================================================================

export default function TargetPage() {
  const router = useRouter();
  const {
    address,
    isConnected,
    isConnecting,
    network: walletNetwork,
    connectError,
    walletSource,
    isInMiniAppContext,
    isUpWallet,
    extensionHasNoProfile,
    ensureWalletNetwork,
    requestUpImport,
    disconnect,
  } = useWallet();
  const upExtension = useUpExtension();

  // UI state
  const [step, setStep] = useState(0);
  const [mode, setMode] = useState<ImportMode | null>(null);
  const [searchNetwork, setSearchNetwork] = useState<NetworkId>(DEFAULT_NETWORK);
  const [selectedProfile, setSelectedProfile] = useState<ProfileSearchResult | null>(null);
  const [authPackage, setAuthPackage] = useState<AuthorizationPackage | null>(null);
  const [authLink, setAuthLink] = useState<string>('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const [pendingCheck, setPendingCheck] = useState<PendingCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);

  /** The one network used for search, chain check, validation and the link */
  const activeNetwork: NetworkId | null = mode === 'wallet' ? walletNetwork : searchNetwork;

  // ========================================================================
  // DEBUG LOGGING
  // ========================================================================

  useEffect(() => {
    logger.log('State:', {
      address,
      isConnected,
      isConnecting,
      walletNetwork,
      walletSource,
      connectError,
      isUpWallet,
      isInMiniAppContext,
      extension: upExtension.status,
      mode,
      activeNetwork,
      currentStep: step,
    });
  }, [address, isConnected, isConnecting, walletNetwork, walletSource, connectError, isUpWallet, isInMiniAppContext, upExtension.status, mode, activeNetwork, step]);

  // ========================================================================
  // STEP PROGRESSION
  // ========================================================================

  /** A wallet connected through the connect modal moves on to the search. */
  useEffect(() => {
    if (isConnected && step === 0) {
      logger.log('Wallet connected: continuing in wallet mode');
      setMode('wallet');
      setStep(1);
      setError(null);
    }
  }, [isConnected, step]);

  /** Start the blank-extension path: no connection, the user picks the profile and network. */
  const startExtensionImport = () => {
    setMode('extension');
    setStep(1);
    setError(null);
  };

  const resetSelection = () => {
    setSelectedProfile(null);
    setPendingCheck(null);
    setError(null);
  };

  const handleProfileSelect = useCallback((profile: ProfileSearchResult) => {
    setSelectedProfile(profile);
    setPendingCheck(null);
    setError(null);
  }, []);

  const handleNetworkChange = (network: NetworkId) => {
    setSearchNetwork(network);
    resetSelection();
  };

  /** Back: within the flow, to the start (extension path), or disconnect and go home. */
  const goBack = () => {
    if (step > 1) {
      setStep(step - 1);
      setError(null);
    } else if (step === 1 && mode === 'extension') {
      setStep(0);
      setMode(null);
      resetSelection();
    } else {
      // Step 0 auto-advances when connected, so a connected wallet cannot stay there
      disconnect();
      router.push('/');
    }
  };

  // ========================================================================
  // CONTROLLER RESOLUTION
  // ========================================================================

  /** Apply a resolution: build the package and link for a valid controller, else show the error. */
  function applyResolution(
    resolution: ControllerResolution,
    context: { profileAddress: Address; network: NetworkId; mode: ImportMode }
  ) {
    if (!resolution.ok) {
      logger.error('Controller rejected:', resolution);
      setError(resolution.message);
      setPendingCheck(
        resolution.reason === 'unchecked' && resolution.candidate && resolution.source
          ? { candidate: resolution.candidate, source: resolution.source, ...context }
          : null
      );
      return;
    }

    const pkg: AuthorizationPackage = {
      version: 1,
      profileAddress: context.profileAddress,
      controllerAddress: resolution.controller,
      requestedPermissions: '0x0', // The authorizer selects permissions
      network: context.network,
      timestamp: Date.now(),
      targetApp: {
        name: 'UP Authorize App',
        url: window.location.origin,
      },
    };

    logger.success('Controller resolved:', resolution);
    setPendingCheck(null);
    setError(null);
    setAuthPackage(pkg);
    setAuthLink(generateAuthorizationLink(pkg));
    setResult({ mode: context.mode, source: resolution.source });
    setStep(2);
  }

  const handleGenerateAuth = async () => {
    if (!selectedProfile || !mode) {
      setError('Select your profile first.');
      return;
    }
    if (!activeNetwork) {
      setError(ERROR_UNSUPPORTED_NETWORK);
      return;
    }
    if (mode === 'wallet' && !isConnected) {
      setError('Your wallet disconnected. Connect it again or use the UP Browser Extension.');
      return;
    }

    let profileAddress: Address;
    try {
      profileAddress = getAddress(selectedProfile.id);
    } catch {
      setError('The selected profile has an invalid address.');
      return;
    }

    const context = { profileAddress, network: activeNetwork, mode };
    setIsGenerating(true);
    setError(null);
    setPendingCheck(null);

    try {
      let resolution: ControllerResolution;
      if (mode === 'extension') {
        const provider = upExtension.provider ?? (await upExtension.detect());
        resolution = await createKeyWithExtension({ provider, profileAddress, network: activeNetwork });
      } else {
        resolution = await resolveConnectedController({
          walletKind: isUpWallet ? 'up' : 'eoa',
          profileAddress,
          network: activeNetwork,
          connectedAddress: address,
          ensureNetwork: ensureWalletNetwork,
          requestUpImport: () => requestUpImport(profileAddress),
        });
      }
      applyResolution(resolution, context);
    } catch (err) {
      logger.error('Error generating auth:', err);
      setError('Something went wrong while creating the key. Please try again.');
    } finally {
      setIsGenerating(false);
    }
  };

  /** Re-run only the validation of a key whose network check failed (no new wallet prompt). */
  const handleRecheck = async () => {
    if (!pendingCheck) return;
    setIsGenerating(true);
    setError(null);
    try {
      const resolution = await validateCandidate(
        pendingCheck.candidate,
        pendingCheck.source,
        pendingCheck.profileAddress,
        pendingCheck.network
      );
      applyResolution(resolution, pendingCheck);
    } finally {
      setIsGenerating(false);
    }
  };

  // ========================================================================
  // RENDER HELPERS
  // ========================================================================

  /** Step 0: choose the UP Browser Extension (no connection) or connect a wallet */
  function renderStartStep() {
    // Wallet errors are shown by WalletConnector itself; connect-modal errors (e.g. a blank extension) here
    const shownError = error || connectError;
    return (
      <Card>
        <CardHeader className="text-center">
          <CardTitle>Set Up Your New Device</CardTitle>
          <CardDescription>
            Create a new controller key for your Universal Profile on this device
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col items-center gap-6">
          {!isInMiniAppContext && (
            <>
              <ExtensionImportOption
                status={upExtension.status}
                onStart={startExtensionImport}
                highlight={extensionHasNoProfile}
              />
              <div className="flex w-full max-w-sm items-center gap-3">
                <div className="h-px flex-1 bg-border" />
                <span className="text-xs text-muted-foreground">or connect a wallet</span>
                <div className="h-px flex-1 bg-border" />
              </div>
            </>
          )}

          <WalletConnector size={isInMiniAppContext ? 'lg' : 'default'} variant={isInMiniAppContext ? 'default' : 'outline'} />

          {shownError && (
            <Alert variant="destructive" className="max-w-sm">
              <AlertDescription>{shownError}</AlertDescription>
            </Alert>
          )}

          <p className="text-sm text-muted-foreground text-center max-w-sm">
            {isInMiniAppContext
              ? 'Connect through Universal Everything to use this app as a mini-app'
              : 'Connect a wallet if your extension already has a profile, or to use WalletConnect'}
          </p>
        </CardContent>
      </Card>
    );
  }

  function generateButtonLabel() {
    if (isGenerating) return mode === 'extension' ? 'Confirm in the extension…' : 'Getting controller address…';
    if (mode === 'extension') return 'Create a new key in the UP Browser Extension';
    return isInMiniAppContext ? 'Request Authorization' : 'Generate Authorization Link';
  }

  /** Step 1: find the profile */
  function renderSearchStep() {
    return (
      <Card>
        <CardHeader className="text-center">
          <CardTitle>Find Your Profile</CardTitle>
          <CardDescription>Search for the Universal Profile you want to use on this device</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {mode === 'extension' ? (
            <NetworkToggle value={searchNetwork} onChange={handleNetworkChange} disabled={isGenerating} />
          ) : (
            activeNetwork && (
              <p className="text-center text-sm text-muted-foreground">
                Network: <span className="capitalize">{activeNetwork}</span>
              </p>
            )
          )}

          {activeNetwork ? (
            <ProfileSearch
              key={activeNetwork}
              onSelect={handleProfileSelect}
              network={activeNetwork}
              placeholder="Search by name or paste address..."
            />
          ) : (
            <Alert variant="destructive">
              <AlertDescription>{ERROR_UNSUPPORTED_NETWORK}</AlertDescription>
            </Alert>
          )}

          {selectedProfile && (
            <div className="space-y-4">
              <ProfileCard profile={selectedProfile} selected />

              {mode === 'wallet' && isInMiniAppContext && (
                <div className="flex justify-center">
                  <Badge variant="secondary" className="text-xs">
                    🚀 Direct authorization available via Universal Everything
                  </Badge>
                </div>
              )}

              <Button onClick={handleGenerateAuth} disabled={isGenerating || !activeNetwork} className="w-full">
                {generateButtonLabel()}
              </Button>

              {mode === 'extension' && !isGenerating && (
                <p className="text-xs text-center text-muted-foreground">
                  The extension asks you to confirm and creates a new key for this profile.
                </p>
              )}

              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              {pendingCheck && (
                <Button variant="outline" onClick={handleRecheck} disabled={isGenerating} className="w-full">
                  Check again
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    );
  }

  /** Step 2: the new key, link and QR */
  function renderShareStep() {
    if (!authPackage || !result) return null;

    const keyCard = (
      <ControllerAddressCard
        controllerAddress={authPackage.controllerAddress}
        profileAddress={authPackage.profileAddress}
        network={authPackage.network}
      />
    );

    // Direct request inside Universal Everything (mini-app)
    if (result.mode === 'wallet' && isInMiniAppContext && result.source === 'up_import') {
      return (
        <div className="space-y-6">
          <Card>
            <CardHeader className="text-center">
              <div className="w-16 h-16 rounded-full bg-green-100 dark:bg-green-900/20 flex items-center justify-center mx-auto mb-4">
                <svg className="w-8 h-8 text-green-600 dark:text-green-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              </div>
              <CardTitle>Authorization Requested!</CardTitle>
              <CardDescription>
                The authorization request has been sent to Universal Everything
              </CardDescription>
            </CardHeader>
            <CardContent className="text-center space-y-4">
              <div className="p-4 bg-muted rounded-lg space-y-2">
                <div className="flex items-center justify-between text-sm">
                  <span className="text-muted-foreground">Profile</span>
                  <span className="font-mono">{shortenAddress(authPackage.profileAddress, 8)}</span>
                </div>
              </div>
              <p className="text-sm text-muted-foreground">
                Please complete the authorization in Universal Everything to finish the setup.
              </p>
              <Button onClick={() => router.push('/success')}>Continue</Button>
            </CardContent>
          </Card>
          {keyCard}
        </div>
      );
    }

    return (
      <div className="space-y-6">
        {keyCard}

        {result.source === 'eoa_fallback' && (
          <Alert>
            <AlertDescription>
              Your wallet cannot create a separate key, so its connected address is used as the new controller.
            </AlertDescription>
          </Alert>
        )}

        <QRGenerator authPackage={authPackage} deepLinkUrl={authLink} />

        <Card>
          <CardContent className="pt-6">
            <div className="text-center space-y-4">
              <h3 className="font-semibold">What happens next?</h3>
              <ol className="text-sm text-muted-foreground text-left space-y-2 max-w-md mx-auto">
                <li className="flex gap-2">
                  <span className="font-bold text-primary">1.</span>
                  Send the key address, this QR code or the link to the device or person that can authorize it
                </li>
                <li className="flex gap-2">
                  <span className="font-bold text-primary">2.</span>
                  On that device, open the link and connect the profile
                </li>
                <li className="flex gap-2">
                  <span className="font-bold text-primary">3.</span>
                  <strong>Choose the permissions</strong> for the new key
                </li>
                <li className="flex gap-2">
                  <span className="font-bold text-primary">4.</span>
                  Confirm the transaction. The new key can then use the profile on this device
                </li>
              </ol>

              <div className="pt-4">
                <Button variant="outline" onClick={() => { disconnect(); router.push('/'); }}>
                  Done
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // ========================================================================
  // MAIN RENDER
  // ========================================================================

  return (
    <div className="container mx-auto px-4 py-8 max-w-2xl">
      {/* Header */}
      <div className="flex items-center justify-between mb-8">
        <Button variant="ghost" onClick={goBack}>
          <svg className="w-4 h-4 mr-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
          Back
        </Button>

        <WalletConnectorCompact />
      </div>

      {/* Step Indicator */}
      <StepIndicator steps={STEPS} currentStep={step} className="mb-8" />

      {/* Step Content */}
      {step === 0 && renderStartStep()}
      {step === 1 && renderSearchStep()}
      {step === 2 && renderShareStep()}
    </div>
  );
}
