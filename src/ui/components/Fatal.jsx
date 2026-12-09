// Full-page message when the app cannot start.
//
// A BootError (src/bootstrap.js) names message keys rather than carrying
// English, so the reason the app won't start is in the reader's language. A
// failure we didn't foresee adds the error itself, untranslated: it comes from
// the browser.

import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Typography from '@mui/material/Typography';
import { useT } from '../i18n/index.jsx';

export function Fatal({ error }) {
  const t = useT();
  const paragraphs = [error.textKey && t(error.textKey, error.params), error.detail].filter(Boolean);

  return (
    <Card className="card fatal" sx={{ maxWidth: 560, mx: 'auto', my: 8 }}>
      <CardContent>
        <Typography variant="h1" gutterBottom>
          {t(error.titleKey)}
        </Typography>
        {paragraphs.map((text) => (
          <Typography key={text} sx={{ mb: 1 }}>
            {text}
          </Typography>
        ))}
      </CardContent>
    </Card>
  );
}
