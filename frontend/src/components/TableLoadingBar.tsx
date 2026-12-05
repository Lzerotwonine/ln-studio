interface TableLoadingBarProps {
  active: boolean
}

/**
 * Hairline 2px progress indicator positioned at the top edge of a table/card
 * while revalidating cached data in the background (zero layout shift).
 */
export function TableLoadingBar({ active }: TableLoadingBarProps) {
  return (
    <div
      aria-hidden="true"
      data-table-loading-bar={active ? '1' : '0'}
      className="h-[2px] w-full shrink-0 overflow-hidden bg-transparent"
    >
      {active && (
        <div className="h-full w-1/3 bg-indigo-500/85 dark:bg-indigo-400/85 animate-[ln-bar-slide_1.1s_ease-in-out_infinite]" />
      )}
    </div>
  )
}

interface TableSkeletonRowsProps {
  rows?: number
  cols: number
  rowHeightClass?: string
}

/** Fixed-height skeleton rows used ONLY on first-ever load when cache is empty. */
export function TableSkeletonRows({
  rows = 8,
  cols,
  rowHeightClass = 'h-10',
}: TableSkeletonRowsProps) {
  return (
    <>
      {Array.from({ length: rows }).map((_, rIdx) => (
        <tr key={`sk-${rIdx}`} className={rowHeightClass}>
          {Array.from({ length: cols }).map((__, cIdx) => (
            <td key={`sk-${rIdx}-${cIdx}`} className="px-3 py-2">
              <div
                className="h-3 rounded bg-slate-200/75 dark:bg-zinc-800/80 animate-pulse"
                style={{
                  width: `${55 + ((rIdx * 17 + cIdx * 23) % 38)}%`,
                }}
              />
            </td>
          ))}
        </tr>
      ))}
    </>
  )
}
