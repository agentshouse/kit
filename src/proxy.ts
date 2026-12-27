import { setGlobalProxyFromEnv } from 'node:http';

declare module 'node:http' {
  function setGlobalProxyFromEnv(proxyEnv?: NodeJS.ProcessEnv): () => void;
}

const PROXY = /^https?_proxy$/i;
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];

let restoreProxy: (() => void) | undefined;

export function throughProxy(): void {
  restoreProxy?.();
  restoreProxy = setGlobalProxyFromEnv({ ...process.env });
}

export function childEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  if (!Object.keys(environment).some((name) => PROXY.test(name))) return environment;
  const bypassed = [environment.NO_PROXY ?? environment.no_proxy, ...LOOPBACK].filter((entry) => entry !== undefined && entry !== '').join(',');
  return { ...environment, NO_PROXY: bypassed, no_proxy: bypassed };
}
