import type { BrowserSessions } from './browser.js';

// Reserved transport envelope. Never register this as a model capability.
export const browserRelay = 'browser.relay';
export type BrowserCommand = Record<string, unknown>;
export type RelayDispatch = (command: BrowserCommand, agent: boolean) => Promise<Record<string, unknown>>;

export async function browserPanel(browser: BrowserSessions, id: string, command: BrowserCommand,
  signal: AbortSignal, relay = false) {
  signal.throwIfAborted();
  switch (command.action) {
    case 'har': return browser.exportHar(id);
    case 'downloads': return { downloads: browser.listDownloads(id) };
    case 'verify': {
      const { url, expected, noConsoleErrors, noFailedRequests } = command;
      if (typeof url !== 'string' || !Array.isArray(expected) || expected.length > 100 ||
          expected.some(text => typeof text !== 'string' || !text.trim() || text.length > 1000) ||
          (noConsoleErrors !== undefined && typeof noConsoleErrors !== 'boolean') ||
          (noFailedRequests !== undefined && typeof noFailedRequests !== 'boolean'))
        throw new Error('请指定验收网址和 expected 文字列表');
      return browser.verify(id, url, expected, signal, {noConsoleErrors, noFailedRequests});
    }
    case 'screenshot': {
      const frame = await browser.run(id, {action:'frame'}, false, signal, relay);
      if (!('image' in frame) || !frame.image) throw new Error('浏览器截图不可用');
      return frame;
    }
  }
  return browser.run(id, command, false, signal, relay);
}
