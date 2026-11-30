// Small stroke icons for the viewer controls (16px grid, currentColor).
import React from 'react';

type P = {size?: number};
const Svg: React.FC<P & {children: React.ReactNode; fill?: boolean}> = ({size = 16, children, fill}) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill={fill ? 'currentColor' : 'none'} stroke={fill ? 'none' : 'currentColor'} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

export const IconPlay: React.FC<P> = (p) => (
  <Svg {...p} fill>
    <path d="M4.5 2.8v10.4a.6.6 0 0 0 .9.5l8.2-5.2a.6.6 0 0 0 0-1L5.4 2.3a.6.6 0 0 0-.9.5Z" />
  </Svg>
);
export const IconPause: React.FC<P> = (p) => (
  <Svg {...p} fill>
    <rect x="3.5" y="2.5" width="3.2" height="11" rx="0.8" />
    <rect x="9.3" y="2.5" width="3.2" height="11" rx="0.8" />
  </Svg>
);
export const IconPrev: React.FC<P> = (p) => (
  <Svg {...p}>
    <path d="M3.5 3v10M12.5 3.5 6 8l6.5 4.5Z" />
  </Svg>
);
export const IconNext: React.FC<P> = (p) => (
  <Svg {...p}>
    <path d="M12.5 3v10M3.5 3.5 10 8l-6.5 4.5Z" />
  </Svg>
);
export const IconLoop: React.FC<P> = (p) => (
  <Svg {...p}>
    <path d="M2.5 7.5V7a3 3 0 0 1 3-3h7.5M11 2l2 2-2 2M13.5 8.5V9a3 3 0 0 1-3 3H3M5 14l-2-2 2-2" />
  </Svg>
);
export const IconVolume: React.FC<P> = (p) => (
  <Svg {...p}>
    <path d="M2.5 6v4h2.5l3.5 3V3L5 6Z" />
    <path d="M11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.6a6 6 0 0 1 0 8.8" />
  </Svg>
);
export const IconMuted: React.FC<P> = (p) => (
  <Svg {...p}>
    <path d="M2.5 6v4h2.5l3.5 3V3L5 6Z" />
    <path d="m11 6 3.5 4M14.5 6 11 10" />
  </Svg>
);
export const IconFullscreen: React.FC<P> = (p) => (
  <Svg {...p}>
    <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
  </Svg>
);
export const IconExitFullscreen: React.FC<P> = (p) => (
  <Svg {...p}>
    <path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5" />
  </Svg>
);
export const IconPointer: React.FC<P> = (p) => (
  <Svg {...p}>
    <path d="M3.5 2.5 12.5 7l-4 1.2L7 12.5Z" />
  </Svg>
);
export const IconLasso: React.FC<P> = (p) => (
  <Svg {...p}>
    <path d="M8 3c3.3 0 5.5 1.5 5.5 3.5S11.3 10 8 10 2.5 8.5 2.5 6.5 4.7 3 8 3Z" strokeDasharray="2 1.6" />
    <path d="M5 9.4c-.6.8-.4 1.9.6 2.3 1 .4 1.2 1.4.4 2.3" />
  </Svg>
);
