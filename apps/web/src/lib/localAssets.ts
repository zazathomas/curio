import { createContext } from 'react';

export type ImageResolver = (src: string) => string;
const unchanged: ImageResolver = (src) => src;
export const LocalAssetContext = createContext<ImageResolver>(unchanged);

/** Resolve only Curio's own relative upload URLs for IDs in the destination's clean
 * inventory. Other links retain their original meaning and normal authorization. */
export function localImageResolver(slug: string, ids?: readonly string[]): ImageResolver {
  if (!ids?.length) return unchanged;
  const clean = new Set(ids);
  return (src) => {
    const match = /^\/api\/v1\/artifacts\/[a-z0-9-]+\/assets\/([A-Za-z0-9_-]+)$/.exec(src);
    if (!match?.[1] || !clean.has(match[1])) return src;
    return `/api/v1/artifacts/${encodeURIComponent(slug)}/assets/${match[1]}`;
  };
}
