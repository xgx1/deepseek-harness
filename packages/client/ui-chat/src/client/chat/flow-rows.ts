/** The ordered top-level rows the conversation scroll engine measures. */

/**
 * The flow slot renders with `display: contents`, so its children are the top-level rows; before the
 * slot mounts, the column holds them itself. Both places order the same keyed rows.
 * @param column - the conversation column that owns the flow.
 * @returns the live, ordered top-level rows.
 */
export function flowRows(column: HTMLElement): HTMLCollection {
  return (column.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? column).children
}
