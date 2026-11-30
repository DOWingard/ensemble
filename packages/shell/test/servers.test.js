// What the servers are started with: the folders each one works in.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-servers-'));
process.env.ENSEMBLE_APP_DATA = path.join(tmp, 'appdata');
const {serverSpecs} = await import('../src/servers.js');
const {profilePaths} = await import('../src/profiles.js');

const folders = {
  appData: path.join(tmp, 'appdata'),
  workspace: path.join(tmp, 'ws'),
  workspaceIsDefault: true,
  scribeScripts: path.join(tmp, 'ws', 'scribe'),
  studioProjects: path.join(tmp, 'ws', 'studio'),
  rekordProjects: path.join(tmp, 'ws', 'rekord'),
  audioLibrary: path.join(tmp, 'ws', 'library', 'audio'),
  exports: {audio: {dir: path.join(tmp, 'ws', 'exports', 'audio'), custom: false}, video: {dir: path.join(tmp, 'ws', 'exports', 'video'), custom: false}},
};
const specs = () => serverSpecs({nodeBin: process.execPath, toolsBin: path.join(tmp, 'bin'), ports: {scribe: 1, studio: 2, rekord: 3}, tokens: {scribe: 'a', studio: 'b', rekord: 'c'}, folders, profile: profilePaths('default'), handlers: {}});

test('Scribe writes a stage play’s voices into the Rekord projects folder Rekord itself uses', () => {
  const saved = process.env.REKORD_PROJECTS_DIR;
  delete process.env.REKORD_PROJECTS_DIR;
  try {
    const s = specs();
    assert.equal(s.scribe.env.REKORD_PROJECTS_DIR, folders.rekordProjects);
    assert.equal(s.scribe.env.REKORD_PROJECTS_DIR, s.rekord.env.REKORD_PROJECTS_DIR);
    // A development folder for Rekord is Scribe's too.
    process.env.REKORD_PROJECTS_DIR = path.join(tmp, 'dev-rekord');
    const d = specs();
    assert.equal(d.scribe.env.REKORD_PROJECTS_DIR, path.join(tmp, 'dev-rekord'));
    assert.equal(d.rekord.env.REKORD_PROJECTS_DIR, path.join(tmp, 'dev-rekord'));
  } finally {
    if (saved === undefined) delete process.env.REKORD_PROJECTS_DIR;
    else process.env.REKORD_PROJECTS_DIR = saved;
  }
});

test('the episodes folder of the profile’s Channelverse is named, so its videos can be shown in the file manager', () => {
  const saved = process.env.STUDIO_VERSE_DIR;
  delete process.env.STUDIO_VERSE_DIR;
  try {
    const s = specs();
    assert.equal(s.dirs.episodes, path.join(s.studio.env.STUDIO_VERSE_DIR, 'episodes'));
    assert.equal(s.dirs.episodes, path.join(profilePaths('default').verse, 'episodes'));
    // A development Channelverse folder moves its episodes with it.
    process.env.STUDIO_VERSE_DIR = path.join(tmp, 'dev-verse');
    assert.equal(specs().dirs.episodes, path.join(tmp, 'dev-verse', 'episodes'));
  } finally {
    if (saved === undefined) delete process.env.STUDIO_VERSE_DIR;
    else process.env.STUDIO_VERSE_DIR = saved;
  }
});
