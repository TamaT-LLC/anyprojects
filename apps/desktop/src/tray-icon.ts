import { existsSync } from "node:fs";
import path from "node:path";

/**
 * macOS menu bar (`NSStatusItem`) template icon loader and embedded dev-mode PNG fallback.
 *
 * The packaged app ships `web/anyprojectsTrayTemplate.png` (`18x18` `@1x`) alongside
 * `web/anyprojectsTrayTemplate@2x.png` (`36x36` `@2x`). Electron on macOS automatically pairs
 * the `@2x` representation when `nativeImage.createFromPath` loads the base `*Template.png`.
 * In unbuilt dev launches where `web/` is absent, `loadTrayNativeImage` reconstructs the same
 * multi-DPI template `NativeImage` from the embedded PNG buffers below.
 */

export const TRAY_ICON_TEMPLATE_FILENAME = "anyprojectsTrayTemplate.png" as const;

export const TRAY_ICON_1X_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAABIAAAASCAYAAABWzo5XAAAA5UlEQVR42mNgGGrAH4jfAPE/INYl1xB2IH4GxP+BeBclrkmCGgLC7kAsBsSh5Bh0AWrIFSBmBOIWIL4EZRMN3JBckwzEXED8Gsp3IsWg7VBNL4GYAxpez6Fim4k1RB0aSyBNdUji9VAxkJwmMQbNhmr4AcTiQMwCxaJA/A0qN4OQIciKZ0LFMoE4A8qeBZX7DrUEJ2hAcz43NC2BwooX6u2/UDW1+BIgLEC3QMXqkGIPpnErWkRggBQkTc5Qb35EEvsM9Y4LklgSNoMuQiWJSXTnoWovo6v1QLIljoiYjUfLPoMQAACDA0pDUJUB9gAAAABJRU5ErkJggg==";

export const TRAY_ICON_2X_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAACQAAAAkCAYAAADhAJiYAAAB40lEQVR42u2Wu0oDURCGo9HGqMFajSBiJyheCxGxFhWN2lgrGIhBX0EFE1L5AErwQmwE0UoE70J8AFG8FLbeQYUkorNwFg7H/2w2ydlsswN/s/PP7Ldn2dlxuZxwwt5oIu2TPkm/TMt2wdSSXjgQTT+kBruAYgKMpm27YKpJSQDUbRdQGMBccvlS0mShYDykZwA0znkmmMdTCKAggHlkp6JHgl2fshqmmHQLgOY4Ty93/ZrVWBbDAOaD5OU8O0K+30qgEwAU5fKNbBbx+QOrYNoATJpUz3nqSCnga7ECaBPcKA58W8AXUw1TIxmEXcDbDnxJ1kNZRMBNTg3858C/qAqmgvQKbjBiUOMHfu1HXK4CKASa35PcnKeKSQ+3ZF4F8oWRNQ6CVxoWrs2YeJCsAx39O6lS+PN/kb5JPhOveigfoDPQcEnwrHK5FRNbwXGuMLLP1yessGlhY2w2sTd15gIUB43WBM8e8OwKnnXg2cgWRvYL6OA8PSCvq4/ztYJ8SjjpjBEFTQ65fJFk+OlKMI8eR8ATyWYQvoEGA5xn1ABGl5/zD0q+Vq8ZoFlQfJPnoqWd1hXoGzIzCO9A4bSCiR8AfR9IJUZFY6BI1bJeRnrK8Gr/xQUomFe4NSxIPgAnnFAWf8SEKTwQzw/SAAAAAElFTkSuQmCC";

export interface ElectronNativeImageLike {
  isEmpty?(): boolean;
  resize?(options: { width: number; height: number; quality: "best" }): ElectronNativeImageLike;
  setTemplateImage?(option: boolean): void;
  addRepresentation?(options: {
    readonly scaleFactor: number;
    readonly width?: number;
    readonly height?: number;
    readonly buffer?: Buffer;
  }): void;
}

export interface ElectronNativeImageFactoryLike {
  createEmpty(): ElectronNativeImageLike;
  createFromPath?(imagePath: string): ElectronNativeImageLike;
  createFromBuffer?(
    buffer: Buffer,
    options?: {
      readonly width?: number;
      readonly height?: number;
      readonly scaleFactor?: number;
    },
  ): ElectronNativeImageLike;
}

export interface LoadedTrayNativeImage {
  readonly image: ElectronNativeImageLike;
  readonly hasIcon: boolean;
}

export function loadTrayNativeImage(
  nativeImage: ElectronNativeImageFactoryLike,
  appPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): LoadedTrayNativeImage {
  if (platform === "win32") {
    // Windows の明暗両テーマで判別できる、濃い背景付きのカラーロゴを使う。
    if (appPath)
      for (const dir of ["web", "../web/public"]) {
        const image = nativeImage.createFromPath?.(path.join(appPath, dir, "anyprojects.png"));
        if (image && !image.isEmpty?.())
          return {
            image: image.resize?.({ width: 32, height: 32, quality: "best" }) ?? image,
            hasIcon: true,
          };
      }
    return { image: nativeImage.createEmpty(), hasIcon: false };
  }
  if (appPath && typeof nativeImage.createFromPath === "function") {
    const candidate = path.join(appPath, "web", TRAY_ICON_TEMPLATE_FILENAME);
    if (existsSync(candidate)) {
      try {
        const image = nativeImage.createFromPath(candidate);
        if (image && image.isEmpty?.() !== true) {
          image.setTemplateImage?.(true);
          return { image, hasIcon: true };
        }
      } catch {
        // Fall through to embedded buffer fallback.
      }
    }
  }

  if (typeof nativeImage.createFromBuffer === "function") {
    try {
      const image = nativeImage.createFromBuffer(Buffer.from(TRAY_ICON_1X_PNG_BASE64, "base64"), {
        width: 18,
        height: 18,
        scaleFactor: 1,
      });
      if (image && image.isEmpty?.() !== true) {
        image.addRepresentation?.({
          scaleFactor: 2,
          width: 36,
          height: 36,
          buffer: Buffer.from(TRAY_ICON_2X_PNG_BASE64, "base64"),
        });
        image.setTemplateImage?.(true);
        return { image, hasIcon: true };
      }
    } catch {
      // Fall through to empty native image fallback.
    }
  }

  return { image: nativeImage.createEmpty(), hasIcon: false };
}
