import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScrollTracker } from '../webview/scrollInteract.js';

test('scrollInteract: programmatic write expectation is consumed and not user', () => {
  const tracker = createScrollTracker(0, 0);
  tracker.markProgrammatic(120, 0);
  const obs = tracker.observe(120, 0);
  assert.deepEqual(obs, { programmatic: true, user: false });
  assert.deepEqual(tracker.observed, { top: 120, left: 0 });
  // A following scroll event at the same position is not a user scroll either.
  assert.deepEqual(tracker.observe(120, 0), { programmatic: false, user: false });
});

test('scrollInteract: changed scroll without expectation is user-initiated', () => {
  const tracker = createScrollTracker(100, 0);
  assert.deepEqual(tracker.observe(40, 0), { programmatic: false, user: true });
  // vertical scrollbar drag / track click
  assert.deepEqual(tracker.observe(300, 0), { programmatic: false, user: true });
});

test('scrollInteract: horizontal scroll and combined changes are user-initiated', () => {
  const tracker = createScrollTracker(100, 0);
  assert.deepEqual(tracker.observe(100, 25), { programmatic: false, user: true });
  assert.deepEqual(tracker.observe(100, 25), { programmatic: false, user: false });
  tracker.markProgrammatic(100, 0);
  assert.deepEqual(tracker.observe(100, 0), { programmatic: true, user: false });
});

test('scrollInteract: mismatched expectation is a user scroll; expectation is single-use', () => {
  const tracker = createScrollTracker(0, 0);
  tracker.markProgrammatic(200, 0);
  assert.deepEqual(tracker.observe(180, 0), { programmatic: false, user: true });
  // The expectation was consumed by the mismatched event.
  assert.deepEqual(tracker.observe(200, 0), { programmatic: false, user: true });
});

test('scrollInteract: epsilon tolerance and non-finite values are ignored safely', () => {
  const tracker = createScrollTracker(10, 20, 0.5);
  tracker.markProgrammatic(10.4, 20.2);
  assert.deepEqual(tracker.observe(10.4, 20.2), { programmatic: true, user: false });
  assert.deepEqual(tracker.observe(Number.NaN, 0), { programmatic: false, user: false });
  tracker.markProgrammatic(Number.NaN, 0);
  assert.deepEqual(tracker.observe(12, 0), { programmatic: false, user: true });
});

test('scrollInteract: user scroll before the programmatic event still counts as user', () => {
  const tracker = createScrollTracker(0, 0);
  tracker.markProgrammatic(120, 0); // DOM is now at 120, event not yet delivered
  // User drags the scrollbar back to the top before that event is observed.
  assert.deepEqual(tracker.observe(0, 0), { programmatic: false, user: true });
});
