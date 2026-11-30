import type {ChildProcess} from 'node:child_process';

export declare class HostError extends Error {
  code: string;
  constructor(message: string, code: string);
}
export declare const hasHost: () => boolean;
export declare const callHost: <T = unknown>(method: string, params?: Record<string, unknown>, opts?: {timeoutMs?: number}) => Promise<T>;
export declare const serveChild: (
  child: ChildProcess,
  handlers: Record<string, (params: any) => unknown>,
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string, extra?: Record<string, unknown>) => void,
) => void;
