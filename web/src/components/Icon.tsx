/** Small inline stroke icons on a 16px grid. Decorative by default (aria-hidden). */

const PATHS = {
  plus: 'M8 3v10M3 8h10',
  inbox: 'M2.5 9.5 4.5 3.5h7l2 6v3h-11zM2.5 9.5h3.2l.8 1.5h3l.8-1.5h3.2',
  runs: 'M3 3.5h5M4 3.5v9h2.5M4 8h2.5M9 8h4M9 12.5h4',
  factory: 'M2.5 13.5v-7l3.5 2.3V6.5l3.5 2.3V3h4v10.5zM5.5 11.2v.1M8.5 11.2v.1',
  dashboard: 'M2.5 13.5v-4M6.2 13.5v-8M9.8 13.5v-6M13.5 13.5v-11',
  board: 'M2.5 3h2.6v10H2.5zM6.7 3h2.6v6.5H6.7zM10.9 3h2.6v8h-2.6z',
  agent: 'M4 6.5h8v6H4zM8 6.5V4M8 3.1v.1M6.4 9.5v.1M9.6 9.5v.1',
  bolt: 'M9 1.8 3.8 9h3.7L7 14.2 12.2 7H8.5z',
  gauge: 'M2.8 11.5a5.6 5.6 0 1 1 10.4 0M8 9.5l2.6-3.2',
  file: 'M4 2h5l3 3v9H4zM9 2v3h3',
  folder: 'M2 4h4l1.5 1.5H14v7H2z',
  sliders: 'M3 5h10M3 11h10M10.2 3.4v3.2M5.8 9.4v3.2',
  chevronRight: 'M6 3.5 10.5 8 6 12.5',
  chevronDown: 'M3.5 6 8 10.5 12.5 6',
  external: 'M9 3h4v4M13 3 7.5 8.5M11 9.5V13H3V5h3.5',
  copy: 'M5.5 5.5h7V13h-7zM3.5 10.5V3h7',
  check: 'M3 8.5 6.5 12 13 4.5',
  x: 'M4 4l8 8M12 4l-8 8',
  search: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.6 10.6 14 14',
  menu: 'M2.5 4h11M2.5 8h11M2.5 12h11',
  refresh: 'M13.2 8a5.2 5.2 0 1 1-1.6-3.7M13.2 2.6v2.8h-2.8',
  stop: 'M4 4h8v8H4z',
  send: 'M13.5 2.5 2.5 7.2l4.3 1.9 1.9 4.4zM6.8 9.1l3-3',
  branch:
    'M5 4.8v6.4M11 4.8c0 3-6 2-6 4M6.3 3.5a1.3 1.3 0 1 1-2.6 0 1.3 1.3 0 0 1 2.6 0zM6.3 12.5a1.3 1.3 0 1 1-2.6 0 1.3 1.3 0 0 1 2.6 0zM12.3 3.5a1.3 1.3 0 1 1-2.6 0 1.3 1.3 0 0 1 2.6 0z',
  pr: 'M4.5 4.8v6.4M11.5 11.2V7a2 2 0 0 0-2-2H8M9.5 3.5 8 5l1.5 1.5M5.8 3.5a1.3 1.3 0 1 1-2.6 0 1.3 1.3 0 0 1 2.6 0zM5.8 12.5a1.3 1.3 0 1 1-2.6 0 1.3 1.3 0 0 1 2.6 0zM12.8 12.5a1.3 1.3 0 1 1-2.6 0 1.3 1.3 0 0 1 2.6 0z',
  doc: 'M4 2h8v12H4zM6 5.5h4M6 8h4M6 10.5h2.5',
  link: 'M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-.8.8M9.2 6.8a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l.8-.8',
  warning: 'M8 2.5 14 13H2zM8 6.5v3M8 11.2v.1',
  clock: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 5v3l2 1.5',
  trash: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.5 9h6l.5-9',
  undo: 'M5.5 3 2.5 6l3 3M2.5 6H9a4 4 0 0 1 0 8H6',
  key: 'M10.5 9a3.2 3.2 0 1 0-2.9-1.9L2.5 12.2V14h2v-1.5H6V11h1.3l.9-.9a3.2 3.2 0 0 0 2.3-1.1zM11 5.6v.1',
  message: 'M2.5 3.5h11V11H7l-3 2.5V11H2.5z',
  table: 'M2.5 3.5h11v9h-11zM2.5 6.5h11M2.5 9.5h11M6.5 6.5v6',
  info: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 7.2v3.6M8 5v.1',
  play: 'M5 3.5v9l7-4.5z',
  scale: 'M8 2.5v11M4.5 13.5h7M3.5 4.5h9M3.5 4.5 1.9 9a1.7 1.7 0 0 0 3.2 0zM12.5 4.5 10.9 9a1.7 1.7 0 0 0 3.2 0z',
  cycle: 'M3 7.5a5 5 0 0 1 8.6-3L13 6M13 3v3h-3M13 8.5a5 5 0 0 1-8.6 3L3 10M3 13v-3h3',
  home: 'M2.5 7.5 8 2.5l5.5 5v6H10V9.5H6v4H2.5z',
  users: 'M6 7.5a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6zM1.8 13.2c.3-2.3 2-3.6 4.2-3.6s3.9 1.3 4.2 3.6M10.6 7.3a2 2 0 1 0-.6-3.9M11.6 9.8c1.5.3 2.4 1.5 2.6 3.2',
  pin: 'M10 2.5 13.5 6l-1.6.5-2.3 2.3.2 2.9-1 1L3.3 7.2l1-1 2.9.2 2.3-2.3zM6 10l-3.2 3.2',
  pause: 'M5.5 3.5v9M10.5 3.5v9',
  image: 'M2.5 3.5h11v9h-11zM2.5 10.5l3-3 2.5 2.5 2-2 3.5 3.5M10.3 6.2v.1',
  film: 'M2.5 3.5h11v9h-11zM6.5 6v4L10 8z',
  lock: 'M4 7.5h8v6H4zM5.5 7.5V5.2a2.5 2.5 0 0 1 5 0v2.3',
  edit: 'M3 13l.6-2.8 7-7 2.2 2.2-7 7zM9.6 4.2l2.2 2.2',
  memory: 'M3 4.5c0-1.1 2.2-2 5-2s5 .9 5 2v7c0 1.1-2.2 2-5 2s-5-.9-5-2zM3 4.5c0 1.1 2.2 2 5 2s5-.9 5-2M3 8c0 1.1 2.2 2 5 2s5-.9 5-2',
  shield: 'M8 2 3 4v4c0 3 2.1 5 5 6 2.9-1 5-3 5-6V4zM5.8 8.2 7.4 9.8l3-3.4',
  history: 'M2.6 8a5.4 5.4 0 1 0 1.7-3.9M2.5 2.6v2.8h2.8M8 5.2V8l2 1.4',
  bulb: 'M6 11.5h4M6.5 13.5h3M5.2 9.6a4 4 0 1 1 5.6 0c-.5.5-.8 1.1-.8 1.9H6c0-.8-.3-1.4-.8-1.9z',
  route: 'M3.5 12.5v-3a2 2 0 0 1 2-2h5a2 2 0 0 0 2-2v-2M10.5 5.5l2-2 2 2M3.5 12.5v.1M3.5 3.5v.1',
  webhook: 'M8 2.5v5M8 7.5l-4 4.5M8 7.5l4 4.5M9.4 2.5a1.4 1.4 0 1 1-2.8 0M5.4 12.6a1.4 1.4 0 1 1-2.8 0M13.4 12.6a1.4 1.4 0 1 1-2.8 0',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : 'icon'}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The product mark: stations along a line, the last one finished. */
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path d="M1 10h18" stroke="var(--border-strong)" strokeWidth="1.5" />
      <rect x="1.5" y="8" width="4" height="4" fill="var(--text)" />
      <rect x="7.5" y="8" width="4" height="4" fill="var(--text)" />
      <rect x="13" y="6.5" width="5.5" height="7" fill="var(--accent)" />
    </svg>
  );
}
