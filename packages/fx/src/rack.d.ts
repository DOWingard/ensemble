// Declarations for `@ensemble/fx/rack`: the framework-free effects rack, one per chain.
import type { DeviceType, Item } from './index.js';

export type RackChange = {
  kind: 'add' | 'remove' | 'move' | 'group' | 'ungroup' | 'power' | 'params' | 'fold' | 'rename';
  uids: string[];
  /** Ready for an undo list, e.g. 'Add Gate'. */
  label: string;
  /**
   * For parameter edits `params:<uid>:<gesture>`: consecutive edits with the same key
   * belong to one gesture (one undo step); a new pointer gesture gives a new key. null
   * for every other edit.
   */
  coalesce: string | null;
};
export type RackOptions = {
  items?: Item[];
  onChange(items: Item[], change: RackChange): void;
  title?: string;
  emptyText?: string;
  /** Default 48000, handed to device UIs. */
  sampleRate?: number;
  /** Offered in the add menu; default all. */
  types?: DeviceType[];
  onMeterTargets?(uids: string[]): void;
  disabled?: boolean;
};
export class Rack {
  constructor(host: HTMLElement, opts: RackOptions);
  /** The <section>. */
  readonly el: HTMLElement;
  /** Header row; a host may append its own controls. */
  readonly head: HTMLElement;
  readonly items: Item[];
  setItems(items: Item[]): void;
  setTitle(text: string): void;
  setEmptyText(text: string): void;
  setSampleRate(sampleRate: number): void;
  setDisabled(disabled: boolean): void;
  /** Hidden: no device controls, no meter targets. */
  setVisible(visible: boolean): void;
  onMeter(uid: string, msg: object): void;
  setDeviceError(uid: string, message: string | null): void;
  /** Make this the active rack. */
  focus(): void;
  /** Removes DOM, device UIs, the menu and, with the last rack, the document listeners. */
  destroy(): void;
}
/** Number of live racks on the page (self-tests check it returns to where it started). */
export function rackCount(): number;
