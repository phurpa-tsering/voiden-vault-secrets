import { describe, expect, it, vi } from 'vitest';
import type { ExecLike } from '../src/http';
import { parseSecurityPassword, WINDOWS_SCRIPT } from '../src/providers/keychain';
import { setup } from './helpers';

const exec = (impl: (file: string, args: string[], opts: { env?: Record<string, string> }) => { code: number | null; stdout?: string; stderr?: string }) =>
  vi.fn<Parameters<ExecLike>, ReturnType<ExecLike>>(async (file, args, opts) => {
    const r = impl(file, args, opts);
    return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  });

describe('keychain provider · macOS', () => {
  const mac = (run = exec(() => ({ code: 0, stdout: 'keychain: "login.keychain-db"\n', stderr: 'password: "hunter2"\n' }))) => ({ ...setup({ provider: 'keychain', platform: 'darwin', exec: run }), run });

  it('reads a generic password by service and account', async () => {
    const { resolve, run } = mac();
    await expect(resolve('my-api#alice')).resolves.toBe('hunter2');
    expect(run.mock.calls[0].slice(0, 2)).toEqual(['security', ['find-generic-password', '-s', 'my-api', '-a', 'alice', '-g']]);
  });

  it('works with a service only', async () => {
    const { resolve, run } = mac();
    await expect(resolve('my-api')).resolves.toBe('hunter2');
    expect(run.mock.calls[0][1]).toEqual(['find-generic-password', '-s', 'my-api', '-g']);
  });

  it('keeps spaces and shell characters as one argument', async () => {
    const { resolve, run } = mac();
    await resolve('My App; rm -rf ~#al ice');
    expect(run.mock.calls[0][1]).toEqual(['find-generic-password', '-s', 'My App; rm -rf ~', '-a', 'al ice', '-g']);
  });

  it('decodes the hex form macOS uses for non-ASCII and multi-line passwords', async () => {
    const hex = Buffer.from('Ünï 日本\nline2', 'utf8').toString('hex').toUpperCase();
    const { resolve } = mac(exec(() => ({ code: 0, stderr: `password: 0x${hex}  "approximation"\n` })));
    await expect(resolve('x')).resolves.toBe('Ünï 日本\nline2');
  });

  it('says so when the password is empty instead of sending an empty value', async () => {
    const { resolve } = mac(exec(() => ({ code: 0, stderr: 'password: \n' })));
    await expect(resolve('x')).rejects.toThrow('has an empty password');
  });

  it('keeps a hex-looking plain password as text', async () => {
    const { resolve } = mac(exec(() => ({ code: 0, stderr: 'password: "deadbeef1234"\n' })));
    await expect(resolve('x')).resolves.toBe('deadbeef1234');
  });

  it('explains a missing entry', async () => {
    const { resolve } = mac(exec(() => ({ code: 44, stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' })));
    await expect(resolve('nope')).rejects.toThrow('No keychain entry "nope" found.');
  });

  it('explains a denied prompt', async () => {
    const { resolve } = mac(exec(() => ({ code: 36, stderr: 'security: User interaction is not allowed.' })));
    await expect(resolve('x')).rejects.toThrow(/did not allow Voiden/);
  });

  it('rejects empty and half-written references', async () => {
    const { resolve } = mac();
    await expect(resolve('  ')).rejects.toThrow('Invalid reference');
    await expect(resolve('svc#')).rejects.toThrow('Invalid reference');
  });

  it('caches reads for the configured time', async () => {
    const { resolve, run, advance } = mac();
    await resolve('a');
    await resolve('a');
    expect(run).toHaveBeenCalledTimes(1);
    advance(61_000);
    await resolve('a');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('tests the connection', async () => {
    const run = exec(() => ({ code: 0, stdout: '    "/Users/me/Library/Keychains/login.keychain-db"\n' }));
    const { service } = setup({ provider: 'keychain', platform: 'darwin', exec: run });
    await expect(service.test('keychain')).resolves.toMatchObject({ summary: 'macOS Keychain is available' });
  });
});

describe('keychain provider · Linux', () => {
  it('looks up by the service and account attributes', async () => {
    const run = exec(() => ({ code: 0, stdout: 's3cret' }));
    const { resolve } = setup({ provider: 'keychain', platform: 'linux', exec: run });
    await expect(resolve('my-api#alice')).resolves.toBe('s3cret');
    expect(run.mock.calls[0].slice(0, 2)).toEqual(['secret-tool', ['lookup', 'service', 'my-api', 'account', 'alice']]);
  });

  it('treats exit 1 with no output as a missing entry and says how to store one', async () => {
    const { resolve } = setup({ provider: 'keychain', platform: 'linux', exec: exec(() => ({ code: 1 })) });
    await expect(resolve('nope')).rejects.toThrow(/No keychain entry "nope" found.*secret-tool store/);
  });

  it('names the package when secret-tool is missing', async () => {
    const run = vi.fn(async () => {
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    }) as unknown as ExecLike;
    const { resolve } = setup({ provider: 'keychain', platform: 'linux', exec: run });
    await expect(resolve('x')).rejects.toThrow(/libsecret/);
  });
});

describe('keychain provider · Windows', () => {
  it('passes the target through the environment, not the script', async () => {
    const run = exec(() => ({ code: 0, stdout: 'alice\nthe-secret' }));
    const { resolve } = setup({ provider: 'keychain', platform: 'win32', exec: run });
    await expect(resolve('My"; calc #alice')).resolves.toBe('the-secret');
    const [file, args, opts] = run.mock.calls[0];
    expect(file).toBe('powershell.exe');
    expect(opts.env).toEqual({ VOIDEN_KEYCHAIN_TARGET: 'My"; calc' });
    expect(args.join(' ')).not.toContain('calc');
    // The script travels base64-encoded (UTF-16LE), so no quote in it can break the command line.
    const encoded = args[args.indexOf('-EncodedCommand') + 1];
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe(WINDOWS_SCRIPT);
    expect(args).not.toContain('-Command');
    expect(WINDOWS_SCRIPT).toContain('CredRead');
    expect(WINDOWS_SCRIPT).not.toContain('calc');
  });

  it('rejects an entry stored for another user name', async () => {
    const { resolve } = setup({ provider: 'keychain', platform: 'win32', exec: exec(() => ({ code: 0, stdout: 'bob\nsecret' })) });
    await expect(resolve('svc#alice')).rejects.toThrow('No keychain entry');
  });

  it('keeps a multi-line secret intact', async () => {
    const { resolve } = setup({ provider: 'keychain', platform: 'win32', exec: exec(() => ({ code: 0, stdout: 'alice\nline1\nline2' })) });
    await expect(resolve('svc')).resolves.toBe('line1\nline2');
  });

  it('maps exit 44 to not found', async () => {
    const { resolve } = setup({ provider: 'keychain', platform: 'win32', exec: exec(() => ({ code: 44 })) });
    await expect(resolve('svc')).rejects.toThrow('No keychain entry "svc" found.');
  });
});

describe('parseSecurityPassword', () => {
  it('handles quotes inside, trailing spaces and the empty password', () => {
    expect(parseSecurityPassword('password: "quo"te"\n')).toBe('quo"te');
    expect(parseSecurityPassword('password: "trailing "\n')).toBe('trailing ');
    expect(parseSecurityPassword('password: ""\n')).toBe('');
    expect(parseSecurityPassword('password: 0x\n')).toBe('');
    expect(parseSecurityPassword('password: \n')).toBe('');
  });
  it('returns undefined when there is no password line', () => {
    expect(parseSecurityPassword('attributes:\n')).toBeUndefined();
    expect(parseSecurityPassword('password: <NULL>\n')).toBeUndefined();
  });
});
