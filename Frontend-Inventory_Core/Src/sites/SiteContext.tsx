import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { apiRequest } from '../api/client'
import { useAuth } from '../auth/useAuth'
import { SiteContext } from './site-context'
import type { SiteOption } from './site-context'

const SELECTED_SITE_STORAGE_KEY = 'stockroom.selectedSiteId'

export function SiteProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const userId = user?.id ?? null
  const [sites, setSites] = useState<SiteOption[]>([])
  const [selectedSiteId, setSelectedSiteId] = useState('')
  const [loadedUserId, setLoadedUserId] = useState<string | null>(null)
  const [siteError, setSiteError] = useState<{ userId: string | null; message: string }>({
    userId: null,
    message: '',
  })

  useEffect(() => {
    let active = true
    if (!userId) return
    apiRequest<{ items: SiteOption[] }>('/sites')
      .then(({ items }) => {
        if (!active) return
        const availableSites = Array.isArray(items) ? items : []
        const storedSiteId = window.localStorage.getItem(SELECTED_SITE_STORAGE_KEY)
        const nextSiteId = availableSites.some((site) => site.id === storedSiteId)
          ? storedSiteId!
          : availableSites[0]?.id ?? ''
        setSites(availableSites)
        setSelectedSiteId(nextSiteId)
        setSiteError({ userId, message: '' })
        setLoadedUserId(userId)
        if (nextSiteId) {
          window.localStorage.setItem(SELECTED_SITE_STORAGE_KEY, nextSiteId)
        } else {
          window.localStorage.removeItem(SELECTED_SITE_STORAGE_KEY)
        }
      })
      .catch((error: unknown) => {
        if (!active) return
        setSites([])
        setSelectedSiteId('')
        setSiteError({
          userId,
          message: error instanceof Error ? error.message : 'Unable to load authorized sites.',
        })
        setLoadedUserId(userId)
      })

    return () => {
      active = false
    }
  }, [userId])

  const selectSite = useCallback((siteId: string) => {
    if (!sites.some((site) => site.id === siteId)) return
    setSelectedSiteId(siteId)
    window.localStorage.setItem(SELECTED_SITE_STORAGE_KEY, siteId)
  }, [sites])

  const value = useMemo(
    () => ({
      sites,
      selectedSiteId,
      selectedSite: sites.find((site) => site.id === selectedSiteId) ?? null,
      isLoadingSites: Boolean(userId && loadedUserId !== userId),
      sitesError: siteError.userId === userId ? siteError.message : '',
      selectSite,
    }),
    [loadedUserId, selectSite, selectedSiteId, siteError, sites, userId],
  )

  return <SiteContext.Provider value={value}>{children}</SiteContext.Provider>
}
