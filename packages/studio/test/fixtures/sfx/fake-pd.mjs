// A stand-in for Pure Data, run as `node fake-pd.mjs -nogui -noaudio -batch -r 48000 -send
// "ensemble-dur <ms>" -open host.pd` in a job folder. Like host.pd with the agent's sound~.pd, it
// records two channels of 32-bit float to out.wav for the duration and exits; the right channel
// stays silent when the abstraction has a single [outlet~]. `-version` prints a version line.
// A FAILME object in the abstraction makes it exit with an error.
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('-version')) {
  process.stdout.write('Pd-0.55.2 ("fake") compiled for tests\n');
  process.exit(0);
}
const send = args[args.indexOf('-send') + 1] ?? '';
const ms = Number(send.split(' ')[1]);
const patch = fs.readFileSync('sound~.pd', 'utf8');
if (!fs.existsSync(args[args.indexOf('-open') + 1])) {
  process.stderr.write('host.pd: can\'t open\n');
  process.exit(1);
}
if (patch.includes('FAILME')) {
  process.stderr.write('FAILME ... couldn\'t create\n');
  process.exit(1);
}
const outlets = (patch.match(/outlet~/g) ?? []).length;
const frames = Math.round((ms / 1000) * 48000);
const data = Buffer.alloc(frames * 2 * 4);
for (let i = 0; i < frames; i++) {
  const env = Math.max(0, Math.min(1, i / 96, (frames - 600 - i) / 960));
  const v = 0.4 * env * Math.sin((2 * Math.PI * 220 * i) / 48000);
  data.writeFloatLE(v, i * 8);
  data.writeFloatLE(outlets >= 2 ? 0.8 * v : 0, i * 8 + 4);
}
const head = Buffer.alloc(44);
head.write('RIFF', 0, 'ascii');
head.writeUInt32LE(36 + data.length, 4);
head.write('WAVE', 8, 'ascii');
head.write('fmt ', 12, 'ascii');
head.writeUInt32LE(16, 16);
head.writeUInt16LE(3, 20);
head.writeUInt16LE(2, 22);
head.writeUInt32LE(48000, 24);
head.writeUInt32LE(48000 * 8, 28);
head.writeUInt16LE(8, 32);
head.writeUInt16LE(32, 34);
head.write('data', 36, 'ascii');
head.writeUInt32LE(data.length, 40);
fs.writeFileSync('out.wav', Buffer.concat([head, data]));
process.stdout.write('pd: batch done\n');
