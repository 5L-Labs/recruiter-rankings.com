'use client';

import { useMemo, useRef, useState } from 'react';

export type PickerRow = { kind: 'recruiter' | 'firm'; key: string; name: string };

// RR-29: the feedback form's About field. One searchable combobox over every
// public listing, grouped Recruiters / Firms, replacing the 70-item unsorted
// native select. The visible text input is not submitted; the hidden "reference"
// input carries the packed "kind:key" value, exactly the format submitIntake
// validates. Selecting "The whole site" clears the reference.
export default function ListingPicker({ rows, selected }: { rows: PickerRow[]; selected?: PickerRow | null }) {
  const [query, setQuery] = useState(selected?.name ?? '');
  const [reference, setReference] = useState(selected ? `${selected.kind}:${selected.key}` : '');
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matched = rows.filter(row => !needle || row.name.toLowerCase().includes(needle));
    return {
      recruiters: matched.filter(row => row.kind === 'recruiter').slice(0, 15),
      firms: matched.filter(row => row.kind === 'firm').slice(0, 15),
      more: matched.length,
    };
  }, [rows, query]);

  // A row pick fills the visible text, sets the hidden reference, and closes.
  // onMouseDown prevents the input blur from closing the menu before the click lands.
  const pick = (row: PickerRow | null) => {
    setReference(row ? `${row.kind}:${row.key}` : '');
    setQuery(row ? row.name : '');
    setOpen(false);
    input.current?.focus();
  };

  return <div className="picker" ref={root}>
    <input type="hidden" name="reference" value={reference}/>
    <input
      id="reference-display" type="text" role="combobox" autoComplete="off"
      ref={input}
      aria-expanded={open} aria-controls="reference-options" aria-autocomplete="list"
      placeholder={selected ? selected.name : 'The whole site'}
      value={query}
      onFocus={() => setOpen(true)}
      onChange={event => { setQuery(event.target.value); setOpen(true); }}
      onKeyDown={event => { if (event.key === 'Escape') setOpen(false); }}
      onBlur={() => {
        // The row buttons run onMouseDown preventDefault, so focus never leaves
        // this input for a pick; any other blur closes the menu.
        setTimeout(() => {
          if (!root.current?.contains(document.activeElement)) setOpen(false);
        }, 0);
      }}/>
    {open && <div className="picker-menu" id="reference-options" role="listbox">
      <button type="button" className="picker-option" onMouseDown={event => event.preventDefault()} onClick={() => pick(null)}>
        The whole site
      </button>
      {matches.recruiters.length > 0 && <div className="picker-group">Recruiters</div>}
      {matches.recruiters.map(row => <button type="button" key={`${row.kind}-${row.key}`} className="picker-option"
        onMouseDown={event => event.preventDefault()} onClick={() => pick(row)}>{row.name}</button>)}
      {matches.firms.length > 0 && <div className="picker-group">Firms</div>}
      {matches.firms.map(row => <button type="button" key={`${row.kind}-${row.key}`} className="picker-option"
        onMouseDown={event => event.preventDefault()} onClick={() => pick(row)}>{row.name}</button>)}
      {matches.more > matches.recruiters.length + matches.firms.length &&
        <div className="picker-more">Keep typing to narrow the list…</div>}
      {matches.more === 0 && <div className="picker-more">No listing matches “{query.trim()}”.</div>}
    </div>}
  </div>;
}