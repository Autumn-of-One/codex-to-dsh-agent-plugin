export function selection({ provider, model, reasoningEffort }) {
  if (![provider, model].every(v => typeof v === 'string' && v.trim() === v && v)) {
    throw Error('请先询问用户选择 DSH 模型，提供 provider 和 model，禁止自行默认或替换。');
  }
  if (typeof reasoningEffort !== 'string' || !reasoningEffort.trim()) throw Error('Codex 必须根据任务分配 reasoningEffort');
  return { provider, model, reasoningEffort };
}

export function actual(config) {
  if (!config) return null;
  const { provider, model, reasoningEffort = 'default' } = config;
  return { provider, model, reasoningEffort };
}

export function matches(a, b) {
  return a?.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort;
}

export function matchesStream(req, expected) {
  if (req?.purpose === 'compaction') {
    const provider = req.provider, model = req.model;
    return typeof provider === 'string' && provider.trim() !== '' &&
      typeof model === 'string' && model.trim() !== '' &&
      provider === expected?.provider && model === expected?.model;
  }
  return matches(actual(req), expected);
}

async function efforts(llm, provider, model) {
  const info = await llm.resolveModelInfo(provider, model, AbortSignal.timeout(8000));
  const ids = info.reasoning?.efforts?.map(e => e.id) ?? [];
  return ids.length ? ids : ['default'];
}

export async function catalog(llm) {
  const models = [], unavailable = [];
  for (const { id: provider } of await llm.listProviders()) {
    try {
      for (const { id: model, name } of await llm.listModels(provider)) {
        try { models.push({ provider, model, name, reasoningEfforts: await efforts(llm, provider, model) }); }
        catch { unavailable.push({ provider, model }); }
      }
    } catch { unavailable.push({ provider }); }
  }
  return { ok: true, models, unavailable };
}

export async function validateChoice(llm, args) {
  const choice = selection(args);
  const { provider, model, reasoningEffort } = choice;
  if (!await llm.isModelInCatalog(provider, model)) throw Error('用户指定的模型不可用，请用户重新选择。');
  const supported = await efforts(llm, provider, model);
  if (!supported.includes(reasoningEffort)) throw Error('不支持该思考等级，可选 ' + supported.join(', '));
  const config = reasoningEffort === 'default' ? { provider, model } : choice;
  const resolved = await llm.resolveCallConfig(config, AbortSignal.timeout(8000));
  if (!matches(actual(resolved), choice)) throw Error('宿主解析的模型或思考等级与请求不符');
  return config;
}

export async function sessionAgent(controller, id) {
  if (typeof id !== 'string' || !id.trim()) throw Error('sessionId is required');
  const { agent } = await controller.resolveAgent(id);
  if (!agent || agent.id !== id) throw Error('无法定位普通会话');
  return agent;
}

export function configure(agent, config) {
  if (agent.status !== 'idle') throw Error('会话正在运行，不能更改模型或思考等级');
  // sessionController.selectModel also persists the global desktop default.
  agent.model.select(config);
  const selected = actual(agent.model.current());
  if (!matches(selected, actual(config))) throw Error('会话模型或思考等级回读不一致');
  return selected;
}
