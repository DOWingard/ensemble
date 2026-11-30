// The audio rows behind the timeline's rows seam: every channel of the mix as a lane, with the row
// that adds a background channel (AudioLanes).
import {AudioLanes} from './AudioLanes';
import type {TimelineRowsProps} from './rows';

export function AudioRows(props: TimelineRowsProps) {
  return <AudioLanes {...props} />;
}
