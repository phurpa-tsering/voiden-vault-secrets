import { describe, expect, it, vi } from 'vitest';
import type { ExecLike } from '../src/http';
import { fakeFetch, json, setup } from './helpers';

const SECRETS: Record<string, string> = {
  'prod/api-token': 'tok_123',
  'prod/db': JSON.stringify({ username: 'app', password: 'p@ss', port: 5432 }),
};

function secretsManager() {
  return fakeFetch((url, init) => {
    if (url.host !== 'secretsmanager.eu-west-1.amazonaws.com') return json(400, { __type: 'InvalidRegion' });
    const target = init.headers['x-amz-target'];
    const body = JSON.parse(init.body ?? '{}');
    if (!init.headers.Authorization?.startsWith('AWS4-HMAC-SHA256 Credential=AKIATEST/20261223/eu-west-1/secretsmanager/aws4_request')) {
      return json(403, { __type: 'UnrecognizedClientException', message: 'The security token included in the request is invalid.' });
    }
    if (target === 'secretsmanager.GetSecretValue') {
      const value = SECRETS[body.SecretId];
      return value === undefined ? json(400, { __type: 'ResourceNotFoundException', message: "Secrets Manager can't find the specified secret." }) : json(200, { Name: body.SecretId, SecretString: value });
    }
    if (target === 'secretsmanager.ListSecrets') return json(200, { SecretList: Object.keys(SECRETS).map((Name) => ({ Name })) });
    return json(400, { __type: 'UnknownOperationException' });
  });
}

const aws = (settings: Record<string, string> = {}, secrets: Record<string, string> = {}, fetch = secretsManager()) => ({
  ...setup({ provider: 'aws', settings: { region: 'eu-west-1', accessKeyId: 'AKIATEST', ...settings }, secrets: { secretAccessKey: 'SK', ...secrets }, fetch }),
  fetch,
});

describe('AWS provider · access keys', () => {
  it('reads a text secret with a signed request', async () => {
    const { resolve, fetch } = aws();
    await expect(resolve('prod/api-token')).resolves.toBe('tok_123');
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://secretsmanager.eu-west-1.amazonaws.com/');
    expect(init.method).toBe('POST');
    expect(init.headers['content-type']).toBe('application/x-amz-json-1.1');
    expect(init.body).toBe('{"SecretId":"prod/api-token"}');
    expect(init.headers.Authorization).toContain('SignedHeaders=content-type;host;x-amz-date;x-amz-target');
    expect(init.headers.Authorization).not.toContain('SK');
  });

  it('picks a field from a JSON secret and stringifies non-strings', async () => {
    const { resolve } = aws();
    await expect(resolve('prod/db#password')).resolves.toBe('p@ss');
    await expect(resolve('prod/db#port')).resolves.toBe('5432');
  });

  it('lists the available fields when one is missing', async () => {
    await expect(aws().resolve('prod/db#nope')).rejects.toThrow(/fields: username, password, port/);
  });

  it('rejects a field on a secret that is not JSON', async () => {
    await expect(aws().resolve('prod/api-token#x')).rejects.toThrow("isn't JSON");
  });

  it('signs a session token when given', async () => {
    const { resolve, fetch } = aws({}, { sessionToken: 'TEMP' });
    await resolve('prod/api-token');
    expect(fetch.mock.calls[0][1].headers['x-amz-security-token']).toBe('TEMP');
    expect(fetch.mock.calls[0][1].headers.Authorization).toContain('x-amz-security-token');
  });

  it('explains a missing secret, bad keys and a missing region', async () => {
    await expect(aws().resolve('nope')).rejects.toThrow(/secret not found.*region/);
    await expect(aws({ accessKeyId: 'WRONG' }).resolve('prod/db')).rejects.toThrow(/rejected the access key/);
    await expect(aws({ region: '' }).resolve('prod/db')).rejects.toThrow(/region/);
  });

  it('rejects empty references', async () => {
    await expect(aws().resolve('#field')).rejects.toThrow('Invalid reference');
  });

  it('reads credentials from the process environment (CI) when nothing is saved', async () => {
    const fetch = secretsManager();
    const { resolve } = setup({
      provider: 'aws',
      fetch,
      processEnv: { AWS_REGION: 'eu-west-1', AWS_ACCESS_KEY_ID: 'AKIATEST', AWS_SECRET_ACCESS_KEY: 'SK' },
    });
    await expect(resolve('prod/api-token')).resolves.toBe('tok_123');
  });

  it('prefers saved settings over the process environment', async () => {
    const fetch = secretsManager();
    const { resolve } = setup({
      provider: 'aws',
      fetch,
      settings: { region: 'eu-west-1', accessKeyId: 'AKIATEST' },
      secrets: { secretAccessKey: 'SK' },
      processEnv: { AWS_ACCESS_KEY_ID: 'AKIAOTHER', AWS_SECRET_ACCESS_KEY: 'other' },
    });
    await expect(resolve('prod/api-token')).resolves.toBe('tok_123');
  });

  it('uses a custom endpoint (LocalStack, VPC) and signs for its host', async () => {
    const fetch = fakeFetch((url, init) => (url.origin === 'http://localhost:4566' && init.headers.Authorization ? json(200, { SecretString: 'local' }) : json(400, {})));
    const { resolve } = setup({ provider: 'aws', settings: { region: 'eu-west-1', accessKeyId: 'A', endpoint: 'http://localhost:4566/' }, secrets: { secretAccessKey: 'S' }, fetch });
    await expect(resolve('x')).resolves.toBe('local');
    expect(fetch.mock.calls[0][0]).toBe('http://localhost:4566/');
  });

  it('rejects an endpoint that is not a URL', async () => {
    await expect(aws({ endpoint: 'localhost:4566' }).resolve('x')).rejects.toThrow('must start with http');
  });

  it('tests the connection and browses names only', async () => {
    const { service } = aws();
    await expect(service.test('aws')).resolves.toEqual({ summary: 'Connected to eu-west-1', details: ['2 secrets'] });
    const entries = await service.browse('aws');
    expect(entries.map((e) => e.reference)).toEqual(['{{aws.prod/api-token}}', '{{aws.prod/db}}']);
    expect(JSON.stringify(entries)).not.toMatch(/tok_123|p@ss/);
  });

  it('does not call AWS for the status of a send that failed to resolve', async () => {
    const { service } = aws({ accessKeyId: 'WRONG' });
    await expect(service.resolve('aws', 'prod/db')).rejects.toThrow();
    expect(service.getStatus().aws?.ok).toBe(false);
  });
});

describe('AWS provider · CLI profile', () => {
  const cli = (impl: (args: string[]) => { code: number; stdout?: string; stderr?: string }) =>
    vi.fn<Parameters<ExecLike>, ReturnType<ExecLike>>(async (_f, args) => {
      const r = impl(args);
      return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    });

  it('runs get-secret-value with the profile and region', async () => {
    const run = cli(() => ({ code: 0, stdout: JSON.stringify({ SecretString: JSON.stringify({ key: 'v' }) }) }));
    const { resolve } = setup({ provider: 'aws', settings: { authMethod: 'profile', profile: 'work', region: 'us-east-2' }, exec: run });
    await expect(resolve('prod/x#key')).resolves.toBe('v');
    expect(run.mock.calls[0][0]).toBe('/bin/aws');
    expect(run.mock.calls[0][1]).toEqual(['secretsmanager', 'get-secret-value', '--secret-id=prod/x', '--output=json', '--profile=work', '--region=us-east-2']);
  });

  it('tells the user to sign in when SSO has expired', async () => {
    const run = cli(() => ({ code: 255, stderr: 'Error loading SSO Token: Token for work does not exist' }));
    const { resolve } = setup({ provider: 'aws', settings: { authMethod: 'profile', profile: 'work', region: 'us-east-2' }, exec: run });
    await expect(resolve('a')).rejects.toThrow(/aws sso login/);
  });

  it('needs no access keys in profile mode', async () => {
    const run = cli(() => ({ code: 0, stdout: JSON.stringify({ SecretString: 'plain' }) }));
    const { resolve } = setup({ provider: 'aws', settings: { authMethod: 'profile', region: 'us-east-2' }, exec: run });
    await expect(resolve('a')).resolves.toBe('plain');
  });
});
