// Comment content as the core builds it, before any tracker or host turns it into a body.
// Every string in it is plain text: a renderer puts every character of it into the body, and
// no string can carry markup, hide a line or mention anyone. A line break in a string is a
// line break. White space at the ends of a string and in runs is shown as HTML shows it. After
// rendering, the host may still turn references such as `#3`, commit ids, emoji shortcodes and
// the repository's autolinks into links or glyphs.

export interface Field {
  name: string;
  value: string;
}

/** Rows of cells under named columns; each row has one cell per column. */
export interface Table {
  columns: string[];
  rows: string[][];
}

export interface Section {
  heading: string;
  /** Shown as a list, one entry per string. */
  lines: string[];
  /** Shown after the lines. */
  table?: Table;
  /** Folded: the reader sees the heading and opens the section to see the rest. */
  collapsed?: boolean;
}

/**
 * Refuses a row whose cell count differs from the column count: a rendered table would drop
 * the cells beyond its columns, or the whole row when it has none.
 */
export function checkTable(table: Table): void {
  for (const [index, row] of table.rows.entries()) {
    if (row.length !== table.columns.length) {
      throw new TypeError(
        `table row ${index + 1} has ${row.length} cells for ${table.columns.length} columns`,
      );
    }
  }
}

export interface CommentContent {
  title: string;
  fields: Field[];
  sections: Section[];
}
