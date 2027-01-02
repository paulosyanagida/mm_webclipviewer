import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 14, children, ...rest }: IconProps) {
  return (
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
      {...rest}
    >
      {children}
    </svg>
  );
}

export function PanelLeftIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <line x1="6" y1="2.5" x2="6" y2="13.5" />
    </Svg>
  );
}

export function TerminalIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m3 5 3 3-3 3" />
      <path d="M8 11h5" />
    </Svg>
  );
}

export function SyncIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M13 8a5 5 0 0 1-8.5 3.5L3 10" />
      <path d="M3 13v-3h3" />
      <path d="M3 8a5 5 0 0 1 8.5-3.5L13 6" />
      <path d="M13 3v3h-3" />
    </Svg>
  );
}

export function SettingsIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1" />
    </Svg>
  );
}

export function SunIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="3" />
      <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" />
    </Svg>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12.8 9.6A5.2 5.2 0 0 1 6.4 3.2 5.5 5.5 0 1 0 12.8 9.6Z" />
    </Svg>
  );
}

export function LayersIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 2.5 2.5 5.5 8 8.5l5.5-3L8 2.5Z" />
      <path d="M2.5 8.5 8 11.5l5.5-3" />
      <path d="M2.5 11.5 8 14.5l5.5-3" />
    </Svg>
  );
}

export function EyeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4Z" />
      <circle cx="8" cy="8" r="1.7" />
    </Svg>
  );
}

export function FolderIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3.1l1.4 1.5h5.1A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z" />
    </Svg>
  );
}

export function FolderOpenIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.4h4.8a1.2 1.2 0 0 1 1.2 1.2v1" />
      <path d="M2 11.8 3.2 6.8h10.8l-1.3 5a1.2 1.2 0 0 1-1.1.9H3a1 1 0 0 1-1-.9Z" />
    </Svg>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m6 3.5 4.5 4.5L6 12.5" />
    </Svg>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m3.5 6 4.5 4.5L12.5 6" />
    </Svg>
  );
}

export function TagIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.5 8.2V3.5a1 1 0 0 1 1-1h4.7l5.3 5.3a1 1 0 0 1 0 1.4l-4.3 4.3a1 1 0 0 1-1.4 0L2.5 8.2Z" />
      <circle cx="5.5" cy="5.5" r="0.8" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function TrashIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.5" />
    </Svg>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.5 10.5 3 3" />
    </Svg>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m4 4 8 8M12 4l-8 8" />
    </Svg>
  );
}

export function SortIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M5 3v10M5 13l-2-2M5 13l2-2M11 13V3M11 3 9 5M11 3l2 2" />
    </Svg>
  );
}

export function FilterIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.5 3.5h11L9.2 8.2v4.3l-2.4-1.2V8.2L2.5 3.5Z" />
    </Svg>
  );
}

export function PaletteIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 2a6 6 0 1 0 0 12h1.2a1.6 1.6 0 0 0 1.1-2.7 1.4 1.4 0 0 1 1-2.4H12a2 2 0 0 0 2-2A5 5 0 0 0 8 2Z" />
      <circle cx="5.4" cy="7" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="7.8" cy="5.2" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="10.4" cy="6.6" r="0.7" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function ListIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 4.5h10M3 8h10M3 11.5h10" />
    </Svg>
  );
}

export function GridIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="0.8" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="0.8" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="0.8" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="0.8" />
    </Svg>
  );
}

export function StarIcon({ filled = false, ...props }: IconProps & { filled?: boolean }) {
  return (
    <Svg {...props} fill={filled ? 'currentColor' : 'none'}>
      <path d="m8 2.2 1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3l-3.6 1.9.7-4-2.9-2.8 4-.6L8 2.2Z" />
    </Svg>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m3.2 8.4 3.1 3.1 6.5-6.5" />
    </Svg>
  );
}

export function NoteIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="2.2" width="10" height="11.6" rx="1.5" />
      <path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3" />
    </Svg>
  );
}

export function ArrowLeftIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12.5 8H3.5M7 4.5 3.5 8 7 11.5" />
    </Svg>
  );
}

export function ArrowRightIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" />
    </Svg>
  );
}

export function MaximizeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" />
    </Svg>
  );
}

export function MinimizeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M13 6.5H9.5V3M9.5 6.5 13.5 2.5M3 9.5h3.5V13M6.5 9.5 2.5 13.5" />
    </Svg>
  );
}

export function InfoIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 7.4v3.2" />
      <circle cx="8" cy="5.2" r="0.6" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function OutlineIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 4h10M5.5 8h7.5M5.5 12h7.5" />
      <circle cx="3.2" cy="8" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="3.2" cy="12" r="0.7" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function QuoteIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.5 6.5h3v3.2a2.3 2.3 0 0 1-2.3 2.3H3.5M9.5 6.5h3v3.2a2.3 2.3 0 0 1-2.3 2.3h-.7" />
      <path d="M3.5 6.5V4.8a1.3 1.3 0 0 1 1.3-1.3h1.7v3M9.5 6.5V4.8a1.3 1.3 0 0 1 1.3-1.3h1.7v3" />
    </Svg>
  );
}

export function LinkIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6.8 9.2a2.8 2.8 0 0 0 4 0l1.8-1.8a2.8 2.8 0 0 0-4-4L7.6 4.4" />
      <path d="M9.2 6.8a2.8 2.8 0 0 0-4 0L3.4 8.6a2.8 2.8 0 0 0 4 4l1-1" />
    </Svg>
  );
}

export function SplitIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2" y="2.8" width="12" height="10.4" rx="1.4" />
      <line x1="8" y1="2.8" x2="8" y2="13.2" />
    </Svg>
  );
}

export function MoreHorizontalIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="3.8" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="12.2" cy="8" r="0.9" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </Svg>
  );
}

export function MinusIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.5 8h9" />
    </Svg>
  );
}

export function ExternalLinkIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M9.5 3H13v3.5M13 3 7.5 8.5M6.5 4H4a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V9.5" />
    </Svg>
  );
}

export function PlayIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <polygon points="5.5,3.5 12.5,8 5.5,12.5" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function UndoIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 6.5h6a3.5 3.5 0 1 1 0 7H7.5" />
      <path d="M6.5 4 4 6.5 6.5 9" />
    </Svg>
  );
}

export function ChevronLeftIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 3.5 5.5 8l4.5 4.5" />
    </Svg>
  );
}

/** UI-2A: monoline format glyphs adapted from the mm_2.0_ui b1b86733 reference set. */
export function FileFormatIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 2h5.3L12 4.7V14H4Z" />
      <path d="M8.7 2v3h3.3M6 8h4M6 10.7h4" />
    </Svg>
  );
}

export function PdfFormatIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 2h5.3L12 4.7V14H4Z" />
      <path d="M8.7 2v3h3.3" />
      <path d="M5.5 12v-3.2h1a.8.8 0 0 1 0 1.6h-1m3.3 1.6V8.8h.7a1.3 1.3 0 0 1 0 2.6Z" />
    </Svg>
  );
}

export function ImageFormatIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2" y="2" width="12" height="12" rx="1" />
      <circle cx="5.3" cy="5.3" r="1" />
      <path d="m2 11.3 4-4 3.3 3.3 2-2 2.7 2.7" />
    </Svg>
  );
}

export function VideoFormatIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2" y="3.3" width="12" height="9.4" rx="2" />
      <path d="m6.7 6 3.3 2-3.3 2Z" />
    </Svg>
  );
}

export function BookFormatIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.7 2.7h4a1.3 1.3 0 0 1 1.3 1.3v9.3a1.3 1.3 0 0 0-1.3-1.3H2.7Zm10.6 0h-4a1.3 1.3 0 0 0-1.3 1.3v9.3a1.3 1.3 0 0 1 1.3-1.3h4Z" />
    </Svg>
  );
}

export function ArrowUpIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 12.5v-9M4.5 7 8 3.5 11.5 7" />
    </Svg>
  );
}

export function ArrowDownIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 3.5v9M4.5 9 8 12.5 11.5 9" />
    </Svg>
  );
}

export function DownloadIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 2.5v7.5M5 7.5 8 10.5l3-3" />
      <path d="M3 12.5h10" />
    </Svg>
  );
}

export function UploadIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 10.5V3M5 5.5 8 2.5l3 3" />
      <path d="M3 12.5h10" />
    </Svg>
  );
}

export function RestoreIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.5 8a4.5 4.5 0 1 0 1.3-3.2L3.5 6" />
      <path d="M3.5 3v3h3" />
    </Svg>
  );
}
