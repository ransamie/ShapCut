import { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown } from 'lucide-react';
import './Dropdown.css';

export default function Dropdown({ value, onChange, options, className = '' }) {
  const [isOpen, setIsOpen] = useState(false);
  const triggerRef = useRef(null);
  const dropdownRef = useRef(null);
  const [coords, setCoords] = useState({ top: 0, left: 0, width: 0, openUp: false });

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (
        triggerRef.current && !triggerRef.current.contains(event.target) &&
        dropdownRef.current && !dropdownRef.current.contains(event.target)
      ) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    const handleScrollOrResize = () => setIsOpen(false);
    window.addEventListener('resize', handleScrollOrResize);
    window.addEventListener('scroll', handleScrollOrResize, true);

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('resize', handleScrollOrResize);
      window.removeEventListener('scroll', handleScrollOrResize, true);
    };
  }, []);

  const handleToggle = () => {
    if (!isOpen && triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect();
      const estimatedHeight = Math.min(options.length * 36 + 16, 260);
      const spaceBelow = window.innerHeight - rect.bottom;
      const openUp = spaceBelow < estimatedHeight && rect.top > spaceBelow;

      setCoords({
        left: Math.min(rect.left, window.innerWidth - Math.max(rect.width, 180) - 12),
        top: openUp ? rect.top - 6 : rect.bottom + 6,
        width: rect.width,
        openUp,
      });
    }
    setIsOpen(prev => !prev);
  };

  const selectedOption = options.find(o => o.value === value) || options[0];

  return (
    <>
      <div className={`custom-dropdown ${className}`} ref={triggerRef}>
        <button
          type="button"
          className={`dropdown-trigger ${isOpen ? 'active' : ''}`}
          aria-expanded={isOpen}
          aria-haspopup="listbox"
          onClick={handleToggle}
        >
          <span className="dropdown-label-text">{selectedOption?.label}</span>
          <ChevronDown size={14} className={`dropdown-icon ${isOpen ? 'open' : ''}`} aria-hidden="true" />
        </button>
      </div>

      {isOpen && createPortal(
        <div
          className={`dropdown-menu-portal ${coords.openUp ? 'open-up' : ''}`}
          ref={dropdownRef}
          role="listbox"
          style={{
            position: 'fixed',
            left: coords.left,
            top: coords.top,
            minWidth: coords.width,
            transform: coords.openUp ? 'translateY(-100%)' : undefined,
            zIndex: 999999,
          }}
        >
          {options.map(opt => (
            <button
              key={opt.value}
              type="button"
              role="option"
              aria-selected={opt.value === value}
              className={`dropdown-item ${opt.value === value ? 'selected' : ''}`}
              onClick={() => {
                onChange(opt.value);
                setIsOpen(false);
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>,
        document.body
      )}
    </>
  );
}
