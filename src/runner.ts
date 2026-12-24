/**
 * voiden-runner entry: registers the same providers as the app, configured only from the
 * process environment (CI has no settings page and no OS-encrypted storage).
 */

import { PROVIDERS, type ProviderId } from './catalog';
import { execFile } from './exec';
import type { FetchLike } from './http';
import { createProviders } from './providers';
import { createSecretsService } from './service';

type Env = Readonly<Record<string, string | undefined>>;
type Resolver = (key: string, context: { env: Readonly<Record<string, string>> }) => Promise<string>;
interface RunnerHost {
  registerVariableProvider?: (namespace: string, resolve: Resolver) => () => void;
}

const CACHE_TTL_SECONDS = 60;

/** The sign-in method a settings page would have asked for, from the variables that are set. */
export function envSettings(id: ProviderId, env: Env): Record<string, string> {
  if (id === 'infisical' && env.INFISICAL_TOKEN && !env.INFISICAL_UNIVERSAL_AUTH_CLIENT_ID) return { authMethod: 'token' };
  if (id === 'aws' && env.AWS_PROFILE && !env.AWS_ACCESS_KEY_ID) return { authMethod: 'profile' };
  return {};
}

export default function createVaultSecretsRunnerPlugin(context: RunnerHost) {
  return {
    onload() {
      if (typeof context.registerVariableProvider !== 'function') {
        console.warn('[voiden-vault-secrets] This voiden-runner has no variable provider API. Update @voiden/runner.');
        return;
      }
      const service = createSecretsService({
        store: {
          getProvider: (id) => ({ settings: envSettings(id, process.env), secrets: {} }),
          getCacheTtlSeconds: () => CACHE_TTL_SECONDS,
        },
        fetch: globalThis.fetch as unknown as FetchLike,
        exec: execFile,
        processEnv: process.env,
        providers: createProviders(),
      });
      for (const { id, namespace } of PROVIDERS) {
        context.registerVariableProvider(namespace, (key, { env }) => service.resolve(id, key, env));
      }
    },
  };
}
