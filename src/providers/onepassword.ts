/**
 * 1Password, through the `op` CLI. It covers every way op can sign in:
 * the desktop app integration, a service account (OP_SERVICE_ACCOUNT_TOKEN,
 * for CI) and a Connect server (OP_CONNECT_HOST + OP_CONNECT_TOKEN).
 * Credentials reach op through its environment, never the command line.
 *
 *   op read -n op://<vault>/<item>/[<section>/]<field>
 *   op vault list --format json       (test, browse)
 *   op item list --vault V --format json
 *   op item get ITEM --vault V --format json   (field names only)
 *
 * Reference: {{op.vault/item/field}}
 */

import { SecretError } from '../http';
import type { BrowseEntry } from '../types';
import type { Provider, ProviderContext } from './types';

const TIMEOUT_MS = 30_000;

/** Where 1Password installs its CLI; the first that exists wins, else PATH. */
export function opCliCandidates(platform: string, env: Record<string, string | undefined>): string[] {
  if (platform === 'darwin') return ['/opt/homebrew/bin/op', '/usr/local/bin/op'];
  if (platform === 'win32') {
    return [
      `${env.LOCALAPPDATA ?? ''}\\Microsoft\\WinGet\\Links\\op.exe`,
      `${env.ProgramFiles ?? 'C:\\Program Files'}\\1Password CLI\\op.exe`,
    ];
  }
  return ['/usr/bin/op', '/usr/local/bin/op', '/snap/bin/op'];
}

function describeFailure(stderr: string, reference?: string): string {
  const text = stderr.trim();
  const first = text.split('\n')[0].replace(/^\[ERROR\]\s+\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d\s*/, '');
  if (/isn't a vault|vault .* not found|could not find vault/i.test(text)) return `1Password: ${first}`;
  if (/isn't an item|item .* not found|could not find item/i.test(text)) return `1Password: ${first}`;
  if (/isn't a field|field .* not found|could not find field/i.test(text)) return `1Password: ${first}`;
  if (/not signed in|no accounts configured|sign in|authorization prompt dismissed|session expired/i.test(text)) {
    return "1Password CLI isn't signed in. Turn on the desktop app integration (Settings → Developer), or set a service account token in Vault Secrets settings or OP_SERVICE_ACCOUNT_TOKEN.";
  }
  if (/invalid.*token|unauthorized|forbidden|401|403/i.test(text)) return `1Password rejected the credentials${first ? ` (${first})` : '.'}`;
  return `op failed${first ? `: ${first}` : '.'}${reference ? ` (${reference})` : ''}`;
}

export interface OnePasswordDeps {
  /** Absolute path of the installed CLI, or "op" to use PATH. */
  findCli(): string;
  expandPath(path: string): string;
}

export function createOnePasswordProvider(deps: OnePasswordDeps): Provider {
  function authEnv(ctx: ProviderContext): Record<string, string> {
    const { serviceAccountToken, connectHost, connectToken, account } = ctx.config;
    const env: Record<string, string> = {};
    if (serviceAccountToken) env.OP_SERVICE_ACCOUNT_TOKEN = serviceAccountToken;
    if (connectHost) env.OP_CONNECT_HOST = connectHost;
    if (connectToken) env.OP_CONNECT_TOKEN = connectToken;
    if (account) env.OP_ACCOUNT = account;
    return env;
  }

  async function run(ctx: ProviderContext, args: string[], reference?: string): Promise<string> {
    const cli = ctx.config.cliPath ? deps.expandPath(ctx.config.cliPath) : deps.findCli();
    let result;
    try {
      result = await ctx.exec(cli, args, { timeoutMs: TIMEOUT_MS, env: authEnv(ctx) });
    } catch (error: any) {
      if (error?.code === 'ENOENT') throw new SecretError('1Password CLI (`op`) not found — install it from https://developer.1password.com/docs/cli/get-started or set its path in Vault Secrets settings.', undefined, 'tool-missing');
      throw new SecretError(`Couldn't run the 1Password CLI (${error?.message ?? error}).`);
    }
    if (result.code !== 0) throw new SecretError(describeFailure(result.stderr || result.stdout, reference));
    return result.stdout;
  }

  async function json<T>(ctx: ProviderContext, args: string[]): Promise<T> {
    const out = await run(ctx, [...args, '--format', 'json']);
    try {
      return JSON.parse(out) as T;
    } catch {
      throw new SecretError('1Password CLI returned something that is not JSON.');
    }
  }

  const listVaults = (ctx: ProviderContext) => ctx.cached(['vaults'], () => json<{ id: string; name: string }[]>(ctx, ['vault', 'list']));
  const listItems = (ctx: ProviderContext, vault: string) =>
    ctx.cached(['items', vault], () => json<{ id: string; title: string; category?: string }[]>(ctx, ['item', 'list', '--vault', vault]));

  return {
    async resolve(key, ctx) {
      const path = key.trim().replace(/^\/+/, '');
      if (path.split('/').filter(Boolean).length < 3) {
        throw new SecretError(`Invalid reference "${key.trim()}" — use {{op.vault/item/field}}.`);
      }
      const reference = `op://${path}`;
      const out = await ctx.cached(['read', reference], () => run(ctx, ['read', '--no-newline', reference], `{{op.${path}}}`));
      return out;
    },

    async test(ctx) {
      const vaults = await json<{ name: string }[]>(ctx, ['vault', 'list']);
      const mode = ctx.config.serviceAccountToken ? 'service account' : ctx.config.connectHost ? 'Connect server' : 'signed-in CLI';
      return { summary: `Connected (${mode})`, details: [`${vaults.length} ${vaults.length === 1 ? 'vault' : 'vaults'}`] };
    },

    async browse(ctx, parent) {
      // Names only: no field value is ever read here.
      if (!parent) {
        return (await listVaults(ctx))
          .map((v): BrowseEntry => ({ id: `vault:${v.name}`, label: v.name, kind: 'folder', lazy: true }))
          .sort((a, b) => a.label.localeCompare(b.label));
      }
      if (parent.startsWith('vault:')) {
        const vault = parent.slice('vault:'.length);
        return (await listItems(ctx, vault))
          .map((i): BrowseEntry => ({ id: `item:${vault}/${i.id}`, label: i.title, kind: 'secret', detail: i.category?.toLowerCase(), lazy: true }))
          .sort((a, b) => a.label.localeCompare(b.label));
      }
      if (parent.startsWith('item:')) {
        const rest = parent.slice('item:'.length);
        const slash = rest.indexOf('/');
        const vault = rest.slice(0, slash);
        const itemId = rest.slice(slash + 1);
        const item = await json<{ title: string; fields?: { id: string; label?: string; section?: { label?: string } }[] }>(ctx, ['item', 'get', itemId, '--vault', vault]);
        return (item.fields ?? [])
          .filter((f) => f.label)
          .map((f): BrowseEntry => ({
            id: `${parent}#${f.id}`,
            label: f.label!,
            kind: 'field',
            detail: f.section?.label,
            reference: `{{op.${vault}/${item.title}/${f.section?.label ? `${f.section.label}/` : ''}${f.label}}}`,
          }));
      }
      return [];
    },
  };
}
