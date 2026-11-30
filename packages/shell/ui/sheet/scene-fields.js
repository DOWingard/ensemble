// The questions of the sheet's two story-kind look sections. Scene look: what the world of story
// scenes is made of and how its cards look; each answer bears on one or two groups of the style's
// `story` tokens, which the story stack draws every card with. 3D scenes: how deep the world is and
// how the camera sees and travels through it. The wording stays medium-neutral: cut paper is one
// look among flat vector cards, painted cards and others, chosen by the medium answer.

/** @typedef {{id: string, type: 'text' | 'long', label: string, help?: string, placeholder?: string}} SceneField */

/** @type {SceneField[]} */
export const SCENE_FIELDS = [
  {id: 'scene_medium', type: 'long', label: 'What the world is made of', help: 'The medium of every character, place and prop, in words: the material, its surface, its edges. Every piece of art follows it.', placeholder: 'e.g. cut paper: every piece cut from coloured sheets, visible fibre, hand-cut edges / clean flat vector cards, no texture / painted cards with visible brushwork'},
  {id: 'scene_swatches', type: 'long', label: 'The swatches', help: 'The colours every piece of art is made from: 6 to 24 of them, from light to dark. Hex codes or descriptions.', placeholder: 'e.g. warm cream, sand, terracotta, olive, slate blue, ink black'},
  {id: 'scene_backdrop', type: 'text', label: 'Behind the cards', help: 'The colour behind every card, and the haze that fades distant cards into it.', placeholder: 'e.g. deep charcoal; a light haze that starts a few metres back'},
  {id: 'scene_texture', type: 'text', label: 'Surface texture', help: 'How much texture the surface of the material shows, fine and coarse; none for a clean look.', placeholder: 'e.g. a soft, visible paper fibre and no coarse blotches / none, flat colour'},
  {id: 'scene_shadow', type: 'text', label: 'Shadows inside a card', help: 'The shadow a piece casts on the card beneath it: colour, strength, softness, direction.', placeholder: 'e.g. short, soft, cool grey shadows falling down and to the right'},
  {id: 'scene_light', type: 'text', label: 'Light between cards', help: 'The light that casts one card\'s shadow onto the cards behind it: direction, tint, softness.', placeholder: 'e.g. low light from the upper left, blue-grey shadows with soft edges'},
  {id: 'scene_edges', type: 'text', label: 'Edges', help: 'How the outlines of pieces look: a darker rim, and how irregular they are, from exact to hand-made.', placeholder: 'e.g. hand-cut edges with a faint dark rim / exact outlines, no rim'},
  {id: 'scene_shading', type: 'text', label: 'Colour in light and shade', help: 'What a colour turns towards in shadow and in light.', placeholder: 'e.g. towards blue-black in shadow, towards warm white in light'},
  {id: 'scene_motion', type: 'text', label: 'How drawings move', help: 'Drawings per second for held animation, and how much parts shift from one drawing to the next.', placeholder: 'e.g. 12 drawings a second, with a slight boil / smooth, a new drawing every frame, no drift'},
  {id: 'scene_ink', type: 'text', label: 'Lines and lettering', placeholder: 'e.g. near-black ink, never pure black'},
  {id: 'scene_faces', type: 'long', label: 'Faces', help: 'The colours of eyes, mouths, teeth and cheeks on characters.', placeholder: 'e.g. dark ink eyes on off-white, a muted red mouth, a faint blush'},
];

/** @type {SceneField[]} */
export const SCENE_3D_FIELDS = [
  {id: 'scene_depth', type: 'text', label: 'How deep the world is', help: 'A shallow diorama of a few layers close together, or a deep set the camera travels into: how far back the world goes and how soon distance fades into haze.', placeholder: 'e.g. a shallow diorama of three or four layers, the backdrop close behind / a deep street the camera walks down, far houses lost in haze'},
  {id: 'scene_camera', type: 'text', label: 'Lens and camera moves', help: 'The lens the world is seen through (wide or long, how strong the perspective) and how the camera moves through it.', placeholder: 'e.g. a long lens with gentle perspective, mostly still, slow push-ins at key moments / a wide lens that travels with the characters'},
];

/** Which style tokens each question governs (a path covers everything beneath it). The 3D scene
 * answers bear on the story look's haze and on the camera and 3D prose the scene agents read. */
export const SCENE_FIELD_TOKENS = {
  scene_medium: ['story.medium'],
  scene_swatches: ['story.swatches'],
  scene_backdrop: ['story.backdrop', 'story.fog'],
  scene_texture: ['story.grain'],
  scene_shadow: ['story.shadow'],
  scene_light: ['story.sun'],
  scene_edges: ['story.rim', 'story.edge'],
  scene_shading: ['story.shade'],
  scene_motion: ['story.exposure', 'story.jitter'],
  scene_ink: ['story.ink'],
  scene_faces: ['story.face'],
  scene_depth: ['story.fog', 'threeD.environment'],
  scene_camera: ['camera.mode', 'camera.moves', 'threeD.camera'],
};
