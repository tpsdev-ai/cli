- **The lockfile audit refuses a hyphen range combined with another comparator.**
  A hyphen range must be the whole `||` alternative; npm refuses a combined
  range, and the gate now refuses it too.
