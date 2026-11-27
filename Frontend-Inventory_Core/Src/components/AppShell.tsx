import { NavLink, Outlet, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/useAuth'
import { NAVIGATION_ITEMS } from '../auth/permissions'

export default function AppShell() {
  const { user, logout } = useAuth()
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
          <span className="account-role">
            {user.companyCode} · {user.role}
          </span>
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
