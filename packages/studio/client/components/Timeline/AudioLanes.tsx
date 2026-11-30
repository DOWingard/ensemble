// The audio channels of the timeline: the voiceover lane, one lane per background channel, and the
// row that adds a channel (a click adds an empty one; a sample dropped on it gets a new channel at
// the drop time). Each channel is a header and a lane in the timeline's grid. The same components
// draw the lanes on the Mastering tab.
import {Fragment, useState, type DragEvent, type ReactNode} from 'react';
import {MIX_LIMITS, backgroundChannels, channelTag} from '../../../shared/audioMix';
import {NEW_CHANNEL} from '../../../shared/mixOps';
import {LIBRARY_DRAG_MIME, SAMPLE_DRAG_MIME, currentMix, useAudio, useDuckCurve, useMix, usePlan, useSamples} from '../../audio';
import {isReviewing} from '../../review';
import {useStudio} from '../../store';
import {AudioLane, dropOnChannel, snapTargetsOf} from './AudioLane';
import {ChannelHead} from './ChannelHead';
import {snapEdge} from './draw';
import type {TimelineRowsProps} from './rows';
import './AudioLanes.css';

export type AudioLanesProps = TimelineRowsProps & {
  /** Below each channel's buttons (Mastering adds its meter and device chips). */
  headExtra?: (channel: string) => ReactNode;
  /** The channel whose strip is selected (Mastering, where a click on a header selects its strip). */
  selectedStrip?: string | null;
};

export function AudioLanes(props: AudioLanesProps) {
  const {geometry, registerPainter, requestRedraw, scrub, timeAtClientX, voiceOverlay, disabled, headExtra, selectedStrip} = props;
  const view = useStudio((s) => s.view);
  const waveform = useStudio((s) => s.waveform);
  const mix = useMix();
  const plan = usePlan();
  const samples = useSamples();
  const samplesLoaded = useAudio((s) => !!view && s.store?.projectId === view.project.id);
  const duckCurve = useDuckCurve();
  const selectedClip = useAudio((s) => s.selectedClip);
  const readOnly = disabled || isReviewing(view?.project);
  const [addDrop, setAddDrop] = useState(false);

  if (!mix) return null;
  const full = backgroundChannels(mix).length >= MIX_LIMITS.backgrounds;
  const hasVoice = !!view?.project.audio;

  const accepts = (e: DragEvent) => {
    const t = e.dataTransfer.types;
    return t.includes(SAMPLE_DRAG_MIME) || t.includes(LIBRARY_DRAG_MIME) || t.includes('Files');
  };
  const onAddDragOver = (e: DragEvent<HTMLButtonElement>) => {
    if (readOnly || full || !accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setAddDrop(true);
  };
  const onAddDrop = (e: DragEvent<HTMLButtonElement>) => {
    setAddDrop(false);
    if (readOnly || full || !accepts(e)) return;
    e.preventDefault();
    dropOnChannel(e, NEW_CHANNEL, snapEdge(timeAtClientX(e.clientX), snapTargetsOf(currentMix(), null), geometry.pxPerSec, e.altKey));
  };

  return (
    <>
      {mix.channels.map((ch) => {
        const tag = channelTag(mix, ch.id);
        const voice = ch === mix.channels[0];
        // A header and its lane: two cells of the grid.
        return (
          <Fragment key={ch.id}>
            <ChannelHead
              channel={ch}
              tag={tag}
              duck={mix.duck}
              disabled={readOnly}
              noVoice={!hasVoice}
              selected={selectedStrip === ch.id}
              onSelect={selectedStrip === undefined ? undefined : () => useAudio.getState().selectStrip(ch.id)}
            >
              {headExtra?.(ch.id)}
            </ChannelHead>
            <AudioLane
              channel={ch}
              tag={tag}
              geometry={geometry}
              plan={plan}
              samples={samples}
              samplesLoaded={samplesLoaded}
              duckCurve={duckCurve}
              selectedClip={selectedClip}
              readOnly={readOnly}
              registerPainter={registerPainter}
              requestRedraw={requestRedraw}
              scrub={scrub}
              timeAtClientX={timeAtClientX}
            >
              {voice && (
                <>
                  {voiceOverlay}
                  {hasVoice && !waveform && <span className="tl-track-empty">Loading waveform…</span>}
                  {hasVoice && waveform?.length === 0 && <span className="tl-track-empty">Waveform unavailable</span>}
                  {view && !hasVoice && <span className="tl-track-empty">No audio</span>}
                </>
              )}
            </AudioLane>
          </Fragment>
        );
      })}
      <button
        type="button"
        className={`tl-add-row${addDrop ? ' is-drop' : ''}`}
        disabled={readOnly || full}
        title={full ? `A project can have at most ${MIX_LIMITS.backgrounds} background channels.` : 'Add a background channel'}
        onClick={() => useAudio.getState().addChannel()}
        onDragEnter={onAddDragOver}
        onDragOver={onAddDragOver}
        onDragLeave={() => setAddDrop(false)}
        onDrop={onAddDrop}
      >
        <span className="tl-add-label">+ Add channel</span>
      </button>
    </>
  );
}
