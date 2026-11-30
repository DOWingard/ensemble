// The Assets tab's left panel: what this project made that the Channelverse does not hold
// (characters, props, sets and any further category the server lists), then the Shorts and
// thumbnails made from the video.
import {ProjectAssetSections} from './ProjectAssetSections';
import {PromoSections} from './PromoSections';
import './Assets.css';

export function AssetsSidebar() {
  return (
    <aside className="panel area-side assets-side" aria-label="Project assets">
      <ProjectAssetSections />
      <PromoSections />
    </aside>
  );
}
