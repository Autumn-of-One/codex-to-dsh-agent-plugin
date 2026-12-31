import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { supervise } from '../lib/supervision.js';

test('one patched file is counted once across relative and absolute path evidence', () => {
  const root = process.cwd();
  const absolute = resolve(root, 'lib/x.js');
  const w = { projectRoot: root, writeScope: ['lib/x.js'] };
  const start = 1700000000000;
  const patch = path => '*** Begin Patch\n*** Update File: ' + path + '\n*** End Patch';
  const dispatch = (seq, subCallId, path, result = false) => ({
    type: result ? 'tool/ptc-dispatch' : 'tool/ptc-dispatch-start',
    seq, time: start + seq,
    data: result
      ? { name: 'apply_patch', subCallId, isError: false, meta: { diffs: [{ path }] } }
      : { name: 'apply_patch', subCallId, arguments: { patch: patch(path) } },
  });

  // The call's relative patch path and the result's absolute diff path are the same file.
  supervise(w, dispatch(1, 'x', 'lib/x.js'), start + 1);
  supervise(w, dispatch(2, 'x', absolute, true), start + 2);
  assert.equal(w.supervision.changedFiles, 1);

  // A second successful write to the same file using its absolute path must not count it again.
  supervise(w, dispatch(3, 'y', absolute), start + 3);
  supervise(w, dispatch(4, 'y', absolute, true), start + 4);
  assert.equal(w.supervision.changedFiles, 1);
});
