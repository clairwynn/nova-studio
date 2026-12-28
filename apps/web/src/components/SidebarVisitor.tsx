import './SidebarVisitor.css';

export function SidebarVisitor() {
  return (
    <div className="sidebar-visitor" data-sidebar-visitor>
      <div className="sidebar-visitor__window" aria-hidden="true">
        <svg className="sidebar-visitor__cat" viewBox="0 0 63 51" fill="none" aria-hidden="true" focusable="false">
          <path className="sidebar-visitor__star" d="M54.5 5.5c.3 2.6 1.3 3.7 3.8 4-2.5.3-3.5 1.4-3.8 4-.3-2.6-1.4-3.7-3.9-4 2.5-.3 3.6-1.4 3.9-4Z" />
          <path className="sidebar-visitor__fur" d="M9 30c.5-4 2.1-7 4.5-9.4l-1.2-11c-.1-1.4 1.2-2.2 2.4-1.5l10.1 6.6a27 27 0 0 1 11.4-.4l8.5-6.7c1.1-.9 2.5-.2 2.5 1.3l-.3 11.5a16 16 0 0 1 5.3 10.5c1 9.6-7.6 15.6-20.8 15.9C18 47.2 7.8 41.2 9 30Z" />
          <path fill="var(--stelaxis-visitor-fur-shadow)" d="M10.1 34.6c3.4 7 12.9 9 21 8.9 8.7-.1 17.2-3 20-8.4-1.2 6.9-9.2 11-19.7 11.2-10.8.3-19.5-3.7-21.3-11.7Z" />
          <path fill="var(--stelaxis-visitor-inner-ear)" d="m15 11 7.1 5.3a15 15 0 0 0-6.3 3.7L15 11Zm30.1-.8-.1 9.1a19 19 0 0 0-6.1-3.8l6.2-5.3Z" />
          <ellipse cx="17.3" cy="35.8" rx="4.2" ry="2.4" fill="var(--stelaxis-visitor-blush)" opacity=".83" transform="rotate(9 17.3 35.8)" />
          <ellipse cx="44.2" cy="35.1" rx="4.1" ry="2.3" fill="var(--stelaxis-visitor-blush)" opacity=".83" transform="rotate(-9 44.2 35.1)" />
          <ellipse cx="22.7" cy="29.9" rx="2" ry="2.7" fill="var(--stelaxis-visitor-eye)" />
          <circle cx="22.3" cy="29" r=".65" fill="var(--stelaxis-visitor-highlight)" />
          <g className="sidebar-visitor__eye-open">
            <ellipse cx="39.3" cy="29.6" rx="1.9" ry="2.6" fill="var(--stelaxis-visitor-eye)" />
            <circle cx="38.9" cy="28.7" r=".65" fill="var(--stelaxis-visitor-highlight)" />
          </g>
          <path className="sidebar-visitor__eye-wink" d="M36.6 30.3q2.7-2.6 5.4-.1" stroke="var(--stelaxis-visitor-wink)" strokeWidth="1.35" strokeLinecap="round" />
          <path fill="var(--stelaxis-visitor-nose)" d="M28.6 33.8c-.4-.6 3.7-.7 3.3 0l-1.2 1.3c-.3.3-.6.3-.9 0l-1.2-1.3Z" />
          <path d="M30.3 35.3c-.5 1.9-2.2 2.1-3.4 1m3.4-1c.5 1.8 2.2 2 3.3.8" stroke="var(--stelaxis-visitor-mouth)" strokeWidth="1" strokeLinecap="round" />
          <path className="sidebar-visitor__fur" d="M15.9 44.5c.1-2.3 1.8-3.8 4-3.6 2.5-.2 4.1 1.4 4.2 3.6l.1 2.1c0 1.1-.7 1.8-1.9 1.8h-4.7c-1.3 0-2-.7-1.9-1.9l.2-2Zm20.8-.2c.1-2.3 1.8-3.7 4.1-3.6 2.3-.2 4 1.4 4.1 3.6l.1 2.1c0 1.2-.7 1.9-1.9 1.9h-4.6c-1.2 0-1.9-.7-1.9-1.9l.1-2.1Z" />
          <path d="M18.5 45.8v1.3m2.9-1.3v1.3m18-1.4v1.3m2.9-1.3v1.3" stroke="var(--stelaxis-visitor-paw-line)" strokeWidth=".7" strokeLinecap="round" />
        </svg>
      </div>
      <span className="sidebar-visitor__copy">嘿嘿，被你发现了</span>
    </div>
  );
}
