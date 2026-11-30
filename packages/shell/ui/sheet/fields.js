// The specification sheet: the questions that describe what kind of channel a profile is for and
// how its videos look. One source for the sheet's page, the written specification made from the
// answers, and the compiler that turns the answers into style tokens.
//
// Scope: the channel and its look. Nothing here depends on what a single video is about or how
// deep it goes; those are properties of a video, not of the channel.
import {TYPE_OPTIONS} from './channel.js';
import {SCENE_3D_FIELDS, SCENE_FIELDS} from './scene-fields.js';

/** Field types: text (one line), long (several lines), axis (a place between two poles), font (one
 * of the carried families, for a type role), math (one of the carried math fonts), choice (one of
 * `options`).
 *
 * The sheet is two questionnaires in one list: a section or field with `kinds` belongs only to
 * those sets (`explainer`, `story`), one without belongs to both. An explainer channel gets the
 * explainer set, a storytelling channel the story set, a hybrid both (SHEET_KINDS). Answers to
 * questions that do not apply stay saved, so switching back restores them, but they count for
 * nothing and reach neither the compiler nor the written specification. */
export const SHEET_KINDS = Object.freeze({explainer: ['explainer'], storytelling: ['story'], hybrid: ['explainer', 'story']});

/** True when a section or field belongs to the questionnaire of `channel`'s kind. */
export const appliesTo = (item, channel) => !item.kinds || item.kinds.some((k) => (SHEET_KINDS[channel.type] ?? SHEET_KINDS.explainer).includes(k));

export const SECTIONS = [
  {
    id: 'channel',
    title: 'Channel',
    intro: 'What kind of channel this profile is for. It decides which animation stacks scenes are built on and which parts of this sheet apply.',
    fields: [
      {id: 'channel_type', type: 'choice', label: 'What kind of channel is this?', options: TYPE_OPTIONS},
      {id: 'channel_guidance', type: 'long', label: 'When should a scene use which stack?', help: 'Given to the director word for word.', placeholder: 'e.g. Every scene on the story stack. Cut to the math stack only when a scene must show an exact chart, a number or a derivation.'},
    ],
  },
  {
    id: 'story',
    title: 'Story world',
    intro: 'What recurs from one video to the next. The director and the agents that build characters and places read these answers word for word.',
    kinds: ['story'],
    fields: [
      {id: 'story_cast', type: 'long', label: 'Cast bible', help: 'Who recurs: name, role, look, how they move and speak. One character per paragraph.'},
      {id: 'story_places', type: 'long', label: 'Recurring places', help: 'Where the stories happen: name, what it looks like, what it stands for.'},
      {id: 'story_props', type: 'long', label: 'Recurring props', help: 'Objects that come back: name, look, meaning.'},
      {id: 'story_world', type: 'long', label: 'Tone and world rules', help: 'What is always true in this world, what never happens, the tone of the telling.'},
    ],
  },
  {
    id: 'identity',
    title: 'Identity',
    intro: 'The core idea of the look. Every later answer should be traceable to something here.',
    fields: [
      {id: 'channel_name', type: 'text', label: 'Channel name', placeholder: 'e.g. Field Notes'},
      {id: 'look_essence', type: 'text', label: 'The look in one sentence', help: 'A metaphor or concept that the whole style follows from.', placeholder: 'e.g. "A physicist\'s field journal" / "A quiet museum at night" / "A broadcast-grade control room"'},
      {id: 'mood_words', type: 'text', label: 'Mood: 3–5 words a viewer should feel', placeholder: 'e.g. curious, calm, precise, warm'},
      {id: 'references', type: 'long', label: 'References to draw from', help: 'Channels, films, publications, brands, artists, and what specifically to take from each.', placeholder: 'e.g. Kurzgesagt: colour confidence; The Economist: chart restraint; Apple keynotes: pacing'},
      {id: 'anti_references', type: 'long', label: 'Must never look like', placeholder: 'e.g. stock-template motion graphics, neon "tech" glow, corporate explainer characters'},
      {id: 'signature_device', type: 'long', label: 'Signature device', help: 'One recognisable element present in every video: a motif, colour, motion, texture, or object.', placeholder: 'e.g. every scene lives on one continuous sheet of paper the camera travels across'},
      {id: 'variation_policy', type: 'long', label: 'Allowed variation between videos', help: 'How much the look may change from one video or series to another, and what must stay fixed.', placeholder: 'e.g. fixed core (type, motion, palette roles); each series may swap accent colour and background'},
    ],
  },
  {
    id: 'axes',
    title: 'Style axes',
    intro: 'Place the channel on each spectrum. Answer with a number 0–10 (0 = left pole, 10 = right pole), words, or both.',
    fields: [
      {id: 'axis_temperature', type: 'axis', label: 'Temperature', left: 'Warm', right: 'Cool'},
      {id: 'axis_material', type: 'axis', label: 'Material', left: 'Handmade / physical', right: 'Digital / engineered'},
      {id: 'axis_energy', type: 'axis', label: 'Energy', left: 'Calm', right: 'Kinetic'},
      {id: 'axis_space', type: 'axis', label: 'Space', left: 'Airy, lots of negative space', right: 'Dense, packed frames'},
      {id: 'axis_luminance', type: 'axis', label: 'Luminance', left: 'Light', right: 'Dark'},
      {id: 'axis_dimension', type: 'axis', label: 'Dimensionality', left: 'Flat', right: 'Dimensional (depth, light, 3D)'},
      {id: 'axis_abstraction', type: 'axis', label: 'Abstraction', left: 'Abstract / symbolic', right: 'Representational / realistic'},
      {id: 'axis_ornament', type: 'axis', label: 'Ornament', left: 'Austere', right: 'Decorative'},
      {id: 'axis_tone', type: 'axis', label: 'Tone', left: 'Serious', right: 'Playful'},
      {id: 'axis_finish', type: 'axis', label: 'Finish', left: 'Raw / imperfect', right: 'Pristine / polished'},
      {id: 'axis_saturation', type: 'axis', label: 'Saturation', left: 'Muted', right: 'Vivid'},
    ],
  },
  {
    id: 'canvas',
    title: 'Canvas and composition',
    intro: 'The frame itself and how things are arranged inside it.',
    fields: [
      {id: 'aspect_ratios', type: 'text', label: 'Deliverable aspect ratios', placeholder: 'e.g. 16:9 main, 9:16 Shorts'},
      {id: 'resolution_fps', type: 'text', label: 'Master resolution and frame rate', placeholder: 'e.g. 3840×2160 at 30 fps'},
      {id: 'safe_margins', type: 'text', label: 'Margins / safe area', placeholder: 'e.g. 7% on all sides; nothing important in the bottom 12% (captions)'},
      {id: 'layout_grid', kinds: ['explainer'], type: 'text', label: 'Layout grid', placeholder: 'e.g. 12 columns, 24 px baseline; or rule of thirds; or none'},
      {id: 'composition', type: 'long', label: 'Default composition', help: 'Where focal content and text sit by default.', placeholder: 'e.g. asymmetric: text column left third, visual right two-thirds; full-bleed for hero moments'},
      {id: 'focal_limit', kinds: ['explainer'], type: 'text', label: 'Maximum focal elements on screen at once', placeholder: 'e.g. 1 primary + 2 supporting'},
      {id: 'framing_devices', type: 'text', label: 'Framing devices', help: 'Panels, cards, borders, windows, or none.', placeholder: 'e.g. none; content floats on the background'},
    ],
  },
  {
    id: 'surface',
    kinds: ['explainer'],
    title: 'Surface and environment',
    intro: 'What everything sits on.',
    fields: [
      {id: 'background_type', type: 'text', label: 'Background type', placeholder: 'e.g. solid / gradient / paper / textured / 3D space / photographic'},
      {id: 'background_color', type: 'text', label: 'Background colour(s)', placeholder: 'e.g. #F4EFE6 warm off-white; or "near-black with a faint blue lift"'},
      {id: 'texture', type: 'text', label: 'Texture and intensity', placeholder: 'e.g. fine film grain at ~6%; paper fibre; halftone; none'},
      {id: 'texture_motion', type: 'text', label: 'Does the texture move?', placeholder: 'e.g. static / flickers like film / slow drift'},
      {id: 'atmosphere', type: 'text', label: 'Light and atmosphere', placeholder: 'e.g. soft vignette; subtle top-left light gradient; no glow'},
      {id: 'background_variation', type: 'long', label: 'Background changes within a video', placeholder: 'e.g. never; or shifts tone per chapter; or a different surface for "real data" segments'},
    ],
  },
  {
    id: 'color',
    title: 'Colour',
    intro: 'The colours of the channel. Hex codes or descriptions both work.',
    fields: [
      {id: 'color_feel', kinds: ['story'], type: 'long', label: 'Colour feel', help: 'The overall colour of the world in words: no palette needed, the colours are derived from this and the swatches.', placeholder: 'e.g. dusty pastels in daylight, warm lamplight at night; one saturated red for danger'},
      {id: 'color_mode', kinds: ['explainer'], type: 'text', label: 'Light, dark, or both', placeholder: 'e.g. light only; or dark with light inserts for documents'},
      {id: 'ink_primary', kinds: ['explainer'], type: 'text', label: 'Primary ink (main text and lines)', placeholder: 'e.g. #1D1B18 warm black'},
      {id: 'ink_secondary', kinds: ['explainer'], type: 'text', label: 'Secondary ink (supporting text, axes, rules)', placeholder: 'e.g. #6E675C'},
      {id: 'accents', kinds: ['explainer'], type: 'long', label: 'Accent colours and the role of each', placeholder: 'e.g. vermilion #E4572E = the thing being explained; teal #2A9D8F = comparisons'},
      {id: 'categorical_palette', kinds: ['explainer'], type: 'text', label: 'Categorical palette (distinguishing groups)', placeholder: 'e.g. 6 colours: …; muted so they never compete with the accent'},
      {id: 'sequential_ramp', kinds: ['explainer'], type: 'text', label: 'Sequential ramp (low → high)', placeholder: 'e.g. pale sand → deep vermilion'},
      {id: 'diverging_ramp', kinds: ['explainer'], type: 'text', label: 'Diverging ramp (negative ↔ positive)', placeholder: 'e.g. blue ← neutral grey → orange'},
      {id: 'semantic_colors', kinds: ['explainer'], type: 'text', label: 'Semantic colours', placeholder: 'e.g. good = green #3E8E5A, bad = red #C8423B, warning = amber, highlight = yellow marker'},
      {id: 'color_rules', kinds: ['explainer'], type: 'long', label: 'Colour discipline rules', placeholder: 'e.g. max 3 hues per frame; accent only on the focal element; never pure black or pure white'},
      {id: 'color_accessibility', kinds: ['explainer'], type: 'text', label: 'Accessibility requirements', placeholder: 'e.g. all pairs distinguishable under deuteranopia; text contrast ≥ 4.5:1'},
    ],
  },
  {
    id: 'typography',
    title: 'Typography',
    intro: 'Each role uses one of the font families Ensemble carries, so a video never depends on a font being fetched.',
    fields: [
      {id: 'font_display', type: 'font', role: 'display', label: 'Display font (titles, headlines)'},
      {id: 'font_body', type: 'font', role: 'body', label: 'Body font (captions, sentences on screen)'},
      {id: 'font_label', kinds: ['explainer'], type: 'font', role: 'label', label: 'Label font (axis labels, numbers, small tags)'},
      {id: 'font_hand', type: 'font', role: 'annotation', label: 'Annotation font (handwritten notes, optional)'},
      {id: 'type_weights', kinds: ['explainer'], type: 'text', label: 'Weights per role', placeholder: 'e.g. display 400, body 400/600, labels 500'},
      {id: 'type_case', type: 'text', label: 'Case rules', placeholder: 'e.g. sentence case headlines; UPPERCASE tracked labels'},
      {id: 'type_scale', kinds: ['explainer'], type: 'text', label: 'Size scale and minimum size', placeholder: 'e.g. ratio 1.333; nothing under 28 px at 1080p'},
      {id: 'type_spacing', kinds: ['explainer'], type: 'text', label: 'Letter spacing and line height character', placeholder: 'e.g. tight display (-1%), generous body leading (1.4)'},
      {id: 'numerals', kinds: ['explainer'], type: 'text', label: 'Numerals and number formatting', placeholder: 'e.g. tabular lining figures; 1,234; units in secondary ink'},
      {id: 'text_emphasis', kinds: ['explainer'], type: 'text', label: 'How a word is emphasised', placeholder: 'e.g. accent colour only; or highlighter sweep; or italic'},
      {id: 'text_amount', type: 'text', label: 'On-screen text policy', placeholder: 'e.g. keywords and labels only, never full sentences of narration'},
    ],
  },
  {
    id: 'math',
    kinds: ['explainer'],
    title: 'Mathematical notation',
    intro: 'How notation looks whenever it appears, regardless of how much a given video uses.',
    fields: [
      {id: 'font_math', type: 'math', label: 'Math font'},
      {id: 'math_style', type: 'text', label: 'Typeset, handwritten, or mixed', placeholder: 'e.g. typeset; handwritten only for scratch-work asides'},
      {id: 'math_color_coding', type: 'long', label: 'Colour-coding of terms', placeholder: 'e.g. each quantity keeps one colour for the whole video, matching its colour in diagrams'},
      {id: 'math_layout', type: 'text', label: 'Placement and size', placeholder: 'e.g. centred hero equation; or attached to the diagram it describes'},
      {id: 'math_transform', type: 'text', label: 'How equations change', placeholder: 'e.g. matching terms glide to new positions; others fade'},
      {id: 'math_annotation', type: 'text', label: 'How terms are annotated', placeholder: 'e.g. underbraces with labels in the annotation font'},
    ],
  },
  {
    id: 'line',
    kinds: ['explainer'],
    title: 'Line, shape and fill',
    intro: 'The mark-making language shared by diagrams, charts, illustrations and notation.',
    fields: [
      {id: 'stroke_character', type: 'text', label: 'Stroke character', placeholder: 'e.g. clean vector / pencil / ink pen / marker / chalk / brush / glow / blueprint'},
      {id: 'stroke_weights', type: 'text', label: 'Line weight scale', placeholder: 'e.g. hairline 1, thin 2, base 3, bold 5 (px at 1080p)'},
      {id: 'stroke_details', type: 'text', label: 'Caps, joins, dashes, arrowheads', placeholder: 'e.g. round caps; open chevron arrowheads; dotted for projections'},
      {id: 'shape_language', type: 'text', label: 'Shape language', placeholder: 'e.g. geometric with 8 px corner radius; or organic, wobbly shapes'},
      {id: 'fill_style', type: 'text', label: 'Fill style', placeholder: 'e.g. flat / gradient / hatched / stippled / halftone / translucent'},
      {id: 'depth_cues', type: 'text', label: 'Depth cues', placeholder: 'e.g. no shadows; or soft contact shadows; or offset print shadows'},
    ],
  },
  {
    id: 'illustration',
    title: 'Illustration and imagery',
    intro: 'Representational content: things, people, places, and real-world media.',
    fields: [
      {id: 'illustration_style', type: 'text', label: 'Illustration style', placeholder: 'e.g. flat vector / line art / hand-drawn / isometric / collage / paper cut-out / low-poly'},
      {id: 'icon_style', kinds: ['explainer'], type: 'text', label: 'Icon style', placeholder: 'e.g. 2 px outline on a 24 px grid, rounded'},
      {id: 'characters', type: 'text', label: 'People and characters', placeholder: 'e.g. none; abstract dots; silhouettes; stick figures; a recurring mascot'},
      {id: 'metaphor_library', kinds: ['explainer'], type: 'long', label: 'Recurring visual metaphors', help: 'Objects or images that stand in for concepts across videos.', placeholder: 'e.g. money = coins stacking; uncertainty = fog; a market = particles in a container'},
      {id: 'real_media', type: 'long', label: 'Photos, footage and screenshots', help: 'Whether they are used and how they are treated.', placeholder: 'e.g. screenshots framed as paper cut-outs with a drop shadow; photos duotoned to the palette'},
    ],
  },
  {
    id: 'diagrams',
    kinds: ['explainer'],
    title: 'Diagrams',
    intro: 'Structural visuals: flows, networks, systems, hierarchies.',
    fields: [
      {id: 'node_style', type: 'text', label: 'Nodes', placeholder: 'e.g. pills with secondary-ink outline; filled in accent when active'},
      {id: 'connector_style', type: 'text', label: 'Connectors', placeholder: 'e.g. curved, arrowheads at target, animated dashes for flow'},
      {id: 'diagram_labels', type: 'text', label: 'Labels', placeholder: 'e.g. beside the element, leader lines when crowded'},
      {id: 'diagram_layout', type: 'text', label: 'Layout tendency', placeholder: 'e.g. strict grid; or organic; left-to-right for processes'},
    ],
  },
  {
    id: 'dataviz',
    kinds: ['explainer'],
    title: 'Data visualisation',
    intro: 'Charts, plots and numbers.',
    fields: [
      {id: 'chart_axes', type: 'text', label: 'Axes, ticks and gridlines', placeholder: 'e.g. baseline only, sparse ticks, no gridlines'},
      {id: 'chart_labels', type: 'text', label: 'Labelling and legends', placeholder: 'e.g. direct labels at line ends, never a legend box'},
      {id: 'chart_marks', type: 'text', label: 'Marks', placeholder: 'e.g. 3 px lines, no point markers, bars with 2 px rounding and wide gaps'},
      {id: 'chart_entrance', type: 'text', label: 'How data appears', placeholder: 'e.g. lines draw left to right; bars grow from the baseline with stagger'},
      {id: 'chart_numbers', type: 'text', label: 'Big numbers and counters', placeholder: 'e.g. hero number in display font, rolls up over 1 s'},
      {id: 'chart_uncertainty', type: 'text', label: 'Uncertainty', placeholder: 'e.g. translucent bands; never error-bar whiskers'},
    ],
  },
  {
    id: 'threed',
    kinds: ['explainer'],
    title: '3D visualisations',
    intro: 'Applies whenever an idea is shown in depth: objects, surfaces, data and geometry in 3D.',
    fields: [
      {id: 'render_look', type: 'text', label: 'Render look', placeholder: 'e.g. flat-shaded / toon / clay / glossy realistic / wireframe / point cloud'},
      {id: 'materials', type: 'text', label: 'Materials', placeholder: 'e.g. matte surfaces in palette colours; glass for "invisible" quantities'},
      {id: 'lighting', type: 'text', label: 'Lighting', placeholder: 'e.g. soft key from top-left, gentle rim light, no hard shadows'},
      {id: 'camera_lens', type: 'text', label: 'Camera and lens', placeholder: 'e.g. orthographic for geometry and diagrams; 35 mm perspective for objects and surfaces'},
      {id: 'environment_3d', type: 'text', label: '3D environment', placeholder: 'e.g. same background as 2D visualisations; contact shadow on an invisible floor'},
    ],
  },
  {
    id: 'scene',
    kinds: ['story'],
    title: 'Scene look',
    intro: 'How story scenes look: what the world is made of, its colours, shadows and edges, and how drawings move.',
    fields: SCENE_FIELDS,
  },
  {
    id: 'scene3d',
    kinds: ['story'],
    title: '3D scenes',
    intro: 'Story scenes are cards standing in a lit 3D world: how deep that world is and how the camera sees it.',
    fields: SCENE_3D_FIELDS,
  },
  {
    id: 'motion',
    title: 'Motion',
    intro: 'How things move. This defines the feel at least as much as the static look does.',
    fields: [
      {id: 'motion_personality', type: 'text', label: 'Motion personality', placeholder: 'e.g. smooth and deliberate / snappy / floaty / mechanical / organic / bouncy'},
      {id: 'easing_signature', type: 'text', label: 'Signature easing', placeholder: 'e.g. fast start, long soft settle; never linear except for constant-rate processes'},
      {id: 'springs', type: 'text', label: 'Overshoot / springiness', placeholder: 'e.g. none / barely perceptible / playful bounce'},
      {id: 'durations', type: 'text', label: 'Duration scale', placeholder: 'e.g. micro 0.2 s, short 0.4 s, medium 0.8 s, long 1.5 s'},
      {id: 'stagger', kinds: ['explainer'], type: 'text', label: 'Stagger between grouped items', placeholder: 'e.g. 60 ms'},
      {id: 'holds', type: 'text', label: 'Hold / reading-time rule', placeholder: 'e.g. text stays ≥ 0.5 s + 0.3 s per word after fully visible'},
      {id: 'entrance_text', kinds: ['explainer'], type: 'text', label: 'Text entrances', placeholder: 'e.g. per-word fade-up; handwritten write-on; typewriter; mask wipe'},
      {id: 'entrance_shapes', kinds: ['explainer'], type: 'text', label: 'Shape and line entrances', placeholder: 'e.g. lines draw on along their path; shapes scale from 96%'},
      {id: 'exits', type: 'text', label: 'Exits', placeholder: 'e.g. faster than entrances; fade only; or everything clears at once'},
      {id: 'cadence', type: 'text', label: 'Frame cadence', placeholder: 'e.g. smooth 30 fps; or stepped "on twos" for a hand-animated feel'},
      {id: 'ambient_motion', type: 'text', label: 'Ambient motion when idle', placeholder: 'e.g. none / subtle drift / gentle breathing / line boil'},
    ],
  },
  {
    id: 'transitions',
    title: 'Transitions and camera',
    intro: 'Movement between ideas and of the viewpoint itself.',
    fields: [
      {id: 'transition_scene', type: 'text', label: 'Between scenes', placeholder: 'e.g. match-cut morphs where possible, else a 0.5 s crossfade'},
      {id: 'transition_chapter', type: 'text', label: 'Between chapters / sections', placeholder: 'e.g. chapter card; colour wash; camera pulls back to an overview'},
      {id: 'camera_behaviour', type: 'text', label: 'Camera behaviour', placeholder: 'e.g. mostly locked; slow push-in on key moments; pans across one large canvas'},
      {id: 'camera_limits', type: 'text', label: 'Camera rules and limits', placeholder: 'e.g. no rotation, no shake, max one move per scene'},
    ],
  },
  {
    id: 'emphasis',
    kinds: ['explainer'],
    title: 'Emphasis and attention',
    intro: 'How the viewer\'s eye is directed.',
    fields: [
      {id: 'emphasis_devices', type: 'text', label: 'Emphasis devices', placeholder: 'e.g. highlighter sweep, scribbled circle, scale pop, colour shift, glow pulse'},
      {id: 'focus_dim', type: 'text', label: 'Focus behaviour', placeholder: 'e.g. non-focal elements drop to 30% opacity'},
      {id: 'pointers', type: 'text', label: 'Arrows and pointers', placeholder: 'e.g. hand-drawn curved arrows in the annotation font colour'},
      {id: 'callouts', type: 'text', label: 'Callouts and labels', placeholder: 'e.g. small caps label + hairline leader; no boxes'},
    ],
  },
  {
    id: 'brand',
    title: 'Brand and packaging',
    intro: 'Recurring elements that wrap the content.',
    fields: [
      {id: 'logo', type: 'text', label: 'Logo / wordmark', placeholder: 'e.g. wordmark in display font with a small glyph'},
      {id: 'intro', type: 'text', label: 'Intro', placeholder: 'e.g. no intro, cold open; or a 2 s sting after the hook'},
      {id: 'chapter_cards', kinds: ['explainer'], type: 'text', label: 'Chapter cards', placeholder: 'e.g. number + title, 1.5 s, same background'},
      {id: 'lower_thirds', kinds: ['explainer'], type: 'text', label: 'Lower thirds and source citations', placeholder: 'e.g. small label-font citation, bottom left, 3 s'},
      {id: 'outro', type: 'text', label: 'End screen', placeholder: 'e.g. 20 s, two video slots on the standard background'},
      {id: 'watermark', type: 'text', label: 'Persistent watermark / bug', placeholder: 'e.g. none'},
      {id: 'thumbnails', type: 'long', label: 'Thumbnail system', placeholder: 'e.g. one bold visual from the video, ≤ 4 words in display font, background colour fixed per series'},
      {id: 'shorts', type: 'long', label: 'Vertical / Shorts adaptation', placeholder: 'e.g. same surface and type; single column; larger type; captions on'},
    ],
  },
  {
    id: 'rules',
    title: 'Accessibility and hard rules',
    intro: 'Non-negotiables that override everything above.',
    fields: [
      {id: 'accessibility', type: 'long', label: 'Accessibility', placeholder: 'e.g. no flashing above 3 Hz; minimum text size; colour never the only carrier of meaning'},
      {id: 'always', type: 'long', label: 'Always', placeholder: 'e.g. every number on screen has a unit; every chart has a title'},
      {id: 'never', type: 'long', label: 'Never', placeholder: 'e.g. never more than one moving thing competing for attention'},
    ],
  },
  {
    id: 'exact',
    title: 'Exact values',
    intro: 'For matching a look that already exists, value for value. Most channels leave this empty.',
    fields: [
      {id: 'exact_tokens', type: 'long', json: true, label: 'Exact token values', help: 'A JSON object of style token paths and the value each must have. They are copied into the style as written, win over every other answer, and the compiler never changes them.', placeholder: 'e.g. {"story.grain.amount": 0.55, "story.exposure.rate": 12}'},
    ],
  },
];

/** The math fonts the stack carries for its TeX renderer. */
export const MATH_FONTS = [
  {id: 'mathjax-newcm', name: 'New Computer Modern', note: 'The classic LaTeX look'},
  {id: 'mathjax-stix2', name: 'STIX Two', note: 'Times-like, scientific publishing'},
];

export const COMMENTS_FIELD = {id: 'comments', label: 'Anything that did not fit a field'};

export const ALL_FIELDS = SECTIONS.flatMap((s) => s.fields);

/**
 * An answer as it is saved: a choice must be one of its options, a JSON field a JSON object. Other
 * fields are taken as typed.
 * @param {{id: string, type: string, options?: readonly {value: string}[]}} field
 * @param {string} text a non-empty answer
 * @returns {{ok: true, value: string} | {ok: false, message: string}}
 */
export const checkAnswer = (field, text) => {
  if (field.json) {
    let value;
    try {
      value = JSON.parse(text);
    } catch (e) {
      return {ok: false, message: `This is not valid JSON: ${e.message}`};
    }
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? {ok: true, value: text} : {ok: false, message: 'Write a JSON object: {"token.path": value, …}.'};
  }
  if (field.type !== 'choice') return {ok: true, value: text};
  const values = (field.options ?? []).map((o) => o.value);
  const value = text.trim();
  return values.includes(value) ? {ok: true, value} : {ok: false, message: `"${value}" is not one of: ${values.join(', ')}.`};
};
