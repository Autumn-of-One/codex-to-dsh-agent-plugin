import { createHash, randomInt } from 'node:crypto';

const MAX_SNAPSHOTS = 128;
const COUNTER_SPAN = 2 ** 21;
let generationSeed = randomInt(0, 0x100000000);

function nextGeneration() {
  generationSeed = (generationSeed + 1) % 0x100000000;
  if (generationSeed === 0) generationSeed = 1;
  return generationSeed;
}

function canonical(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : JSON.stringify(value);
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return JSON.stringify(String(value));
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return '[' + value.map(item => item === undefined ? 'null' : canonical(item)).join(',') + ']';
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return '{' + keys.map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function rowMap(rows, idKey) {
  const map = new Map();
  if (!Array.isArray(rows)) return map;
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    const id = row[idKey];
    if (id === undefined || id === null) continue;
    map.set(id, digest(row));
  }
  return map;
}

function summarize(view) {
  return {
    pending: digest(view.pending),
    finished: digest(view.finished),
    historicalEvents: digest(view.historicalEvents),
    historicalFinished: digest(view.historicalFinished),
    metrics: digest(view.metrics),
    active: rowMap(view.active, 'requestId'),
    events: rowMap(view.events, 'eventId'),
    records: view.records === undefined ? null : rowMap(view.records, 'requestId'),
  };
}

function changedRows(rows, idKey, previous, next) {
  const changed = [];
  if (!Array.isArray(rows)) return changed;
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    const id = row[idKey];
    if (id === undefined || id === null) continue;
    if (previous.get(id) !== next.get(id)) changed.push(row);
  }
  return changed;
}

function missingIds(previous, next) {
  const removed = [];
  for (const id of previous.keys()) if (!next.has(id)) removed.push(id);
  return removed;
}

export function createDelta() {
  const snapshots = new Map();
  let generation = nextGeneration();
  let sequence = 0;

  function nextCursor() {
    if (sequence >= COUNTER_SPAN - 1) {
      generation = nextGeneration();
      sequence = 0;
      snapshots.clear();
    }
    sequence += 1;
    return generation * COUNTER_SPAN + sequence;
  }

  return function delta(scope, view, since) {
    if (typeof scope !== 'string') throw new TypeError('scope must be a string');
    if (view === null || typeof view !== 'object' || Array.isArray(view)) throw new TypeError('view must be an object');
    const next = summarize(view);
    let previous = null;
    let expired = false;
    if (since !== undefined) {
      if (Number.isSafeInteger(since) && since > 0) {
        const snapshot = snapshots.get(since);
        if (snapshot) {
          if (snapshot.scope === scope) previous = snapshot;
        } else {
          const cursorGeneration = Math.floor(since / COUNTER_SPAN);
          const cursorSequence = since - cursorGeneration * COUNTER_SPAN;
          if (cursorGeneration === generation && cursorSequence >= 1 && cursorSequence < sequence) expired = true;
        }
      }
    }

    const cursor = nextCursor();
    if (!previous) {
      const result = { ...view, ok: true, cursor };
      if (expired) result.reset = true;
      snapshots.set(cursor, { scope, ...next });
      while (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value);
      return result;
    }

    const active = changedRows(view.active, 'requestId', previous.active, next.active);
    const events = changedRows(view.events, 'eventId', previous.events, next.events);
    const records = next.records === null ? [] : changedRows(view.records, 'requestId', previous.records ?? new Map(), next.records);
    const removed = {
      active: missingIds(previous.active, next.active),
      events: missingIds(previous.events, next.events),
      records: next.records === null ? [] : missingIds(previous.records ?? new Map(), next.records),
    };
    const hasRemoved = removed.active.length > 0 || removed.events.length > 0 || removed.records.length > 0;
    const metricsChanged = previous.metrics !== next.metrics;
    const changed = active.length > 0 || events.length > 0 || records.length > 0 || hasRemoved || metricsChanged
      || previous.pending !== next.pending || previous.finished !== next.finished
      || previous.historicalEvents !== next.historicalEvents || previous.historicalFinished !== next.historicalFinished;

    let result;
    if (!changed) {
      result = { ok: true, cursor, unchanged: true, pending: view.pending, finished: view.finished, active: [], events: [] };
    } else {
      result = {
        ok: true, cursor, pending: view.pending, finished: view.finished,
        historicalEvents: view.historicalEvents, historicalFinished: view.historicalFinished,
        active, events,
      };
      if (records.length > 0) result.records = records;
      if (hasRemoved) result.removed = removed;
      if (metricsChanged) result.metrics = view.metrics;
    }
    snapshots.set(cursor, { scope, ...next });
    while (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value);
    return result;
  };
}
