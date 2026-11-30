import type {Server} from 'node:http';

export declare const TOKEN_HEADER: 'x-ensemble-token';
export declare const TOKEN_QUERY: 'ensemble_token';
export declare const newToken: () => string;
export declare const hostsFor: (port: number, extra?: string) => Set<string>;
export type LockVerdict = {ok: true} | {ok: false; status: 401 | 403; reason: string};
export declare const checkRequest: (
  req: {host?: string; origin?: string; token?: string | string[]; url?: string},
  lock: {hosts: Set<string>; token: string | null},
) => LockVerdict;
export declare const lockServer: (
  server: Server,
  opts: {
    hosts: Set<string>;
    token: string | null;
    log: (level: 'debug' | 'info' | 'warn' | 'error', message: string, extra?: Record<string, unknown>) => void;
  },
) => void;
