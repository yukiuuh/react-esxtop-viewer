import { ClarityIcons, lineChartIcon } from "@cds/core/icon";
import { CdsIcon } from "@cds/react/icon";
import { ChangeEvent, useCallback, useEffect, useState } from "react";
import { scheduleFilterKeywordChange } from "./filterDebounce";

type Props = {
  onFilterKeywordChange?: (keyword: string) => void;
  appVersion?: string;
};

ClarityIcons.addIcons(lineChartIcon);
const Header: React.FC<Props> = (props) => {
  const [inputValue, setInputValue] = useState("");
  const onInputValueChange = useCallback((e: ChangeEvent<HTMLInputElement>) => {
    setInputValue(e.target.value);
  }, []);
  const onFilterKeywordChange = props.onFilterKeywordChange;

  useEffect(() => {
    return scheduleFilterKeywordChange(inputValue, onFilterKeywordChange);
  }, [inputValue, onFilterKeywordChange]);

  return (
    <header className="header header-6">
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
      <form className="search" autoComplete="off" onSubmit={(e) => e.preventDefault()}>
        <label htmlFor="search-input-header">
          <input
            id="search-input-header"
            data-testid="metric-filter"
            type="text"
            value={inputValue}
            onChange={onInputValueChange}
            placeholder="Filtering..."
          />
        </label>
      </form>
    </header>
  );
};

export default Header;
