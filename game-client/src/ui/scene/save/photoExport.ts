import { isSafeSvg } from '../../../core/save/sanitize';

/** Only the game's trusted, self-contained SVG is painted. A failed export still leaves an album snapshot. */
export async function photoPng(svg: string): Promise<Blob | undefined> {
  if (!isSafeSvg(svg) || svg.length > 600_000) return;
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 800;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const result = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (result && result.size <= 4 * 1024 * 1024) return result;
  } catch {
    return;
  } finally {
    URL.revokeObjectURL(url);
  }
}
