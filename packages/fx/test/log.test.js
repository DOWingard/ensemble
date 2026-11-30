import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setLogger, logger } from '../src/log.js';

afterEach(() => setLogger(null));

/** Capture what the default sink writes to the console for one call. */
function captureConsole(level, fn) {
  const lines = [];
  const original = console[level];
  console[level] = (line) => lines.push(line);
  try {
    fn();
  } finally {
    console[level] = original;
  }
  return lines;
}

test('the sink receives level, context, message, data and error', () => {
  const calls = [];
  setLogger((...args) => calls.push(args));
  logger('fx.test').info('device added', { type: 'gate' });
  assert.deepEqual(calls, [['info', 'fx.test', 'device added', { type: 'gate' }, undefined]]);
});

test('an Error inside data is lifted to the error argument and removed from data', () => {
  const calls = [];
  setLogger((...args) => calls.push(args));
  const err = new Error('boom');
  logger('fx.test').error('failed to create effect node', { err, type: 'eq8', live: true });
  assert.equal(calls.length, 1);
  const [level, context, message, data, error] = calls[0];
  assert.equal(level, 'error');
  assert.equal(context, 'fx.test');
  assert.equal(message, 'failed to create effect node');
  assert.deepEqual(data, { type: 'eq8', live: true });
  assert.equal(error, err);
});

test('an Error given as the data itself becomes the error', () => {
  const calls = [];
  setLogger((...args) => calls.push(args));
  const err = new TypeError('bad');
  logger('fx.test').warn('odd call site', err);
  assert.deepEqual(calls[0].slice(3), [undefined, err]);
});

test('the sink is looked up at call time, so a logger made earlier follows setLogger', () => {
  const log = logger('fx.early');
  const calls = [];
  setLogger((...args) => calls.push(args));
  log.debug('later');
  assert.equal(calls.length, 1);
});

test('setLogger(null) restores the default JSON line on the console', () => {
  const calls = [];
  setLogger((...args) => calls.push(args));
  setLogger(null);
  const lines = captureConsole('warn', () => logger('fx.chain').warn('device reported invalid latency; assuming 0', { type: 'gate', latency: 'NaN' }));
  assert.equal(calls.length, 0);
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.level, 'warn');
  assert.equal(entry.context, 'fx.chain');
  assert.equal(entry.message, 'device reported invalid latency; assuming 0');
  assert.equal(entry.type, 'gate');
  assert.ok(!Number.isNaN(Date.parse(entry.timestamp)));
  assert.equal(entry.error, undefined);
});

test('the default line of an error carries error and stack', () => {
  const lines = captureConsole('error', () => logger('fx.chain').error('failed to load effect module', { err: new Error('404'), type: 'eq8' }));
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.error, '404');
  assert.match(entry.stack, /Error: 404/);
  assert.equal(entry.type, 'eq8');
  assert.equal(entry.err, undefined, 'the lifted error does not appear twice');
});

test('unserialisable data still yields one parseable line', () => {
  const loop = {};
  loop.self = loop;
  const lines = captureConsole('info', () => logger('fx.test').info('circular', { loop }));
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.message, 'circular');
  assert.match(entry.error, /could not be serialised/);
});

test('a throwing sink does not propagate', () => {
  setLogger(() => {
    throw new Error('sink broke');
  });
  assert.doesNotThrow(() => logger('fx.test').error('anything', { err: new Error('x') }));
});
