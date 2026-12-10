import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function createDshWebManager(launcher, terminate) {
  const instances = new Map();
  async function open(location, cwd) {
    const key = `${location.platform}:${location.executable}`;
    if (instances.has(key)) return instances.get(key).ready;
    const invocation = launcher.invocation(location, { args: ['--profile', 'web', '--no-open', '--port', '0'], cwd }, 'dsh');
    const child = spawn(invocation.command, invocation.args, { cwd: invocation.cwd, env: process.env,
      detached: process.platform !== 'win32', windowsHide: true, shell: false,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments === true, stdio: ['ignore', 'pipe', 'pipe'] });
    const state = { child };
    instances.set(key, state);
    state.ready = new Promise((resolve, reject) => {
      let settled = false;
      const fail = message => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error(message)); } };
      const timer = setTimeout(() => { fail('DSH 原生界面启动超时'); instances.delete(key); terminate(child); }, 120000);
      const output = createInterface({ input: child.stdout });
      output.on('line', line => {
        const match = line.match(/^dsh web: (https?:\/\/\S+)/);
        if (!match || settled) return;
        let url;
        try { url = new URL(match[1]); } catch { return; }
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return;
        settled = true; clearTimeout(timer); resolve({ url: url.href, platform: location.platform });
      });
      // Startup output may contain credentials. Do not log or persist it.
      child.stderr.on('data', () => {});
      child.on('error', error => { instances.delete(key); fail(`DSH 原生界面启动失败：${error.message}`); });
      child.on('close', code => { instances.delete(key); fail(`DSH 原生界面已退出（${code}），请检查 web profile`); });
    });
    return state.ready;
  }
  return { open, get size() { return instances.size; }, close: () => { for (const { child } of instances.values()) terminate(child); instances.clear(); } };
}
