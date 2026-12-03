// Full-page message when the app cannot start.

import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Typography from '@mui/material/Typography';

export function Fatal({ title, paragraphs = [] }) {
  return (
    <Card className="card fatal" sx={{ maxWidth: 560, mx: 'auto', my: 8 }}>
      <CardContent>
        <Typography variant="h1" gutterBottom>
          {title}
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
