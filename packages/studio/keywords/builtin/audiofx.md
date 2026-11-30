---
name: audiofx
label: audioFX
description: Generate a new sound effect on its own background channel, fitted to the scene
scope: chat, comment
action: empty-background-channel
---
Make one new sound effect for this request and put it on the empty background channel named in the
keyword-action block below: pass that id as `channel` to sfx_place, and use no other channel.

- Where: the referenced channel point or sound when there is one; else the referenced scene; else the
  scene at the playhead.
- Read that scene first (sfx_context) so the sound fits what is shown and said there. Its class, level
  and timing follow the sound rules in your instructions.
- With no further instruction, choose the one sound that helps that moment most (the event with the
  most story weight in a gap between phrases), not an ambience bed.
- Render it, read the measured numbers, fix what fails, place it, and say in one line what you made and
  where.
