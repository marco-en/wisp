// The form for writing: a new post, a reply, or a quote rewisp (DESIGN.md
// §4.2, §4.3). The same component in all three; what changes is the message it
// publishes, the draft it keeps, and what it shows above the text.
//
// Images come from the attach button, a paste, or a drop on the form. Each is
// resized and re-encoded on this device (src/ui/lib/images.js) before it can
// be posted; the original file never leaves it. The text and the attached
// images are kept per draft while you visit other sections, or close the
// dialog.

import { useMemo, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import AddPhotoAlternateOutlinedIcon from '@mui/icons-material/AddPhotoAlternateOutlined';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import CloseIcon from '@mui/icons-material/Close';
import VisibilityOffOutlinedIcon from '@mui/icons-material/VisibilityOffOutlined';
import { LIMITS, MAX_MESSAGE_BYTES } from '../../core/feed.js';
import { canonicalize, randomId, utf8 } from '../../core/encoding.js';
import { imagesOf } from '../../core/images.js';
import { useMe, useServices } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { usePublish } from '../state/actions.js';
import { useToast } from '../state/toast.jsx';
import { usePersistentState } from '../state/usePersistentState.js';
import { draftImages, useDraftImages } from '../state/draftImages.js';
import { imageEntry, preparedBytes, prepareImage } from '../lib/images.js';
import { QuoteCard, refOf } from './thread.jsx';

const COUNTER_FROM = 500; // show characters left once fewer than this remain
const ENVELOPE_BYTES = 400; // author, seq, prev, ts, type and signature around the body

const megabytes = (bytes) =>
  bytes < 1024 * 1024 ? `${bytes && Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** Bytes of every image version in your own posts, replies included: this is about the device, not the feed. */
function useOwnImageBytes() {
  const me = useMe();
  const views = useViews();
  return useMemo(() => {
    let total = 0;
    for (const entry of [...views.postsBy(me), ...views.repliesBy(me)]) {
      for (const image of imagesOf(entry.msg)) total += image.bytes + (image.zoom?.bytes ?? 0);
    }
    return total;
  }, [views, me]);
}

/**
 * @param {object}   [options]
 * @param {object}   [options.replyTo]   the entry being answered: publishes a reply
 * @param {object}   [options.quote]     the entry to carry along: publishes a quote rewisp
 * @param {Function} [options.onDone]    called once something was published
 * @param {boolean}  [options.embedded]  inside a card or dialog of its own: no card here
 * @param {boolean}  [options.focus]     take the caret on mount: for a dialog, which was asked for
 */
export function Composer({ replyTo = null, quote = null, onDone, embedded = false, focus = false }) {
  const { blobs } = useServices();
  const views = useViews();
  const publish = usePublish();
  const toast = useToast();
  const kind = replyTo ? 'reply' : quote ? 'quote' : 'post';
  const draftKey = replyTo || quote ? `${kind}:${(replyTo ?? quote).id}` : 'post';
  const draft = draftImages(draftKey);
  const [text, setText] = usePersistentState(`draft:${draftKey}`, '');
  const [sensitive, setSensitive] = usePersistentState(`draft:sensitive:${draftKey}`, false);
  const items = useDraftImages(draftKey);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [altFor, setAltFor] = useState(null); // id of the image whose description is being edited
  const fileInput = useRef(null);
  const ownBytes = useOwnImageBytes();

  const left = LIMITS.postLength - text.length;
  const processing = items.some((item) => item.status === 'processing');
  const draftBytes = items.reduce((n, item) => n + (item.prepared ? preparedBytes(item.prepared) : 0), 0);
  const canPost = !busy && !processing && (text.trim().length > 0 || items.length > 0);

  const addFiles = (fileList) => {
    const files = [...fileList];
    const images = files.filter((file) => file.type.startsWith('image/'));
    if (images.length < files.length) toast('Only images can be attached.', 'warning');
    const room = LIMITS.images - draft.get().length;
    if (images.length > room) toast(`Up to ${LIMITS.images} images per post.`, 'warning');
    for (const file of images.slice(0, Math.max(0, room))) {
      const id = randomId(8);
      draft.add({ id, name: file.name, isGif: file.type === 'image/gif', status: 'processing', prepared: null, previewUrl: null, alt: '' });
      prepareImage(file).then(
        (prepared) => {
          const others = draft.get().filter((item) => item.id !== id);
          if (others.length === draft.get().length) return; // removed while it was encoding
          if (others.some((item) => item.prepared?.display.hash === prepared.display.hash)) {
            draft.remove(id);
            toast('This image is already attached.', 'warning');
            return;
          }
          const previewUrl = URL.createObjectURL(new Blob([prepared.display.bytes], { type: prepared.display.type }));
          draft.update(id, { status: 'ready', prepared, previewUrl });
        },
        (err) => {
          draft.remove(id);
          toast(`${file.name || 'Image'}: ${err.message}`, 'error');
        },
      );
    }
  };

  const submit = async (event) => {
    event.preventDefault();
    if (!canPost) return;
    const attached = draft.get();
    const body = {};
    const trimmed = text.trim();
    if (trimmed) body.text = trimmed;
    if (attached.length) {
      body.images = attached.map((item) => imageEntry(item.prepared, item.alt));
      if (sensitive) body.sensitive = true;
    }
    // Each reference costs about 240 bytes of the 16 KB a message may take
    // (§4.3), so it goes in before the size is checked.
    if (replyTo) body.reply = views.replyRefsTo(replyTo);
    if (quote) body.quote = refOf(quote);
    if (utf8(canonicalize(body)).length + ENVELOPE_BYTES > MAX_MESSAGE_BYTES) {
      toast('Too long to post with these images: shorten the text or the image descriptions.', 'error');
      return;
    }
    setBusy(true);
    try {
      // Blobs first: peers that see the post can fetch its images at once.
      for (const { prepared } of attached) {
        await blobs.put(prepared.display.hash, prepared.display.bytes);
        if (prepared.zoom) await blobs.put(prepared.zoom.hash, prepared.zoom.bytes);
      }
      if (await publish('post', body)) {
        setText('');
        setSensitive(false);
        draft.clear();
        onDone?.();
      }
    } catch (err) {
      toast(`Could not save the images: ${err.message}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const onDragOver = (event) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    setDragging(true);
  };
  const onDrop = (event) => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    setDragging(false);
    addFiles(event.dataTransfer.files);
  };

  const altItem = items.find((item) => item.id === altFor);
  const label = { post: 'New post', reply: 'Reply', quote: 'Quote' }[kind];
  const placeholder = {
    post: "What's on your mind?",
    reply: 'Write a reply',
    quote: 'Add something of your own',
  }[kind];

  const form = (
    <Box
      component="form"
      className={embedded ? 'composer embedded' : 'composer'}
      onSubmit={submit}
      onDragOver={onDragOver}
      onDragLeave={(event) => !event.currentTarget.contains(event.relatedTarget) && setDragging(false)}
      onDrop={onDrop}
      sx={dragging ? { outline: 2, outlineColor: 'primary.main', outlineOffset: 2, borderRadius: 1 } : undefined}
    >
      {replyTo && (
        <Typography variant="body2" color="text.secondary" className="replying-to" sx={{ mb: 0.5 }}>
          Replying to {views.nameOf(views.authorOf(replyTo)) ?? 'them'}
        </Typography>
      )}
      <TextField
        name="text"
        value={text}
        autoFocus={focus}
        onChange={(event) => setText(event.target.value)}
        onPaste={(event) => {
          const files = [...event.clipboardData.files].filter((file) => file.type.startsWith('image/'));
          if (!files.length) return;
          event.preventDefault();
          addFiles(files);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.currentTarget.closest('form').requestSubmit();
          }
        }}
        placeholder={placeholder}
        multiline
        minRows={3}
        fullWidth
        variant="standard"
        slotProps={{
          htmlInput: { maxLength: LIMITS.postLength, 'aria-label': label },
          input: { disableUnderline: true, sx: { fontSize: '1.05rem' } },
        }}
      />
      {quote && <QuoteCard quote={refOf(quote)} />}

      {items.length > 0 && (
        <Box className="draft-images" sx={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 1, mt: 1 }}>
          {items.map((item, i) => (
            <DraftImage key={item.id} draft={draft} item={item} index={i} count={items.length} onAlt={() => setAltFor(item.id)} />
          ))}
        </Box>
      )}
      {items.some((item) => item.isGif) && (
        <Typography variant="caption" color="text.secondary" component="p" className="gif-note" sx={{ mt: 0.5 }}>
          GIFs are posted as a still picture: only the first frame.
        </Typography>
      )}

      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', borderTop: 1, borderColor: 'divider', pt: 1, mt: 1 }}>
        <Tooltip title="Add images (or paste, or drop them here)">
          <span>
            <IconButton aria-label="Add images" className="attach" onClick={() => fileInput.current.click()} disabled={items.length >= LIMITS.images} sx={{ ml: -1 }}>
              <AddPhotoAlternateOutlinedIcon />
            </IconButton>
          </span>
        </Tooltip>
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          multiple
          hidden
          className="image-input"
          onChange={(event) => {
            addFiles(event.target.files);
            event.target.value = '';
          }}
        />
        {items.length > 0 && (
          <Button
            size="small"
            className="sensitive-toggle"
            aria-pressed={sensitive}
            color={sensitive ? 'warning' : 'inherit'}
            variant={sensitive ? 'contained' : 'text'}
            startIcon={<VisibilityOffOutlinedIcon />}
            onClick={() => setSensitive(!sensitive)}
            sx={sensitive ? undefined : { color: 'text.secondary' }}
          >
            Sensitive
          </Button>
        )}
        <Typography variant="caption" color="text.secondary" className="image-total" sx={{ mr: 'auto', display: { xs: 'none', sm: 'block' } }}>
          {ownBytes + draftBytes > 0
            ? `Your images: ${megabytes(ownBytes)}${draftBytes ? ` · this one adds ${megabytes(draftBytes)}` : ''}`
            : 'Ctrl/⌘ + Enter to send'}
        </Typography>
        <Typography variant="body2" color="warning.main" className="counter" sx={{ ml: 'auto' }}>
          {left < COUNTER_FROM ? left : ''}
        </Typography>
        <Button type="submit" variant="contained" className="submit" disabled={!canPost}>
          {processing ? 'Preparing…' : { post: 'Post', reply: 'Reply', quote: 'Rewisp' }[kind]}
        </Button>
      </Stack>
      {altItem && <AltDialog draft={draft} item={altItem} onClose={() => setAltFor(null)} />}
    </Box>
  );

  // In a dialog the paper around it is the card already.
  return embedded ? (
    form
  ) : (
    <Card className="card">
      <CardContent>{form}</CardContent>
    </Card>
  );
}

function DraftImage({ draft, item, index, count, onAlt }) {
  const label = `image ${index + 1}`;
  const overlay = { bgcolor: 'rgba(0, 0, 0, 0.6)', color: '#fff', '&:hover': { bgcolor: 'rgba(0, 0, 0, 0.8)' } };
  return (
    <Box
      className="draft-image"
      data-status={item.status}
      sx={{ position: 'relative', aspectRatio: '1 / 1', borderRadius: 1, overflow: 'hidden', bgcolor: 'action.hover', border: 1, borderColor: 'divider' }}
    >
      {item.previewUrl ? (
        <Box component="img" src={item.previewUrl} alt={item.alt || ''} sx={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
      ) : (
        <Box sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }} aria-label={`Preparing ${label}`}>
          <CircularProgress size={24} />
        </Box>
      )}
      <IconButton size="small" aria-label={`Remove ${label}`} className="remove" onClick={() => draft.remove(item.id)} sx={{ position: 'absolute', top: 4, right: 4, p: 0.25, ...overlay }}>
        <CloseIcon fontSize="small" />
      </IconButton>
      {item.status === 'ready' && (
        <Stack direction="row" sx={{ position: 'absolute', left: 4, right: 4, bottom: 4, alignItems: 'center' }}>
          <Button size="small" className="alt-button" onClick={onAlt} sx={{ minWidth: 0, px: 0.75, py: 0, fontSize: '0.7rem', fontWeight: 700, ...overlay }}>
            {item.alt ? 'ALT ✓' : '+ ALT'}
          </Button>
          <Box sx={{ ml: 'auto', display: 'flex', gap: 0.25 }}>
            {index > 0 && (
              <IconButton size="small" aria-label={`Move ${label} earlier`} onClick={() => draft.move(item.id, -1)} sx={{ p: 0.1, ...overlay }}>
                <ChevronLeftIcon fontSize="small" />
              </IconButton>
            )}
            {index < count - 1 && (
              <IconButton size="small" aria-label={`Move ${label} later`} onClick={() => draft.move(item.id, 1)} sx={{ p: 0.1, ...overlay }}>
                <ChevronRightIcon fontSize="small" />
              </IconButton>
            )}
          </Box>
        </Stack>
      )}
    </Box>
  );
}

function AltDialog({ draft, item, onClose }) {
  const [alt, setAlt] = useState(item.alt);
  const save = (event) => {
    event.preventDefault();
    event.stopPropagation(); // the dialog is a portal: React would bubble this submit to the composer's form

    draft.update(item.id, { alt: alt.trim() });
    onClose();
  };
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm" className="alt-dialog" slotProps={{ paper: { component: 'form', onSubmit: save } }}>
      <DialogTitle>Describe this image</DialogTitle>
      <DialogContent>
        {item.previewUrl && (
          <Box component="img" src={item.previewUrl} alt="" sx={{ display: 'block', maxWidth: '100%', maxHeight: 240, mx: 'auto', mb: 2, borderRadius: 1 }} />
        )}
        <TextField
          autoFocus
          name="alt"
          value={alt}
          onChange={(event) => setAlt(event.target.value)}
          placeholder="What does it show? People who can't see it will hear this."
          multiline
          minRows={2}
          fullWidth
          helperText={`${alt.length} / ${LIMITS.altLength}`}
          slotProps={{ htmlInput: { maxLength: LIMITS.altLength, 'aria-label': 'Image description' } }}
        />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="contained">
          Save
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/**
 * The composer in a dialog: replying to a post from a feed, or passing one on
 * with something of your own (DESIGN.md §4.3). What you are answering is shown
 * above the box, so you can see it while the feed is behind the dialog.
 */
export function ComposerDialog({ replyTo = null, quote = null, onClose }) {
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm" className="composer-dialog">
      <DialogTitle>{replyTo ? 'Reply' : 'Rewisp with a comment'}</DialogTitle>
      <DialogContent>
        {replyTo && <QuoteCard quote={refOf(replyTo)} className="parent" />}
        <Composer replyTo={replyTo} quote={quote} onDone={onClose} embedded focus />
      </DialogContent>
    </Dialog>
  );
}
