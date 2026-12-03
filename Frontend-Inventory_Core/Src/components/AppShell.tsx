import { NavLink, Outlet, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/useAuth'
import { NAVIGATION_ITEMS } from '../auth/permissions'
import { useRealtime } from '../realtime/SocketProvider'
import { useSite } from '../sites/useSite'

export default function AppShell() {
  const { user, logout } = useAuth()
  const { status } = useRealtime()
  const {
    sites,
    selectedSiteId,
    isLoadingSites,
    sitesError,
    selectSite,
  } = useSite()
  const navigate = useNavigate()
  if (!user) return null

  const navigationItems = NAVIGATION_ITEMS.filter((item) =>
    item.roles.includes(user.role),
  )

  function signOut() {
    logout()
    navigate('/login', { replace: true })
  }

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand-lockup">
          <strong>StockRoom</strong>
          <span>Zenmark Digital</span>
        </div>
        <div className="account-bar">
          <span
            className={`realtime-badge realtime-badge--${status}`}
            title={
              status === 'live'
                ? 'Live updates connected'
                : 'Reconnecting to live updates'
            }
          >
            <span className="realtime-badge-dot" aria-hidden="true" />
            {status === 'live' ? 'Live' : 'Reconnecting'}
          </span>
          <span className="account-role">
            {user.companyCode} · {user.role}
          </span>
          <label className="account-site-select">
            <span>Site</span>
            <select
              aria-label="Select active site"
              disabled={isLoadingSites || sites.length === 0}
              onChange={(event) => selectSite(event.target.value)}
              value={selectedSiteId}
            >
              {sites.length === 0 && <option value="">No authorized sites</option>}
              {sites.map((site) => (
                <option key={site.id} value={site.id}>
                  {site.code} · {site.name}
                </option>
              ))}
            </select>
          </label>
          {sitesError && <span role="alert" className="account-site-error">{sitesError}</span>}
          <span className="account-name">{user.fullName}</span>
          <button className="sign-out-button" type="button" onClick={signOut}>
            Sign out
          </button>
        </div>
      </header>

      <div className="app-body">
        <aside className="sidebar" aria-label="Main navigation">
          <nav>
            {navigationItems.map((item) => (
              <NavLink
                className={({ isActive }) =>
                  isActive ? 'nav-link active' : 'nav-link'
                }
                key={item.path}
                to={item.path}
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
        </aside>
        <main className="main-content">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
