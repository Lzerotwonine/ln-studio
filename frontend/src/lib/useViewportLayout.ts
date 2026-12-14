import { useEffect, useState } from 'react'

export type Md3WindowClass = 'compact' | 'medium' | 'expanded' | 'desktop'

export interface ViewportLayoutState {
  width: number
  height: number
  windowClass: Md3WindowClass
  isLandscapePhone: boolean
  isPhonePortrait: boolean
  showBottomNav: boolean
  showNavRail: boolean
  showPersistentSidebar: boolean
  unlockViewportHeight: boolean
  canSideBySideProofread: boolean
  isCompactHeader: boolean
}

function computeViewportLayout(width: number, height: number): ViewportLayoutState {
  const isLandscapePhone = height < 500 && width >= 568
  const isPhonePortrait = width < 600 && !isLandscapePhone

  let windowClass: Md3WindowClass
  if (isPhonePortrait) {
    windowClass = 'compact'
  } else if (isLandscapePhone || (width >= 600 && width < 840)) {
    windowClass = 'medium'
  } else if (width >= 840 && width < 1200) {
    windowClass = 'expanded'
  } else {
    windowClass = 'desktop'
  }

  return {
    width,
    height,
    windowClass,
    isLandscapePhone,
    isPhonePortrait,
    showBottomNav: windowClass === 'compact',
    showNavRail: windowClass === 'medium',
    showPersistentSidebar: windowClass === 'expanded' || windowClass === 'desktop',
    unlockViewportHeight: width < 768 || height < 520,
    canSideBySideProofread: width >= 640,
    isCompactHeader: isLandscapePhone || width < 600,
  }
}

export function useViewportLayout(): ViewportLayoutState {
  const [state, setState] = useState<ViewportLayoutState>(() => {
    if (typeof window === 'undefined') {
      return computeViewportLayout(1280, 800)
    }
    return computeViewportLayout(window.innerWidth, window.innerHeight)
  })

  useEffect(() => {
    const update = () => {
      const next = computeViewportLayout(window.innerWidth, window.innerHeight)
      setState((prev) =>
        prev.width === next.width && prev.height === next.height ? prev : next,
      )
    }
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
    }
  }, [])

  return state
}
