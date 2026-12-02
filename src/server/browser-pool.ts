import { chromium, type Browser } from "playwright";

export interface BrowserPoolOptions {
  maxConcurrent?: number;
  maxUsesPerBrowser?: number;
  launchBrowser?: () => Promise<Browser>;
}

export interface BrowserPool {
  runWithBrowser<T>(fn: (browser: Browser) => Promise<T>): Promise<T>;
  activeSlots(): number;
  queuedCount(): number;
  close(): Promise<void>;
}

interface ManagedBrowser {
  browser: Browser;
  uses: number;
  activeRefs: number;
  retired: boolean;
}

interface SlotWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
}

export function createBrowserPool(options?: BrowserPoolOptions): BrowserPool {
  const maxConcurrent = Math.max(1, Math.floor(options?.maxConcurrent ?? 2));
  const maxUsesPerBrowser = Math.max(1, Math.floor(options?.maxUsesPerBrowser ?? 100));
  const launchFn =
    options?.launchBrowser ?? (() => chromium.launch({ headless: true }));

  let current: ManagedBrowser | null = null;
  let launchingPromise: Promise<ManagedBrowser> | null = null;
  const retiredBrowsers = new Set<ManagedBrowser>();

  let activeCount = 0;
  const waitQueue: SlotWaiter[] = [];
  let closed = false;

  async function acquireSlot(): Promise<void> {
    if (closed) {
      throw new Error("BrowserPool is closed");
    }
    if (activeCount < maxConcurrent) {
      activeCount += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      waitQueue.push({ resolve, reject });
    });
  }

  function releaseSlot(): void {
    activeCount = Math.max(0, activeCount - 1);
    if (!closed && waitQueue.length > 0 && activeCount < maxConcurrent) {
      const next = waitQueue.shift()!;
      activeCount += 1;
      next.resolve();
    }
  }

  async function retireBrowser(managed: ManagedBrowser): Promise<void> {
    managed.retired = true;
    if (current === managed) {
      current = null;
    }
    if (managed.activeRefs === 0) {
      retiredBrowsers.delete(managed);
      await managed.browser.close().catch(() => {});
    } else {
      retiredBrowsers.add(managed);
    }
  }

  async function acquireBrowser(): Promise<ManagedBrowser> {
    if (closed) {
      throw new Error("BrowserPool is closed");
    }

    if (
      current &&
      !current.retired &&
      current.browser.isConnected() &&
      current.uses < maxUsesPerBrowser
    ) {
      const managed = current;
      managed.uses += 1;
      managed.activeRefs += 1;
      if (managed.uses >= maxUsesPerBrowser) {
        managed.retired = true;
        retiredBrowsers.add(managed);
        current = null;
      }
      return managed;
    }

    if (current) {
      void retireBrowser(current);
    }

    if (!launchingPromise) {
      launchingPromise = (async () => {
        const browser = await launchFn();
        const managed: ManagedBrowser = {
          browser,
          uses: 0,
          activeRefs: 0,
          retired: false,
        };
        if (closed) {
          await browser.close().catch(() => {});
          throw new Error("BrowserPool is closed");
        }
        current = managed;
        return managed;
      })().finally(() => {
        launchingPromise = null;
      });
    }

    await launchingPromise;
    return acquireBrowser();
  }

  async function releaseBrowser(managed: ManagedBrowser): Promise<void> {
    managed.activeRefs = Math.max(0, managed.activeRefs - 1);
    const disconnected = !managed.browser.isConnected();
    if ((managed.retired || disconnected) && managed.activeRefs === 0) {
      if (current === managed) {
        current = null;
      }
      retiredBrowsers.delete(managed);
      await managed.browser.close().catch(() => {});
    }
  }

  return {
    async runWithBrowser<T>(fn: (browser: Browser) => Promise<T>): Promise<T> {
      await acquireSlot();
      let managed: ManagedBrowser | null = null;
      try {
        managed = await acquireBrowser();
        return await fn(managed.browser);
      } finally {
        if (managed) {
          await releaseBrowser(managed);
        }
        releaseSlot();
      }
    },

    activeSlots(): number {
      return activeCount;
    },

    queuedCount(): number {
      return waitQueue.length;
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;

      while (waitQueue.length > 0) {
        const waiter = waitQueue.shift()!;
        waiter.reject(new Error("BrowserPool closed"));
      }

      if (launchingPromise) {
        await launchingPromise.catch(() => {});
      }

      const toClose: Browser[] = [];
      if (current) {
        toClose.push(current.browser);
        current = null;
      }
      for (const retired of retiredBrowsers) {
        toClose.push(retired.browser);
      }
      retiredBrowsers.clear();

      const unique = Array.from(new Set(toClose));
      await Promise.all(unique.map((browser) => browser.close().catch(() => {})));
    },
  };
}
