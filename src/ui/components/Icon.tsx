/**
 * Minimal original line icons (20x20, currentColor stroke). Decorative only:
 * always aria-hidden, so meaning must come from adjacent visible text.
 */
const ICON_PATHS = {
  logo: 'M10 3v9 M6 8.5l4 4 4-4 M4 16h12',
  all: 'M3 6.5l7-3.5 7 3.5-7 3.5z M3 10l7 3.5 7-3.5 M3 13.5l7 3.5 7-3.5',
  file: 'M5 2.5h6l4 4v11H5z M11 2.5v4h4',
  archive: 'M3 4h14v3.5H3z M4 7.5V16h12V7.5 M8 10.5h4',
  document: 'M5 2.5h6l4 4v11H5z M11 2.5v4h4 M7.5 10h5 M7.5 13h5',
  music:
    'M8 15V4.5l8-1.5v10.5 M8 15a2 2 0 1 1-4 0a2 2 0 0 1 4 0z M16 13.5a2 2 0 1 1-4 0a2 2 0 0 1 4 0z',
  program: 'M3 4h14v12H3z M3 7.5h14',
  video: 'M3 5h10v10H3z M13 8.5l4-2.5v8l-4-2.5',
  add: 'M10 4v12 M4 10h12',
  resume: 'M6.5 4.5v11l9-5.5z',
  pause: 'M7 4.5v11 M13 4.5v11',
  remove: 'M4 6h12 M8 6V4h4v2 M5.5 6l.8 10h7.4l.8-10',
  unplugged: 'M7 3v4 M13 3v4 M5 7h10v3a5 5 0 0 1-10 0z M10 15v2 M3 3l14 14',
  inbox: 'M3 11l2.5-6.5h9L17 11v5H3z M3 11h4l1 2h4l1-2h4',
  globe:
    'M3 10a7 7 0 1 0 14 0a7 7 0 1 0-14 0z M3 10h14 M10 3c-2.4 2.2-2.4 11.8 0 14 M10 3c2.4 2.2 2.4 11.8 0 14',
} as const;

export type IconName = keyof typeof ICON_PATHS;

interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
}

export function Icon({ name, size = 20, className }: IconProps) {
  return (
    <svg
      className={className ? `icon ${className}` : 'icon'}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}
