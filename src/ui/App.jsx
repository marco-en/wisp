// The running app: shared state providers, then hash routes inside the shell.
//
// To add a section, add it to NAV_ITEMS (navigation.jsx) and give it a route here.

import { HashRouter, Navigate, Route, Routes, useParams } from 'react-router';
import { isAuthorId } from '../core/feed.js';
import { ServicesProvider, useServices } from './state/services.jsx';
import { ViewsProvider, useViews } from './state/views.jsx';
import { ToastProvider } from './state/toast.jsx';
import { AppShell } from './layout/AppShell.jsx';
import { HomePage } from './pages/HomePage.jsx';
import { EveryonePage } from './pages/EveryonePage.jsx';
import { PeoplePage } from './pages/PeoplePage.jsx';
import { NetworkPage } from './pages/network/NetworkPage.jsx';
import { ProfilePage } from './pages/ProfilePage.jsx';
import { PersonPage } from './pages/PersonPage.jsx';

export function App({ services }) {
  return (
    <ServicesProvider services={services}>
      <ViewsProvider>
        <ToastProvider>
          <HashRouter>
            <AppRoutes />
          </HashRouter>
        </ToastProvider>
      </ViewsProvider>
    </ServicesProvider>
  );
}

function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route path="home" element={<HomePage />} />
        <Route path="everyone" element={<EveryonePage />} />
        <Route path="people" element={<PeoplePage />} />
        <Route path="network" element={<NetworkPage />} />
        <Route path="me" element={<ProfilePage />} />
        <Route path="u/:id" element={<PersonRoute />} />
        <Route path="*" element={<Navigate to="/home" replace />} />
      </Route>
    </Routes>
  );
}

/** #/u/<id>: someone's page; your own id shows your profile; a device's id, its person's page. */
function PersonRoute() {
  const { id } = useParams();
  const { identity } = useServices();
  const views = useViews();
  if (!isAuthorId(id)) return <Navigate to="/home" replace />;
  if (views.personOf(id) !== id) return <Navigate to={`/u/${views.personOf(id)}`} replace />;
  if (id === identity.id) return <ProfilePage />;
  return <PersonPage key={id} author={id} />;
}
