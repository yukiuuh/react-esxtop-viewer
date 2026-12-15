import {
  ClarityIcons,
  clockIcon,
  cogIcon,
  lineChartIcon,
  searchIcon,
  timesIcon,
} from "@cds/core/icon";
import { CdsIcon } from "@cds/react/icon";
import { useEffect, useRef, useState } from "react";
import { scheduleFilterKeywordChange } from "./filterDebounce";

type Props = {
  onFilterKeywordChange?: (keyword: string) => void;
  appVersion?: string;
  onSettings: () => void;
  sliceActive: boolean;
  sliceTitle: string;
  onSlice?: (() => void) | undefined;
};

ClarityIcons.addIcons(clockIcon, lineChartIcon, cogIcon, searchIcon, timesIcon);

// Clarity hides the header input at its md breakpoint.
const compactHeader = "screen and (max-width: 768px)";
type SearchMode = "inline" | "collapsed" | "expanded";

const Header: React.FC<Props> = (props) => {
  const [hint, setHint] = useState<string>();
  useEffect(() => {
    if (!hint) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") setHint(undefined);
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [hint]);

  const tooltip = (label: string) => ({
    className: "nav-link nav-icon tooltip tooltip-bottom-left tooltip-md",
    onPointerEnter: () => setHint(label),
    onPointerLeave: () => setHint(undefined),
    onFocus: () => setHint(label),
    onBlur: () => setHint(undefined),
    onClickCapture: () => setHint(undefined),
  });

  const [inputValue, setInputValue] = useState("");
  const [mode, setMode] = useState<SearchMode>(() =>
    window.matchMedia(compactHeader).matches ? "collapsed" : "inline",
  );
  const input = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const expanded = mode === "expanded";
  const searchAction = expanded ? "Close search" : "Search";
  const onFilterKeywordChange = props.onFilterKeywordChange;

  useEffect(() => {
    const media = window.matchMedia(compactHeader);
    const updateMode = () => {
      const inUse = input.current?.value || document.activeElement === input.current;
      setMode(media.matches ? (inUse ? "expanded" : "collapsed") : "inline");
    };
    media.addEventListener("change", updateMode);
    return () => media.removeEventListener("change", updateMode);
  }, []);

  useEffect(() => {
    return scheduleFilterKeywordChange(inputValue, onFilterKeywordChange);
  }, [inputValue, onFilterKeywordChange]);

  const closeSearch = () => {
    setInputValue("");
    setMode("collapsed");
    toggle.current?.focus();
  };

  return (
    <header className="header header-6">
      {!expanded && (
        <div className="branding">
          <a>
            <CdsIcon shape="line-chart" />
            <span className="title">
              esxtop Viewer{" "}
              <span className="version p7" style={{ color: "inherit" }}>
                {props.appVersion}
              </span>
            </span>
          </a>
        </div>
      )}
      {mode !== "collapsed" && (
        <form
          className={expanded ? "search expanded" : "search"}
          role="search"
          autoComplete="off"
          onSubmit={(e) => e.preventDefault()}
        >
          <label htmlFor="search-input-header">
            <input
              ref={input}
              autoFocus={expanded}
              id="search-input-header"
              data-testid="metric-filter"
              aria-label="Filter metrics"
              type="text"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onKeyDown={(e) => {
                if (expanded && e.key === "Escape" && !e.nativeEvent.isComposing) closeSearch();
              }}
              placeholder="Filtering..."
            />
          </label>
        </form>
      )}
      <div className="header-actions">
        {mode !== "inline" && (
          <button
            ref={toggle}
            type="button"
            {...tooltip(searchAction)}
            aria-label={searchAction}
            aria-expanded={expanded}
            onClick={expanded ? closeSearch : () => setMode("expanded")}
          >
            <CdsIcon shape={expanded ? "times" : "search"} aria-hidden="true" />
            {hint === searchAction && (
              <span role="tooltip" className="tooltip-content">
                {hint}
              </span>
            )}
          </button>
        )}
        {props.onSlice && (
          <button
            id="slice-action"
            type="button"
            data-testid="slice-action"
            data-active={props.sliceActive}
            {...tooltip(props.sliceTitle)}
            aria-label="Time slice"
            aria-description={props.sliceActive ? props.sliceTitle : undefined}
            aria-haspopup="dialog"
            onClick={props.onSlice}
          >
            <CdsIcon shape="clock" aria-hidden="true" />
            {hint === props.sliceTitle && (
              <span role="tooltip" className="tooltip-content">
                {hint}
              </span>
            )}
          </button>
        )}
        <button
          type="button"
          {...tooltip("Settings")}
          aria-label="Settings"
          aria-haspopup="dialog"
          onClick={props.onSettings}
        >
          <CdsIcon shape="cog" aria-hidden="true" />
          {hint === "Settings" && (
            <span role="tooltip" className="tooltip-content">
              {hint}
            </span>
          )}
        </button>
      </div>
    </header>
  );
};

export default Header;
