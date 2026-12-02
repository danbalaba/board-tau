/**
 * Lightweight Image Preloader Utility for Critical Global Kerby Mascot Assets.
 * Pre-loads only the 4 global navigation/page-loader poses into browser cache
 * so route transitions stay snappy without downloading all 107 mascot PNGs (~23 MB)
 * on initial visit. Flow-specific mascots load on demand via `preloadMascotGroup`.
 */

const CRITICAL_GLOBAL_MASCOT_ASSETS = [
  '/assets/mascot/kerby-global-search.png',
  '/assets/mascot/kerby-global-scooter.png',
  '/assets/mascot/kerby-global-studying.png',
  '/assets/mascot/kerby-global-navigation.png',
];

let isPreloaded = false;
const preloadedUrls = new Set<string>();
const preloadedImageCache: HTMLImageElement[] = [];

export function preloadMascotGroup(urls: string[]): void {
  if (typeof window === 'undefined' || process.env.NODE_ENV === 'test') return;

  const runPreload = () => {
    urls.forEach((src) => {
      if (!src || preloadedUrls.has(src)) return;
      preloadedUrls.add(src);
      const img = new Image();
      img.decoding = 'async';
      img.src = src;
      preloadedImageCache.push(img);
    });
  };

  if ('requestIdleCallback' in window) {
    (window as any).requestIdleCallback(runPreload);
  } else {
    setTimeout(runPreload, 200);
  }
}

export function preloadKerbyAssets(): void {
  if (typeof window === 'undefined' || isPreloaded || process.env.NODE_ENV === 'test') return;
  isPreloaded = true;
  preloadMascotGroup(CRITICAL_GLOBAL_MASCOT_ASSETS);
}
