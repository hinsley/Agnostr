import React, { createContext, useContext } from 'react'
import type { ContentFilterEngine } from '../types/contentFilter.ts'

export interface ContentFilterContextValue {
  contentFilter: ContentFilterEngine
  ownPubkeys: Set<string>
  isPeerBlocked?: (pubkey: string) => boolean
}

const ContentFilterContext = createContext<ContentFilterContextValue | null>(null)

export interface ContentFilterProviderProps {
  value: ContentFilterContextValue | null
  children: React.ReactNode
}

export const ContentFilterProvider: React.FC<ContentFilterProviderProps> = ({
  value,
  children,
}) => {
  return (
    <ContentFilterContext.Provider value={value}>
      {children}
    </ContentFilterContext.Provider>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export function useOptionalContentFilter(): ContentFilterContextValue | null {
  return useContext(ContentFilterContext)
}
