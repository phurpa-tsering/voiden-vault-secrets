import { describe, it, expect, vi, afterEach } from 'vitest';
import plugin, { envSettings } from '../src/runner';
import { PROVIDERS } from '../src/catalog';

const load = () => {
  const registered = new Map<string, (key: string, context: { env: Record<string, string> }) => Promise<string | undefined>>();
  plugin({ registerVariableProvider: (ns: string, resolve: any) => registered.set(ns, resolve) } as any).onload();
  return registered;
};

describe('runner entry', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('registers every provider namespace', () => {
    expect([...load().keys()].sort()).toEqual(PROVIDERS.map((p) => p.namespace).sort());
  });

  it('reads credentials from the process environment', async () => {
    vi.stubEnv('VAULT_ADDR', 'https://vault.test');
    vi.stubEnv('VAULT_TOKEN', 'ci-token');
    const calls: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers });
      return new Response(JSON.stringify({ data: { data: { password: 'from-vault' } } }), { status: 200 });
    });
    expect(await load().get('vault')!('db#password', { env: {} })).toBe('from-vault');
    expect(calls[0].url).toContain('https://vault.test');
    expect(calls[0].headers['X-Vault-Token']).toBe('ci-token');
  });

  it('says what to set when credentials are missing', async () => {
    vi.stubEnv('DOPPLER_TOKEN', '');
    await expect(load().get('doppler')!('API_KEY', { env: {} })).rejects.toThrow('DOPPLER_TOKEN');
  });

  it('picks the sign-in method from the variables that are set', () => {
    expect(envSettings('infisical', { INFISICAL_TOKEN: 't' })).toEqual({ authMethod: 'token' });
    expect(envSettings('infisical', { INFISICAL_TOKEN: 't', INFISICAL_UNIVERSAL_AUTH_CLIENT_ID: 'id' })).toEqual({});
    expect(envSettings('aws', { AWS_PROFILE: 'ci' })).toEqual({ authMethod: 'profile' });
    expect(envSettings('aws', { AWS_PROFILE: 'ci', AWS_ACCESS_KEY_ID: 'k' })).toEqual({});
    expect(envSettings('vault', {})).toEqual({});
  });
});

describe('file based providers in CI', () => {
  it('takes the KeePass database and key file from the environment', () => {
    const fields = PROVIDERS.find((p) => p.id === 'keepass')!.fields;
    expect(fields.find((f) => f.key === 'databasePath')!.env).toBe('KEEPASS_DATABASE');
    expect(fields.find((f) => f.key === 'keyFilePath')!.env).toBe('KEEPASS_KEY_FILE');
  });
});
