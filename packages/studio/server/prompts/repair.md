The whole-project check found problems{{TARGET}}:

```
{{DIAGNOSTICS}}
```

Fix them with minimal edits{{SCOPE}}. Keep the scene contract (header line 1, one named default
export, timing via `useScene`). Then run `{{STUDIO_CLI}} check {{CHECK_ARGS}}` until it passes, take one
`{{STUDIO_CLI}} still` of each scene you changed at a frame where its content is on screen (all of them in one
command: `still s03 120 s07 300`), Read the pictures and make sure the scene still renders correctly (no error card). Reply in one or two sentences.
