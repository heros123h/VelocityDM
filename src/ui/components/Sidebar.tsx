import { useId, useRef, type KeyboardEvent } from 'react';
import type { CategoryDefinition, CategoryId } from '../categories';
import { useI18n } from '../i18n';
import { Icon } from './Icon';

interface SidebarProps {
  categories: readonly CategoryDefinition[];
  selectedId: CategoryId;
  onSelect: (id: CategoryId) => void;
}

/**
 * Category navigation with a roving tabindex: one Tab stop, arrow keys move
 * through items, Home and End jump to the ends. Arrow keys work vertically
 * (wide layout) and horizontally (narrow layout).
 */
export function Sidebar({ categories, selectedId, onSelect }: SidebarProps) {
  const { messages } = useI18n();
  const headingId = useId();
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const moveTo = (index: number) => {
    const target = categories[index];
    if (!target) return;
    onSelect(target.id);
    buttonRefs.current[index]?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = categories.length - 1;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowRight':
        event.preventDefault();
        moveTo(index >= last ? 0 : index + 1);
        break;
      case 'ArrowUp':
      case 'ArrowLeft':
        event.preventDefault();
        moveTo(index <= 0 ? last : index - 1);
        break;
      case 'Home':
        event.preventDefault();
        moveTo(0);
        break;
      case 'End':
        event.preventDefault();
        moveTo(last);
        break;
      default:
        break;
    }
  };

  return (
    <nav className="sidebar" aria-labelledby={headingId}>
      <h2 id={headingId} className="sidebar__heading">
        {messages.sidebar.heading}
      </h2>
      <ul className="sidebar__list">
        {categories.map((category, index) => {
          const selected = category.id === selectedId;
          return (
            <li key={category.id}>
              <button
                ref={(element) => {
                  buttonRefs.current[index] = element;
                }}
                type="button"
                className="nav-item"
                aria-current={selected ? 'page' : undefined}
                tabIndex={selected ? 0 : -1}
                onClick={() => onSelect(category.id)}
                onKeyDown={(event) => handleKeyDown(event, index)}
              >
                <Icon name={category.icon} />
                <span className="nav-item__label">{messages.categories[category.id]}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
