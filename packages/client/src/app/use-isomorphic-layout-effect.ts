import { useEffect, useLayoutEffect } from 'react'

/** 浏览器里用 layout effect 同步量尺寸；SSR / 无 window 时退化成 effect，避免服务端警告。 */
export const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect
