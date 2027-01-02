import { downloadBlob } from '../../../src/ui/dom';

/** 输入为实验室用同源渲染器合成的独立 SVG，按自身像素尺寸绘入对照图。 */
export async function paintSvg(ctx: CanvasRenderingContext2D, markup: string, x: number, y: number): Promise<void> {
  const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    ctx.drawImage(image, x, y);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function saveCanvas(canvas: HTMLCanvasElement, filename: string): Promise<void> {
  const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!png || !downloadBlob(filename, png)) throw new Error('无法保存 PNG 图片');
}
