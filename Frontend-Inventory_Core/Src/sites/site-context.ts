import { createContext } from 'react'

export interface SiteOption {
  id: string
  code: string
  name: string
  siteType: string
  city: string | null
}

export interface SiteContextValue {
  sites: SiteOption[]
  selectedSiteId: string
  selectedSite: SiteOption | null
  isLoadingSites: boolean
  sitesError: string
  selectSite: (siteId: string) => void
}

export const SiteContext = createContext<SiteContextValue | null>(null)
