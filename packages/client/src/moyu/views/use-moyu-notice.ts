import { useEffect, useState } from 'react'

export interface MoyuNotice {
  id: string
  text: string
}

/** Toast 一条 + 通知行一组；Toast 四秒自落，通知行由调用方增删。 */
export function useMoyuNotice() {
  const [notices, setNotices] = useState<MoyuNotice[]>([])
  const [toast, setToast] = useState<string | null>(null)
  useEffect(() => {
    if (toast === null) return
    const timer = window.setTimeout(() => setToast(null), 4000)
    return () => window.clearTimeout(timer)
  }, [toast])
  return { notices, setNotices, toast, setToast }
}
