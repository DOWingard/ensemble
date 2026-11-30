// The kernel sheet in the viewer while an auto build has nothing to play yet: the rendered cast
// sheet pages and the look page, one at a time, with paging. The pages are stills the server renders
// when the cast is built (GET /projects/:id/kernel-sheets/:page).
import React, {useEffect, useState} from 'react';
import type {ReviewView} from '../../../shared/types';
import {clog} from '../../log';

type Sheet = ReviewView['kernelSheets'][number];

export const KernelSheets = ({sheets, building}: {sheets: Sheet[]; building: boolean}) => {
  const [index, setIndex] = useState(0);
  // A rebuild can shrink the list (fewer cast pages): stay on a page that exists.
  useEffect(() => {
    if (index >= sheets.length && sheets.length) setIndex(sheets.length - 1);
  }, [index, sheets.length]);
  const i = Math.min(index, sheets.length - 1);
  const sheet = sheets[i];
  if (!sheet) return null;
  const step = (d: number) => setIndex((i + d + sheets.length) % sheets.length);
  return (
    <figure className="viewer-cast">
      <img
        src={sheet.url}
        alt={`${sheet.title}: a kernel page of this video`}
        onError={() => clog('warn', 'viewer', 'kernel page failed to load', {page: sheet.id, url: sheet.url})}
      />
      <figcaption>
        {sheets.length > 1 ? (
          <button type="button" className="viewer-cast-step" onClick={() => step(-1)} title="Previous page" aria-label="Previous kernel page">
            ‹
          </button>
        ) : null}
        <span>
          <strong>{sheet.title}</strong>
          {sheets.length > 1 ? ` (${i + 1}/${sheets.length})` : ''} · {building ? 'the scenes appear in the scene list as they are written' : 'pick a scene to preview it'}
        </span>
        {sheets.length > 1 ? (
          <button type="button" className="viewer-cast-step" onClick={() => step(1)} title="Next page" aria-label="Next kernel page">
            ›
          </button>
        ) : null}
      </figcaption>
    </figure>
  );
};
