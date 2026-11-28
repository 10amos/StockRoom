import { createContext } from 'react'
import type { AuthUser, LoginCredentials } from './AuthContext'

export interface AuthContextValue {
  token: string | null
  user: AuthUser | null
  login: (credentials: LoginCredentials) => Promise<void>
  logout: () => void
}

export const AuthContext = createContext<AuthContextValue | null>(null)
