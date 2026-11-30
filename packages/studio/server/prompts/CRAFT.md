# Craft guide: designing animated explainer scenes

For the director, the scene designer and the critic. STACK.md says what the stack can draw and
what this project's style makes it look like; this guide says what to draw and when. On primitive
props and numeric limits, STACK.md wins. On what the video looks like (colours and what they stand
for, faces, texture, glow, what may and may not appear), the style wins: its look and rules are in
STACK.md §11, and where this guide's advice disagrees with them, follow the style.

Two names used throughout: the **focus colour** is the palette colour of the video's main idea
(the colour family whose role in the style marks the subject; STACK.md §6 lists what each family
stands for). A **supporting colour** is any other palette colour or the secondary text colour.

---

## 1. The job: a complete scene

A scene is **complete** when a muted viewer could say the point its audio makes, and with audio,
picture and voice land it at the same moment. Complete is not busy: nothing can be removed without
losing the point, and nothing added would make it land harder.

Every scene answers four questions before any drawing:
1. **Point:** what is true after this scene that was not before? One sentence, no "and".
2. **Change:** which visible change *is* that point? An explainer works by showing the change
   (something grows, splits, collides, empties, reverses or turns out to be part of something larger),
   not by depicting the topic's nouns.
3. **Payoff:** on which spoken word does that change complete?
4. **Inheritance:** what does this scene take from the previous one, and what does it hand to the
   next?

### Worked contrast

Narration: *"A startup with twelve months of runway doesn't have twelve months to find customers. It
has about six, because raising the next round eats the rest."*

**Weak (literal):** a calendar icon with "12 months", a rocket, a money bag. The title text "Runway =
12 months" appears, then "Really = 6 months". A clock spins. Each noun gets an icon, the text repeats
the voice, and nothing changes in a way that *is* the point. Muted, it reads as "startups, money,
time".

**Strong (mathematical):** one wide horizontal bar, the runway, drawn left to right on *"twelve months
of runway"*, with tick marks for months and the label "12 months" under its right end. The bar is in
the focus colour, because it is the time to find customers. Locked camera, bar centred on the lower
third, empty space above. On *"about six"* nothing moves yet; the voice gets there first. On *"raising
the next round"*, the right half of the bar recolours, from the right end inward, to a supporting
colour, and a typeset label "raise ≈ 6 months" writes beside it. On *"eats the rest"* (the payoff),
that half dims and the remaining focus-colour half takes an emphasis device and a note: "6
months to find customers". The final frame alone reads: half the runway goes to fundraising. The
bar stays on screen so the next scene can split the remaining half further.

**Strong (graphic alternative):** wide shot: a founder figure walks right along a twelve-plank
bridge toward a shore of customer figures. On *"about six"* a push-in starts toward the midpoint. On
*"raising the next round"* a second copy of the founder, in a supporting colour, appears at the
midpoint and walks the far six planks back, away from the shore. Payoff on *"eats the rest"*: the
camera settles on six planks of real search.

Both strong versions show the claim as a change on one object, key the change to the stressed words
and leave a frame the next scene can build on. Pick the one the register rules (§2) favour.

---

## 2. Choosing the register per scene

Decide by the **operation the viewer must perform** on the sentence:

| The viewer must… | Register | Typical visual |
|---|---|---|
| read or compare a value, rate, ratio, trend or threshold | mathematical | chart, bar, rolling number, table of two |
| follow a derivation or a formula's parts | mathematical | derivation stack with coloured terms |
| see a structure (loop, pipeline, dependency, network) | mathematical | node/connector diagram |
| feel a consequence for people, a decision, a motive, a conflict | graphic | figures, staging, camera |
| grasp scale (how many, how big, how far) | graphic, ending in a number | crowd or object scale reveal, pull-back |
| locate something in the world or in history | graphic | globe/map, set, timeline-as-place |
| hold an abstract principle with no numbers | graphic metaphor | the video's world doing the principle |

Rules:
- **A quantity mentioned in passing does not force mathematical.** "Millions of users" can be a crowd
  that thickens. A quantity the argument *depends on* gets a mathematical scene.
- **Mixed sentences:** the clause carrying the argument picks the register; the other is setup.
- **Hybrids:** a figure may support a chart (whose bar this is), never be its focus. A
  graphic scene may land a number as payoff (the crowd resolves into "40,000 founders"), but no axes.
- **Rhythm:** at most 3 consecutive scenes in one register unless they form one continuous derivation
  or story beat. A register switch is the cheapest meaningful pattern change.
- **Acts:** open graphic (establish who, where, what is at stake), narrow to mathematical where the
  argument is made, often pull back to graphic to close.
- **When unsure:** pick the version that survives the mute test better.

---

## 3. Finding the visual idea

The director invents one **world** for the video: a setting, a cast and a master metaphor (for
example, the company as a ship and the market as weather, or the product as a building on a city map).
Every graphic scene is a view inside that world. Every mathematical scene belongs to that world
too: its quantities keep the world's colours and names.

**Selecting a metaphor:**
1. **Write the verb, not the noun.** What does the idea *do*? (drains, compounds, crowds out, locks
   in, leaks, tips over, snowballs, bottlenecks). Visualise the verb.
2. **Structural mapping.** The metaphor's parts must map onto the idea's parts, *and* its behaviour must
   mirror the mechanism. Runway as a bridge works because crossing takes time and the planks run
   out. Runway as a rocket fails because nothing about a rocket maps to the time left.
3. **Animatable.** The change the scene needs must be a motion of the metaphor (fill, split, tilt,
   scatter, converge, grow, recede). A static emblem is not a visual idea.
4. **Self-explaining.** If it needs a label to be understood, choose another. Labels name things; they
   must not decode the metaphor.
5. **Extendable.** Prefer the metaphor the next two scenes can keep using. One metaphor stretched
   across an act beats five clever ones.
6. **Belongs to the world.** A scene metaphor is an object, place or event inside the director's world.
   Do not import a second universe mid-video.

**Kill the first three images.** Whatever comes to mind first is what every other video uses. Banned
as focal ideas: lightbulb, rocket, gears, puzzle pieces, money bags or dollar signs, handshake, ladder,
mountain summit with flag, chess pieces, bullseye, magnifying glass, brain, upward zig-zag arrow, globe
with network lines, cloud upload, trophy, ticking clock. They may appear only as a minor
prop whose meaning the scene subverts.

**Show the relation, not the topic.** "Competition intensifies" is not two companies' logos. It is
a fixed space that the same number of figures must share, shrinking. Draw the relationship the sentence
asserts (more than, because, despite, until, instead of).

**Concrete before abstract.** Show a specific case (one founder, one customer, one month) before
the general form (the curve, the formula, the crowd). Let the abstraction appear as the specific
case multiplied, generalised or plotted.

**Borrow technique, not look.** Take staging, timing and continuity from other work, never its
signature look. The look is the one this project's style defines, and the style names what it must
never resemble (STACK.md §11, "The look").

---

## 4. Composition and staging (both registers)

**Hierarchy.** Rank every element by importance to the point, then make size, contrast, position and
colour agree with that ranking. Size equals importance at that moment: if the scene is about the
small thing, the small thing gets the frame. Exactly **one focal element**, plus at most **3
supporting** (count a crowd, an axis set or a group of labels as one element).

**Contrast is spent, not sprinkled.** Treat the focal element as the strongest mark on screen, in
the focus colour if it is the video's main idea. Supporting elements sit in a supporting colour or
dimmed. Every contrast you add elsewhere competes with the focal element. The focus colour appears
on exactly one idea per scene and keeps that meaning for the whole video.

**Gestalt.** Group by proximity (related things close, unrelated things ≥ 1 column apart); show
sameness by similarity (same colour or shape = same kind); make "these move together because they
are one thing" literal with common fate; pop the focal element out of a repeated field by making it the
one that differs (colour, size or motion). Figure/ground: the focal element never overlaps a busy
region.

**Placement.**
- Default the focal element to a thirds intersection, with **lead room**: empty space on the side it
  faces or moves toward. Centre it only for symmetry, confrontation or a single hero number.
- **Negative space is a tool.** Leave room where the next thing will arrive, so the eye already waits
  there. Keep the frame open: at least 40% of the canvas is empty at every key frame.
- **Leading lines** (axes, roads, connectors, rows of figures, a horizon) point toward the focal
  element, not out of frame.
- Lay out for the **end state**: everything that grows, rolls or writes on has its final footprint
  reserved from frame 0.
- Left to right means forward in time, process and progress. Up means more. Keep these mappings for
  the whole video.

**Silhouettes (graphic).** Every pose must read as a solid shape filled in one tone: limbs separated from the
torso, the gesture visible in outline, the profile toward the action. No tangents (edges that just touch),
no figure straddling another figure's outline, no prop hidden inside a body shape. One clear action
per figure. In crowds, use 2–3 pose variants with phase offsets, and the single figure that matters
is the one that differs.

**Depth (graphic).** Up to three planes: foreground (props, framing), midground (action), background
(set, horizon). Separate planes by value and scale. The background
holds the lowest-contrast marks. Parallax under camera moves is proportional to depth.

**Mathematical scenes.** Words beside the visual they describe, labels at line ends,
derivations stacking downward, gridlines only where a value must be read. A second chart is
supporting: smaller and dimmer.

---

## 5. Camera and shot language (graphic scenes only)

Mathematical scenes keep a locked camera: objects move, rotate or rescale; the page does not.

**Shot scale** (relative to the subject): **wide** (the whole world or set; where and who), **medium**
(a figure and what it acts on; the action), **close** (one object or figure detail; the stake, the
number, the decision).
- Open an act wide (an establishing shot), then step inward as the argument narrows. Return wide to
  close the act or to reveal consequences.
- Between consecutive scenes cut on a **scale change of at least one step** or a clear change of
  angle. Two adjacent scenes at the same scale and framing read as a jump cut, unless the cut is a
  deliberate match cut.

**Moves.** Each move needs a motive in the narration:
- **Push-in:** importance rises, a decision closes in, attention narrows to the stake. Ideal into a payoff.
- **Pull-back:** context, consequence or scale ("and this is happening everywhere"). The classic reveal.
- **Pan / track:** follow a moving subject, or connect cause on one side to effect on the other. Pan in
  the story's direction (left→right = forward).
- One move per scene by default, two at most. A move lasts ≥ 1.6 s, eases in and out, starts on a
  cue word and **settles before or exactly on the payoff**. A payoff never arrives during a fast move.
- Never: rotation or dutch tilt, shake, whip pans, crash zooms, a move that only adds energy, a moving
  camera under text the viewer must read.

**Screen direction and the 180° rule.** Establish the line of action in the act's first scene (for
example, the founder faces and moves right toward the market; money flows left to right). Keep every
flow, gaze and movement on the same side of that line across all scenes of the act. Cross it only
with a visible move (the camera arcs or the figure turns on screen) and only when the story reverses
(retreat, failure, going back).

**Handover across scene boundaries.** Each spec states the last frame and the next scene's first
frame. Choose one:
- **Cut:** inside an act, a cut either keeps the previous scene's last camera exactly (reframe
  afterwards with an on-screen move where the register allows one), or changes the scale clearly: a
  zoom ratio of at least 1.8× in or out (2D), or a camera distance ×1.8 or an angle change of at least
  30° (3D), or it moves to a part of the world where nothing from the previous frame is on screen.
  A smaller reframe of the same picture reads as a jump cut: every object seems to shift, resize or
  re-arrange. Keep the subject on the same third so the eye does not hunt. Cut on action when
  something moves: start the motion in scene N, finish it in N+1.
- **Match cut:** the last focal shape of N and the first focal shape of N+1 share silhouette, position
  (same screen spot within ~5% of the width), size and colour, but mean different things (a coin
  becomes a planet; a bar becomes a road; a crowd becomes a histogram). This is the strongest
  within-act transition. Use it where the meaning also matches.
- **Camera handover:** N ends mid-move and N+1 continues the same move at the same speed and
  direction (state the end velocity in px/s or scale/s). Use this for a pull-back that keeps revealing
  across the boundary.
- **Transform handover (mathematical):** N's final object stays in place and becomes N+1's first
  object. The page continues; nothing re-enters.
- **Act boundary:** fade through black. Never inside an act.

---

## 6. Timing to the voice

The recording is the clock. Every action in the timeline names the word that motivates it.

**Cue choice.**
- Cue the **stressed content word** carrying new information: the number, the contrast term, the
  verb of change. Do not cue the sentence's first word. In "costs *fell* by *ninety* percent",
  the line drops on "fell" and the counter lands on "ninety".
- In contrast sentences ("not X, but Y"), stage X as setup and spend the change on Y.
- Visual order follows spoken order. Never reveal the answer before the voice states it, except for a
  deliberate question (the voice asks, the picture withholds, then answers).

**Lead and land.**
- The **readable frame** of a reveal (where it can first be understood) lands **2–6 frames before**
  the stressed syllable, so the entrance starts one draw duration earlier. Lagging the word by more
  than ~0.3 s reads as late; leading by more than ~0.5 s spoils the line.

**Anticipation.** Set up the stage before the idea is named, so the reveal is a *change* to something
already understood rather than a new appearance. Put the axes up before the line, the bridge before
the founder turns back, the crowd before one figure changes colour. Setup elements enter at secondary
contrast on early, low-information words.

**Holds.** Once fully visible, an element stays readable for ≥ {{S.motion.holds.minAfterReveal}} s + {{S.motion.holds.perWord}} s per word on it before
anything replaces it. One idea is read before the next starts. Stagger related items 6–24 frames;
never pile entrances onto one frame.

**Payoff.** Exactly one per scene: the largest visual change, on the scene's key word, completing the
point. Quiet the frame for ~0.3–0.5 s before it (nothing else moves, so motion has full attention).
After it, **hold still for ≥ 1 s** or until the scene ends. If the narration pauses, the pause belongs to
the payoff or to a transform. Do not fill it with new elements.

**Density inside a scene.** One meaningful visual event every ~2–5 s. No dead stretch over ~5 s
without either a change or a deliberate payoff hold. No more than one moving focal element at a time:
motion is the strongest attention cue, and two motions split it.

**Pacing across a video.**
- Something structural changes every **10–20 s**: register, shot scale, layout or the dominant object.
  Ten consecutive seconds of the same chart with new labels counts as no change.
- Shape the intensity curve per act: low contrast and calm setup early, rising contrast (scale,
  colour, motion, camera) toward the act's key claim, release after. One set piece per act, at its
  peak (§9).
- Short scenes (under ~6 s): one change, one payoff, no camera move. Long scenes (over ~15 s): two or
  three beats on the same object, each building on the last.

---

## 7. Motion rules: graphics vs figures

Keep from the classic twelve: staging, timing (duration = importance), slow in / slow out, arcs for
travelling objects, overlapping action (as a stagger), pose to pose (specify key states), solid
drawing (readable silhouettes), appeal (simple, clear shapes). Drop squash and stretch on graphics.

**Graphics (charts, numbers, diagrams, shapes, props, maps):**
- No squash and stretch, springs, overshoot, bounce, wobble or elastic settle. A mark arrives and
  stops.
- Linear motion only for constant-rate processes (a flow, the passage of time, a conveyor).
- Prefer **transform** over replace: a bar becomes a segment of a stacked bar, a node splits into two,
  a dot slides to its new value and its number rolls. The object keeps its identity, so the eye
  keeps its place.
- Morph only between shapes with a meaningful correspondence (same count of parts, similar footprint),
  over `medium`–`long`.
- Exits are rare and collective: what leaves, leaves together.
- No ambient motion: nothing floats, pulses, sways or sparkles.

**Figures (people, animals, crowds):**
- **Anticipation** is allowed and encouraged: a small counter-move before a turn, a lean before a step,
  a breath before a gesture.
- **Follow-through** is small: limbs and props settle in sequence, with no rebound.
- **Idle life** is subtle and only for living things: breathing (≤ 1% scale over 3–4 s), an occasional
  weight shift or head turn. Crowds desynchronise their idle phases. A still figure looks dead, and a
  busy one steals focus.
- **Secondary action** only when it carries information (a figure glancing at a falling number).
- Gesture sells the idea: a figure reacts *to* the focal element. Reactions direct the viewer's eye.
- **Exaggeration** goes into scale, contrast and timing (a crowd of thousands, a long hold), never
  into bounce.

**Emphasis:** a scribbled circle with a margin note, a focus-dim of everything else, or one glow flash
(the stack's emphasis devices). One emphasis device per moment. Whether anything may point at
things is the style's call (STACK.md §11).

---

## 8. Text on screen

The voice carries the words; the picture carries what words cannot. Text that repeats the narration
splits attention between reading and listening and lowers understanding. Text **earns its place** only
if it is one of:
1. **A number with its unit**, the value the viewer must keep (the hero number, an axis value, a
   label on a bar).
2. **A label** naming an object the picture alone cannot identify, or one that must persist after
   the voice moves on (axis titles, series names, node names, term labels).
3. **A term to remember**, a coined name the video will reuse (shown once, when first spoken).
4. **A margin note** commenting on a finished visual: the delta, the takeaway, a correction ("÷ 2",
   "only 6 left").

Never: the sentence being spoken, a title restating the scene's point, bullet lists, quotes in place of
a visual, decorative words.

Form: ≤ 7 words per text item; at least {{S.typography.scale.minimum}} px; placed beside the thing it names (no floating captions);
appears on its word (word-by-word fade, no movement); coloured like the visual it refers to. The spec
justifies each text item by citing which of the four kinds it is.

---

## 9. Continuity, acts and set pieces

**Objects have identity.** Once an object means something, it keeps its shape, colour, rough screen
position and name for the rest of the act. Across a cut inside an act, everything that stays on
screen keeps exactly the same values (position, size, drawing order, styling, text, the end points of
lines); only what the scene changes on purpose differs, and it changes on screen, not at the cut. If scene 3 shows runway as a bar in the focus colour, scene 5's
runway is the same bar in the same colour, not a new icon. Viewers track identity; breaking it makes them
re-learn the picture.

**Build, don't restart.** Within an act, each scene starts from the previous scene's last frame and
adds, splits, transforms or reframes it. The question for each new scene: what is the smallest change
to the existing picture that makes this point? Start a fresh picture only at an act boundary or when
the narration changes subject.

**Callbacks.** A strong late scene brings back an early image, changed (the same bridge, now with
more planks; the same crowd, now mostly gone). The change is the point.

**Set pieces: where wow comes from.** Wow is the viewer *seeing* the idea all at once, not effects.
Spend one per act, at its key claim, prepared by the scenes before it. Patterns:
- **Scale reveal:** one specific case (one founder) multiplies into the real population. Hold on the
  final scale with its number.
- **Transform:** the metaphor becomes the data or the reverse (walking figures stack into histogram
  bars; bridge planks become months on an axis). The two registers meet in one continuous shot.
- **Convergence:** elements scattered across scenes (costs, risks, users) fly into one structure whose
  shape is the insight.
- **Pull-back to context:** after close work on a mechanism, pull back to where it sits in the world:
  one company among thousands, one month in a decade.
- **Divergence:** one path forks into two outcomes; hold on the fork, then separate until the gap is
  the point.
- **Counterfactual ghost:** the expected outcome drawn dim in a supporting colour, the actual one in
  the focus colour over it; the gap gets the emphasis.
- **Inversion:** a setup accepted for several scenes flips with one move (growth becomes a shrinking
  share once the axis rescales).

Set-piece rules: build anticipation (the elements exist before they move); one hero change at a time;
slower than everything around it; a long hold after; the following scene is calm.

---

## 10. Anti-patterns to reject

- **Literal noun illustration:** an icon per spoken noun; or a cliché (§3 list) as the focal idea.
- **Slideshow:** title plus bullets, or each sentence getting a fresh, unrelated picture.
- **Captioning the voice:** on-screen text duplicating the narration.
- **Everything at once:** the full picture in the first second, then nothing; or several simultaneous
  motions.
- **Drifting cues:** visuals off their words; the answer shown before the setup is heard.
- **Decoration:** particles, ornaments, background props or "tech" filler that carry no
  information; anything the style's rules forbid (STACK.md §11).
- **Focus-colour inflation:** the focus colour on more than one idea or on decoration.
- **Metaphor soup:** a new metaphor every scene, or two worlds in one video.
- **Unmotivated camera:** moves for energy, in mathematical scenes, during a payoff or under text.
- **Bounce:** overshoot or rubbery settles on graphics; idle motion on charts.
- **Bad joins:** same-scale cuts or fades inside an act; screen direction flipping between scenes.
- **Unreadable silhouettes:** merged limbs, tangents, tiny figures doing the important action.
- **Clutter:** over 1 focal + 3 supporting elements, more colour families on screen than the
  style allows, under 40% empty space.
- **Borrowed look:** imitation of a known channel, or of anything the style says it must never
  look like.

---

## 11. YouTube retention (late 2026)

The video lives in a feed where the viewer can swipe away at any second. These rules keep attention
without breaking the ones above; where they overlap, the section named in brackets has the detail.

**Opening and payoff (whole video).**
- Scene 1 opens on a strong visual of the video's world, readable within the first second and
  fully established within the first 5 s. Never a title card, logo, empty canvas or slow build from
  nothing.
- The most spectacular visual is held back for the video's main payoff (its last set piece). The
  opening is the second strongest. [§9 set pieces]

**Clarity.**
- One idea per shot. If a viewer could not tell what to look at within 1 second, simplify. [§4]
- The focal element is the brightest, most saturated mark; everything else is dimmed. [§4]
- Introduce elements one at a time, never a complete complex picture at once. [§10]
- **Retire context** once it has done its job: dim it (`useFocusDim`, or the secondary text colour)
  rather than deleting it. Use a collective exit only when it frees the space the next idea needs.
  [§7 exits]

**Motion.**
- Every movement means something: it shows a cause, a change or a scale. No decorative motion. [§7]
- Ease in and out; linear only for constant physical processes. [§7]
- Graphic scenes: push in for detail, pull out for a scale reveal. Mathematical scenes keep a
  locked camera and guide attention by rescaling, transforming or focus-dimming instead. [§5]
- Simulations and processes (flows, growth, falling, spreading) run at a speed where the key event
  is readable. Slow down or pause on the critical moment: that pause is the payoff's quiet beat. [§6]
- No dead frames: the picture keeps progressing with the narration. A deliberate payoff hold
  counts as progress; ambient motion does not, and a still chart with nothing being said over it
  does not either. [§6 density]

**Scale and comparison.**
- Anything very big, small, fast, slow, many or rare gets a **familiar reference** in the frame:
  a figure, a door, a coin, a city block, one second of time, a number with a unit the viewer
  already knows. A magnitude without a reference reads as decoration.
- **Change scale with a continuous move**, not a cut: a pull-back or push-in in graphic scenes (the
  *Powers of Ten* reveal), an axis rescale or a zoom of the chart in mathematical scenes, so the
  viewer keeps their bearings. A cut that changes scale ≥ 1.8× (§5 handover) is for reframing the
  same subject, not for jumping between orders of magnitude.
- Comparisons go side by side or overlaid, with **identical framing**: same scale, same baseline,
  same axis ranges, same orientation. Differing frames make the comparison a lie.

**Text and data.**
- Labels sit next to what they describe, never in a legend. [§8]
- At most 7 words in any text item, at least {{S.typography.scale.minimum}} px, readable on a phone: check a still at
  phone width (≈ 400 px wide), where the smallest text becomes ≈ 6 px, so only labels that matter stay. [§8]
- Values that change on screen are live: counters roll, marks move with them (speed, distance,
  money, time elapsed). Never a static number for a quantity the narration says is changing.
- **YouTube's UI:** the progress bar, player controls and closed captions cover the bottom of the
  frame and the title overlay covers the top while the viewer hovers or pauses. Keep the focal
  element and the number the viewer must read out of the bottom ~130 px (y > 950) and the top
  ~80 px. Supporting labels may still use the full safe margin.

**Pacing.**
- A visual change (cut, camera move or new element) every 3–8 s; inside a scene, one meaningful
  event every ~2–5 s. [§6 density]
- Hold complex pictures long enough to be read (the §6 hold formula); cut simple ones fast.

---

## 12. selfCheck criteria

The designer answers each criterion yes or no in `selfCheck` with a one-line reason. Any "no" means
the design must change before submitting. The critic re-tests the same ids on stills and timing.

1. **C1-point:** The point is one sentence, and the payoff frame alone (muted) expresses it.
2. **C2-single-focus:** At every key frame there is exactly one focal element and at most 3
   supporting elements; size, contrast and position rank them in that order.
3. **C3-concept:** The concept shows a change or relation (not nouns), is not on the cliché list,
   and the spec names at least two rejected alternatives and why this one beats them.
4. **C4-world:** The visual belongs to the video's world and metaphor, reuses established objects
   with their identity (shape, colour, name), and introduces no second metaphor system.
5. **C5-register:** The register matches the §2 rule for this sentence; a mathematical scene has a
   locked camera and any figure is supporting only.
6. **C6-colour:** The style's colour rules hold (STACK.md §11: how many families at once, what each
   family stands for); the focus colour is on exactly one idea, the video's main one; every colour
   keeps its video-wide meaning; colour is never the only carrier of meaning.
7. **C7-staging:** Composition uses thirds or deliberate symmetry, lead room, ≥ 40% empty space and
   leading lines toward the focal element. Silhouettes read as solid shapes with no tangents, and
   nothing overlaps a label or the focal element.
8. **C8-cue-sync:** Every timeline action is keyed to the word that motivates it; reveals become
   readable 2–6 frames before their stressed word; nothing reveals the answer ahead of the voice.
9. **C9-holds:** Every element is held ≥ {{S.motion.holds.minAfterReveal}} s + {{S.motion.holds.perWord}} s per word; the payoff is preceded by a quiet
   beat and followed by ≥ 1 s of stillness; no dead stretch exceeds ~5 s.
10. **C10-payoff:** There is exactly one payoff: the largest visual change of the scene, on its key word.
11. **C11-build:** The scene builds on the previous scene's final picture (transform, add, split,
    reframe) unless it opens an act or a new subject, and objects transform rather than being swapped.
12. **C12-handover:** The first and last frames are specified; the boundary type is valid (a cut that
    keeps the camera, changes scale ≥ 1.8× or angle ≥ 30°, or moves to a new place; match cut; camera
    handover; transform; fade at act boundary only); everything that stays on screen keeps its values
    across the cut; screen direction is preserved.
13. **C13-motion:** All graphic motion is eased with no spring, overshoot or bounce; linear motion only
    for constant-rate processes; only living things idle; one moving focal element at a time.
14. **C14-camera:** (graphic only, else "n/a: locked") Each move is motivated by a cue word, eased,
    ≥ 1.6 s long, at most two per scene, settled by the payoff, and never under text the viewer must
    read.
15. **C15-text:** Every text item is a number with unit, a necessary label, a term to remember or a
    margin note; none repeats the narration; each is ≥ {{S.typography.scale.minimum}} px, ≤ 7 words and beside its object.
16. **C16-coherence:** Every element carries information and nothing is decoration; every "always"
    rule of the style holds and no "never" rule is broken (STACK.md §11).
17. **C17-rhythm:** Compared with the previous scene there is a structural change (register, scale,
    layout or dominant object) within 10–20 s, or a deliberate continuation; the scene's intensity
    fits its place in the act, and a set piece sits only at the act's key claim.
18. **C18-own-look:** Nothing in the frame reads as imitation of a recognisable channel's signature or
    of anything the style says it must never look like; the technique is borrowed, the look is the
    style's own.
19. **C19-retention:** (§11) The scene is readable within 1 s of any frame; something meaningful
    changes at least every ~5 s; any extreme magnitude has a familiar reference in frame; scale
    changes are continuous moves, comparisons share identical framing; changing values are live
    counters; the focal element and must-read numbers stay out of YouTube's UI bands (bottom
    ~130 px, top ~80 px). Scene 1 also: a strong, readable picture within the first 5 s.

---

## Sources

- Bruce Block, *The Visual Story*: contrast, affinity and visual intensity.
- Joseph V. Mascelli, *The Five C's of Cinematography*: angles, continuity, screen direction, cutting.
- Walter Murch, *In the Blink of an Eye*: the rule of six for cuts.
- Frank Thomas and Ollie Johnston, *The Illusion of Life*: the 12 principles of animation.
- Richard E. Mayer, *Multimedia Learning* (3rd ed.); "Using multimedia for e-learning", *J. Computer
  Assisted Learning* (2017): coherence, signalling, redundancy, contiguity, segmenting.
- Edward Tufte, *The Visual Display of Quantitative Information*: data-ink, chartjunk.
- Scott McCloud, *Understanding Comics*: closure, amplification through simplification.
- Charles and Ray Eames, *Powers of Ten* (1977): the anchored scale reveal.
- Grant Sanderson, interviews (Lex Fridman Podcast #64, #118; Stanford Daily 2020): visual-first,
  concrete before abstract.
- Kurzgesagt, "Our video process" (kurzgesagt.org/youtube): per-scene metaphor sketching, voice-led timing.
- Primer, "Simulating Natural Selection": concrete simulation as explanation.
- School of Motion, "Six Essential Motion Design Transitions": match cuts and morphs.
- Gestalt perception principles; character-animation practice on silhouettes and leading sound by a
  few frames.
