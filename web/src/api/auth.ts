/**
 * API key state. Locally the server needs no key; when any call answers 401 the
 * client flips `needsKey`, the app shows a prompt, and the key is kept in
 * localStorage and sent as a bearer token from then on.
 */
import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'wf.apiKey';

export interface AuthState {
  key: string;
  /** The prompt is open. */
  needsKey: boolean;
  /** The server has answered 401 at least once, so a key is (still) needed. */
  required: boolean;
  /** Bumped whenever the key changes, so queries know to refetch. */
  epoch: number;
}

function readStoredKey(): string {
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

/**
 * Mirrors the key into a cookie for artifact download links (`/agent/artifacts/:id/download`), which a
 * browser follows without our bearer header. Cookies ignore the port, so the link works on the API's own
 * port too. The server accepts the cookie on that route only.
 */
function writeKeyCookie(key: string): void {
  const attrs = `Path=/api/v1/agent/artifacts; SameSite=Lax${window.location.protocol === 'https:' ? '; Secure' : ''}`;
  document.cookie = key
    ? `wf_key=${encodeURIComponent(key)}; ${attrs}; Max-Age=31536000`
    : `wf_key=; ${attrs}; Max-Age=0`;
}

let state: AuthState = { key: readStoredKey(), needsKey: false, required: false, epoch: 0 };
writeKeyCookie(state.key);
/** After "Not now" the prompt stays closed until the user reopens it, however many 401s follow. */
let dismissed = false;
const listeners = new Set<() => void>();

function set(next: AuthState): void {
  state = next;
  for (const l of listeners) l();
}

export const auth = {
  getKey(): string {
    return state.key;
  },
  getState(): AuthState {
    return state;
  },
  setKey(key: string): void {
    const trimmed = key.trim();
    try {
      if (trimmed) window.localStorage.setItem(STORAGE_KEY, trimmed);
      else window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Storage unavailable (private mode): the key still works for this session.
    }
    writeKeyCookie(trimmed);
    dismissed = false;
    set({ key: trimmed, needsKey: false, required: false, epoch: state.epoch + 1 });
  },
  /** Called by the API client on a 401. */
  requireKey(): void {
    const open = state.needsKey || !dismissed;
    if (!state.required || open !== state.needsKey) set({ ...state, required: true, needsKey: open });
  },
  dismissPrompt(): void {
    dismissed = true;
    if (state.needsKey) set({ ...state, needsKey: false });
  },
  openPrompt(): void {
    dismissed = false;
    if (!state.needsKey) set({ ...state, needsKey: true });
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export function useAuth(): AuthState {
  return useSyncExternalStore(auth.subscribe, auth.getState);
}
