import { describe, expect, it, vi } from 'vitest';
import type { ExecLike } from '../src/http';
import { setup } from './helpers';

function fakeOp(opts: { token?: string } = {}) {
  return vi.fn<Parameters<ExecLike>, ReturnType<ExecLike>>(async (_file, args, { env }) => {
    const fail = (stderr: string) => ({ code: 1, stdout: '', stderr });
    if (opts.token && env?.OP_SERVICE_ACCOUNT_TOKEN !== opts.token) return fail('[ERROR] 2026/12/23 10:00:00 You are not signed in. Sign in to use op.');
    const [cmd, sub] = args;
    if (cmd === 'read') {
      const ref = args[args.length - 1];
      if (ref === 'op://Private/GitHub/token') return { code: 0, stdout: 'ghp_abc', stderr: '' };
      if (ref === 'op://Private/Stripe/api/key') return { code: 0, stdout: 'sk_live', stderr: '' };
      return fail(`[ERROR] 2026/12/23 10:00:00 "${ref}" isn't an item in the "Private" vault.`);
    }
    if (cmd === 'vault' && sub === 'list') return { code: 0, stdout: JSON.stringify([{ id: 'v1', name: 'Private' }, { id: 'v2', name: 'Dev' }]), stderr: '' };
    if (cmd === 'item' && sub === 'list') return { code: 0, stdout: JSON.stringify([{ id: 'i1', title: 'GitHub', category: 'LOGIN' }]), stderr: '' };
    if (cmd === 'item' && sub === 'get') {
      return {
        code: 0,
        stdout: JSON.stringify({ title: 'GitHub', fields: [{ id: 'f1', label: 'token', value: 'ghp_SECRET' }, { id: 'f2', label: 'key', section: { label: 'api' }, value: 'zzz' }] }),
        stderr: '',
      };
    }
    return fail('unknown command');
  });
}

const onepassword = (secrets: Record<string, string> = {}, exec = fakeOp()) => ({ ...setup({ provider: 'onepassword', secrets, exec }), exec });

describe('1Password provider', () => {
  it('reads an op:// reference without a trailing newline', async () => {
    const { resolve, exec } = onepassword();
    await expect(resolve('Private/GitHub/token')).resolves.toBe('ghp_abc');
    expect(exec.mock.calls[0][0]).toBe('/bin/op');
    expect(exec.mock.calls[0][1]).toEqual(['read', '--no-newline', 'op://Private/GitHub/token']);
  });

  it('reads a field inside a section', async () => {
    await expect(onepassword().resolve('Private/Stripe/api/key')).resolves.toBe('sk_live');
  });

  it('sends the service account token through the environment, never the arguments', async () => {
    const { resolve, exec } = onepassword({ serviceAccountToken: 'ops_TOKEN' }, fakeOp({ token: 'ops_TOKEN' }));
    await resolve('Private/GitHub/token');
    const [, args, opts] = exec.mock.calls[0];
    expect(opts.env).toEqual({ OP_SERVICE_ACCOUNT_TOKEN: 'ops_TOKEN' });
    expect(args.join(' ')).not.toContain('ops_TOKEN');
  });

  it('passes the Connect host and token the same way', async () => {
    const run = fakeOp();
    const { resolve } = setup({ provider: 'onepassword', settings: { connectHost: 'https://connect.local', account: 'team' }, secrets: { connectToken: 'ct' }, exec: run });
    await resolve('Private/GitHub/token');
    expect(run.mock.calls[0][2].env).toEqual({ OP_CONNECT_HOST: 'https://connect.local', OP_CONNECT_TOKEN: 'ct', OP_ACCOUNT: 'team' });
  });

  it('uses OP_SERVICE_ACCOUNT_TOKEN from the process environment in CI', async () => {
    const run = fakeOp({ token: 'ci-token' });
    const { resolve } = setup({ provider: 'onepassword', exec: run, processEnv: { OP_SERVICE_ACCOUNT_TOKEN: 'ci-token' } });
    await expect(resolve('Private/GitHub/token')).resolves.toBe('ghp_abc');
    expect(run.mock.calls[0][2].env).toEqual({ OP_SERVICE_ACCOUNT_TOKEN: 'ci-token' });
  });

  it('explains a CLI that is not signed in', async () => {
    const { resolve } = onepassword({}, fakeOp({ token: 'needed' }));
    await expect(resolve('Private/GitHub/token')).rejects.toThrow(/isn't signed in.*Developer.*OP_SERVICE_ACCOUNT_TOKEN/);
  });

  it('reports a missing item with the CLI message', async () => {
    await expect(onepassword().resolve('Private/Nope/token')).rejects.toThrow(/isn't an item/);
  });

  it('rejects references that are too short', async () => {
    await expect(onepassword().resolve('Private/GitHub')).rejects.toThrow('use {{op.vault/item/field}}');
  });

  it('names the CLI when it is not installed', async () => {
    const run = vi.fn(async () => {
      throw Object.assign(new Error('spawn op ENOENT'), { code: 'ENOENT' });
    }) as unknown as ExecLike;
    await expect(onepassword({}, run as any).resolve('A/B/c')).rejects.toThrow(/1Password CLI \(`op`\) not found/);
  });

  it('tests the connection and counts vaults', async () => {
    const { service } = onepassword();
    await expect(service.test('onepassword')).resolves.toEqual({ summary: 'Connected (signed-in CLI)', details: ['2 vaults'] });
  });

  it('browses vault → item → field names, never values', async () => {
    const { service } = onepassword();
    const vaults = await service.browse('onepassword');
    expect(vaults.map((v) => v.label)).toEqual(['Dev', 'Private']);
    const items = await service.browse('onepassword', vaults[1].id);
    expect(items[0]).toMatchObject({ label: 'GitHub', kind: 'secret', detail: 'login' });
    const fields = await service.browse('onepassword', items[0].id);
    expect(fields.map((f) => f.reference)).toEqual(['{{op.Private/GitHub/token}}', '{{op.Private/GitHub/api/key}}']);
    expect(JSON.stringify([vaults, items, fields])).not.toMatch(/ghp_SECRET|zzz/);
  });
});
