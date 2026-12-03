/**
 * gifenc@1.0.3 ships no TypeScript declarations. This module declares the
 * small, stable surface TuiLens relies on; keep it free of `any` so the GIF
 * export path is type-checked like the rest of the codebase.
 */
declare module "gifenc" {
  export type GifColor = [number, number, number];
  export type GifPalette = GifColor[];
  export type GifColorFormat = "rgb565" | "rgb444" | "rgba4444";

  export interface GifQuantizeOptions {
    format?: GifColorFormat;
    clearAlpha?: boolean;
    clearAlphaColor?: number;
    clearAlphaThreshold?: number;
    oneBitAlpha?: boolean | number;
    useSqrt?: boolean;
  }

  export interface GifFrameOptions {
    palette?: GifPalette | null;
    delay?: number;
    /** 0 loops forever, -1 omits the Netscape extension, N repeats N times. */
    repeat?: number;
    transparent?: boolean;
    transparentIndex?: number;
    colorDepth?: number;
    dispose?: number;
  }

  export interface GifEncoderOptions {
    initialCapacity?: number;
    auto?: boolean;
  }

  export interface GifEncoder {
    writeFrame(index: Uint8Array, width: number, height: number, options?: GifFrameOptions): void;
    finish(): void;
    bytes(): Uint8Array;
    bytesView(): Uint8Array;
    reset(): void;
  }

  export function GIFEncoder(options?: GifEncoderOptions): GifEncoder;
  export function quantize(rgba: Uint8Array, maxColors: number, options?: GifQuantizeOptions): GifPalette;
  export function applyPalette(rgba: Uint8Array, palette: GifPalette, format?: GifColorFormat): Uint8Array;
}
