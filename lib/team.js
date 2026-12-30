// Pure project-archive data layer. No I/O and no task text is retained.
import { posix, win32 } from 'node:path';

export const HISTORY_LIMIT = 50;
const TEXT = ['level', 'kind', 'reason'];
const NUMBER = ['lastProgressAt', 'signal', 'reviewedSignal', 'corrections', 'steps'];

function invalid(message) { throw new TypeError(message); }

export function normalizeProjectRoot(root) {
  if (typeof root !== 'string' || !root.trim()) invalid('projectRoot must be a non-empty path');
  const raw = root.trim();
  if (/^[A-Za-z]:[\\/]/.test(raw) || /^\\\\/.test(raw)) {
    const normalized = win32.normalize(raw);
    return normalized.length > 3 ? normalized.replace(/\\+$/, '') : normalized;
  }
  const normalized = posix.normalize(raw);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function projectKey(root) {
  const normalized = normalizeProjectRoot(root);
  return /^[A-Za-z]:|^\\\\/.test(normalized) ? normalized.toLowerCase() : normalized;
}

function sameProject(root, key) {
  try { return projectKey(root) === key; } catch { return false; }
}

function modelFrom(value) {
  const provider = value?.provider, model = value?.model;
  return typeof provider === 'string' && provider && typeof model === 'string' && model ? { provider, model } : null;
}

// A user choice is evidence from the dispatching watch, never from an actual model or a live snapshot.
// Watches keep expected at meta.model; accept direct provider/model only from trusted archives.
function choiceFrom(record, at = record?.startedAt) {
  if (!record || record.modelSource !== 'user' || typeof at !== 'number' || !Number.isFinite(at)) return null;
  const model = modelFrom(record.model) || modelFrom(record);
  if (!model) return null;
  const choice = { ...model, startedAt: at, source: 'user' };
  if (typeof record.requestId === 'string' && record.requestId) choice.requestId = record.requestId;
  if (typeof record.sessionId === 'string' && record.sessionId) choice.sessionId = record.sessionId;
  return choice;
}

function storedChoice(value) {
  if (!value || typeof value !== 'object' || value.source !== 'user' ||
      typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt)) return null;
  return choiceFrom({ ...modelFrom(value), modelSource: 'user', startedAt: value.startedAt,
    requestId: value.requestId, sessionId: value.sessionId });
}

function copyChoice(value) {
  if (!value) return null;
  const choice = { provider: value.provider, model: value.model, startedAt: value.startedAt, source: 'user' };
  if (value.requestId) choice.requestId = value.requestId;
  if (value.sessionId) choice.sessionId = value.sessionId;
  return choice;
}

function syncInheritable(team) {
  // Derived view: only an explicit, unambiguous user choice can be inherited.
  team.inheritableModel = team.modelChoice ? copyChoice(team.modelChoice) : null;
}

// Old archives could only contribute evidence explicitly marked as a user choice.
function migrateChoice(team) {
  const candidates = [];
  const add = (record, at) => {
    if (!record || record.modelSource !== 'user') return;
    const model = modelFrom(record.model) || modelFrom(record);
    const choice = choiceFrom({ ...model, modelSource: 'user', requestId: record.requestId, sessionId: record.sessionId }, at);
    if (choice) candidates.push(choice);
  };
  for (const record of Array.isArray(team.history) ? team.history : []) add(record, record?.startedAt);
  for (const record of Array.isArray(team.known) ? team.known : []) add(record, record?.modelStartedAt);
  for (const record of Array.isArray(team.active) ? team.active : []) add(record, record?.startedAt);
  if (team.modelSource === 'user') add({ ...modelFrom(team.model), modelSource: 'user' }, team.modelStartedAt);
  if (!candidates.length) return { choice: null };
  // Conflicting explicit evidence at the newest time: do not guess which user choice won.
  // Explicit user evidence at a later time supersedes older evidence; only the newest time decides.
  const latest = Math.max(...candidates.map(item => item.startedAt));
  const newest = candidates.filter(item => item.startedAt === latest);
  const models = new Set(newest.map(item => JSON.stringify([item.provider, item.model])));
  if (models.size !== 1) return { choice: null, conflictAt: latest };
  const winner = newest.find(item => item.requestId && item.sessionId) || newest.find(item => item.requestId || item.sessionId) || newest[0];
  return { choice: copyChoice(winner) };
}

// Explicit user choices are ordered by their own evidence time; inherited work never edits them.
function considerChoice(team, record) {
  const choice = choiceFrom(record);
  if (!choice) return;
  const conflictAt = Number.isFinite(team.modelChoiceConflictAt) ? team.modelChoiceConflictAt : null;
  if (conflictAt !== null && choice.startedAt <= conflictAt) return;
  const current = team.modelChoice;
  if (current) {
    if (choice.startedAt < current.startedAt) return;
    if (choice.startedAt === current.startedAt) {
      if (choice.provider !== current.provider || choice.model !== current.model) {
        team.modelChoice = null;
        team.modelChoiceConflictAt = choice.startedAt;
      } else {
        if (!current.requestId && choice.requestId) current.requestId = choice.requestId;
        if (!current.sessionId && choice.sessionId) current.sessionId = choice.sessionId;
      }
      return;
    }
  }
  team.modelChoice = copyChoice(choice);
  delete team.modelChoiceConflictAt;
}

// Supervision is an API projection, never a copy of the monitor's internal caches or tool data.
function supervisionFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  for (const key of TEXT) if (typeof value[key] === 'string') out[key] = value[key];
  for (const key of NUMBER) if (typeof value[key] === 'number' && Number.isFinite(value[key])) out[key] = value[key];
  return Object.keys(out).length ? out : undefined;
}

function ensureTeam(teams, root) {
  if (!Array.isArray(teams)) invalid('teams must be an array');
  const normalized = normalizeProjectRoot(root);
  const key = projectKey(normalized);
  const found = teams.find(item => item && typeof item.projectRoot === 'string' && projectKey(item.projectRoot) === key);
  if (found) {
    if (!Array.isArray(found.history)) found.history = [];
    if (!Array.isArray(found.known)) found.known = [];
    if (found.model === undefined) found.model = null;
    if (!Number.isFinite(found.modelStartedAt)) found.modelStartedAt = null;
    if (!Object.hasOwn(found, 'modelChoice')) {
      const migrated = migrateChoice(found);
      found.modelChoice = migrated.choice;
      if (Number.isFinite(migrated.conflictAt)) found.modelChoiceConflictAt = migrated.conflictAt;
    }
    // Only an explicit, well-formed record is recognizable; junk never becomes evidence.
    found.modelChoice = storedChoice(found.modelChoice);
    if (found.modelChoice) delete found.modelChoiceConflictAt;
    else if (!Number.isFinite(found.modelChoiceConflictAt)) delete found.modelChoiceConflictAt;
    syncInheritable(found);
    return found;
  }
  const team = { projectRoot: normalized, model: null, modelStartedAt: null, modelChoice: null, inheritableModel: null, history: [], known: [], takenOverAt: null };
  teams.push(team);
  return team;
}

// Whitelist monitor watch fields. Task text and all other watch data stay outside the archive.
function watchMeta(w, status) {
  if (!w || typeof w !== 'object') invalid('watch must be an object');
  if (typeof w.sessionId !== 'string' || !w.sessionId) invalid('watch.sessionId must be a non-empty string');
  if (typeof w.startedAt !== 'number' || !Number.isFinite(w.startedAt)) invalid('watch.startedAt must be a finite number');
  const meta = { sessionId: w.sessionId, startedAt: w.startedAt, status };
  if (typeof w.requestId === 'string' && w.requestId) meta.requestId = w.requestId;
  if (typeof w.parentId === 'string' && w.parentId) meta.parentId = w.parentId;
  const model = modelFrom(w.expected);
  if (model) meta.model = model;
  if (w.modelSource !== undefined) {
    if (w.modelSource !== 'user' && w.modelSource !== 'inherited') invalid("watch.modelSource must be 'user' or 'inherited'");
    meta.modelSource = w.modelSource;
  }
  if (Array.isArray(w.writeScope)) meta.writeScope = w.writeScope.filter(item => typeof item === 'string');
  if (typeof w.duty === 'string' && w.duty.trim()) meta.duty = w.duty.trim();
  if (typeof w.replaces === 'string' && w.replaces && w.replaces !== w.sessionId) meta.replaces = w.replaces;
  const supervision = supervisionFrom(w.supervision);
  if (supervision) meta.supervision = supervision;
  return meta;
}

// Dispatch time decides the latest model; late arrivals with an older startedAt cannot roll it back.
function considerModel(team, record) {
  if (!record.model) return;
  if (team.modelStartedAt == null || record.startedAt >= team.modelStartedAt) {
    team.model = { ...record.model };
    team.modelStartedAt = record.startedAt;
  }
}

// Permanent per-session facts survive the bounded recent history.
function learn(known, record) {
  if (!record || typeof record.sessionId !== 'string' || !record.sessionId) return;
  const info = known.get(record.sessionId) || { sessionId: record.sessionId };
  known.set(record.sessionId, info);
  if (record.duty) info.duty = record.duty;
  if (record.name) info.name = record.name;
  if (record.replaces && record.replaces !== record.sessionId) info.replaces = record.replaces;
  if (record.parentId) info.parentId = record.parentId;
  if (record.model && (!info.model || !Number.isFinite(info.modelStartedAt) || (record.startedAt ?? 0) >= info.modelStartedAt)) {
    info.model = { ...record.model };
    info.modelStartedAt = record.startedAt ?? info.modelStartedAt ?? 0;
  }
  const supervision = supervisionFrom(record.supervision);
  if (supervision) info.supervision = supervision;
  if (record.lastRequestId) info.lastRequestId = record.lastRequestId;
  if (record.lastStatus) info.lastStatus = record.lastStatus;
  if (Number.isFinite(record.lastStartedAt)) info.lastStartedAt = record.lastStartedAt;
}

function knownMap(team) {
  const known = new Map();
  for (const item of team.known) {
    if (!item || typeof item.sessionId !== 'string' || !item.sessionId) continue;
    const copy = { sessionId: item.sessionId };
    for (const key of ['duty', 'name', 'replaces', 'parentId', 'lastRequestId', 'lastStatus']) {
      if (typeof item[key] === 'string' && item[key]) copy[key] = item[key];
    }
    if (typeof item.lastStartedAt === 'number' && Number.isFinite(item.lastStartedAt)) copy.lastStartedAt = item.lastStartedAt;
    const model = modelFrom(item.model);
    if (model) copy.model = model;
    if (typeof item.modelStartedAt === 'number' && Number.isFinite(item.modelStartedAt)) copy.modelStartedAt = item.modelStartedAt;
    const supervision = supervisionFrom(item.supervision);
    if (supervision) copy.supervision = supervision;
    known.set(copy.sessionId, copy);
  }
  // Last returned members are retained as historical metadata, never restored as live.
  for (const member of Array.isArray(team.members) ? team.members : []) {
    if (!member || typeof member.sessionId !== 'string' || !member.sessionId) continue;
    learn(known, { sessionId: member.sessionId, name: member.name,
      duty: member.duty && member.duty !== member.name ? member.duty : undefined,
      replaces: member.replaces, parentId: member.parentId, model: modelFrom(member.model),
      supervision: member.supervision ?? member.lastSupervision });
  }
  return known;
}

function trimHistory(history) {
  let excess = history.length - HISTORY_LIMIT;
  for (let index = 0; index < history.length && excess > 0;) {
    if (history[index].status === 'accepted') { index += 1; continue; }
    history.splice(index, 1);
    excess -= 1;
  }
}

// Update teams in place and return the project's archive.
export function remember(teams, w, status) {
  if (typeof status !== 'string' || !status.trim()) invalid("status must be 'accepted' or a terminal status");
  if (!w || typeof w !== 'object') invalid('watch must be an object');
  const team = ensureTeam(teams, w.projectRoot);
  const next = watchMeta(w, status);
  const history = team.history;
  let index = history.findIndex(item => next.requestId
    ? item.requestId === next.requestId
    : !item.requestId && item.sessionId === next.sessionId && item.startedAt === next.startedAt);
  if (index < 0) {
    index = history.length;
    while (index > 0 && history[index - 1].startedAt > next.startedAt) index -= 1;
    history.splice(index, 0, next);
  } else {
    const previous = history[index];
    const merged = { ...previous, ...next };
    // A late 'accepted' receipt never reopens a request that already has a terminal result.
    if (previous.status !== 'accepted' && next.status === 'accepted') merged.status = previous.status;
    // Later partial or inherited receipts for the same request cannot downgrade explicit user evidence.
    if (previous.modelSource === 'user' && next.modelSource !== 'user' &&
        (!next.model || (next.model.provider === previous.model?.provider && next.model.model === previous.model?.model))) {
      merged.modelSource = 'user';
      if (!next.model && previous.model) merged.model = { ...previous.model };
    }
    history[index] = merged;
  }
  // Learn before trimming: the retained metadata must not depend on the history window.
  const meta = history[index];
  considerModel(team, meta);
  considerChoice(team, meta);
  const known = knownMap(team);
  learn(known, meta);
  trimHistory(history);
  team.known = [...known.values()];
  syncInheritable(team);
  return team;
}

// Record the takeover time, rebuild live membership from the supplied snapshots, and return the archive.
export function takeover(teams, root, mainIds, agents, watches, now = Date.now()) {
  if (typeof now !== 'number' || !Number.isFinite(now)) invalid('now must be a finite timestamp');
  const team = ensureTeam(teams, root);
  const key = projectKey(team.projectRoot);
  for (const record of team.history) {
    considerModel(team, record);
    considerChoice(team, record);
  }

  const known = knownMap(team);
  const mainList = [...new Set((Array.isArray(mainIds) ? mainIds : []).filter(id => typeof id === 'string' && id))];
  const agentList = (Array.isArray(agents) ? agents : []).filter(agent => typeof agent?.sessionId === 'string' && agent.sessionId);
  const agentMap = new Map(agentList.map(agent => [agent.sessionId, agent]));
  // A mainId without a real agent snapshot is never live; watches never add members.
  const liveOrder = mainList.filter(id => agentMap.has(id));
  for (const agent of agentList) if (!liveOrder.includes(agent.sessionId)) liveOrder.push(agent.sessionId);
  const liveSet = new Set(liveOrder);

  const active = [];
  for (const w of Array.isArray(watches) ? watches : []) {
    if (!w || typeof w !== 'object') continue;
    if (typeof w.projectRoot === 'string' && w.projectRoot && !sameProject(w.projectRoot, key)) continue;
    let task;
    try { task = watchMeta(w, 'accepted'); } catch { continue; }
    task.activity = typeof w.status === 'string' && w.status ? w.status : 'accepted';
    const duplicate = active.findIndex(item => task.requestId
      ? item.requestId === task.requestId
      : item.sessionId === task.sessionId && item.startedAt === task.startedAt);
    if (duplicate < 0) active.push(task); else active[duplicate] = task;
  }
  active.sort((a, b) => a.startedAt - b.startedAt);
  for (const task of active) {
    considerModel(team, task);
    considerChoice(team, task);
    learn(known, { ...task, lastRequestId: task.requestId, lastStatus: task.status, lastStartedAt: task.startedAt });
  }

  const members = [];
  // Only current watches and live agents feed the project-level supervision view.
  let teamSupervision;
  for (const task of active) {
    const supervision = supervisionFrom(task.supervision);
    if (supervision) teamSupervision = supervision;
  }
  for (const id of liveOrder) {
    const agent = agentMap.get(id) || {};
    const info = known.get(id) || { sessionId: id };
    const liveDuty = typeof agent.duty === 'string' && agent.duty.trim() ? agent.duty.trim() : undefined;
    const name = typeof agent.name === 'string' && agent.name ? agent.name : info.name;
    const agentSupervision = supervisionFrom(agent.supervision);
    const liveModel = modelFrom(agent.model);
    learn(known, { sessionId: id, name, duty: liveDuty, replaces: typeof agent.replaces === 'string' ? agent.replaces : undefined,
      model: liveModel, startedAt: liveModel ? now : undefined, supervision: agent.supervision ?? active.filter(task => task.sessionId === id).at(-1)?.supervision,
      parentId: typeof agent.parentId === 'string' ? agent.parentId : undefined });
    const saved = known.get(id);
    const model = liveModel || saved.model || null;
    const member = {
      sessionId: id, role: mainList.includes(id) ? 'main' : (typeof agent.role === 'string' && agent.role && agent.role !== 'main' ? agent.role : 'child'),
      live: true, available: true,
      duty: liveDuty || saved.duty || (typeof agent.name === 'string' && agent.name.trim() ? agent.name.trim() : null) || null,
      status: typeof agent.status === 'string' ? agent.status : null,
      model, modelSource: liveModel ? 'live' : saved.model ? 'history' : null,
    };
    if (name) member.name = name;
    if (typeof agent.title === 'string' && agent.title) member.title = agent.title;
    if (saved.replaces) member.replaces = saved.replaces;
    const currentTask = active.filter(task => task.sessionId === id).map(task => supervisionFrom(task.supervision)).filter(Boolean).at(-1);
    // Saved supervision is only historical metadata; it never becomes a live alert.
    const lastSupervision = supervisionFrom(saved.supervision);
    if (lastSupervision) member.lastSupervision = lastSupervision;
    const supervision = agentSupervision || currentTask;
    if (supervision) { member.supervision = supervision; teamSupervision = supervision; }
    const tasks = active.filter(task => task.sessionId === id);
    if (tasks.length) member.activeTasks = tasks.map(task => ({ ...task }));
    members.push(member);
  }

  const replacedBy = new Map();
  for (const [id, info] of known) if (info.replaces && info.replaces !== id) {
    replacedBy.set(info.replaces, id);
    if (!known.has(info.replaces)) known.set(info.replaces, { sessionId: info.replaces });
  }
  for (const member of members) {
    const replacement = replacedBy.get(member.sessionId);
    if (replacement && replacement !== member.sessionId) member.replacedBy = replacement;
  }

  const historical = [];
  for (const [id, info] of known) {
    if (liveSet.has(id)) continue;
    const item = { sessionId: id, live: false, available: false, duty: info.duty || info.name || null, model: info.model ? { ...info.model } : null, modelSource: info.model ? 'history' : null };
    if (info.name) item.name = info.name;
    if (info.parentId) item.parentId = info.parentId;
    if (info.replaces) item.replaces = info.replaces;
    const replacement = replacedBy.get(id);
    if (replacement && replacement !== id) item.replacedBy = replacement;
    const supervision = supervisionFrom(info.supervision);
    if (supervision) item.supervision = supervision;
    for (const key of ['lastRequestId', 'lastStatus', 'lastStartedAt']) if (info[key] !== undefined) item[key] = info[key];
    historical.push(item);
  }

  team.takenOverAt = now;
  team.members = members;
  team.historical = historical;
  team.active = active;
  team.known = [...known.values()];
  syncInheritable(team);
  if (teamSupervision) team.supervision = teamSupervision; else delete team.supervision;
  return team;
}
