import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
} from 'react-router-dom'
import type { UserRole } from './auth/permissions'
import { NAVIGATION_ITEMS } from './auth/permissions'
import { AuthProvider } from './auth/AuthContext'
import ProtectedRoute from './auth/ProtectedRoute'
import { SocketProvider } from './realtime/SocketProvider'
import { SiteProvider } from './sites/SiteContext'
import AppShell from './components/AppShell'
import AdminPage from './pages/AdminPage'
import CountsPage from './pages/CountsPage'
import ExceptionsPage from './pages/ExceptionsPage'
import ImportPage from './pages/ImportPage'
import LoginPage from './pages/LoginPage'
import LookupPage from './pages/LookupPage'
import MovementHistoryPage from './pages/MovementHistoryPage'
import ReceiptsPage from './pages/ReceiptsPage'
import PurchaseOrderReceivePage from './pages/PurchaseOrderReceivePage'
import TransfersPage from './pages/TransfersPage'
import TransferBoardPage from './pages/TransferBoardPage'
import './App.css'

function SectionPage({ title }: { title: string }) {
  return (
    <section className="section-page">
      <div className="page-heading">
        <p className="eyebrow">StockRoom</p>
        <h1>{title}</h1>
      </div>
      <div className="empty-panel">
        <h2>{title}</h2>
        <p>This workspace is ready for the next inventory workflow.</p>
      </div>
    </section>
  )
}

function getAllowedRoles(path: string): readonly UserRole[] {
  return NAVIGATION_ITEMS.find((item) => item.path === path)?.roles ?? []
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <SiteProvider>
          <SocketProvider>
          <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route
            path="/"
            element={
              <ProtectedRoute>
                <AppShell />
              </ProtectedRoute>
            }
          >
            <Route index element={<Navigate to="/lookup" replace />} />
            <Route
              path="lookup"
              element={
                <ProtectedRoute allowedRoles={getAllowedRoles('/lookup')}>
                  <LookupPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="movements"
              element={
                <ProtectedRoute allowedRoles={getAllowedRoles('/movements')}>
                  <MovementHistoryPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="receipts"
              element={
                <ProtectedRoute allowedRoles={getAllowedRoles('/receipts')}>
                  <ReceiptsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="receipts/purchase-orders/:id"
              element={
                <ProtectedRoute allowedRoles={getAllowedRoles('/receipts')}>
                  <PurchaseOrderReceivePage />
                </ProtectedRoute>
              }
            />
            <Route
              path="transfers"
              element={
                <ProtectedRoute allowedRoles={getAllowedRoles('/transfers')}>
                  <TransfersPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="transfers/board"
              element={
                <ProtectedRoute allowedRoles={getAllowedRoles('/transfers')}>
                  <TransferBoardPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="counts"
              element={
                <ProtectedRoute allowedRoles={getAllowedRoles('/counts')}>
                  <CountsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="exceptions"
              element={
                <ProtectedRoute allowedRoles={getAllowedRoles('/exceptions')}>
                  <ExceptionsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="import"
              element={
                <ProtectedRoute allowedRoles={getAllowedRoles('/import')}>
                  <ImportPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="admin"
              element={
                <ProtectedRoute allowedRoles={['ADMINISTRATOR']}>
                  <AdminPage />
                </ProtectedRoute>
              }
            />
            {NAVIGATION_ITEMS.filter(
              (item) =>
                item.path !== '/lookup' &&
                item.path !== '/movements' &&
                item.path !== '/receipts' &&
                item.path !== '/transfers' &&
                item.path !== '/counts' &&
                item.path !== '/exceptions' &&
                item.path !== '/import' &&
                item.path !== '/admin',
            ).map(
              (item) => (
                <Route
                  element={
                    <ProtectedRoute allowedRoles={getAllowedRoles(item.path)}>
                      <SectionPage title={item.label} />
                    </ProtectedRoute>
                  }
                  key={item.path}
                  path={item.path.slice(1)}
                />
              ),
            )}
          </Route>
          <Route path="*" element={<Navigate to="/lookup" replace />} />
        </Routes>
          </SocketProvider>
        </SiteProvider>
      </AuthProvider>
    </BrowserRouter>
  )
}
