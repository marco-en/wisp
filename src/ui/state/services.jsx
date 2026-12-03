// The services created by bootstrap (store, blobs, swarm, network, rooms,
// media, backups, identity, settings), available to every component through useServices().

import { createContext, useContext } from 'react';

const ServicesContext = createContext(null);

export function ServicesProvider({ services, children }) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}

/** @returns {{ store, blobs, swarm, network, rooms, media, backups, identity, settings, saveSettings, profileName }} */
export function useServices() {
  const services = useContext(ServicesContext);
  if (!services) throw new Error('useServices() outside <ServicesProvider>');
  return services;
}

/** Your own author id. */
export const useMe = () => useServices().identity.id;
