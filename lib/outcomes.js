import { sumUsage } from './coordination.js';
import { matchesInput } from './interactions.js';
import { actual, matches } from './models.js';

function visible(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text).join('\n') : '';
}

export function outcomes(events, watch) {
  const { sessionId, requestId, baselineSeq } = watch;
  const results = [];
  let matched = !requestId;
  let opened = false;
  let sawUser = false;
  let messages = [], usage = [], pendingHeaders = [];
  let used, mismatch;

  function reset(match) {
    matched = match;
    messages = [];
    usage = [];
    pendingHeaders = [];
    used = mismatch = undefined;
  }
  function observeHeader(config) {
    used = actual(config);
    if (watch.expected && !matches(used, watch.expected)) mismatch = true;
  }

  for (const event of events) {
    const { type, seq, data } = event;
    if (seq <= baselineSeq) continue;
    if (type === 'turn/start') {
      reset(!requestId);
      opened = true;
      sawUser = false;
      continue;
    }
    if (type === 'turn/end') {
      if (matched) {
        const kind = data?.reason?.kind;
        const verified = watch.expected && !mismatch && matches(used, watch.expected);
        const ok = kind === 'completed' && messages.length > 0 && (!watch.expected || verified);
        results.push({ sessionId, requestId, baselineSeq, lastSeq: seq, eventId: sessionId + '/' + seq,
          ...(usage.length && {usage:sumUsage(usage)}),
          ...(watch.projectRoot && {projectRoot:watch.projectRoot,writeScope:watch.writeScope,backupDir:watch.backupDir}),
          ...(watch.parentId && { parentId:watch.parentId, runId:watch.runId, notification:watch.notification }),
          ok, status: ok ? 'completed' : (kind === 'completed' && messages.length && watch.expected && !used && !mismatch ? 'unverified' : 'failed'), reason: kind, messages,
          ...(watch.expected && { expected: watch.expected, actual: used ?? null, verified }),
          error: ok ? undefined : data?.reason?.error?.message || (kind === 'completed' && watch.expected && !verified ? 'Model or reasoning effort not verified' : kind === 'completed' ? 'No visible reply' : kind || 'Unknown turn outcome') });
        if (requestId) break;
      }
      reset(!requestId);
      opened = false;
      sawUser = false;
      continue;
    }
    if (requestId && type === 'user/message') {
      const firstUser = !sawUser;
      sawUser = true;
      if (matchesInput(event, watch)) {
        matched = true;
        messages = [];
        usage = [];
        if (firstUser) {
          for (const config of pendingHeaders) observeHeader(config);
        }
        pendingHeaders = [];
      } else if (!matched) {
        pendingHeaders = [];
      }
    }
    if (!matched) {
      if (requestId && opened && !sawUser && type === 'request/header') {
        pendingHeaders.push(data?.header?.config);
      }
      continue;
    }
    if (type === 'request/header') observeHeader(data?.header?.config);
    if (type === 'assistant/message') {
      if (data?.usage) usage.push(data.usage);
      const text = visible(data?.message?.content);
      if (text) messages.push({ seq, text, time: event.time ?? null });
    }
  }
  return results;
}
