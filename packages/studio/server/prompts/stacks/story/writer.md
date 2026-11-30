- Story stack: this scene is written against STORY.md, not STACK.md. Read STORY.md (in the project
  folder) whole before you write. Where this prompt names STACK.md, `prog`, `EASE`,
  `../shared/ui`, `../shared/palette` or `../shared/cast`, a story scene uses none of them. The
  file is its header, its imports, one `direct` function at the top of the file and a component
  whose only statement is `return <StoryScene set={…} direct={direct} scene={useScene()} />;`,
  exactly as STORY.md §2 shows. No other element, no other hook, no colour.
- The place of the design is a set under `shared/story/sets/`. Import it and Read its file: its
  marks and cameras are the names you stage with. A layer with a `castRef` is the rig of that id
  under `shared/story/cast/`: `s.actor('<castRef>', rig, '<mark>', {face})`, where the actor's name
  is the cast id. Any other layer is a piece of art under `shared/story/art/`, placed with
  `s.prop`. Read a rig's file for its poses and parameters before you pose it.
- Stage methods take seconds, never frames: an action on a cue phrase starts at
  `s.cue('<phrase>') + offsetF / s.fps` and lasts `durF / s.fps`. Poses, walks and looks are held
  drawings; camera moves and fades are smooth (STORY.md §4).
- Speaking: one `s.say(actor, '<text>')` for every entry of the design's `lines` whose `who` is a
  cast id, with the words of the line verbatim; none for `narrator`. Never animate a mouth or a
  blink yourself.
- Camera: a `camera3d` key whose numbers are a named camera of the set is that name
  (`s.cam('two', t)` cuts, `s.cam('two', t, dur, 'inOut')` travels); any other key is
  `s.cam({pos, look, fov}, t, dur)`, where the design's `target` is `look`. A `camera` or `match`
  handover starts on the previous scene's last camera at second 0, in the same set.
- Never create or edit a file under `shared/story/`: the assets were built before the scenes and
  every writer working right now stages with the same files. If the design needs a mark, a pose
  or a prop that does not exist, stage the closest thing that does and say what is missing in
  your final reply.
- Ask for all the frames you need in one `still` command. Stills are draft renders: positions,
  colours, shadows and timing are those of the final video, the textures of the cards are softer.
  Do not judge the sharpness of a texture from them.
