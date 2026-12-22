import { createHash } from 'node:crypto';
import { hashInspectionFiles, type InspectRenderSnapshot } from '@curio/shared';

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function matchesSnapshot(snapshot: InspectRenderSnapshot): boolean {
  const { provenance, rendered_html, files, content, assets } = snapshot;
  if (files) {
    if (hashInspectionFiles(files) !== provenance.rendered_sha256) return false;
  } else if (rendered_html != null) {
    if (sha256(rendered_html) !== provenance.rendered_sha256) return false;
  } else {
    // Raw source follows the same domain separation as Curio's contentSha256.
    if (content == null || sha256(`single\n${content}`) !== provenance.content_sha256) return false;
    if (provenance.rendered_sha256 && sha256(content) !== provenance.rendered_sha256) return false;
  }
  return Object.values(assets ?? {}).every((asset) =>
    sha256(Buffer.from(asset.data_base64, 'base64')) === asset.sha256);
}
