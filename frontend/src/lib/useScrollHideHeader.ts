import { useCallback, useEffect, useRef, useState } from 'react'

interface UseScrollHideHeaderOptions {
  enabled: boolean
  scrollElementRef?: React.RefObject<HTMLElement | null>
  hideThresholdPx?: number
  revealDeltaPx?: number
}

/**
 * Mobile auto-hide helper: hides secondary toolbars/filter bars when scrolling down
 * and reveals immediately on upward scroll (deltaY < -8px) or near the top.
 */
export function useScrollHideHeader({
  enabled,
  scrollElementRef,
  hideThresholdPx = 56,
  revealDeltaPx = 8,
}: UseScrollHideHeaderOptions) {
  const [hidden, setHidden] = useState(false)
  const lastTopRef = useRef(0)

  const resetVisible = useCallback(() => {
    setHidden(false)
    lastTopRef.current = 0
  }, [])

  useEffect(() => {
    if (!enabled) {
      setHidden(false)
      return
    }
    const target =
      scrollElementRef?.current ??
      document.querySelector<HTMLElement>('[data-main-scroll="1"]')
    if (!target) return

    lastTopRef.current = target.scrollTop
    const onScroll = () => {
      const top = target.scrollTop
      const delta = top - lastTopRef.current
      lastTopRef.current = top
      if (top <= 24) {
        setHidden(false)
      } else if (delta > 6 && top > hideThresholdPx) {
        setHidden(true)
      } else if (delta < -revealDeltaPx) {
        setHidden(false)
      }
    }

    target.addEventListener('scroll', onScroll, { passive: true })
    return () => target.removeEventListener('scroll', onScroll)
  }, [enabled, scrollElementRef, hideThresholdPx, revealDeltaPx])

  return { hidden, resetVisible }
}
