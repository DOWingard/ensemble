// What the API router hands to the route modules of the studio's areas. Each area keeps its routes
// in a module of its own that exports `mountXRoutes(r, kit)`; the router calls it once. The kit is
// the router's own helpers, so a route in an area module validates, answers, logs and fails
// exactly like one written in routes.ts.
import type {Request, Response} from 'express';
import type {Health, Project} from '../shared/types';

/** A route handler: what it returns is sent as JSON, what it throws becomes an {error} answer. */
export type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;

export type RouteKit = {
  /** Wraps a handler (see Handler); `route` names it in the log, e.g. "POST /projects/:id/save". */
  h(route: string, fn: Handler): (req: Request, res: Response) => Promise<void>;
  /** The project `:id` names: 400 for a malformed id, 404 when it does not exist. */
  existing(req: Request): Promise<{id: string; dir: string; project: Project}>;
  /** The JSON body when it is an object, else an empty one. */
  bodyOf(req: Request): Record<string, unknown>;
  /** The request's trace id, for log lines. */
  trace(res: Response): string;
  /** The real path of a file in the audio export folder that a request named; throws the refusal
   * (400, 404, 409) for anything else. */
  exportedFile(raw: unknown, res: Response): Promise<string>;
  health(): Health;
  /** Streams a media file with range support; `immutable` lets the browser cache it for good. */
  sendMedia(req: Request, res: Response, route: string, file: string, immutable: boolean): void;
  /** Answers a failed request and logs it; for handlers that cannot go through `h`. */
  fail(req: Request, res: Response, route: string, e: unknown): void;
  /** Where uploads land before the module that asked for them moves them in. */
  uploadsDir(): string;
  /** Removes an upload that was not used. Never rejects. */
  removeUpload(file: string | undefined): Promise<void>;
  /** The MIME types an audio upload may declare. */
  audioMime: RegExp;
  /** Largest accepted upload, in bytes. */
  uploadLimit: number;
};
