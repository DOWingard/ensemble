**Story scenes** (`stack: story`) are staged in a set, with rigs on marks, and are designed in the
fields of a graphic 3D scene, read as follows. STORY.md (in the project folder) is what the story
stack can do; Read it before the first story scene of your act.

- **Place.** A story scene plays in exactly one place, named in `places`: its set. The set is built
  once with its ground, backdrops, named marks and named cameras, and is never a layer. Every
  scene set in the same place shows the same set.
- **Layers.** One layer per character (a cast member through `castRef`) and per prop that acts.
  `at` is a mark of the set ("workshop.bench") or a position in metres relative to one ("workshop.door,
  0.5 m left"); say which way each character faces. At most six characters; nothing typeset.
- **Lines.** `lines` splits the narration of the beat into stretches, in order and without gaps,
  each `{who, text}`: `who` is the cast id of the character who says it, or `narrator`; `text` is
  those words of the narration verbatim. A character speaks only what the narration says. Give a
  speaking character a layer, and a listener something to do.
- **Timeline.** Actions start on cue phrases, as always. What a character can do is its rig's
  poses and parameters, plus turning, walking to a mark, looking at someone and props that move,
  appear or fade. Poses change as held drawings at the style's drawing rate: design clear
  changes of pose held for a moment, not continuous gestures. One idea per move.
- **Camera.** `camera3d` keys are the set's named cameras: write the name in the key's note and
  copy its `pos`, `target` and `fov`. A key reached with no travel is a cut; a travelling move is
  slow and rare (at most one every 2 s). Cards are flat and face the viewer, so the camera looks
  into the set, never from the side (within 30 degrees of straight ahead), with a field of view
  between 18 and 50 degrees. Establish the place wide before going close; cut on a word.
- **Handover.** Inside an act the next scene starts on this scene's last camera with every
  character where this scene left it. A cut to another place is a cut to another set.
- **Text.** None on screen. Lettering exists only as part of the story world (a sign, a label), and
  belongs to the description of the prop or the set that carries it.
