// A comment reference as a compact chip. In messages it jumps the player to the referenced moment;
// in the composer it can be removed before sending.
import {memo} from 'react';
import type {Ref} from '../../../shared/types';
import {refExists, refHits, refIcon, refLabel} from '../../refs';
import {refKind} from '../../refkinds/registry';
import {useStudio} from '../../store';
import {cx} from './chatUtils';
import {IconCross} from './icons';
import {jumpToRef} from './refNav';

type Props = {value: Ref; onRemove?: () => void};

export const RefChip = memo(function RefChip({value, onRemove}: Props) {
  // Selectors return primitives so a chip re-renders only when its own label or existence changes,
  // not on every project update (render progress etc.).
  const label = useStudio((s) => refLabel(value, s.view, s.promo));
  const exists = useStudio((s) => refExists(value, s.view, s.promo));
  const def = refKind(value.kind);
  const hits = refHits(value);
  const title = [
    `${def.name} reference: ${label}`,
    hits.length ? `Elements: ${hits.map((h) => h.components[0] ?? h.tag).join(', ')}` : '',
    exists ? def.where : def.gone,
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <span className={cx('chat-chip', `chat-chip-${def.chipClass}`, !exists && 'is-stale', onRemove && 'is-removable')}>
      <button type="button" className="chat-chip-main" title={title} onClick={() => jumpToRef(value)}>
        <span className={`chat-chip-icon ref-ic ref-ic-${refIcon(value)}`} aria-hidden="true" />
        <span className="chat-chip-label">{label}</span>
      </button>
      {onRemove && (
        <button type="button" className="chat-chip-x" aria-label={`Remove reference ${label}`} title="Remove" onClick={onRemove}>
          <IconCross size={10} />
        </button>
      )}
    </span>
  );
});
