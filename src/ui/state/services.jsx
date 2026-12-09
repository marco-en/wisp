// The services created by bootstrap (store, blobs, seeds, swarm, network, rooms,
// media, backups, devices, identity, settings), available to every component through useServices().

import { createContext, useContext } from 'react';

const ServicesContext = createContext(null);

export function ServicesProvider({ services, children }) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}

/** @returns {{ store, blobs, seeds, swarm, network, rooms, media, backups, devices, identity, settings, saveSettings, profileName }} */
export function useServices() {
  const services = useContext(ServicesContext);
  if (!services) throw new Error('useServices() outside <ServicesProvider>');
  return services;
}

/** Your own id: the person, whichever device this is (DESIGN.md §3.2). */
export const useMe = () => useServices().identity.id;
