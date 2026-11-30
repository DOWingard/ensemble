// A small real video for tests that store, probe or serve one: a second or two of one colour,
// encoded as the application's own exports are (H.264 in an MP4).
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Writes an MP4 of `seconds` at 64×36 and 10 frames a second to `file` and returns its bytes.
 * `colour` makes two videos differ. */
export const tinyMp4 = (file: string, {seconds = 1, colour = '0x2a2a40'}: {seconds?: number; colour?: string} = {}): Buffer => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  execFileSync('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${colour}:s=64x36:d=${seconds}:r=10`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file]);
  return fs.readFileSync(file);
};
