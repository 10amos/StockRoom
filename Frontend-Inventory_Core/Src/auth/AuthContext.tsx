import {
  useCallback,
  useMemo,
  useState,
} from 'react'
import type { ReactNode } from 'react'
import { apiRequest } from '../api/client'
import { AuthContext } from './context'
import { isUserRole } from './permissions'
import type { UserRole } from './permissions'

const SESSION_STORAGE_KEY = 'stockroom.session'

export interface AuthUser {
  id: string
  fullName: string
  email: string
  role: UserRole
  companyId: string
  companyCode: string
  assignedSiteIds: string[]
}

interface AuthSession {
  token: string
  user: AuthUser
}

export interface LoginCredentials {
  email: string
  password: string
  companyCode?: string
}

function isAuthUser(value: unknown): value is AuthUser {
  if (typeof value !== 'object' || value === null) return false
  if (
    !('id' in value) ||
    !('fullName' in value) ||
    !('email' in value) ||
    !('role' in value) ||
    !('companyId' in value) ||
    !('companyCode' in value) ||
    !('assignedSiteIds' in value)
  ) {
    return false
  }

  return (
    typeof value.id === 'string' &&
    typeof value.fullName === 'string' &&
    typeof value.email === 'string' &&
    isUserRole(value.role) &&
    typeof value.companyId === 'string' &&
    typeof value.companyCode === 'string' &&
    Array.isArray(value.assignedSiteIds) &&
    value.assignedSiteIds.every((siteId) => typeof siteId === 'string')
  )
}

function isAuthSession(value: unknown): value is AuthSession {
  return (
    typeof value === 'object' &&
    value !== null &&
    'token' in value &&
    typeof value.token === 'string' &&
    'user' in value &&
    isAuthUser(value.user)
  )
}

function loadSession(): AuthSession | null {
  const storedSession = window.localStorage.getItem(SESSION_STORAGE_KEY)
  if (!storedSession) return null

  try {
    const session: unknown = JSON.parse(storedSession)
    if (isAuthSession(session)) return session
  } catch {
    // Invalid persisted data is cleared below.
  }

  window.localStorage.removeItem(SESSION_STORAGE_KEY)
  return null
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<AuthSession | null>(loadSession)

  const login = useCallback(async (credentials: LoginCredentials) => {
    const result = await apiRequest<AuthSession>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(credentials),
    })
    if (!isAuthSession(result)) {
      throw new Error('The server returned an invalid login response')
    }

    window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(result))
    setSession(result)
  }, [])

  const logout = useCallback(() => {
    window.localStorage.removeItem(SESSION_STORAGE_KEY)
    setSession(null)
  }, [])

  const value = useMemo(
    () => ({
      token: session?.token ?? null,
      user: session?.user ?? null,
      login,
      logout,
    }),
    [login, logout, session],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
