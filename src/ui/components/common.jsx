// Generic pieces shared by several sections.

import { useEffect, useRef, useState } from 'react';
import { keyframes } from '@emotion/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { copyText } from '../lib/format.js';
import { monoFamily } from '../theme.js';

/** A card with an optional heading. Extra props go to the Card. */
export function Section({ title, children, className = '', contentSx, ...props }) {
  return (
    <Card className={`card ${className}`.trim()} {...props}>
      <CardContent sx={contentSx}>
        {title && (
          <Typography variant="h2" component="h2" sx={{ mb: 1 }}>
            {title}
          </Typography>
        )}
        {children}
      </CardContent>
    </Card>
  );
}

export function EmptyState({ children }) {
  return (
    <Typography className="empty" color="text.secondary" align="center" sx={{ py: 5, px: 2 }}>
      {children}
    </Typography>
  );
}

const pulse = keyframes`50% { opacity: 0.35; }`;
const DOT_COLORS = { open: 'success.main', connecting: 'warning.main', closed: 'error.main', off: 'text.disabled' };

/** Connection state as a coloured dot: open, connecting (pulsing), closed, off. */
export function StatusDot({ state }) {
  return (
    <Box
      component="span"
      className={`dot ${state}`}
      aria-hidden="true"
      sx={{
        flex: 'none',
        display: 'inline-block',
        width: 9,
        height: 9,
        borderRadius: '50%',
        bgcolor: DOT_COLORS[state] ?? DOT_COLORS.off,
        ...(state === 'connecting' && {
          animation: `${pulse} 1.4s ease-in-out infinite`,
          '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
        }),
      }}
    />
  );
}

/** A button that copies `text` and briefly says whether it worked. */
export function CopyButton({ text, label = 'Copy', failedLabel = 'Copy failed', ...props }) {
  const [shown, setShown] = useState(label);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    setShown((await copyText(text)) ? 'Copied' : failedLabel);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setShown(label), 1500);
  };
  return (
    <Button variant="outlined" onClick={copy} {...props}>
      {shown}
    </Button>
  );
}

/** A full id with a copy button. */
export function IdLine({ id }) {
  return (
    <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', my: 0.5 }} className="id-line">
      <Box
        component="code"
        className="mono full-id"
        sx={{ fontFamily: monoFamily, fontSize: '0.85em', color: 'text.secondary', overflowWrap: 'anywhere' }}
      >
        {id}
      </Box>
      <CopyButton text={id} label="Copy ID" size="small" />
    </Stack>
  );
}

/** A read-only code to copy and send to someone. */
export function CodeBox({ code }) {
  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }} className="code-box">
      <TextField
        value={code}
        multiline
        minRows={3}
        maxRows={6}
        fullWidth
        size="small"
        onFocus={(event) => event.target.select()}
        slotProps={{
          htmlInput: { readOnly: true, spellCheck: false, 'aria-label': 'Code', className: 'code mono' },
          input: { sx: { fontFamily: monoFamily, fontSize: '0.75rem', wordBreak: 'break-all' } },
        }}
      />
      <CopyButton text={code} failedLabel="Select and copy manually" />
    </Stack>
  );
}
