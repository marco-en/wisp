// Entry point: start the services, then render the interface (or the reason it can't start).

import { createRoot } from 'react-dom/client';
import { bootstrap, BootError } from './bootstrap.js';
import { Root } from './ui/Root.jsx';

const root = createRoot(document.getElementById('app'));

bootstrap().then(
  (services) => root.render(<Root services={services} />),
  (err) => {
    if (!(err instanceof BootError)) console.error(err);
    const error =
      err instanceof BootError
        ? err
        : new BootError('Something went wrong while starting', String(err?.message ?? err));
    root.render(<Root error={error} />);
  },
);
