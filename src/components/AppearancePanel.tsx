import { useContext, useEffect, useId, useRef, useState } from "react";
import { ClientContext } from "../matrix/hooks";
import { MediaPreviewSetting } from "./MediaPreviewSetting";
import { BODY_FONTS, CODE_FONTS, CUSTOM_FONT, DISPLAY_FONTS, LAYOUTS, THEMES, cleanFontName, fontAvailable, fontChoice, type FontChoice, type Layout } from "../theme/themes";
import { useAppearance } from "../theme/appearance";

export function AppearancePanel({ onClose }: { onClose(): void }) {
  const { theme, layout, textScale, linkPreviews, displayFont, bodyFont, codeFont, customDisplayFont, customBodyFont, customCodeFont, update } = useAppearance();
  const client = useContext(ClientContext);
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

        <fieldset className="setting">
          <legend>Theme</legend>
          {(["dark", "light"] as const).map((scheme) => (
            <div key={scheme} className="theme-group" role="group" aria-labelledby={`themes-${scheme}`}>
              <h3 id={`themes-${scheme}`} className="theme-group-head">
                {scheme === "dark" ? "Dark" : "Light"}
              </h3>
              <div className="theme-grid">
                {THEMES.filter((t) => t.scheme === scheme).map((t) => (
                  <label key={t.id} className={`theme-card ${t.id === theme.id ? "active" : ""}`} title={t.description}>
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
            </div>
          ))}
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

        <FontSetting
          legend="Heading font"
          name="display-font"
          fonts={DISPLAY_FONTS}
          chosen={displayFont}
          onChoose={(id) => update({ displayFont: id })}
          custom={customDisplayFont}
          onCustom={(name) =>
            // An empty name puts back the default, if it was in use.
            update(name ? { customDisplayFont: name, displayFont: CUSTOM_FONT } : { customDisplayFont: "", displayFont: displayFont === CUSTOM_FONT ? DISPLAY_FONTS[0].id : displayFont })
          }
        />
        <FontSetting
          legend="Text font"
          name="body-font"
          fonts={BODY_FONTS}
          chosen={bodyFont}
          onChoose={(id) => update({ bodyFont: id })}
          custom={customBodyFont}
          onCustom={(name) =>
            // An empty name puts back the default, if it was in use.
            update(name ? { customBodyFont: name, bodyFont: CUSTOM_FONT } : { customBodyFont: "", bodyFont: bodyFont === CUSTOM_FONT ? BODY_FONTS[0].id : bodyFont })
          }
        />
        <FontSetting
          legend="Code font"
          name="code-font"
          fonts={CODE_FONTS}
          chosen={codeFont}
          onChoose={(id) => update({ codeFont: id })}
          custom={customCodeFont}
          onCustom={(name) =>
            // An empty name puts back the default, if it was in use.
            update(name ? { customCodeFont: name, codeFont: CUSTOM_FONT } : { customCodeFont: "", codeFont: codeFont === CUSTOM_FONT ? CODE_FONTS[0].id : codeFont })
          }
        />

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

        <fieldset className="setting">
          <legend>Messages</legend>
          <label className="setting-check setting-switch">
            <span>
              Show link previews
              <small className="muted">In encrypted rooms, only those that come with the message: your server is never asked about links there.</small>
            </span>
            <input type="checkbox" role="switch" checked={linkPreviews} onChange={(e) => update({ linkPreviews: e.target.checked })} />
          </label>
        </fieldset>
        {client && <MediaPreviewSetting />}
      </aside>
    </>
  );
}

/** The browser's list of installed fonts (Chrome and Edge only, after asking). */
type LocalFonts = () => Promise<{ family: string }[]>;
const localFonts = (): LocalFonts | undefined => (window as unknown as { queryLocalFonts?: LocalFonts }).queryLocalFonts;

/**
 * A choice of fonts, each named in itself, or one of your own: any font
 * installed on your computer, by name.
 */
function FontSetting({
  legend,
  name,
  fonts,
  chosen,
  onChoose,
  custom,
  onCustom,
}: {
  legend: string;
  name: string;
  fonts: FontChoice[];
  chosen: string;
  onChoose(id: string): void;
  custom: string;
  onCustom(name: string): void;
}) {
  const isCustom = chosen === CUSTOM_FONT && !!cleanFontName(custom);
  const current = isCustom ? CUSTOM_FONT : fontChoice(fonts, chosen).id;
  const [draft, setDraft] = useState(custom);
  const [installed, setInstalled] = useState<string[] | null>(null);
  const [browseError, setBrowseError] = useState(false);
  const listId = useId();
  const clean = cleanFontName(draft);
  // The browser's own list, where you've opened it, settles it; otherwise
  // measuring can only suggest a font is missing (one without these
  // letters, an icon font say, measures like none at all).
  const listed = installed?.some((f) => f.toLowerCase() === clean.toLowerCase());
  const found = !clean || listed ? null : fontAvailable(clean);

  function typeName(value: string) {
    setDraft(value);
    onCustom(cleanFontName(value));
  }
  async function browse() {
    setBrowseError(false);
    try {
      const all = await localFonts()!();
      setInstalled([...new Set(all.map((f) => f.family))].sort((a, b) => a.localeCompare(b)));
    } catch {
      setBrowseError(true);
    }
  }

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
        <div className={`font-option font-custom ${current === CUSTOM_FONT ? "active" : ""}`}>
          <label>
            <input
              type="radio"
              name={name}
              checked={current === CUSTOM_FONT}
              disabled={!clean}
              onChange={() => clean && onCustom(clean)}
            />
            <strong style={clean ? { fontFamily: `"${clean}", ${fonts[0].stack}` } : undefined}>{clean || "Your own"}</strong>
          </label>
          <input
            className="font-custom-name"
            value={draft}
            onChange={(e) => typeName(e.target.value)}
            placeholder="Any installed font, e.g. MonoLisa"
            aria-label={`${legend}: your own font's name`}
            list={installed ? listId : undefined}
            spellCheck={false}
            autoComplete="off"
          />
          {installed && (
            <datalist id={listId}>
              {installed.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          )}
          {localFonts() && !installed && (
            <button type="button" className="btn btn-sm" onClick={() => void browse()}>
              Browse installed fonts
            </button>
          )}
          {browseError && <small className="form-error">Couldn't list your fonts. Type the name instead.</small>}
          {found === false && <small className="muted">This font may not be installed: its letters look like the fallback's. Check the name.</small>}
        </div>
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
