import { useState } from 'react'
import type { FormEvent } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/useAuth'
import './LoginPage.css'

export default function LoginPage() {
  const { token, login } = useAuth()
  const navigate = useNavigate()
  const [companyCode, setCompanyCode] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [resetNotice, setResetNotice] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)

  if (token) return <Navigate to="/lookup" replace />

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setResetNotice(false)

    const trimmedEmail = email.trim()
    if (!trimmedEmail || !password.trim()) {
      setError(
        'Invalid credentials or deactivated operator account. Contact Zenmark IT Administration.',
      )
      return
    }

    setError('')
    setIsSubmitting(true)

    try {
      await login({
        email: trimmedEmail,
        password,
        ...(companyCode.trim() ? { companyCode: companyCode.trim() } : {}),
      })
      navigate('/lookup', { replace: true })
    } catch (loginError) {
      setError(
        loginError instanceof Error
          ? loginError.message
          : 'Unable to sign in. Please try again.',
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <main className="sr-login-page">
      <div className="sr-login-card">
        {/* Left Panel: Operational Summary */}
        <section
          aria-label="StockRoom Operational Summary"
          className="sr-summary-panel"
        >
          <div className="sr-summary-header">
            <div className="sr-brand-row">
              <span className="sr-brand-badge" aria-hidden="true">
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
                  <path d="m3.3 7 8.7 5 8.7-5" />
                  <path d="M12 22V12" />
                </svg>
              </span>
              <span className="sr-brand-name">StockRoom</span>
            </div>

            <div className="sr-summary-copy">
              <h1 className="sr-summary-title">
                StockRoom Inventory Core — Zenmark Digital
              </h1>
              <p className="sr-summary-desc">
                Enterprise serialized inventory control, bin-level traceability,
                and live stock ledger across Central Store and retail branches.
              </p>
            </div>
          </div>

          <div className="sr-metrics-list">
            <div className="sr-metric-card">
              <div className="sr-metric-left">
                <span
                  className="sr-metric-icon sr-metric-icon--primary"
                  aria-hidden="true"
                >
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="m2 7 4.41-4.41A2 2 0 0 1 7.83 2h8.34a2 2 0 0 1 1.42.59L22 7" />
                    <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
                    <path d="M15 22v-4a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v4" />
                    <path d="M2 7h20" />
                    <path d="M22 7v3a2 2 0 0 1-2 2a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 16 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 12 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 8 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 4 12a2 2 0 0 1-2-2V7" />
                  </svg>
                </span>
                <div>
                  <p className="sr-metric-title">9 Active Sites</p>
                  <p className="sr-metric-subtitle">
                    Central Store + 8 Retail Stores
                  </p>
                </div>
              </div>
              <span className="sr-pill-mono">CS + 8</span>
            </div>

            <div className="sr-metric-card">
              <div className="sr-metric-left">
                <span
                  className="sr-metric-icon sr-metric-icon--info"
                  aria-hidden="true"
                >
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M3 7V5a2 2 0 0 1 2-2h2" />
                    <path d="M17 3h2a2 2 0 0 1 2 2v2" />
                    <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
                    <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
                    <rect width="5" height="5" x="7" y="7" rx="1" />
                    <rect width="5" height="5" x="12" y="12" rx="1" />
                    <path d="M17 7h-2" />
                    <path d="M7 17h2" />
                  </svg>
                </span>
                <div>
                  <p className="sr-metric-title">676,788 Tracked Units</p>
                  <p className="sr-metric-subtitle">IMEI &amp; Serialized SKUs</p>
                </div>
              </div>
              <span className="sr-metric-value-mono">100%</span>
            </div>

            <div className="sr-metric-card">
              <div className="sr-metric-left">
                <span
                  className="sr-metric-icon sr-metric-icon--success"
                  aria-hidden="true"
                >
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                    <path d="M3 3v5h5" />
                    <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                    <path d="M16 16h5v5" />
                  </svg>
                </span>
                <div>
                  <p className="sr-metric-title">Real-Time Ledger Sync</p>
                  <p className="sr-metric-subtitle">Append-only audit stream</p>
                </div>
              </div>
              <span className="sr-pill-live">
                <span className="sr-live-dot" aria-hidden="true" />
                <span>Live</span>
              </span>
            </div>
          </div>

          <p className="sr-summary-footer">
            v4.2 • TLS 1.3 Operational Gateway
          </p>
        </section>

        {/* Right Panel: Dark Login Form */}
        <section aria-label="Sign In Form" className="sr-form-panel">
          <div className="sr-form-header">
            <h2 className="sr-form-title">Sign in to StockRoom</h2>
            <p className="sr-form-subtitle">
              Enter your Zenmark Digital credentials to open your terminal
              session.
            </p>
          </div>

          <form className="sr-form" noValidate onSubmit={handleSubmit}>
            <div className="sr-field">
              <label className="sr-label" htmlFor="company-code">
                Company Code
              </label>
              <input
                autoComplete="organization"
                className="sr-input sr-input--mono"
                id="company-code"
                name="companyCode"
                onChange={(event) => setCompanyCode(event.target.value)}
                placeholder="ZENMARK-IN"
                type="text"
                value={companyCode}
              />
            </div>

            <div className="sr-field">
              <label className="sr-label" htmlFor="login-email">
                Work Email
              </label>
              <input
                autoComplete="username"
                className="sr-input"
                id="login-email"
                name="email"
                onChange={(event) => setEmail(event.target.value)}
                placeholder="name@zenmarkdigital.in"
                required
                type="email"
                value={email}
              />
            </div>

            <div className="sr-field">
              <div className="sr-label-row">
                <label className="sr-label" htmlFor="login-password">
                  Password
                </label>
                <button
                  className="sr-forgot-btn"
                  onClick={() => {
                    setError('')
                    setResetNotice((prev) => !prev)
                  }}
                  type="button"
                >
                  Forgot password?
                </button>
              </div>
              <div className="sr-password-wrap">
                <input
                  autoComplete="current-password"
                  className="sr-input sr-input--password"
                  id="login-password"
                  name="password"
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                />
                <button
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="sr-toggle-pw-btn"
                  onClick={() => setShowPassword((prev) => !prev)}
                  type="button"
                >
                  {showPassword ? (
                    <svg
                      aria-hidden="true"
                      width="18"
                      height="18"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
                      <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
                      <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
                      <path d="m2 2 20 20" />
                    </svg>
                  ) : (
                    <svg
                      aria-hidden="true"
                      width="18"
                      height="18"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  )}
                </button>
              </div>
            </div>

            {resetNotice && !error && (
              <div className="sr-alert sr-alert--info" role="status">
                <svg
                  aria-hidden="true"
                  className="sr-alert-icon"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="12" cy="12" r="10" />
                  <path d="M12 16v-4" />
                  <path d="M12 8h.01" />
                </svg>
                <p className="sr-alert-text">
                  Password resets are managed centrally. Contact Zenmark IT
                  Administration to reset your operator credentials.
                </p>
              </div>
            )}

            {error && (
              <div className="sr-alert sr-alert--error" role="alert">
                <svg
                  aria-hidden="true"
                  className="sr-alert-icon"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" x2="12" y1="8" y2="12" />
                  <line x1="12" x2="12.01" y1="16" y2="16" />
                </svg>
                <p className="sr-alert-text">{error}</p>
              </div>
            )}

            <button
              className="sr-submit-btn"
              disabled={isSubmitting}
              type="submit"
            >
              <svg
                aria-hidden="true"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
                <polyline points="10 17 15 12 10 7" />
                <line x1="15" x2="3" y1="12" y2="12" />
              </svg>
              <span>
                {isSubmitting ? 'Signing In…' : 'Sign In to StockRoom'}
              </span>
            </button>
          </form>

          <div className="sr-form-footer">
            <span className="sr-footer-note">
              Authorized Zenmark Digital personnel only
            </span>
            <span className="sr-footer-sso">SSO Ready</span>
          </div>
        </section>
      </div>
    </main>
  )
}
