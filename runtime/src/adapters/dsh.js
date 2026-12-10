import { readFileSync } from 'node:fs';
import { AgentAdapter } from './base.js';

export class DshAdapter extends AgentAdapter {
  buildInvocation(request) {
    const prompt = [{ type: 'text', text: request.prompt }];
    for (const dataURL of request.images || []) {
      const match = dataURL.match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\r\n]+)$/);
      if (!match) throw new Error('Invalid DSH screenshot');
      prompt.push({ type: 'image', mimeType: match[1], data: match[2] });
    }
    for (const file of request.files || []) {
      const mimeType = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[file.split('.').at(-1).toLowerCase()];
      if (!mimeType) throw new Error('Unsupported DSH image file');
      prompt.push({ type: 'image', mimeType, data: readFileSync(file).toString('base64') });
    }
    return { command: this.executable, args: ['--profile', 'acp'], cwd: request.cwd,
      protocol: 'acp', keepStdinOpen: true, nativeSessionID: request.nativeSessionID || null,
      acp: { prompt, cwd: request.cwd, sessionID: request.nativeSessionID, model: request.model } };
  }
  get supportsImages() { return true; }
  interactiveArgs() { throw new Error('DeepSeek Harness 使用原生 Web 界面，请点击“打开 DSH 原生界面”'); }
}
