import {callHost, hasHost} from '../../src/index.js';

const out = {hasHost: hasHost()};
try {
  out.sum = await callHost('add', {a: 2, b: 3});
} catch (e) {
  out.sumError = e.code;
}
try {
  await callHost('refuse');
} catch (e) {
  out.refused = {message: e.message, code: e.code};
}
try {
  await callHost('nope');
} catch (e) {
  out.unknown = e.code;
}
try {
  await callHost('slow', {}, {timeoutMs: 50});
} catch (e) {
  out.timeout = e.code;
}
console.log(JSON.stringify(out));
process.exit(0);
