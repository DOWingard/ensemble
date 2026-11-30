// A React host around the effects package's rack: one rack for the chain of one strip, created
// once, given new items when the chain changes and destroyed on unmount. Edits go to `onChange`;
// the meters of the devices on screen come from the live mix while the rack is shown, and so do
// the devices' errors. `head` is put into the rack's own header, before its spacer.
import {useEffect, useRef, useState, type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {Rack, type RackChange} from '@ensemble/fx/rack';
import {deviceTypes, type Item} from '@ensemble/fx';
import '@ensemble/fx/fx.css';
import {clog} from '../../log';
import {activeMixer, onActiveMixer} from '../Viewer/mixer';
import type {StripKey} from '../Viewer/mixGraph';

export type FxRackProps = {
  target: StripKey;
  items: Item[];
  title: string;
  emptyText: string;
  /** Shown: device controls and meters run. */
  active: boolean;
  disabled: boolean;
  onChange(items: Item[], change: RackChange): void;
  head?: ReactNode;
};

export function FxRack({target, items, title, emptyText, active, disabled, onChange, head}: FxRackProps) {
  const host = useRef<HTMLDivElement>(null);
  const rack = useRef<Rack | null>(null);
  const [headSlot, setHeadSlot] = useState<HTMLElement | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  /** The devices the rack shows, whose meters it wants. */
  const uids = useRef<string[]>([]);
  const live = useRef({target, active});
  live.current = {target, active};

  /** Points the live mix's meters and errors for this strip at the rack (or nowhere). */
  const watch = () => {
    const m = activeMixer();
    if (!m) return;
    const {target: t, active: on} = live.current;
    m.watchDevices(
      t,
      on ? uids.current : [],
      on
        ? {
            onMeter: (uid, msg) => rack.current?.onMeter(uid, msg),
            onError: (uid, message) => rack.current?.setDeviceError(uid, message),
          }
        : null,
    );
  };

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let r: Rack;
    try {
      r = new Rack(el, {
        items,
        title,
        emptyText,
        sampleRate: activeMixer()?.sampleRate ?? 48000,
        types: deviceTypes(),
        disabled,
        onChange: (next, change) => onChangeRef.current(next, change),
        onMeterTargets: (next) => {
          uids.current = next;
          watch();
        },
      });
    } catch (e) {
      clog('error', 'mastering', 'the effects rack could not be built', {target}, e);
      return;
    }
    rack.current = r;
    const slot = document.createElement('span');
    slot.className = 'mst-rack-head';
    const grow = r.head.querySelector('.fx-grow');
    if (grow) grow.before(slot);
    else r.head.append(slot);
    setHeadSlot(slot);
    clog('debug', 'mastering', 'effects rack mounted', {target});
    return () => {
      setHeadSlot(null);
      rack.current = null;
      r.destroy();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => rack.current?.setItems(items), [items]);
  useEffect(() => rack.current?.setTitle(title), [title]);
  useEffect(() => rack.current?.setEmptyText(emptyText), [emptyText]);
  useEffect(() => rack.current?.setDisabled(disabled), [disabled]);
  useEffect(() => rack.current?.setVisible(active), [active]);

  // Meters follow the strip shown and stop while the view is hidden; a strip no longer shown sends
  // nothing.
  useEffect(() => {
    watch();
    const off = onActiveMixer(() => {
      const m = activeMixer();
      if (m) rack.current?.setSampleRate(m.sampleRate);
      watch();
    });
    return () => {
      off();
      activeMixer()?.watchDevices(target, [], null);
    };
  }, [target, active]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="mst-rack" ref={host}>
      {headSlot && head ? createPortal(head, headSlot) : null}
    </div>
  );
}
