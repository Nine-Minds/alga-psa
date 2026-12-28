import puppeteer, { Browser } from 'puppeteer';
import { ISOLATED_RENDERER_BROWSER_ARGS } from '@alga-psa/core/rendering/isolatedRendering';

const MAX_BROWSERS = 5;

export class BrowserPoolService {
  private browserPool: Browser[] = [];
  private activeBrowsers = 0;

  constructor(private maxBrowsers: number = MAX_BROWSERS) {}

  private launchBrowser(): Promise<Browser> {
    return puppeteer.launch({
      headless: true,
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      args: ISOLATED_RENDERER_BROWSER_ARGS,
    });
  }

  private async acquireNewBrowser(): Promise<Browser> {
    // Reserve the slot before Chromium launches so simultaneous requests
    // cannot exceed the pool limit while launches are still pending.
    this.activeBrowsers += 1;
    try {
      return await this.launchBrowser();
    } catch (error) {
      this.activeBrowsers -= 1;
      throw error;
    }
  }

  async getBrowser(): Promise<Browser> {
    if (this.browserPool.length > 0) {
      const browser = this.browserPool.pop();
      if (browser && browser.connected) {
        this.activeBrowsers++;
        return browser!;
      }
    }

    if (this.activeBrowsers < this.maxBrowsers) {
      return this.acquireNewBrowser();
    }

    return new Promise((resolve, reject) => {
      const interval = setInterval(async () => {
        if (this.browserPool.length > 0) {
          const browser = this.browserPool.pop();
          if (browser && browser.connected) {
            clearInterval(interval);
            this.activeBrowsers++;
            resolve(browser!);
          }
        } else if (this.activeBrowsers < this.maxBrowsers) {
          // Stop the interval before awaiting: otherwise a slow launch lets the
          // next tick start a second one and blow past maxBrowsers.
          clearInterval(interval);
          try {
            resolve(await this.acquireNewBrowser());
          } catch (error) {
            // Without this the launch failure became an unhandled rejection and
            // the caller waited forever — which is how a missing chromium binary
            // presented as a hung PDF download rather than an error.
            reject(error);
          }
        }
      }, 100);
    });
  }

  async releaseBrowser(browser: Browser | null): Promise<void> {
    if (browser) {
      try {
        if (this.browserPool.length < this.maxBrowsers && browser.connected) {
          this.browserPool.push(browser);
        } else {
          await browser.close();
        }
      } finally {
        this.activeBrowsers--;
      }
    }
  }

  async cleanup(): Promise<void> {
    await Promise.all(this.browserPool.map(browser => browser.close()));
    this.browserPool = [];
    this.activeBrowsers = 0;
  }
}

export const browserPoolService = new BrowserPoolService();
