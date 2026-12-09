// Full-screen image viewer (DESIGN.md "Zooming"), built on
// yet-another-react-lightbox: pinch, double-tap, wheel and keyboard zoom,
// swiping between a post's images, alt text as the caption.
//
// It opens on each image's display version. The first zoom on an image fetches
// its zoom version; the library then swaps it in once loaded (it picks the
// smallest source in `srcSet` that is sharp enough at the current zoom).
//
// Loaded on demand (React.lazy) so the library stays out of the main bundle.

import { useCallback, useEffect, useRef, useState } from 'react';
import Lightbox from 'yet-another-react-lightbox';
import Zoom from 'yet-another-react-lightbox/plugins/zoom';
import Captions from 'yet-another-react-lightbox/plugins/captions';
import Counter from 'yet-another-react-lightbox/plugins/counter';
import 'yet-another-react-lightbox/styles.css';
import 'yet-another-react-lightbox/plugins/captions.css';
import 'yet-another-react-lightbox/plugins/counter.css';
import { useBlobUrls, thumbUrl } from '../state/media.js';
import { useT } from '../i18n/index.jsx';

const HISTORY_KEY = 'wispViewer';

export default function ImageViewer({ images, index, onClose }) {
  const t = useT();
  const count = images.length;
  const [open, setOpen] = useState(true);
  const current = useRef(index);
  const [zoomWanted, setZoomWanted] = useState(() => new Set());

  const displays = useBlobUrls(images);
  const zooms = useBlobUrls(
    images.map((image) => image.zoom ?? null),
    { load: images.map((_, i) => zoomWanted.has(i)) },
  );

  // The phone's back button closes the viewer: opening it adds a history entry
  // (same URL, so the router doesn't move).
  useEffect(() => {
    if (!history.state?.[HISTORY_KEY]) history.pushState({ ...history.state, [HISTORY_KEY]: true }, '');
    const onPop = () => setOpen(false);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const close = useCallback(() => {
    if (history.state?.[HISTORY_KEY]) history.back(); // popstate closes it
    else setOpen(false);
  }, []);

  const slides = images.map((image, i) => {
    const display = displays[i].url;
    const zoom = zooms[i].url;
    const largest = image.zoom ?? image;
    const srcSet = [];
    if (display) srcSet.push({ src: display, width: image.width, height: image.height });
    if (zoom) srcSet.push({ src: zoom, width: image.zoom.width, height: image.zoom.height });
    return {
      src: display ?? thumbUrl(image.thumb),
      // The largest version's size: zoom goes up to it (x maxZoomPixelRatio),
      // even before that version is here.
      width: largest.width,
      height: largest.height,
      alt: image.alt ?? (count > 1 ? t('images.imageOf', { n: i + 1, count }) : t('images.image')),
      description: image.alt,
      srcSet: srcSet.length ? srcSet : undefined,
    };
  });

  return (
    <Lightbox
      open={open}
      close={close}
      index={index}
      slides={slides}
      plugins={count > 1 ? [Zoom, Captions, Counter] : [Zoom, Captions]}
      carousel={{ finite: true, preload: 1 }}
      zoom={{ maxZoomPixelRatio: 2, scrollToZoom: true }}
      controller={{ closeOnBackdropClick: true, closeOnPullDown: true }}
      captions={{ descriptionTextAlign: 'center', descriptionMaxLines: 4 }}
      render={count > 1 ? undefined : { buttonPrev: () => null, buttonNext: () => null }}
      on={{
        view: ({ index: i }) => {
          current.current = i;
        },
        zoom: ({ zoom }) => {
          const i = current.current;
          if (zoom > 1 && images[i]?.zoom) setZoomWanted((wanted) => (wanted.has(i) ? wanted : new Set(wanted).add(i)));
        },
        exited: onClose,
      }}
    />
  );
}
