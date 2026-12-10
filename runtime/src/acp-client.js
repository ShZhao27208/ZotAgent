// DSH ACP transport. Only committed visible text reaches the archive; thoughts
// and raw tool results stay out of answers. Each request owns one process/session.
export function createAcpClient(child, options, emit, submitted) {
  let sequence = 0, sessionID = options.sessionID, stopped = false;
  let submissionConfirmed = false;
  const confirmSubmission = () => { if (!submissionConfirmed) { submissionConfirmed = true; submitted(); } };
  const pending = new Map();
  const send = value => child.stdin.write(JSON.stringify(value) + '\n');
  function call(method, params, timeout = 0) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = timeout ? setTimeout(() => { pending.delete(id); reject(new Error(`DSH ${method} timed out`)); }, timeout) : null;
      pending.set(id, { resolve, reject, timer, method });
      send({ jsonrpc: '2.0', id, method, params });
    });
  }
  function dispose() {
    stopped = true;
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('DSH connection closed')); }
    pending.clear();
  }
  function receive(raw) {
    if (raw.id != null && !raw.method) {
      const p = pending.get(raw.id); if (!p) return;
      pending.delete(raw.id); clearTimeout(p.timer);
      if (raw.error) p.reject(new Error(raw.error.message || 'DSH protocol error'));
      else { if (p.method === 'session/prompt') confirmSubmission(); p.resolve(raw.result); }
      return;
    }
    if (raw.method === 'session/request_permission' && raw.id != null) {
      // Same structured-mode limitation as the other adapters: never auto-approve.
      send({ jsonrpc: '2.0', id: raw.id, result: { outcome: { outcome: 'cancelled' } } });
      emit({ type: 'error', message: 'DSH 请求交互审批；请在 DSH 原生界面处理后继续。' });
      return;
    }
    if (raw.method !== 'session/update' || raw.params?.sessionId !== sessionID) return;
    if ([...pending.values()].some(p => p.method === "session/prompt")) confirmSubmission();
    const update = raw.params.update;
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text')
      emit({ type: 'message.delta', text: update.content.text });
    if (update?.sessionUpdate === 'tool_call') emit({ type: 'tool.started' });
    if (update?.sessionUpdate === 'tool_call_update') emit({ type: 'tool.completed' });
    if (update?.sessionUpdate === 'config_option_update') reportModel(update.configOptions);
  }
  function reportModel(config) {
    const model = config?.find(c => c.category === 'model' || c.id === 'model')?.currentValue;
    if (model) emit({ type: 'model.updated', model });
  }
  async function start() {
    try {
      const info = await call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'ZotAgent', version: '1' } }, 120000);
      if (info?.protocolVersion !== 1) throw new Error('Unsupported DSH ACP protocol');
      if (options.prompt.some(b => b.type === 'image') && !info.agentCapabilities?.promptCapabilities?.image)
        throw new Error('当前 DSH 模型或配置不支持图片，请选择支持图片的模型后重试。');
      const result = await call(sessionID ? 'session/resume' : 'session/new', {
        ...(sessionID ? { sessionId: sessionID } : {}), cwd: options.cwd, mcpServers: [],
      }, 120000);
      sessionID ||= result.sessionId;
      if (!sessionID) throw new Error('DSH did not return a session ID');
      emit({ type: 'session.created', sessionID }); reportModel(result.configOptions);
      if (options.model) {
        const configured = await call('session/set_config_option', { sessionId: sessionID, configId: 'model', value: options.model }, 30000);
        reportModel(configured.configOptions);
      }
      const answer = call('session/prompt', { sessionId: sessionID, prompt: options.prompt });
      const resultPrompt = await answer;
      if (resultPrompt?.stopReason !== 'end_turn') throw new Error(`DSH 未正常完成：${resultPrompt?.stopReason || 'unknown'}`);
      await call('session/close', { sessionId: sessionID }, 30000);
      if (!stopped) child.stdin.end();
    } catch (error) {
      if (!stopped) { emit({ type: 'error', message: error.message }); child.stdin.end(); }
    }
  }
  return { start, receive, dispose };
}
