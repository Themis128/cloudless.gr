#!/usr/bin/env python3
"""List uncovered lines per file from a vitest v8 coverage-final.json.

Usage:
  python uncovered-lines.py coverage/vitest/coverage-final.json [file-substring ...]

With no filters, prints every file with uncovered lines, sorted by count.
Filters match as substrings of the absolute file path (e.g. src/lib/roi.ts
or admin/crm/page.tsx).
"""

import json
import sys


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    path = sys.argv[1]
    filters = sys.argv[2:]
    cov = json.load(open(path))

    rows = []
    for key, f in cov.items():
        if filters and not any(flt in key for flt in filters):
            continue
        uncovered = set()
        for sid, count in f.get("s", {}).items():
            if count == 0:
                loc = f["statementMap"][sid]
                uncovered.update(range(loc["start"]["line"], loc["end"]["line"] + 1))
        # also count never-executed functions
        for fid, count in f.get("f", {}).items():
            if count == 0:
                loc = f["fnMap"][fid]
                uncovered.update(range(loc["loc"]["start"]["line"], loc["loc"]["end"]["line"] + 1))
        if uncovered:
            rows.append((len(uncovered), key, sorted(uncovered)))

    rows.sort(reverse=True)
    for count, key, lines in rows:
        shown = ", ".join(map(str, lines[:30]))
        more = f" … +{len(lines) - 30}" if len(lines) > 30 else ""
        print(f"{count:4d}  {key}\n       {shown}{more}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
