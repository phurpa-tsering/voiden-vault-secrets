/**
 * The operating system's keychain, through the tools each OS ships. No native
 * modules, so nothing to rebuild for Electron.
 *
 *   macOS    security find-generic-password -s <service> [-a <account>] -g
 *            (-w prints non-ASCII and multi-line passwords as hex with no marker, so
 *            a hex-looking password can't be told from one; -g can.)
 *   Linux    secret-tool lookup service <service> [account <account>]   (libsecret)
 *   Windows  PowerShell, reading the Credential Manager entry named <service>
 *
 * Reference: {{keychain.service}} or {{keychain.service#account}}.
 */

import { SecretError } from '../http';
import type { Provider, ProviderContext } from './types';

const TIMEOUT_MS = 20_000;

// Reads one generic credential. The target comes from the environment, never
// from the script text, so a reference can't inject PowerShell. Prints the
// credential's user name on the first line and the secret after it.
export const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class VoidenCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr credential);
  public static string Read(string target) {
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      string secret = c.CredentialBlobSize > 0 ? Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2) : "";
      return c.UserName + "\\n" + secret;
    } finally { CredFree(ptr); }
  }
}
"@
$result = [VoidenCred]::Read($env:VOIDEN_KEYCHAIN_TARGET)
if ($null -eq $result) { exit 44 }
[Console]::Out.Write($result)
`;

/**
 * `security -g` writes `password: "text"` for plain passwords and
 * `password: 0x<hex>  "approximation"` for everything else (non-ASCII,
 * newlines, backslashes). Returns the exact password, or undefined.
 */
export function parseSecurityPassword(stderr: string): string | undefined {
  const line = stderr.match(/^password: (.*)$/m)?.[1];
  if (line === undefined) return undefined;
  if (line.trim() === '') return ''; // an empty password prints as a bare "password:"
  const hex = line.match(/^0x([0-9A-Fa-f]*)(?:\s|$)/);
  if (hex) return Buffer.from(hex[1], 'hex').toString('utf8');
  const quoted = line.match(/^"(.*)"$/);
  return quoted ? quoted[1] : undefined;
}

/** -EncodedCommand takes base64 of UTF-16LE, which avoids every Windows argument-quoting problem. */
export const encodePowerShell = (script: string) => Buffer.from(script, 'utf16le').toString('base64');

export interface KeychainDeps {
  platform: NodeJS.Platform;
}

function notFound(service: string, account: string | undefined, platform: NodeJS.Platform): SecretError {
  const what = account ? `"${service}" for account "${account}"` : `"${service}"`;
  const hint =
    platform === 'linux'
      ? ' Entries must carry the attributes `service` (and `account`), e.g. `secret-tool store --label=x service NAME account USER`.'
      : '';
  return new SecretError(`No keychain entry ${what} found.${hint}`, undefined, 'not-found');
}

function missingTool(platform: NodeJS.Platform): SecretError {
  if (platform === 'linux') return new SecretError('secret-tool not found — install libsecret-tools (Debian/Ubuntu) or libsecret (Fedora/Arch).', undefined, 'tool-missing');
  if (platform === 'win32') return new SecretError("Couldn't run PowerShell to read the Credential Manager.", undefined, 'tool-missing');
  return new SecretError("Couldn't run the macOS `security` tool.", undefined, 'tool-missing');
}

export function createKeychainProvider(deps: KeychainDeps): Provider {
  const { platform } = deps;

  async function run(ctx: ProviderContext, file: string, args: string[], env?: Record<string, string>) {
    try {
      return await ctx.exec(file, args, { timeoutMs: TIMEOUT_MS, env });
    } catch (error: any) {
      if (error?.code === 'ENOENT') throw missingTool(platform);
      throw new SecretError(`Couldn't read the keychain (${error?.message ?? error}).`);
    }
  }

  const stripNewline = (value: string) => value.replace(/\r?\n$/, '');

  async function read(ctx: ProviderContext, service: string, account?: string): Promise<string> {
    if (platform === 'darwin') {
      const result = await run(ctx, 'security', ['find-generic-password', '-s', service, ...(account ? ['-a', account] : []), '-g']);
      if (result.code === 44 || /could not be found/i.test(result.stderr)) throw notFound(service, account, platform);
      if (result.code !== 0) {
        if (/User interaction is not allowed|denied|cancel/i.test(result.stderr)) {
          throw new SecretError('macOS did not allow Voiden to read this keychain entry. Choose "Always Allow" when asked, or unlock the keychain.');
        }
        throw new SecretError(`macOS keychain read failed${result.stderr.trim() ? `: ${result.stderr.trim().split('\n')[0]}` : '.'}`);
      }
      const password = parseSecurityPassword(result.stderr);
      if (password === undefined) throw new SecretError(`The macOS keychain entry "${service}" has no readable password.`);
      if (password === '') throw new SecretError(`The macOS keychain entry "${service}" has an empty password.`);
      return password;
    }

    if (platform === 'win32') {
      const result = await run(ctx, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(WINDOWS_SCRIPT)], {
        VOIDEN_KEYCHAIN_TARGET: service,
      });
      if (result.code === 44) throw notFound(service, account, platform);
      if (result.code !== 0) throw new SecretError(`Credential Manager read failed${result.stderr.trim() ? `: ${result.stderr.trim().split('\n')[0]}` : '.'}`);
      const nl = result.stdout.indexOf('\n');
      const user = (nl === -1 ? result.stdout : result.stdout.slice(0, nl)).replace(/\r$/, '');
      const secret = nl === -1 ? '' : result.stdout.slice(nl + 1);
      if (account && user !== account) throw notFound(service, account, platform);
      return secret;
    }

    // Linux and other Unix: libsecret.
    const result = await run(ctx, 'secret-tool', ['lookup', 'service', service, ...(account ? ['account', account] : [])]);
    // secret-tool exits 1 with no output when nothing matches.
    if (result.code === 1 && !result.stderr.trim()) throw notFound(service, account, platform);
    if (result.code !== 0) throw new SecretError(`secret-tool failed${result.stderr.trim() ? `: ${result.stderr.trim().split('\n')[0]}` : '.'}`);
    return stripNewline(result.stdout);
  }

  return {
    async resolve(key, ctx) {
      const raw = key.trim();
      const hash = raw.lastIndexOf('#');
      const service = (hash === -1 ? raw : raw.slice(0, hash)).trim();
      const account = hash === -1 ? '' : raw.slice(hash + 1).trim();
      if (!service || (hash !== -1 && !account)) {
        throw new SecretError(`Invalid reference "${raw}" — use {{keychain.service}} or {{keychain.service#account}}.`);
      }
      return ctx.cached(['read', service, account], () => read(ctx, service, account || undefined));
    },

    async test(ctx) {
      if (platform === 'darwin') {
        const result = await run(ctx, 'security', ['list-keychains']);
        if (result.code !== 0) throw new SecretError('The macOS `security` tool failed to list keychains.');
        return { summary: 'macOS Keychain is available', details: [`${result.stdout.split('\n').filter((l) => l.trim()).length} keychains`] };
      }
      if (platform === 'win32') {
        const result = await run(ctx, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()']);
        if (result.code !== 0) throw missingTool(platform);
        return { summary: 'Windows Credential Manager is available', details: [`PowerShell ${result.stdout.trim()}`] };
      }
      // A lookup for a name nobody uses: exit 1 means the tool and the Secret Service work.
      const result = await run(ctx, 'secret-tool', ['lookup', 'service', 'voiden-connection-test']);
      if (result.code !== 0 && result.code !== 1) {
        throw new SecretError(`Secret Service isn't reachable${result.stderr.trim() ? `: ${result.stderr.trim().split('\n')[0]}` : '.'}`);
      }
      return { summary: 'Secret Service is available' };
    },

    // Listing a keychain would trigger an access prompt for every entry, so
    // there is nothing to browse: references are typed by hand.
    async browse() {
      return [];
    },
  };
}
