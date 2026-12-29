// Only the authenticated parent speaks HTTP. The iframe gets a single nonce-bound MessagePort.
export const bridge = String.raw`(() => {
  'use strict';
  const protocol = 'o-agent-ui-bridge/v1';
  const pending = new Map();
  let port, seq = 0, lastHeight = -1;
  let connect;
  const ready = new Promise(resolve => { connect = resolve; });
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  function theme(value) {
    if (value === 'dark' || value === 'light') document.documentElement.dataset.theme = value;
  }
  theme(scheme.matches ? 'dark' : 'light');
  scheme.addEventListener('change', e => { if (!port) theme(e.matches ? 'dark' : 'light'); });

  function rpc(method, params = {}) {
    const id = String(++seq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('O-Agent bridge timeout: ' + method));
      }, 30000);
      const finish = (ok, result) => {
        clearTimeout(timer);
        pending.delete(id);
        if (ok) resolve(result);
        else reject(new Error(String(result || 'Bridge request denied')));
      };
      pending.set(id, finish);
      ready.then(() => {
        if (!pending.has(id)) return;
        try { port.postMessage({protocol, id, method, params}); }
        catch (error) { finish(false, error); }
      });
    });
  }

  function resize() {
    const height = Math.ceil(document.body?.getBoundingClientRect().height || document.documentElement.scrollHeight);
    if (height === lastHeight) return;
    lastHeight = height;
    port.postMessage({protocol, id:String(++seq), method:'host.resize', params:{height}});
  }

  function handshake(event) {
    const data = event.data;
    const nonce = document.querySelector('meta[name="o-agent-nonce"]')?.content;
    if (port || parent === window || event.source !== parent || event.origin !== new URL(location.href).origin ||
        !nonce || data?.nonce !== nonce || data.protocol !== protocol || data.type !== 'bridge:init' || !event.ports[0]) return;
    port = event.ports[0];
    window.removeEventListener('message', handshake);
    theme(data.context?.theme ?? data.theme);
    port.onmessage = ({data: message}) => {
      if (message?.protocol !== protocol) return;
      if (message.method === 'host.theme' || message.type === 'host:theme' || message.type === 'theme' || message.type === 'context') {
        theme(message.params?.theme ?? message.context?.theme ?? message.theme);
      } else if (typeof message.ok === 'boolean') {
        pending.get(message.id)?.(message.ok, message.ok ? message.result : message.error);
      }
    };
    port.start();
    port.postMessage({protocol, type:'bridge:ready', nonce});
    connect();
    const observer = new ResizeObserver(resize);
    observer.observe(document.body || document.documentElement);
    resize();
    window.addEventListener('pagehide', () => {
      observer.disconnect();
      for (const finish of pending.values()) finish(false, 'Panel closed');
      port.close();
    }, {once:true});
  }
  window.addEventListener('message', handshake);
  window.OAgentBridge = Object.freeze({
    ready,
    async getContext() {
      const ctx = await rpc('host.getContext');
      theme(ctx?.theme);
      return ctx;
    },
    invokeTool: (toolName, args = {}) => rpc('plugin.invokeTool', {toolName,args}),
    kv: Object.freeze({
      get: key => rpc('plugin.kv.get', {key}),
      set: (key,value) => rpc('plugin.kv.set', {key,value}),
      delete: key => rpc('plugin.kv.delete', {key}),
    }),
    toast: (message, err = false) => rpc('host.toast', {message,err}),
    openWorkspaceFile: relPath => rpc('host.openWorkspaceFile', {relPath}),
    requestChatPrompt: prompt => rpc('host.requestChatPrompt', {prompt}),
  });
})();`;

export const themeCss = `
:root {
  color-scheme: light;
  --oa-bg: #ffffff; --oa-fg: #17212e; --oa-muted: #526174; --oa-border: #d8dee7;
  --oa-surface: #f4f6f9; --oa-accent: #2557bf; --oa-danger: #ba2431;
  --oa-text: var(--oa-fg); --oa-background: var(--oa-bg);
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --oa-bg: #161a21; --oa-fg: #f1f5f9; --oa-muted: #b0bbca; --oa-border: #394656;
  --oa-surface: #212a36; --oa-accent: #96b9ff; --oa-danger: #ff969e;
}
body { margin: 0; background: var(--oa-bg); color: var(--oa-fg); font: 14px/1.5 system-ui, sans-serif; }
a { color: var(--oa-accent); }
`;
