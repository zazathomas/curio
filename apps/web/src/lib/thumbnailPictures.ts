/**
 * Pictures of already rendered gallery cards, kept in this browser so a card paints at once
 * instead of starting its app or diagram renderer again.
 *
 * Pictures belong to one signed-in account: another account (or signing out) erases them. They are
 * only ever looked up for rows the server has just listed for that account, and expire on their own.
 */

export interface ThumbnailPicture {
  /** A raster data URL (`image`) or diagram markup that is sanitized again before use (`svg`). */
  kind: 'image' | 'svg';
  data: string;
  /** The edge colour the app reported, for the card's contrast edge. */
  background?: string | undefined;
  /** Which version of an app this shows. */
  version?: number | undefined;
  savedAt: number;
}

/** After this a picture is still shown at once, but the card renders again behind it. */
export const PICTURE_FRESH_MS = 24 * 60 * 60 * 1000;
const PICTURE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PICTURES = 300;
/** Never hold the gallery up for the browser's storage. */
const HYDRATE_TIMEOUT_MS = 60;
const DATABASE = 'curio-thumbnails';
const STORE = 'pictures';

const memory = new Map<string, ThumbnailPicture>();
let owner: string | null = null;
let database: Promise<IDBDatabase | null> | null = null;

function openDatabase(): Promise<IDBDatabase | null> {
  database ??= new Promise((resolve) => {
    try {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null); // Private mode or blocked storage: pictures last for this tab only.
    }
  });
  return database;
}

async function withStore(mode: IDBTransactionMode, work: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openDatabase();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const transaction = db.transaction(STORE, mode);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
      work(transaction.objectStore(STORE));
    } catch {
      resolve();
    }
  });
}

/** Drop pictures that are too old, over the limit, or belong to another account. */
function sweep(keepOwner: string | null): Promise<void> {
  if (keepOwner === null) return withStore('readwrite', (store) => void store.clear());
  return withStore('readwrite', (store) => {
    const kept: { key: IDBValidKey; savedAt: number }[] = [];
    const cursorRequest = store.openCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (cursor) {
        const { savedAt } = cursor.value as ThumbnailPicture;
        const mine = String(cursor.key).startsWith(`${keepOwner}|`);
        if (!mine || Date.now() - savedAt > PICTURE_MAX_AGE_MS) cursor.delete();
        else kept.push({ key: cursor.key, savedAt });
        cursor.continue();
        return;
      }
      kept.sort((a, b) => b.savedAt - a.savedAt);
      for (const { key } of kept.slice(MAX_PICTURES)) store.delete(key);
    };
  });
}

/** Set the signed-in account. Changing it, or passing `null`, erases everyone else's pictures. */
export function setThumbnailOwner(userId: string | null): void {
  if (userId !== null && userId === owner) return;
  owner = userId;
  memory.clear();
  void sweep(userId);
}

/** Small stable hash (cyrb53) so a diagram's picture always matches its exact source. */
function digest(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

export const diagramPictureKey = (type: string, source: string, theme: string): string => `${type}#${digest(source)}|${theme}`;

/**
 * One picture per app; each new version replaces it. Apps follow the system colour scheme, not
 * Curio's theme, so that is part of the key.
 */
export function appPictureKey(slug: string): string {
  const dark = typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
  return `${slug}|${dark ? 'dark' : 'light'}`;
}

export function thumbnailPicture(key: string): ThumbnailPicture | null {
  return memory.get(key) ?? null;
}

export function saveThumbnailPicture(key: string, picture: Omit<ThumbnailPicture, 'savedAt'>): void {
  if (owner === null) return;
  const saved = { ...picture, savedAt: Date.now() };
  const storedKey = `${owner}|${key}`;
  memory.set(key, saved);
  void withStore('readwrite', (store) => void store.put(saved, storedKey));
}

/** Read the given pictures into memory; resolves early rather than delay the page. */
export async function loadThumbnailPictures(keys: readonly string[]): Promise<void> {
  const account = owner;
  const missing = keys.filter((key) => !memory.has(key));
  if (account === null || missing.length === 0) return;
  const read = withStore('readonly', (store) => {
    for (const key of missing) {
      const request = store.get(`${account}|${key}`);
      request.onsuccess = () => {
        const picture = request.result as ThumbnailPicture | undefined;
        if (picture && owner === account && Date.now() - picture.savedAt <= PICTURE_MAX_AGE_MS) memory.set(key, picture);
      };
    }
  });
  await Promise.race([read, new Promise<void>((resolve) => setTimeout(resolve, HYDRATE_TIMEOUT_MS))]);
}
