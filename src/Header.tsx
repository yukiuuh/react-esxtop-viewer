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
              <span className="version p7" style={{ color: "var(--cds-alias-utility-gray)" }}>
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
            className="nav-link nav-icon"
            type="button"
            title={searchAction}
            aria-label={searchAction}
            aria-expanded={expanded}
            onClick={expanded ? closeSearch : () => setMode("expanded")}
          >
            <CdsIcon shape={expanded ? "times" : "search"} aria-hidden="true" />
          </button>
        )}
        {props.onSlice && (
          <button
            id="slice-action"
            type="button"
            className="nav-link nav-icon"
            data-testid="slice-action"
            data-active={props.sliceActive}
            title={props.sliceTitle}
            aria-label="Time slice"
            aria-haspopup="dialog"
            onClick={props.onSlice}
          >
            <CdsIcon shape="clock" aria-hidden="true" />
          </button>
        )}
        <button
          className="nav-link nav-icon"
          type="button"
          title="Settings"
          aria-label="Settings"
          aria-haspopup="dialog"
          onClick={props.onSettings}
        >
          <CdsIcon shape="cog" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
};

export default Header;
