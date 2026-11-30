Channelverse entry: {{ID}}
Write this one {{CATEGORY_ONE}} for the {{STACK_LABEL}} stack and nothing else.
Files to write: {{FILES}}
What it is: {{DESCRIPTION}}
How it looks: {{BRIEF}}
{{PLACE}}
Draw everything that description names: each part, each sign and its lettering, each thing worn
or carried. A place is built in depth from all of it; a character is recognisable by its
silhouette and carries its details. The profile's spec (named in CLAUDE.md) has the sheet this
came from, for what surrounds the entry.
Follow CLAUDE.md in this folder. A helper that only this entry needs is named {{ID}}.<part>.ts or
{{ID}}.<part>.tsx beside it; the entry imports only packages and its own files. Do not edit any
other entry, and do not describe or register this one: the studio does that when you have
finished. When the files are written, run

    node {{CLI}} check

and fix what it reports for your files, then stop.
