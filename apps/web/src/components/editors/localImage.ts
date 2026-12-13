import Image from '@tiptap/extension-image';
import type { ImageResolver } from '../../lib/localAssets';

/** Map the DOM src, not the ProseMirror/Yjs attribute or Markdown serializer. */
export function localImage(resolve: ImageResolver) {
  return Image.extend({
    renderHTML({ HTMLAttributes }) {
      const src: unknown = HTMLAttributes.src;
      return ['img', { ...HTMLAttributes, src: typeof src === 'string' ? resolve(src) : null }];
    },
  // Match the server's inline image schema so Yjs can keep images inside paragraphs.
  }).configure({ inline: true, allowBase64: false });
}
