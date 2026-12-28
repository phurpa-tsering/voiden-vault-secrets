/**
 * AWS Secrets Manager.
 *
 *   Access keys  signed GetSecretValue / ListSecrets calls (SigV4), no SDK.
 *   AWS profile  the `aws` CLI, which also handles SSO, assumed roles and
 *                credential helpers.
 *
 * Reference: {{aws.secret-name}} or {{aws.secret-name#field}}; the field picks
 * one key out of a JSON secret. A secret ARN works in place of the name.
 */

import { baseUrl, requestJson, SecretError } from '../http';
import { pickField } from '../reference';
import { signV4 } from '../sigv4';
import type { BrowseEntry } from '../types';
import type { Provider, ProviderContext } from './types';

const CLI_TIMEOUT_MS = 30_000;

export interface AwsDeps {
  now(): Date;
  /** Absolute path of the installed CLI, or "aws" to use PATH. */
  findCli(): string;
  expandPath(path: string): string;
}

interface SecretValue {
  SecretString?: string;
  SecretBinary?: string;
  Name?: string;
}

function describeError(status: number, body: any): string {
  const type = String(body?.__type ?? body?.Code ?? '').split('#').pop() ?? '';
  const message = body?.message ?? body?.Message ?? '';
  if (type === 'ResourceNotFoundException') return `AWS: secret not found${message ? ` (${message})` : ''}. Check the name and the region.`;
  if (type === 'AccessDeniedException') return `AWS denied access${message ? `: ${message}` : '.'}`;
  if (/UnrecognizedClient|InvalidSignature|SignatureDoesNotMatch|InvalidClientTokenId/.test(type)) return 'AWS rejected the access key — check the key id and secret.';
  if (type === 'ExpiredTokenException') return 'The AWS session token has expired.';
  if (status === 403) return `AWS denied access${message ? `: ${message}` : '.'}`;
  return `AWS Secrets Manager returned ${status}${type ? ` (${type})` : ''}${message ? `: ${message}` : '.'}`;
}

/** Split `name#field`; ARNs contain no `#`, names can't either. */
function splitReference(key: string): { id: string; field?: string } {
  const raw = key.trim();
  const hash = raw.lastIndexOf('#');
  const id = (hash === -1 ? raw : raw.slice(0, hash)).trim();
  const field = hash === -1 ? undefined : raw.slice(hash + 1).trim();
  if (!id || (hash !== -1 && !field)) throw new SecretError(`Invalid reference "${raw}" — use {{aws.secret-name}} or {{aws.secret-name#field}}.`);
  return { id, field };
}

export function createAwsProvider(deps: AwsDeps): Provider {
  const usesCli = (ctx: ProviderContext) => ctx.config.authMethod === 'profile';

  function region(ctx: ProviderContext): string {
    const r = ctx.config.region?.trim();
    if (!r) throw new SecretError('Set the AWS region in Vault Secrets settings, or AWS_REGION in your environment.', undefined, 'not-configured');
    return r;
  }

  async function call<T>(ctx: ProviderContext, action: string, payload: Record<string, unknown>): Promise<T> {
    const r = region(ctx);
    const { accessKeyId, secretAccessKey, sessionToken } = ctx.config;
    if (!accessKeyId || !secretAccessKey) {
      throw new SecretError('Set the AWS access key id and secret in Vault Secrets settings, or AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY in your environment.', undefined, 'not-configured');
    }
    const endpoint = ctx.config.endpoint?.trim();
    const url = endpoint ? `${baseUrl(endpoint, 'AWS endpoint')}/` : `https://secretsmanager.${r}.amazonaws.com/`;
    const body = JSON.stringify(payload);
    const headers = signV4({
      method: 'POST',
      url,
      headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': `secretsmanager.${action}` },
      body,
      region: r,
      service: 'secretsmanager',
      accessKeyId,
      secretAccessKey,
      sessionToken: sessionToken || undefined,
      date: deps.now(),
    });
    // The signed body string goes out unchanged.
    return requestJson(ctx.fetch, url, { method: 'POST', headers, body }, 'AWS Secrets Manager', describeError);
  }

  async function cli<T>(ctx: ProviderContext, args: string[]): Promise<T> {
    const file = ctx.config.cliPath ? deps.expandPath(ctx.config.cliPath) : deps.findCli();
    // `--flag=value` so a value that starts with "-" can never be read as another option.
    const base = ['--output=json', ...(ctx.config.endpoint?.trim() ? [`--endpoint-url=${ctx.config.endpoint.trim()}`] : []), ...(ctx.config.profile ? [`--profile=${ctx.config.profile}`] : []), ...(ctx.config.region ? [`--region=${ctx.config.region}`] : [])];
    let result;
    try {
      result = await ctx.exec(file, ['secretsmanager', ...args, ...base], { timeoutMs: CLI_TIMEOUT_MS });
    } catch (error: any) {
      if (error?.code === 'ENOENT') throw new SecretError('AWS CLI (`aws`) not found — install it, or switch to access keys in Vault Secrets settings.', undefined, 'tool-missing');
      throw new SecretError(`Couldn't run the AWS CLI (${error?.message ?? error}).`);
    }
    if (result.code !== 0) {
      const text = (result.stderr || result.stdout).trim();
      if (/ResourceNotFoundException/.test(text)) throw new SecretError('AWS: secret not found. Check the name and the region.');
      if (/Unable to locate credentials|SSO.*(expired|token)|Token has expired|sso login/i.test(text)) {
        throw new SecretError(`AWS CLI has no valid credentials${ctx.config.profile ? ` for profile "${ctx.config.profile}"` : ''} — run \`aws sso login\` or \`aws configure\`.`);
      }
      throw new SecretError(`aws failed${text ? `: ${text.split('\n').pop()}` : '.'}`);
    }
    try {
      return JSON.parse(result.stdout) as T;
    } catch {
      throw new SecretError('The AWS CLI returned something that is not JSON.');
    }
  }

  const getSecret = (ctx: ProviderContext, id: string): Promise<SecretValue> =>
    usesCli(ctx) ? cli<SecretValue>(ctx, ['get-secret-value', `--secret-id=${id}`]) : call<SecretValue>(ctx, 'GetSecretValue', { SecretId: id });

  async function listNames(ctx: ProviderContext): Promise<string[]> {
    return ctx.cached(['list'], async () => {
      const names: string[] = [];
      let token: string | undefined;
      // 20 pages × 100 is far more than a settings browser needs.
      for (let page = 0; page < 20; page++) {
        const out: { SecretList?: { Name: string }[]; NextToken?: string } = usesCli(ctx)
          ? await cli(ctx, ['list-secrets', '--max-results=100', ...(token ? [`--starting-token=${token}`] : [])])
          : await call(ctx, 'ListSecrets', { MaxResults: 100, ...(token ? { NextToken: token } : {}) });
        for (const s of out.SecretList ?? []) names.push(s.Name);
        token = out.NextToken;
        if (!token) break;
      }
      return names;
    });
  }

  return {
    async resolve(key, ctx) {
      const { id, field } = splitReference(key);
      // Cached per secret, not per field: {{aws.db#user}} and {{aws.db#password}} are one API call.
      const secret = await ctx.cached(['get', id], () => getSecret(ctx, id));
      if (secret.SecretString === undefined) throw new SecretError(`AWS secret "${id}" is binary — only text secrets can be used.`);
      if (field === undefined) return secret.SecretString;
      let data: unknown;
      try {
        data = JSON.parse(secret.SecretString);
      } catch {
        throw new SecretError(`AWS secret "${id}" isn't JSON, so it has no field "${field}". Drop the #${field} part.`);
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SecretError(`AWS secret "${id}" isn't a JSON object, so it has no field "${field}".`);
      return pickField(data as Record<string, unknown>, field, `AWS secret "${id}"`);
    },

    async test(ctx) {
      const names = await listNames(ctx);
      return { summary: `Connected to ${region(ctx)}`, details: [`${names.length} ${names.length === 1 ? 'secret' : 'secrets'}`] };
    },

    async browse(ctx) {
      // Names only. A JSON secret's fields would need its value, so they are not listed.
      return (await listNames(ctx)).sort().map((name): BrowseEntry => ({
        id: name,
        label: name,
        kind: 'secret',
        reference: `{{aws.${name}}}`,
      }));
    },
  };
}
