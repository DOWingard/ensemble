// In-process event bus that decouples the watcher, the agent chat, the build and the render queue.
import {EventEmitter} from 'node:events';

export type StudioEvents = {
  /** Project source files changed on disk (project-relative paths, e.g. "scenes/s03.tsx"). */
  'sources-changed': {projectId: string; files: string[]};
  /** An agent turn (chat or build) started editing files in the project. */
  'agent-turn-start': {projectId: string; label: string};
  /** The agent turn ended; `touched` lists project-relative files it wrote or edited. */
  'agent-turn-end': {projectId: string; label: string; touched: string[]; ok: boolean};
  /** Scene library re-synced from scene file headers. */
  'scenes-synced': {projectId: string; added: string[]; removed: string[]; changed: string[]};
};

class Bus extends EventEmitter {
  emitEvent<K extends keyof StudioEvents>(name: K, payload: StudioEvents[K]) {
    return this.emit(name, payload);
  }
  onEvent<K extends keyof StudioEvents>(name: K, fn: (payload: StudioEvents[K]) => void) {
    this.on(name, fn);
    return () => this.off(name, fn);
  }
}
export const bus = new Bus();
bus.setMaxListeners(50);
