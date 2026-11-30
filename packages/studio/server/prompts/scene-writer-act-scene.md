### Scene {{SCENE_ID}}: `{{SCENE_FILE}}`

Timed to narration beat {{BEAT}} (scene {{BEAT_NUMBER}} of {{SCENE_COUNT}}).
{{NOTE}}
- Header (line 1, exactly): `{{HEADER}}`
- Default export name: `{{COMPONENT}}`
{{KIND_LINE}}
- Length: {{FRAMES}} frames = {{SECONDS}} s at {{FPS}} fps. Frame 0 is the cut into the scene. Late frame for
  its stills: {{LATE_FRAME}}.
- Start: {{EDGE_IN}}
- End: {{EDGE_OUT}}
- Narration: "{{NARRATION}}"
{{CAST_NOTE}}{{PREVIOUS}}
The design (`design/{{SCENE_ID}}.json`):
```json
{{DESIGN}}
```

Words of this beat with their scene-local frames (`frame` `word`; cue phrases are matched against
the words in this column, case- and punctuation-insensitive):
```
{{WORDS}}
```
{{STAGEPLAY}}
{{NEIGHBOURS}}
