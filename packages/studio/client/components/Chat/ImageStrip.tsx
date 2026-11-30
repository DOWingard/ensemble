// The images waiting in a chat input, as thumbnails that can be taken out again.
import type {PendingImage} from '../../chatImages';
import {IconCross} from './icons';
import './ImageStrip.css';

export const ImageStrip = ({images, onRemove}: {images: readonly PendingImage[]; onRemove: (id: string) => void}) => {
  if (!images.length) return null;
  return (
    <ul className="chat-attach" aria-label="Attached images">
      {images.map((img, i) => (
        <li key={img.id} className="chat-attach-item">
          <img src={img.url} alt={`Attached image ${i + 1}`} draggable={false} />
          <button type="button" className="chat-attach-x" aria-label={`Remove attached image ${i + 1}`} title="Remove" onClick={() => onRemove(img.id)}>
            <IconCross size={9} />
          </button>
        </li>
      ))}
    </ul>
  );
};
