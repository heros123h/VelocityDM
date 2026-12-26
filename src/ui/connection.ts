/**
 * UI-local view of the backend connection. This is presentation state only,
 * not an IPC DTO. With an injected download client, App reads it from the
 * client's snapshot (see backend/download-client.ts).
 */
export type BackendConnectionState = 'disconnected' | 'connecting' | 'connected';

/**
 * Connection state of the inert shell (no download client injected, e.g. a
 * plain browser preview). Nothing here simulates a connection.
 */
export const INITIAL_CONNECTION_STATE: BackendConnectionState = 'disconnected';
