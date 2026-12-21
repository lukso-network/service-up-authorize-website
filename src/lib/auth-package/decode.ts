import type { AuthorizationPackage } from '@/types/auth-package';
import { checkControllerFormat } from '@/lib/controller/validate';

/**
 * Simple checksum for validation
 */
function calculateChecksum(data: string): string {
  let hash = 0;
  for (let i = 0; i < data.length; i++) {
    const char = data.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(16).padStart(8, '0');
}

/**
 * Validate an address format
 */
function isValidAddress(address: string): address is `0x${string}` {
  return /^0x[a-fA-F0-9]{40}$/.test(address);
}

/**
 * The network-free controller checks (shared validator): refuses the zero address and a
 * controller equal to the profile. The contract check runs on the /authorize page.
 */
function isAcceptableController(profileAddress: string, controllerAddress: string): boolean {
  const check = checkControllerFormat(controllerAddress, profileAddress);
  if (!check.ok) console.error('Invalid controller in authorization link:', check.reason);
  return check.ok;
}

function isNetwork(value: unknown): value is 'mainnet' | 'testnet' {
  return value === 'mainnet' || value === 'testnet';
}

/** A short display text (the requesting app's name). */
function isShortText(value: unknown, max = 64): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

/**
 * Decode an authorization package from URL parameters
 */
export function decodeAuthPackage(
  encoded: string,
  checksum: string
): AuthorizationPackage | null {
  try {
    const json = atob(encoded);
    
    // Validate checksum
    const expectedChecksum = calculateChecksum(json);
    if (expectedChecksum !== checksum) {
      console.error('Checksum mismatch');
      return null;
    }
    
    const data = JSON.parse(json);
    
    // Validate required fields
    if (!data.version || !data.profileAddress || !data.controllerAddress) {
      console.error('Missing required fields');
      return null;
    }
    
    // Validate addresses
    if (!isValidAddress(data.profileAddress) || !isValidAddress(data.controllerAddress)) {
      console.error('Invalid address format');
      return null;
    }
    if (!isAcceptableController(data.profileAddress, data.controllerAddress)) return null;

    // An unknown network is refused, never treated as mainnet
    if (!isNetwork(data.network)) {
      console.error('Invalid network');
      return null;
    }

    if (!data.targetApp || !isShortText(data.targetApp.name)) {
      console.error('Invalid app name');
      return null;
    }
    
    return data as AuthorizationPackage;
  } catch (error) {
    console.error('Error decoding auth package:', error);
    return null;
  }
}

/**
 * Decode a compact authorization code (from QR)
 */
export function decodeCompactCode(code: string): AuthorizationPackage | null {
  try {
    const json = atob(code);
    const compact = JSON.parse(json);
    
    // Map compact format back to full format
    const authPackage: AuthorizationPackage = {
      version: compact.v,
      profileAddress: compact.p,
      controllerAddress: compact.c,
      requestedPermissions: compact.r,
      network: compact.n === 'm' ? 'mainnet' : 'testnet',
      timestamp: compact.t,
      targetApp: {
        name: compact.a,
      },
    };
    
    // Validate addresses
    if (!isValidAddress(authPackage.profileAddress) || 
        !isValidAddress(authPackage.controllerAddress)) {
      console.error('Invalid address format');
      return null;
    }
    if (!isAcceptableController(authPackage.profileAddress, authPackage.controllerAddress)) return null;
    
    return authPackage;
  } catch (error) {
    console.error('Error decoding compact code:', error);
    return null;
  }
}

/**
 * Extract auth package from URL search params.
 * Supports both the new plain-text format (?profile=...&controller=...&network=...)
 * and the legacy base64 format (?data=...&cs=...) for backward compatibility.
 */
export function extractAuthPackageFromURL(url: URL | string): AuthorizationPackage | null {
  const urlObj = typeof url === 'string' ? new URL(url) : url;
  
  // New plain-text format: ?profile=0x...&controller=0x...&network=mainnet
  const profile = urlObj.searchParams.get('profile');
  const controller = urlObj.searchParams.get('controller');
  const network = urlObj.searchParams.get('network');
  
  if (profile && controller) {
    if (!isValidAddress(profile) || !isValidAddress(controller)) {
      console.error('Invalid address format in URL params');
      return null;
    }
    if (!isAcceptableController(profile, controller)) return null;
    
    // A present but unknown network is refused; a missing one keeps the original default (mainnet)
    if (network !== null && !isNetwork(network)) {
      console.error('Invalid network in URL params');
      return null;
    }
    const validNetwork = network === 'testnet' ? 'testnet' : 'mainnet';
    
    return {
      version: 1,
      profileAddress: profile as `0x${string}`,
      controllerAddress: controller as `0x${string}`,
      requestedPermissions: '0x0',
      network: validNetwork,
      timestamp: Date.now(),
      targetApp: {
        name: 'UP Authorize App',
        url: urlObj.origin,
      },
    };
  }
  
  // Legacy base64 format: ?data=...&cs=...
  const encoded = urlObj.searchParams.get('data');
  const checksum = urlObj.searchParams.get('cs');
  
  if (encoded && checksum) {
    return decodeAuthPackage(encoded, checksum);
  }
  
  return null;
}
