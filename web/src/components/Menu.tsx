/** A button that opens a small list of choices. Closes on choice, Escape, or a click elsewhere. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './Icon';

export interface MenuItem {
  id: string;
  label: ReactNode;
  /** Shown to the right, e.g. "not connected". */
  note?: ReactNode;
  disabled?: boolean;
  title?: string;
}

export function Menu({
  label,
  items,
  onPick,
  className = 'btn btn--sm',
  disabled,
  align = 'left',
  ariaLabel,
}: {
  label: ReactNode;
  items: MenuItem[];
  onPick: (id: string) => void;
  className?: string;
  disabled?: boolean;
  align?: 'left' | 'right';
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && e.target instanceof Node && !root.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        root.current?.querySelector<HTMLButtonElement>('button')?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <span className="menu" ref={root}>
      <button type="button" className={className} aria-haspopup="menu" aria-expanded={open} aria-label={ariaLabel} disabled={disabled} onClick={() => setOpen((o) => !o)}>
        {label} <Icon name="chevronDown" size={12} />
      </button>
      {open && (
        <ul className={align === 'right' ? 'menu__list menu__list--right' : 'menu__list'} role="menu">
          {items.map((item) => (
            <li key={item.id} role="none">
              <button
                type="button"
                role="menuitem"
                className="menu__item"
                disabled={item.disabled}
                title={item.title}
                onClick={() => {
                  setOpen(false);
                  onPick(item.id);
                }}
              >
                <span>{item.label}</span>
                {item.note && <span className="menu__note">{item.note}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </span>
  );
}
