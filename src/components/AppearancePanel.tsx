import { useEffect, useRef, useState } from "react";
import { BODY_FONTS, DISPLAY_FONTS, LAYOUTS, THEMES, fontChoice, type FontChoice, type Layout } from "../theme/themes";
import { useAppearance } from "../theme/appearance";
import { notificationsOn, notificationsSupported, setNotifications } from "../matrix/notify";

export function AppearancePanel({ onClose }: { onClose(): void }) {
  const { theme, layout, textScale, displayFont, bodyFont, update } = useAppearance();
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside className="drawer" ref={panel} tabIndex={-1} aria-label="Appearance" role="dialog">
        <header className="drawer-head">
          <h2>Appearance</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close appearance settings">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
          </button>
        </header>

        <NotificationSetting />

        <fieldset className="setting">
          <legend>Theme</legend>
          <div className="theme-grid">
            {THEMES.map((t) => (
              <label key={t.id} className={`theme-card ${t.id === theme.id ? "active" : ""}`}>
                <input type="radio" name="theme" checked={t.id === theme.id} onChange={() => update({ themeId: t.id })} />
                <span
                  className="theme-preview"
                  style={{ background: t.vars["--backdrop"], borderRadius: t.vars["--radius-md"] }}
                  aria-hidden
                >
                  <span className="tp-side" style={{ background: t.vars["--bg-elev"] }}>
                    <i style={{ background: t.vars["--surface-hover"] }} />
                    <i style={{ background: t.vars["--surface"] }} />
                    <i style={{ background: t.vars["--surface"] }} />
                  </span>
                  <span className="tp-chat">
                    <i className="tp-other" style={{ background: t.vars["--other-bubble"], borderRadius: t.vars["--radius-sm"] }} />
                    <i className="tp-own" style={{ background: t.vars["--own-bubble"], borderRadius: t.vars["--radius-sm"] }} />
                    <i className="tp-other short" style={{ background: t.vars["--other-bubble"], borderRadius: t.vars["--radius-sm"] }} />
                    <i className="tp-dot" style={{ background: t.vars["--accent"] }} />
                  </span>
                </span>
                <span className="theme-name">{t.name}</span>
                <span className="theme-desc">{t.description}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="setting">
          <legend>Message layout</legend>
          <div className="layout-options">
            {LAYOUTS.map((l) => (
              <label key={l.id} className={`layout-option ${l.id === layout ? "active" : ""}`}>
                <input type="radio" name="layout" checked={l.id === layout} onChange={() => update({ layout: l.id as Layout })} />
                <LayoutSketch id={l.id} />
                <span>
                  <strong>{l.name}</strong>
                  <small>{l.description}</small>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <FontSetting legend="Heading font" name="display-font" fonts={DISPLAY_FONTS} chosen={displayFont} onChoose={(id) => update({ displayFont: id })} />
        <FontSetting legend="Text font" name="body-font" fonts={BODY_FONTS} chosen={bodyFont} onChoose={(id) => update({ bodyFont: id })} />

        <fieldset className="setting">
          <legend>Text size</legend>
          <div className="scale-row">
            <span className="scale-a small" aria-hidden>A</span>
            <input
              type="range"
              min={0.9}
              max={1.25}
              step={0.05}
              value={textScale}
              onChange={(e) => update({ textScale: Number(e.target.value) })}
              aria-label="Text size"
            />
            <span className="scale-a large" aria-hidden>A</span>
          </div>
        </fieldset>
      </aside>
    </>
  );
}

/** A choice of fonts, each named in itself. */
function FontSetting({
  legend,
  name,
  fonts,
  chosen,
  onChoose,
}: {
  legend: string;
  name: string;
  fonts: FontChoice[];
  chosen: string;
  onChoose(id: string): void;
}) {
  const current = fontChoice(fonts, chosen).id;
  return (
    <fieldset className="setting">
      <legend>{legend}</legend>
      <div className="font-options">
        {fonts.map((f) => (
          <label key={f.id} className={`font-option ${f.id === current ? "active" : ""}`}>
            <input type="radio" name={name} checked={f.id === current} onChange={() => onChoose(f.id)} />
            <strong style={{ fontFamily: f.stack }}>{f.name}</strong>
            <small>{f.description}</small>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function LayoutSketch({ id }: { id: Layout }) {
  const fg = "currentColor";
  if (id === "bubbles")
    return (
      <svg className="layout-sketch" viewBox="0 0 64 44" aria-hidden>
        <rect x="4" y="5" width="30" height="9" rx="4.5" fill={fg} opacity=".35" />
        <rect x="30" y="18" width="30" height="9" rx="4.5" fill="var(--accent)" />
        <rect x="4" y="31" width="22" height="9" rx="4.5" fill={fg} opacity=".35" />
      </svg>
    );
  if (id === "cards")
    return (
      <svg className="layout-sketch" viewBox="0 0 64 44" aria-hidden>
        <rect x="3" y="3" width="58" height="18" rx="4" fill={fg} opacity=".16" />
        <circle cx="10" cy="9.5" r="3.5" fill="var(--accent)" />
        <rect x="17" y="7" width="20" height="3" rx="1.5" fill={fg} opacity=".6" />
        <rect x="17" y="13" width="38" height="3" rx="1.5" fill={fg} opacity=".35" />
        <rect x="3" y="24" width="58" height="17" rx="4" fill={fg} opacity=".16" />
        <circle cx="10" cy="30.5" r="3.5" fill={fg} opacity=".5" />
        <rect x="17" y="28" width="16" height="3" rx="1.5" fill={fg} opacity=".6" />
        <rect x="17" y="34" width="30" height="3" rx="1.5" fill={fg} opacity=".35" />
      </svg>
    );
  return (
    <svg className="layout-sketch" viewBox="0 0 64 44" aria-hidden>
      {[6, 15, 24, 33].map((y, i) => (
        <g key={y}>
          <rect x="3" y={y} width="8" height="3" rx="1" fill={fg} opacity=".3" />
          <rect x="14" y={y} width="12" height="3" rx="1" fill={i === 1 ? "var(--accent)" : fg} opacity={i === 1 ? 1 : 0.6} />
          <rect x="29" y={y} width={[30, 22, 28, 18][i]} height="3" rx="1" fill={fg} opacity=".35" />
        </g>
      ))}
    </svg>
  );
}

/** Whether the browser refuses notifications for this site. */
const refused = () => typeof Notification !== "undefined" && Notification.permission === "denied";

export function NotificationSetting() {
  const supported = notificationsSupported();
  const [on, setOn] = useState(notificationsOn);
  // Shown after a refused attempt, and again later while it stays refused.
  const [blocked, setBlocked] = useState(() => supported && refused() && localStorage.getItem("aether.notifications") !== null);
  return (
    <fieldset className="setting">
      <legend>Notifications</legend>
      {supported ? (
        <label className="dialog-check">
          <input
            type="checkbox"
            checked={on}
            onChange={async (e) => {
              // Read before awaiting: React puts a controlled checkbox back once this returns.
              const wanted = e.target.checked;
              const now = await setNotifications(wanted);
              setOn(now);
              setBlocked(wanted && !now && refused());
            }}
          />{" "}
          Desktop notifications for messages your notification settings cover (direct messages and mentions, by default)
        </label>
      ) : (
        <p className="muted">This browser can't show notifications from Aether.</p>
      )}
      {blocked && <p className="muted">Your browser blocks notifications for this site. Allow them in its site settings.</p>}
    </fieldset>
  );
}
