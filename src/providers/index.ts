/** Every provider, wired to this machine. Used by the app and by voiden-runner. */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAwsProvider } from './aws';
import { bitwardenProvider } from './bitwarden';
import { dopplerProvider } from './doppler';
import { createInfisicalProvider } from './infisical';
import { createKeepassProvider, keepassCliCandidates } from './keepass';
import { createKeychainProvider } from './keychain';
import { createOnePasswordProvider, opCliCandidates } from './onepassword';
import { vaultProvider } from './vault';

export const expandPath = (p: string) => path.resolve(p.trim().replace(/^~(?=$|[\\/])/, os.homedir()));

const firstExisting = (candidates: string[], fallback: string) => candidates.find((p) => fs.existsSync(p)) ?? fallback;

export function createProviders() {
  return {
    vault: vaultProvider,
    doppler: dopplerProvider,
    infisical: createInfisicalProvider(),
    bitwarden: bitwardenProvider,
    keepass: createKeepassProvider({
      expandPath,
      findCli: () => firstExisting(keepassCliCandidates(process.platform, process.env), 'keepassxc-cli'),
    }),
    keychain: createKeychainProvider({ platform: process.platform }),
    onepassword: createOnePasswordProvider({
      expandPath,
      findCli: () => firstExisting(opCliCandidates(process.platform, process.env), 'op'),
    }),
    aws: createAwsProvider({
      now: () => new Date(),
      expandPath,
      findCli: () => firstExisting(['/opt/homebrew/bin/aws', '/usr/local/bin/aws', '/usr/bin/aws'], 'aws'),
    }),
  };
}
