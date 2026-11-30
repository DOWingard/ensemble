// Errors that carry an HTTP status. The API layer maps any thrown error with a numeric `status`
// (400–499) to that status and everything else to 500, so modules can signal "bad input",
// "missing" or "conflict" without depending on Express.
import {VERSE_ID} from '../../shared/verse';

export class StudioError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'StudioError';
  }
}

export const badRequest = (message: string) => new StudioError(400, message);
export const notFound = (message: string) => new StudioError(404, message);
export const conflict = (message: string) => new StudioError(409, message);

/** Refuses, with a 409, what a project can do and the Channelverse, which is reached like one,
 * cannot. `why` completes the sentence "the channelverse …". Does nothing for any other id. */
export const refuseVerse = (id: string, why: string): void => {
  if (id === VERSE_ID) throw conflict(`the channelverse ${why}`);
};

/** HTTP status for any thrown value: its own 4xx `status`, else 500. */
export const statusOf = (e: unknown): number => {
  const s = (e as {status?: unknown; statusCode?: unknown})?.status ?? (e as {statusCode?: unknown})?.statusCode;
  return typeof s === 'number' && s >= 400 && s < 500 ? s : 500;
};
