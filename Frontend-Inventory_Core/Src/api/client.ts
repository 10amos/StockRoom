const API_BASE_URL = (
  import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV ? 'http://localhost:4000/api/v1' : '/api/v1')
).replace(/\/+$/, '')

export class ApiError extends Error {
  readonly status: number

  constructor(
    message: string,
    status: number,
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

function getStoredToken(): string | null {
  const storedSession = window.localStorage.getItem('stockroom.session')
  if (!storedSession) return null

  try {
    const session: unknown = JSON.parse(storedSession)
    if (
      typeof session === 'object' &&
      session !== null &&
      'token' in session &&
      typeof session.token === 'string'
    ) {
      return session.token
    }
  } catch {
    return null
  }

  return null
}

function getErrorMessage(body: string, fallback: string): string {
  if (!body) return fallback

  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed === 'object' && parsed !== null) {
      if ('error' in parsed && typeof parsed.error === 'string') {
        return parsed.error
      }
      if ('message' in parsed && typeof parsed.message === 'string') {
        return parsed.message
      }
    }
  } catch {
    return body
  }

  return body
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  token?: string,
): Promise<T> {
  const headers = new Headers(options.headers)
  const authToken = token ?? getStoredToken()

  if (authToken) headers.set('Authorization', `Bearer ${authToken}`)
  if (
    options.body &&
    !(options.body instanceof FormData) &&
    !headers.has('Content-Type')
  ) {
    headers.set('Content-Type', 'application/json')
  }

  const response = await fetch(
    `${API_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`,
    { ...options, headers },
  )

  if (!response.ok) {
    const body = await response.text()
    const fallback = response.statusText || 'Request failed'
    throw new ApiError(getErrorMessage(body, fallback), response.status)
  }

  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}
