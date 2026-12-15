import type { KeyboardEvent, PointerEvent } from 'react';
import { useRef } from 'react';

export interface PaneResizerProps {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly onChange: (nextWidth: number) => void;
  readonly onReset: () => void;
}

/**
 * Accessible vertical pane boundary resizer (REQ-SHELL-04):
 * supports pointer drag, keyboard ArrowLeft/ArrowRight (16px steps), and double-click reset.
 */
export function PaneResizer({ label, value, min, max, onChange, onReset }: PaneResizerProps) {
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const onPointerDown = (e: PointerEvent<HTMLHRElement>) => {
    e.preventDefault();
    dragRef.current = { startX: e.clientX, startWidth: value };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: PointerEvent<HTMLHRElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const delta = e.clientX - drag.startX;
    onChange(drag.startWidth + delta);
  };

  const onPointerUp = (e: PointerEvent<HTMLHRElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLHRElement>) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      onChange(value - 16);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      onChange(value + 16);
    } else if (e.key === 'Home') {
      e.preventDefault();
      onChange(min);
    } else if (e.key === 'End') {
      e.preventDefault();
      onChange(max);
    }
  };

  return (
    <hr
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      className="vw-resizer"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
}
