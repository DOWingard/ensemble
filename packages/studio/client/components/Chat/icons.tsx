// Small stroke icons for the chat panel (16-unit grid, currentColor), so the panel needs no icon
// font or package and every glyph inherits the surrounding text colour.
import type {ReactNode, SVGProps} from 'react';

type IconProps = Omit<SVGProps<SVGSVGElement>, 'children'> & {size?: number};

const Svg = ({size = 14, children, ...rest}: IconProps & {children: ReactNode}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.5}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
    {...rest}
  >
    {children}
  </svg>
);

export const IconFile = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 1.75h5.25L12.5 5v9.25H4z" />
    <path d="M9 1.75V5.25h3.5" />
  </Svg>
);

export const IconPencil = (p: IconProps) => (
  <Svg {...p}>
    <path d="M10.75 2.75l2.5 2.5-7.5 7.5H3.25v-2.5z" />
    <path d="M9.25 4.25l2.5 2.5" />
  </Svg>
);

export const IconFilePlus = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 1.75h5.25L12.5 5v9.25H4z" />
    <path d="M8.25 7.25v4.5M6 9.5h4.5" />
  </Svg>
);

export const IconTerminal = (p: IconProps) => (
  <Svg {...p}>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
    <path d="M4.5 6.25L6.75 8 4.5 9.75M8.5 10h3" />
  </Svg>
);

export const IconSearch = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="7" cy="7" r="4.25" />
    <path d="M10.25 10.25l3.5 3.5" />
  </Svg>
);

export const IconTool = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9.75 2.25a3.25 3.25 0 0 0 3.9 4.15l-6.6 6.6a1.5 1.5 0 0 1-2.1-2.1l6.6-6.6a3.25 3.25 0 0 0-1.8-2.05z" />
  </Svg>
);

export const IconList = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 4h7.5M6 8h7.5M6 12h7.5" />
    <path d="M2.75 4h.5M2.75 8h.5M2.75 12h.5" />
  </Svg>
);

export const IconCheck = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3.25 8.5l3 3 6.5-7" />
  </Svg>
);

export const IconCross = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Svg>
);

export const IconChevron = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 3.75L10.25 8 6 12.25" />
  </Svg>
);

export const IconStop = (p: IconProps) => (
  <Svg {...p}>
    <rect x="4" y="4" width="8" height="8" rx="1.25" fill="currentColor" stroke="none" />
  </Svg>
);

export const IconPlus = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 3v10M3 8h10" />
  </Svg>
);

export const IconArrowDown = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 2.75v10.5M3.75 9L8 13.25 12.25 9" />
  </Svg>
);

export const IconArrowUp = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 13.25V2.75M3.75 7L8 2.75 12.25 7" />
  </Svg>
);

export const IconClock = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.75" />
    <path d="M8 4.75V8l2.25 1.5" />
  </Svg>
);

export const IconCopy = (p: IconProps) => (
  <Svg {...p}>
    <rect x="5.25" y="5.25" width="8" height="8" rx="1.25" />
    <path d="M10.75 5.25V3.5a.75.75 0 0 0-.75-.75H3.5a.75.75 0 0 0-.75.75V10c0 .41.34.75.75.75h1.75" />
  </Svg>
);

export const IconExternal = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9.25 2.75h4v4M13.25 2.75L7.5 8.5" />
    <path d="M11.75 9.5v3a.75.75 0 0 1-.75.75H3.5a.75.75 0 0 1-.75-.75V5c0-.41.34-.75.75-.75h3" />
  </Svg>
);

export const IconSpark = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 1.75l1.5 4.75L14.25 8 9.5 9.5 8 14.25 6.5 9.5 1.75 8 6.5 6.5z" />
  </Svg>
);

/** Indeterminate spinner (rotation comes from the .chat-spin CSS class). */
export const Spinner = ({size = 12, className = ''}: {size?: number; className?: string}) => (
  <svg className={`chat-spin ${className}`} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
    <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);
