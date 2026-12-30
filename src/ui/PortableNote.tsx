import type { ReactNode } from 'react';

/**
 * ADR-12 pre-operation inline warning for Portable mode (`singlehtml-memory`).
 * Rendered immediately before a non-persisted mutation control becomes operable,
 * replacing the removed persistent banner (`.vw-portable-banner`).
 */
export function PortableNote({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="vw-portable-note" role="note" aria-label={label}>
      {children}
    </div>
  );
}
