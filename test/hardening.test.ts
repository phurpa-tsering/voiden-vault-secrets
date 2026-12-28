import { describe, expect, it, vi } from 'vitest';
import { PROVIDERS } from '../src/catalog';
import { SecretError, type ExecLike } from '../src/http';
import { fakeFetch, json, setup } from './helpers';

// A deterministic generator of hostile reference strings.
function* hostileKeys(): Generator<string> {
  const atoms = ['', ' ', '#', '##', '/', '//', '../..', '-', '--', '-x', '--flag=1', '\u0000', '\n', '\r\n', '{{x}}', '$(id)', '`id`', ';|&', "'", '"', '\\', 'ü日🙂', 'a'.repeat(5000), 'op://', ':', '%00', '\t'];
  for (const a of atoms) yield a;
  for (const a of atoms) for (const b of atoms) yield `${a}#${b}`;
  for (const a of atoms) for (const b of atoms) yield `${a}/${b}`;
  let seed = 7;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  for (let i = 0; i < 400; i++) yield Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => atoms[Math.floor(rnd() * atoms.length)]).join(['/', '#', '', ' '][Math.floor(rnd() * 4)]);
}

const recordingExec = () => vi.fn<Parameters<ExecLike>, ReturnType<ExecLike>>(async () => ({ code: 1, stdout: '', stderr: 'nope' }));

describe('hostile references', () => {
  it.each([
    ['keychain', 'darwin'],
    ['keychain', 'linux'],
    ['keychain', 'win32'],
    ['onepassword', 'darwin'],
    ['aws', 'darwin'],
  ] as const)('%s on %s: only ever fails with a SecretError, never a crash', async (provider, platform) => {
    for (const key of hostileKeys()) {
      const exec = recordingExec();
      const fetch = fakeFetch(() => json(400, { __type: 'ResourceNotFoundException' }));
      const { resolve } = setup({ provider, platform, exec, fetch, ttl: 0, settings: { region: 'eu-west-1', accessKeyId: 'A', ...(provider === 'aws' ? {} : {}) }, secrets: { secretAccessKey: 'S' } });
      try {
        await resolve(key);
      } catch (error) {
        expect(error, `key ${JSON.stringify(key.slice(0, 40))}`).toBeInstanceOf(SecretError);
      }
    }
  });

  it('never splits a reference across arguments or turns it into an option', async () => {
    const flagsWeSet = new Set(['-s', '-a', '-g', '-w']);
    for (const key of hostileKeys()) {
      if (key.includes('\u0000')) continue;
      for (const [provider, platform] of [['keychain', 'darwin'], ['keychain', 'linux'], ['onepassword', 'darwin']] as const) {
        const exec = recordingExec();
        const { resolve } = setup({ provider, platform, exec, ttl: 0 });
        await resolve(key).catch(() => {});
        for (const [, args] of exec.mock.calls) {
          // Any argument that begins with "-" must be one of ours, or a value that directly follows a flag that takes one.
          args.forEach((arg, i) => {
            if (!arg.startsWith('-')) return;
            const ours = flagsWeSet.has(arg) || arg === '--no-newline' || arg === '--format';
            const valueOfFlag = i > 0 && ['-s', '-a', 'service', 'account'].includes(args[i - 1]);
            expect(ours || valueOfFlag, `${provider}/${platform}: ${JSON.stringify(args)} for ${JSON.stringify(key.slice(0, 30))}`).toBe(true);
          });
        }
      }
    }
  });

  it('passes AWS CLI values as --flag=value so a leading "-" is not an option', async () => {
    const exec = recordingExec();
    const { resolve } = setup({ provider: 'aws', exec, ttl: 0, settings: { authMethod: 'profile', region: 'us-east-1', profile: '-bad' } });
    await resolve('-looks-like-a-flag').catch(() => {});
    const args = exec.mock.calls[0][1];
    expect(args).toContain('--secret-id=-looks-like-a-flag');
    expect(args).toContain('--profile=-bad');
    expect(args.filter((a) => a.startsWith('-') && !a.startsWith('--'))).toEqual([]);
  });

  it('survives a NUL byte (spawn refuses it) with a readable error', async () => {
    const { execFile } = await import('../src/exec');
    const { resolve } = setup({ provider: 'keychain', platform: 'darwin', exec: execFile, ttl: 0 });
    await expect(resolve('bad\u0000service')).rejects.toBeInstanceOf(SecretError);
  });
});

describe('catalog consistency', () => {
  it('has unique ids and namespaces, valid and not reserved', () => {
    expect(new Set(PROVIDERS.map((p) => p.id)).size).toBe(PROVIDERS.length);
    expect(new Set(PROVIDERS.map((p) => p.namespace)).size).toBe(PROVIDERS.length);
    for (const p of PROVIDERS) {
      expect(p.namespace).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
      expect(['process', 'env', 'data']).not.toContain(p.namespace);
    }
  });

  it('has unique field keys and env names, and consistent showIf / select / required fields', () => {
    const envNames = new Map<string, string>();
    for (const p of PROVIDERS) {
      const keys = p.fields.map((f) => f.key);
      expect(new Set(keys).size, `${p.id} field keys`).toBe(keys.length);
      for (const f of p.fields) {
        if (f.env) {
          expect(envNames.get(f.env), `${f.env} used by ${p.id} and ${envNames.get(f.env)}`).toBeUndefined();
          envNames.set(f.env, p.id);
        }
        if (f.showIf) expect(keys, `${p.id}.${f.key} showIf`).toContain(f.showIf.key);
        if (f.type === 'select') {
          expect(f.options?.length, `${p.id}.${f.key} options`).toBeGreaterThan(1);
          if (f.default) expect(f.options!.map((o) => o.value)).toContain(f.default);
        }
        if (f.showIf) {
          const controller = p.fields.find((x) => x.key === f.showIf!.key)!;
          if (controller.type === 'select') expect(controller.options!.map((o) => o.value)).toContain(f.showIf.equals);
        }
        // A secret must never have a default, or it would be written to disk in clear text.
        if (f.type === 'secret') expect(f.default, `${p.id}.${f.key}`).toBeUndefined();
      }
    }
  });

  it('every example reference matches its provider namespace', () => {
    for (const p of PROVIDERS) for (const e of p.examples) expect(e.reference.startsWith(`{{${p.namespace}.`), `${p.id}: ${e.reference}`).toBe(true);
  });
});
