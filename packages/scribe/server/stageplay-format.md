# The stage play format

A stage play script in Scribe specifies a whole show in writing. Two things are made from it, and
nothing else:

- **The voices.** The words inside `{ }` are sent, line by line, to a text-to-speech voice, one
  voice per character. Nothing outside `{ }` is ever spoken.
- **The video.** Everything else (the cast list, each scene's setting and opening, every stage
  direction, cue and transition, and when each happens) is handed to the agents that build the
  video. They know only what the script says. If the script does not say how the stage looks,
  who is where, what they do and what the light is like, the video has to guess.

Write so that someone who has never seen the show could stage every moment of it from the page.

## How a stage play is written

These are the conventions of the standard stage play format, kept here as content rules (page
layout does not matter in Scribe).

- **Title page.** The title, a description line such as "A Play in One Act", and the author.
- **Cast of characters.** Every character, each with a brief description: age, what they are to
  the others, how they look, move and sound. Here the description also guides the character's
  look in the video and the choice of their voice, so make it concrete.
- **Place and time.** Where the whole play takes place ("A converted garage in an unnamed city")
  and when ("The present").
- **Acts and scenes.** A play may be divided into acts, and acts (or a one-act play) into scenes.
  Each new scene starts afresh: its own setting, its own opening.
- **SETTING** describes only how the stage looks when the scene begins: the place, the set and
  its furniture, what is where (upstage, downstage, left, right), the light, the atmosphere.
  Nobody acts in a SETTING.
- **AT RISE** describes the situation or activity on stage as the scene begins: who is on stage,
  where, in what position, doing what.
- **Character names** come before every speech, and the speech follows at once.
- **Dialogue** is what the characters say, and nothing else.
- **Stage directions** are short, in the present tense, and describe only what an audience could
  see or hear: movement, business with props, expressions, sounds, light. A direction that happens
  during a character's speech sits inside that speech, and the speech resumes after it (an
  internal direction). A direction that happens between one character's speech and another's
  stands on its own (an external direction).
- **Parentheticals** (wrylies) under a character's name say how, where or to whom a line is
  delivered: "(off)", "(to Theo)", "(into phone)", "(without turning)".
- **Simultaneous dialogue:** when two characters speak at once, both speeches are written together.
- **Interrupted speech** ends in a dash ("Help --"); a speech that trails off ends in an ellipsis.
- **Endings:** a scene ends with a blackout, a curtain or a fade, then "END OF SCENE" (or "END OF
  ACT"); the play ends with "END OF PLAY".

## The syntax

A script is a sequence of **statements**. Every statement begins at the start of a line, and the
first characters of a line decide what it is. A statement may continue over several lines, but a
blank line always ends whatever is still open. These are all the statements there are:

| What | Written as | Where |
|---|---|---|
| Title | `TITLE: The Last Pivot` | before the play |
| Description line | `SUBTITLE: A Play in One Act` | before the play |
| Author | `BY: …` | before the play |
| Cast of characters | `CAST:` alone on its line, then one `@Name: description` per line, ended by a blank line | before the play |
| Place of the play | `PLACE: …` | before the play |
| Time of the play | `TIME: …` | before the play, or in a scene for that scene's time |
| Act | `ACT I` or `ACT I: Title` | starts an act |
| Scene | `SCENE 1` or `SCENE 1: Title` | starts a scene |
| Setting | `SETTING: …` | first in a scene |
| At rise | `AT RISE: …` | after SETTING |
| Speech | `@Name{words}` | in a scene |
| Speech with a wryly | `@Name(off){words}` | in a scene |
| Internal direction | `@Name{words}[direction]{more words}` | inside a speech |
| Simultaneous speech | `@Ada{Agents.} & @Theo{Agents?}` | in a scene |
| External direction | `[direction]` | in a scene |
| Cue | `[LIGHTS: …]`, `[SOUND: …]`, `[MUSIC: …]`, `[PROJECTION: …]`, `[SET: …]` | in a scene, or inside a speech |
| Pause | `[beat]`, `[pause]`, `[long pause]`, `[silence]`, or `[~3s]` | in a scene, or inside a speech |
| Transition | `(BLACKOUT)`, `(CURTAIN)`, `(LIGHTS FADE)`, `(INTERMISSION)` | in a scene |
| Ending | `(END OF SCENE)`, `(END OF ACT)`, `(END OF PLAY)` | last in a scene, last in the play |
| Note | `// …` | anywhere; never performed, never shown |

Keywords are written in capitals exactly as shown, followed by a colon where the table has one.
The value of `TITLE:`, `PLACE:`, `SETTING:`, `AT RISE:` and the others runs to the end of its
paragraph (the next blank line or the next statement).

### Characters

- `@Name` names a character. A name is one or more words of letters and digits (it may contain
  `'`, `.`, `_` and `-`), starting with a letter, at most 40 characters: `@Ada`,
  `@Dr. Okafor`, `@The Investor`.
- **Every character must be in CAST**, spelled the same way everywhere.
- Characters who never speak but appear on stage are in CAST too.
- Inside SETTING, AT RISE, directions and wrylies, write a character as `@Name` whenever you
  refer to them, so the video knows exactly who is meant: `[@Theo slides the phone to @Ada.]`.

### Speech

- `@Name{…}` is one speech. The words go inside `{ }`, exactly as they are to be said.
- A wryly in `( )` may come between the name and the speech: `@Investor(off){…}`. It is for
  staging only (where, to whom, with what business); the voice never hears it.
- **How a line sounds goes inside the speech, as voice tags in `[ ]`** (see Voice tags below):
  `@Ada{[sighing] Put him on speaker.}`, never `@Ada(sighing){Put him on speaker.}`.
- **Internal directions:** a speech can be interrupted by stage directions and resume, by writing
  its parts one after another: `@Ada{That's not a law of nature.}[She caps the marker.]{It's a law
  of us.}`. A direction written right after the speech's last part, on the same line, is the last
  part of that speech. A later part may begin on the next line if that line starts with `{`.
- A `[` at the start of a line always begins an external direction.
- `--` at the very end of a speech part means the speaker is cut off: the next speech starts at
  once, with no pause.
- `//` inside a speech marks the point at which the next speaker starts talking over this one:
  `@Ada{Cold. // Come to the point.}` (the next speech starts as Ada says "Come"). Once per part.
- `{` and `}` are never used inside a speech. A speech holds no blank line.
- Speeches joined with `&` are spoken at the same time; each may also stand on its own line
  starting with `&`. One character cannot be in the same `&` group twice.

### Directions and cues

- `[…]` on its own line is an external stage direction: action, movement, expression, business.
- Start a direction with a category when it is a cue for one department:
  - `[LIGHTS: …]` a change of light.
  - `[SOUND: …]` a sound effect or a sound from off.
  - `[MUSIC: …]` music starting, changing or stopping.
  - `[PROJECTION: …]` an image, text, diagram or animation shown on the stage (on a screen,
    a scrim or a surface of the set). Use it for anything the audience must read or see drawn.
  - `[SET: …]` the set itself changing in view.
- **Entrances and exits:** mark a character entering with `+@Name` and leaving with `-@Name`,
  inside AT RISE or a direction: `AT RISE: +@Ada stands at the whiteboard.`,
  `[-@Ada exits to the street. The door bangs.]`. Everybody is off stage when a scene starts;
  AT RISE brings on whoever is there at rise. A character speaks only while on stage, unless the
  line is marked `(off)` (also `(offstage)`, `(O.S.)`, `(V.O.)`).

### Time

How long things take is part of the script, so the voices can be laid out on a timeline and the
video can follow them:

- A spoken part takes as long as its voice takes to say it.
- Between one line and the next, when nothing else is written between them, there is the gap
  people leave each other in conversation: about a fifth of a second before another speaker's
  reply, less after a question or before a short retort, a little more after a long speech or a
  line that trails off (`…`), and about a third of a second when the same character goes on. It
  varies slightly from line to line, so no two pauses sound measured out. A voice's own silence
  at the end of its recording is left out, so these are the pauses that are heard. Ordinary
  turn-taking therefore needs no pause written for it.
- `~Ns` (for example `~3s` or `~1.5s`) inside AT RISE, a direction, a cue or a transition says how
  long it holds the stage before anyone speaks again. One per direction. Without it, a direction
  or cue happens at once, during the gap.
- AT RISE without `~Ns` holds the opening picture for 1 second.
- `[beat]` holds 1 second, `[pause]` 2, `[long pause]` 4, `[silence]` 6; `[pause ~3s]` overrides.
  `[~3s]` alone is a plain silence of 3 seconds.
- Transitions take: `(BLACKOUT)` 1.5 s, `(CURTAIN)` 2.5 s, `(LIGHTS FADE)` 2 s,
  `(INTERMISSION)` 3 s; `(LIGHTS FADE ~4s)` overrides. The endings take no time.
- A hard cut is a scene that ends on its ending alone, with no transition before it: the next
  scene starts at once. A duration is never zero, so do not write `(BLACKOUT ~0s)`.
- Pauses written between directions add up; together they replace the gap, never shortening it.
- Give every direction that holds the stage in silence a duration: a walk across the room, a
  look that lands, a phone that rings twice. Short pauses inside a sentence belong to the voice
  (`[break]`), not to the stage.
- A pause is written only where the stage really holds. A reply that should come hard on the line
  before it is made by cutting that line off (`--`) or talking over its end (`//`).

## Voice tags

Each speech part is sent to the character's voice (Fish Audio) as its own request, exactly as
written. Only the `//` overlap mark is taken out, and a final `--` becomes a dash. Everything you
want heard in the performance (emotion, tone, loudness, pace, breath, laughter, hesitation) has to
be written in `{ }`, because nothing else reaches the voice: wrylies, directions, cues and CAST
descriptions are never heard. The voice's settings (speed, randomness, loudness) are the same for
every line, so a line that should be said faster, slower, louder or softer than the character's
usual says so in a tag. Each request stands alone: the voice does not hear the previous line, so
a line that needs to carry over the mood of the line before it must say so again.

### How a tag works

- `[tag]` describes how the words after it are said, or a sound the voice makes at that point.
  It applies from where it stands until the next tag or the end of the sentence.
- An emotion works best at the start of its sentence. Tone, sounds and pauses can go anywhere,
  mid-sentence too: `{I didn't want to go [whispering] inside.}`.
- Tags can be stacked, up to three together: `{[sad][whispering] I miss you.}`. Give a sentence
  one main emotion and never combine conflicting ones (`[happy][angry]`).
- A tag is always followed by words. A sound tag is followed by the sound written out, which is
  what makes it audible: `{[laughing] Ha, ha, ha. You actually did it.}`.
- Tags are free text: the voice reads them as plain-language direction, so a precise description
  of the delivery often beats a word from the lists below: `[voice rough from crying, trying to
  sound normal]`, `[sudden fury, voice tight]`, `[speaking slowly, almost hesitant]`,
  `[exhausted, but steady]`, `[long pause, then quietly]`, `[laughing nervously]`,
  `[whispers sweetly]`, `[pitch up]`, `[professional broadcast tone]`. Keep a free tag short,
  in English, and about the sound of the voice only.
- Pair a body sound with the emotion behind it: `{[panting] [tired] I've been running for
  twenty minutes.}`.

### The documented tags

These are the tags Fish Audio documents for its current voices; they are the most reliable.

- **Emotions:** `[happy]`, `[sad]`, `[angry]`, `[excited]`, `[calm]`, `[nervous]`, `[confident]`,
  `[surprised]`, `[satisfied]`, `[delighted]`, `[scared]`, `[worried]`, `[upset]`, `[frustrated]`,
  `[depressed]`, `[empathetic]`, `[embarrassed]`, `[disgusted]`, `[moved]`, `[proud]`,
  `[relaxed]`, `[grateful]`, `[curious]`, `[sarcastic]`.
- **Finer emotions:** `[disdainful]`, `[unhappy]`, `[anxious]`, `[hysterical]`, `[indifferent]`,
  `[uncertain]`, `[doubtful]`, `[confused]`, `[disappointed]`, `[regretful]`, `[guilty]`,
  `[ashamed]`, `[jealous]`, `[envious]`, `[hopeful]`, `[optimistic]`, `[pessimistic]`,
  `[nostalgic]`, `[lonely]`, `[bored]`, `[contemptuous]`, `[sympathetic]`, `[compassionate]`,
  `[determined]`, `[resigned]`.
- **Intensity:** put `slightly`, `very` or `extremely` before an emotion (`[slightly sad]`,
  `[very excited]`, `[extremely angry]`), or choose a stronger word on its scale: satisfied <
  happy < delighted; disappointed < sad < depressed; frustrated < angry < furious; nervous <
  scared < terrified; interested < excited < ecstatic.
- **Tone and loudness:** `[whispering]`, `[soft tone]`, `[low voice]`, `[loud voice]`,
  `[shouting]`, `[screaming]`, `[in a hurry tone]`, and `[emphasis]` directly before the word or
  phrase to stress: `{I said [emphasis] tomorrow.}`.
- **Sounds,** each followed by the sound written out:

  | Tag | Write after it |
  |---|---|
  | `[laughing]` | Ha, ha, ha. |
  | `[chuckling]` | Heh, heh. |
  | `[giggle]` | Hee hee. |
  | `[sighing]` | Sigh… (or just the next words) |
  | `[groaning]` | Ugh. |
  | `[panting]` | Huff… puff… |
  | `[gasping]` | Gasp! (or the next words) |
  | `[sobbing]`, `[crying loudly]` | the words, broken up |
  | `[yawning]` | Yawn… |
  | `[snoring]` | Zzz… |
  | `[clear throat]` | Ahem. |
  | `[inhale]`, `[exhale]` | the next words |

- **Pauses inside a speech:** `[break]` (short), `[long-break]` (long). They are the speaker's own
  hesitation and are heard as part of the line. A pause in which the stage holds still is
  written between speeches (`[beat]`, `[pause]`, `[~3s]`; see Time).

### Expression in the words themselves

- Punctuation shapes the melody: a question mark lifts the end, a full stop settles it, a comma
  is a breath, `…` trails off, `—` breaks off. A short sentence lands hard after longer ones.
- Write hesitation and stumbles as words, the way people speak: `{I — I didn't. Um. I didn't
  mean that.}`, a repeated word, a sentence restarted.
- The voice reads numbers, dates, units and symbols for itself. When the way it is said matters,
  write it out in words: `{twenty twenty-six}`, `{half past nine}`, `{three hundred grand}`.
- Do not use capitals for stress; use `[emphasis]`.
- Spell an unusual name or word the way it sounds when the voice could get it wrong.

### Directing the performance

- Direct every speech. The voice reads an untagged line in the character's resting manner, at
  an even pace, whatever is happening in the scene. So for each speech decide what this moment
  adds to that, and write it: how much feeling (most talk carries a little, so the slight form of
  an emotion is usually the true one: `[slightly annoyed]`, `[a little amused]`), how fast (a
  retort comes quickly, a careful or unwilling line slows, a list runs: `[quickly]`,
  `[speaking slowly, choosing the words]`), how loud (`[under the breath]`, `[raising the voice]`),
  and where the stress falls (`[emphasis]`). A line whose resting read is the right one gets no tag.
- How a character usually sounds (dry, mild, brisk, booming) comes from the voice chosen for them,
  not from tags. Never tag a line with the manner the character always has, and never put the same
  tag on line after line: say what is different about this one. One tag repeated flattens every
  line it is on.
- A tag colours a line; it cannot supply what the words do not say. The feeling has to be in the
  wording too, and the melody in the punctuation (see Expression in the words themselves).
- Build changes over several lines (calm, then tight, then shouting) rather than jumping between
  extremes, and keep each character's delivery true to their CAST description.
- Write each character's voice in their own words: rhythm, sentence length and verbal habits
  carry as much character as tags do.
- Sounds that do not come from this character's mouth (an audience or crowd laughing, a door,
  background chatter) are `[SOUND: …]` cues, never voice tags: every character's voice is
  recorded on its own channel.

### Never in a speech

- Parentheses for delivery (`(angry)`): that is an older model's syntax, and the current voices
  read it out loud. Delivery goes in `[ ]`; staging goes in the wryly before `{`.
- Stage business in a tag (`[picks up the cup]`): it would be heard, not seen.
- Speaker markers such as `<|speaker:0|>`: every speech already has its character's voice.
- Notes, translations or anything else that is not to be said.

### Per voice model

Each turn says which Fish Audio model makes the voices. Write for that model.

- `s2.1-pro`, `s2.1-pro-free`, `s2-pro`: everything above, with square-bracket tags only.
- `drama-3`: everything above, and in addition:
  - **Paired tags** around exactly the words they change: `<whisper>…</whisper>`,
    `<soft>…</soft>`, `<emphasis>…</emphasis>`, `<stress>…</stress>`,
    `<forceful>…</forceful>`, `<fast>…</fast>`, `<slow>…</slow>`:
    `{I told you <slow>never</slow> to come back here.}`.
  - **Language switches** (experimental) around words in another language: `<french>`,
    `<spanish>`, `<german>`, `<japanese>`, `<chinese>`, `<korean>`, `<italian>`:
    `{It's very <french>je ne sais quoi</french>, isn't it?}`.
  - **Pronunciation** of a name or word: `<|phoneme_start|>EH1 N JH AH0 N IH0 R<|phoneme_end|>`
    (English in CMU Arpabet with stress digits). Use it only for words the voice gets wrong.
  - Directions written more like an actor's note work especially well:
    `[barely holding it together, forcing a smile]`, `[shaky breath]`, `[small laugh]`.

  With any other model, never use `< >` tags: they may be read out loud.

## Characters and the Channelverse

The Channelverse is the channel's lasting cast: characters, props and sets that every video can
reuse. Each `@Name` in CAST is matched to a Channelverse character by name (letters and digits
only, ignoring case, spaces and punctuation: `@Dr. Okafor` matches `dr-okafor` and `drOkafor`).

- When the play features a character the Channelverse already has, use that character's name
  exactly, and keep the character as the Channelverse describes them.
- A character the Channelverse does not have is new: it is created and added to the Channelverse
  when the video is built, from its CAST description and how the play describes it. So describe
  new characters fully.
- Every speaking character is given a voice in Scribe's Voices tab before the voices are made.

## The channel's style

The play is for one channel, and the channel has a style: its look, mood, palette, materials,
motion and voice. Every SETTING, AT RISE, direction and cue is written in that style, down to the
smallest detail: the materials of the set, the quality of the light, the colours named, how
characters move, what a projection looks like, what the music is. A description that contradicts
the channel's style is a mistake even if the play reads well.

## The checks

Scribe checks the script as it is written and shows every problem beside it. Errors must be fixed
before the voices are made:

- a character who is not in CAST; a name that is not a usable name;
- a `{ }`, `[ ]` or `( )` that is not closed; `{ }` inside a speech; `[ ]` inside a direction;
- a speech with no words; an empty direction or voice tag;
- a statement before the first SCENE; text that belongs to no statement; text after a statement
  on its line (only a `//` note may follow);
- an unknown transition; anything after `(END OF PLAY)`; a scene that goes on after its ending;
- a duration outside 0–600 seconds, or two in one direction.

Warnings point at what makes the show underspecified: a scene without SETTING or AT RISE, a
character who speaks without being on stage, a scene or play without its ending, a character
never used or not described.

## A complete example

This example is dense with notation on purpose, so that every mark and several voice tags appear
in use. It shows how a play is written down, not how one should read: a real play has far fewer
tags, cues and pauses than this, and longer speeches.

```
TITLE: The Last Pivot
SUBTITLE: A Play in One Act
BY: Ensemble

CAST:
@Ada: Founder, early thirties. Quick and dry, sleeps too little. Talks fast and stops dead when she means it.
@Theo: Her co-founder and only engineer, late twenties. Gentle and literal; hums while he thinks.
@Investor: Their lead investor, heard only on the phone. Warm until the numbers come up.

PLACE: A converted garage in an unnamed city.
TIME: The present, three weeks before the money runs out.

// The curve on the whiteboard is the same one the projection redraws in scene 1.

SCENE 1: The whiteboard
SETTING: A narrow garage turned office. Upstage, a whiteboard covered edge to edge in a growth
curve that rises, flattens, then falls. Down left, two folding desks pushed together under a
single hanging bulb. Down right, a door to the street. Cold light; the bulb buzzes.

AT RISE: +@Ada stands at the whiteboard, marker in hand, staring at the curve. +@Theo sits at
the desks with his back to her, typing. ~3s

@Ada{[flatly] It flattens in March.}
@Theo(without turning){Everything flattens in March.}
[beat]
@Ada{That's not a law of nature, Theo.}[She caps the marker. ~1s]
{It's a law of us.}
[SOUND: a phone buzzes on the desk, twice ~1.5s]
@Theo{It's him.}
@Ada{[sighing] Put him on speaker.}
[@Theo taps the phone and slides it to the middle of the desk. ~2s]
@Investor(off){[warm] Ada! Theo! How's my favourite garage?}
@Ada{Cold. // Come to the point.}
@Investor(off){I always do. The partners met this morning, and --}
@Theo{We know what the partners said.}
@Ada(to @Theo){[very quietly] Let him finish.}
[long pause]
@Investor(off){[slightly embarrassed] They want a pivot. Something with agents in it.}
@Ada{Agents.} & @Theo{Agents?}
[LIGHTS: the bulb flickers once and steadies]
[PROJECTION: the curve on the whiteboard redraws itself, rising this time ~2s]
@Ada{[determined] Fine. We pivot.}[-@Ada exits to the street. The door bangs behind her. ~1s]
@Theo{[to himself, soft tone] We pivot.}
[MUSIC: a single low synth note, held]
(LIGHTS FADE ~3s)
(END OF SCENE)

SCENE 2: The street
TIME: A minute later.
SETTING: The pavement outside the garage. A streetlight down right throws a hard cone of
light; everything else is the dark of the city.

AT RISE: +@Ada stands in the cone of light, phone to her ear, breathing hard.

@Ada(into phone){[whispering] Theo. Don't build it yet.}
@Theo(off){[confused] Build what?}
@Ada{[resigned] Exactly.}
[@Ada lowers the phone and looks up at the streetlight. ~2s]
(BLACKOUT)
(END OF PLAY)
```
