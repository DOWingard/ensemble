export declare const STYLE_VERSION: string;
export declare const schema: Record<string, unknown>;
/** The tokens the stack's code reads, each a list of keys joined by '/'. */
export declare const MINIMUM: string[];
export type StyleProblem = {path: string; message: string};
export declare const validateStyle: (style: unknown) => {ok: boolean; problems: StyleProblem[]};
export declare const describeProblems: (problems: StyleProblem[], max?: number) => string;
/** Parses and checks the text of a style file. Throws when it is not a JSON object. */
export declare const loadStyle: (text: string) => {style: Record<string, unknown>; problems: StyleProblem[]};
/** The font families a style may name, each with the weights it has. */
export declare const carriedFonts: () => Record<string, number[]>;

/** What kind of channel a style is for. */
export type ChannelType = 'explainer' | 'storytelling' | 'hybrid';
/** An animation stack. */
export type StackId = 'math' | 'story';
/** A free-text answer of the story bible. */
export type BibleKey = 'cast' | 'places' | 'props' | 'world';
/** The kinds of channel a style can be for. */
export declare const CHANNEL_TYPES: readonly ChannelType[];
/** The animation stacks, in their canonical order. */
export declare const STACK_IDS: readonly StackId[];
/** The free-text answers of the story bible, in the order the sheet asks them. */
export declare const BIBLE_KEYS: readonly BibleKey[];
/** The stacks each kind of channel may use, lead stack first. */
export declare const STACKS_BY_TYPE: Readonly<Record<ChannelType, readonly StackId[]>>;
/** The stacks of a kind of channel, lead first, as a fresh array; an unknown kind reads as explainer. */
export declare const stacksOf: (type: unknown) => StackId[];
/** The lead stack of a kind of channel: where a scene goes when nothing else decides. */
export declare const leadStack: (type: unknown) => StackId;
/** Said when a style has no story group at all. */
export declare const NO_STORY_GROUP: string;
/** Everything wrong with a `channel` group, as dotted paths and messages; empty when it is valid. */
export declare const channelProblems: (channel: unknown) => StyleProblem[];
/** Everything wrong with the `story` group of a whole style; empty when it is valid. */
export declare const storyProblems: (style: unknown) => StyleProblem[];
