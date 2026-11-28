import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { apiRequest } from '../api/client'
import { USER_ROLES } from '../auth/permissions'
import type { UserRole } from '../auth/permissions'
import { useAuth } from '../auth/useAuth'
import './AdminPage.css'

type AdminTab = 'products' | 'sites' | 'users'
type SiteType = 'CENTRAL' | 'STORE'

interface AdminProduct {
  id: string
  sku: string
  brand: string
  category: string
  modelName: string
  variantSpec: string | null
  hsnCode: string | null
  mrp: number | null
  isSerialized: boolean
  isDiscontinued: boolean
}

interface AdminSite {
  id: string
  code: string
  name: string
  siteType: SiteType
  city: string | null
  isActive: boolean
}

interface AdminUser {
  id: string
  fullName: string
  email: string
  role: UserRole
  isActive: boolean
  assignedSiteIds: string[]
}

interface ProductFormState {
  sku: string
  brand: string
  category: string
  modelName: string
  variantSpec: string
  hsnCode: string
  mrp: string
  isSerialized: boolean
  isDiscontinued: boolean
}

interface SiteFormState {
  code: string
  name: string
  siteType: SiteType
  city: string
  isActive: boolean
}

interface UserFormState {
  fullName: string
  email: string
  password: string
  role: UserRole
  assignedSiteIds: string[]
}

const EMPTY_PRODUCT_FORM: ProductFormState = {
  sku: '',
  brand: '',
  category: 'MOBILE',
  modelName: '',
  variantSpec: '',
  hsnCode: '',
  mrp: '',
  isSerialized: true,
  isDiscontinued: false,
}

const EMPTY_SITE_FORM: SiteFormState = {
  code: '',
  name: '',
  siteType: 'STORE',
  city: '',
  isActive: true,
}

const EMPTY_USER_FORM: UserFormState = {
  fullName: '',
  email: '',
  password: '',
  role: 'STORE_STAFF',
  assignedSiteIds: [],
}

function formatMrp(value: number | null): string {
  if (value === null) return '—'
  return `₹${value.toLocaleString('en-IN')}`
}

export default function AdminPage() {
  const { user: currentUser } = useAuth()
  const [activeTab, setActiveTab] = useState<AdminTab>('products')

  const [products, setProducts] = useState<AdminProduct[]>([])
  const [sites, setSites] = useState<AdminSite[]>([])
  const [users, setUsers] = useState<AdminUser[]>([])

  const [isLoading, setIsLoading] = useState(false)
  const [errorBanner, setErrorBanner] = useState('')
  const [successBanner, setSuccessBanner] = useState('')

  // Models & SKUs state
  const [productSearch, setProductSearch] = useState('')
  const [showDiscontinued, setShowDiscontinued] = useState(true)
  const [editingProductId, setEditingProductId] = useState<string | null>(null)
  const [productForm, setProductForm] = useState<ProductFormState>(EMPTY_PRODUCT_FORM)
  const [isSavingProduct, setIsSavingProduct] = useState(false)

  // Sites state
  const [editingSiteId, setEditingSiteId] = useState<string | null>(null)
  const [siteForm, setSiteForm] = useState<SiteFormState>(EMPTY_SITE_FORM)
  const [isSavingSite, setIsSavingSite] = useState(false)

  // Users & Access state
  const [userForm, setUserForm] = useState<UserFormState>(EMPTY_USER_FORM)
  const [isSavingUser, setIsSavingUser] = useState(false)
  const [editingSiteUserId, setEditingSiteUserId] = useState<string | null>(null)
  const [siteAssignmentDraft, setSiteAssignmentDraft] = useState<string[]>([])
  const [isSavingSitesMap, setIsSavingSitesMap] = useState(false)
  const [busyUserId, setBusyUserId] = useState<string | null>(null)

  const clearBanners = () => {
    setErrorBanner('')
    setSuccessBanner('')
  }

  const loadAllAdminData = useCallback(async () => {
    setIsLoading(true)
    setErrorBanner('')
    try {
      const [prodRes, siteRes, userRes] = await Promise.all([
        apiRequest<{ items: AdminProduct[] }>('/admin/products'),
        apiRequest<{ items: AdminSite[] }>('/admin/sites'),
        apiRequest<{ items: AdminUser[] }>('/admin/users'),
      ])
      setProducts(prodRes.items ?? [])
      setSites(siteRes.items ?? [])
      setUsers(userRes.items ?? [])
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Unable to load administration data.',
      )
    } finally {
      setIsLoading(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    Promise.all([
      apiRequest<{ items: AdminProduct[] }>('/admin/products'),
      apiRequest<{ items: AdminSite[] }>('/admin/sites'),
      apiRequest<{ items: AdminUser[] }>('/admin/users'),
    ])
      .then(([prodRes, siteRes, userRes]) => {
        if (cancelled) return
        setProducts(prodRes.items ?? [])
        setSites(siteRes.items ?? [])
        setUsers(userRes.items ?? [])
      })
      .catch((err) => {
        if (cancelled) return
        setErrorBanner(
          err instanceof Error ? err.message : 'Unable to load administration data.',
        )
      })

    return () => {
      cancelled = true
    }
  }, [])

  // --------------------------------------------------------------------------
  // Products handlers
  // --------------------------------------------------------------------------

  function startEditProduct(product: AdminProduct) {
    clearBanners()
    setEditingProductId(product.id)
    setProductForm({
      sku: product.sku,
      brand: product.brand,
      category: product.category,
      modelName: product.modelName,
      variantSpec: product.variantSpec ?? '',
      hsnCode: product.hsnCode ?? '',
      mrp: product.mrp !== null ? String(product.mrp) : '',
      isSerialized: product.isSerialized,
      isDiscontinued: product.isDiscontinued,
    })
  }

  function resetProductForm() {
    setEditingProductId(null)
    setProductForm(EMPTY_PRODUCT_FORM)
  }

  async function handleProductSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    clearBanners()

    const trimmedMrp = productForm.mrp.trim()
    let parsedMrp: number | null = null
    if (trimmedMrp) {
      const numeric = Number(trimmedMrp)
      if (!Number.isFinite(numeric) || numeric < 0) {
        setErrorBanner('MRP must be a valid non-negative number.')
        return
      }
      parsedMrp = numeric
    }

    const payload = {
      sku: productForm.sku.trim(),
      brand: productForm.brand.trim(),
      category: productForm.category.trim(),
      modelName: productForm.modelName.trim(),
      variantSpec: productForm.variantSpec.trim() || null,
      hsnCode: productForm.hsnCode.trim() || null,
      mrp: parsedMrp,
      isSerialized: productForm.isSerialized,
      isDiscontinued: productForm.isDiscontinued,
    }

    setIsSavingProduct(true)
    try {
      if (editingProductId) {
        const res = await apiRequest<{ item: AdminProduct }>(
          `/admin/products/${encodeURIComponent(editingProductId)}`,
          { method: 'PATCH', body: JSON.stringify(payload) },
        )
        setProducts((prev) =>
          prev.map((item) => (item.id === editingProductId ? res.item : item)),
        )
        setSuccessBanner(`Updated model ${res.item.brand} ${res.item.modelName} (${res.item.sku}).`)
      } else {
        const res = await apiRequest<{ item: AdminProduct }>('/admin/products', {
          method: 'POST',
          body: JSON.stringify(payload),
        })
        setProducts((prev) => [res.item, ...prev])
        setSuccessBanner(`Created model ${res.item.brand} ${res.item.modelName} (${res.item.sku}).`)
      }
      resetProductForm()
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Unable to save model.',
      )
    } finally {
      setIsSavingProduct(false)
    }
  }

  async function handleToggleDiscontinued(product: AdminProduct) {
    clearBanners()
    const nextValue = !product.isDiscontinued
    try {
      const res = await apiRequest<{ item: AdminProduct }>(
        `/admin/products/${encodeURIComponent(product.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ isDiscontinued: nextValue }),
        },
      )
      setProducts((prev) =>
        prev.map((item) => (item.id === product.id ? res.item : item)),
      )
      if (editingProductId === product.id) {
        setProductForm((prev) => ({ ...prev, isDiscontinued: nextValue }))
      }
      setSuccessBanner(
        nextValue
          ? `${res.item.sku} marked Discontinued (still searchable in historical lookups/audits).`
          : `${res.item.sku} reactivated as an active line.`,
      )
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Unable to update discontinuation flag.',
      )
    }
  }

  // --------------------------------------------------------------------------
  // Sites handlers
  // --------------------------------------------------------------------------

  function startEditSite(site: AdminSite) {
    clearBanners()
    setEditingSiteId(site.id)
    setSiteForm({
      code: site.code,
      name: site.name,
      siteType: site.siteType,
      city: site.city ?? '',
      isActive: site.isActive,
    })
  }

  function resetSiteForm() {
    setEditingSiteId(null)
    setSiteForm(EMPTY_SITE_FORM)
  }

  async function handleSiteSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    clearBanners()

    const payload = {
      code: siteForm.code.trim().toUpperCase(),
      name: siteForm.name.trim(),
      siteType: siteForm.siteType,
      city: siteForm.city.trim() || null,
      isActive: siteForm.isActive,
    }

    setIsSavingSite(true)
    try {
      if (editingSiteId) {
        const res = await apiRequest<{ item: AdminSite }>(
          `/admin/sites/${encodeURIComponent(editingSiteId)}`,
          { method: 'PATCH', body: JSON.stringify(payload) },
        )
        setSites((prev) =>
          prev.map((item) => (item.id === editingSiteId ? res.item : item)),
        )
        setSuccessBanner(`Updated site ${res.item.code} · ${res.item.name}.`)
      } else {
        const res = await apiRequest<{ item: AdminSite }>('/admin/sites', {
          method: 'POST',
          body: JSON.stringify(payload),
        })
        setSites((prev) => [...prev, res.item])
        setSuccessBanner(`Created site ${res.item.code} · ${res.item.name}.`)
      }
      resetSiteForm()
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to save site.')
    } finally {
      setIsSavingSite(false)
    }
  }

  async function handleToggleSiteActive(site: AdminSite) {
    clearBanners()
    const nextValue = !site.isActive
    try {
      const res = await apiRequest<{ item: AdminSite }>(
        `/admin/sites/${encodeURIComponent(site.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ isActive: nextValue }),
        },
      )
      setSites((prev) =>
        prev.map((item) => (item.id === site.id ? res.item : item)),
      )
      if (editingSiteId === site.id) {
        setSiteForm((prev) => ({ ...prev, isActive: nextValue }))
      }
      setSuccessBanner(
        `Site ${res.item.code} ${nextValue ? 'activated' : 'deactivated'}.`,
      )
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Unable to update site status.',
      )
    }
  }

  // --------------------------------------------------------------------------
  // Users handlers
  // --------------------------------------------------------------------------

  function toggleCreateUserSite(siteId: string) {
    setUserForm((prev) => {
      const exists = prev.assignedSiteIds.includes(siteId)
      return {
        ...prev,
        assignedSiteIds: exists
          ? prev.assignedSiteIds.filter((id) => id !== siteId)
          : [...prev.assignedSiteIds, siteId],
      }
    })
  }

  async function handleCreateUser(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    clearBanners()

    if (userForm.password.length < 6) {
      setErrorBanner('Password must be at least 6 characters.')
      return
    }

    setIsSavingUser(true)
    try {
      const res = await apiRequest<{ item: AdminUser }>('/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          fullName: userForm.fullName.trim(),
          email: userForm.email.trim(),
          password: userForm.password,
          role: userForm.role,
          assignedSiteIds: userForm.assignedSiteIds,
        }),
      })
      setUsers((prev) => [res.item, ...prev])
      setUserForm(EMPTY_USER_FORM)
      setSuccessBanner(`Created user ${res.item.fullName} (${res.item.role}).`)
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Unable to create user.',
      )
    } finally {
      setIsSavingUser(false)
    }
  }

  async function handleToggleUserStatus(target: AdminUser) {
    clearBanners()
    const nextStatus = !target.isActive
    setBusyUserId(target.id)
    try {
      const res = await apiRequest<{ item: AdminUser }>(
        `/admin/users/${encodeURIComponent(target.id)}/status`,
        {
          method: 'PATCH',
          body: JSON.stringify({ isActive: nextStatus }),
        },
      )
      setUsers((prev) =>
        prev.map((item) => (item.id === target.id ? res.item : item)),
      )
      setSuccessBanner(
        nextStatus
          ? `${res.item.fullName} reactivated.`
          : `${res.item.fullName} deactivated immediately (active tokens rejected).`,
      )
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Unable to update user status.',
      )
    } finally {
      setBusyUserId(null)
    }
  }

  function openSiteAssignmentEditor(target: AdminUser) {
    clearBanners()
    setEditingSiteUserId(target.id)
    setSiteAssignmentDraft(target.assignedSiteIds)
  }

  function toggleDraftSite(siteId: string) {
    setSiteAssignmentDraft((prev) =>
      prev.includes(siteId)
        ? prev.filter((id) => id !== siteId)
        : [...prev, siteId],
    )
  }

  async function handleSaveSiteAssignments(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editingSiteUserId) return
    clearBanners()
    setIsSavingSitesMap(true)

    try {
      const res = await apiRequest<{ item: AdminUser }>(
        `/admin/users/${encodeURIComponent(editingSiteUserId)}/sites`,
        {
          method: 'PUT',
          body: JSON.stringify({ assignedSiteIds: siteAssignmentDraft }),
        },
      )
      setUsers((prev) =>
        prev.map((item) => (item.id === editingSiteUserId ? res.item : item)),
      )
      setSuccessBanner(
        `Updated site assignments for ${res.item.fullName} (${res.item.assignedSiteIds.length} site${res.item.assignedSiteIds.length === 1 ? '' : 's'}).`,
      )
      setEditingSiteUserId(null)
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Unable to update site assignments.',
      )
    } finally {
      setIsSavingSitesMap(false)
    }
  }

  const filteredProducts = products.filter((item) => {
    if (!showDiscontinued && item.isDiscontinued) return false
    const q = productSearch.trim().toLowerCase()
    if (!q) return true
    return (
      item.sku.toLowerCase().includes(q) ||
      item.brand.toLowerCase().includes(q) ||
      item.category.toLowerCase().includes(q) ||
      item.modelName.toLowerCase().includes(q) ||
      (item.variantSpec ?? '').toLowerCase().includes(q)
    )
  })

  const siteById = new Map(sites.map((site) => [site.id, site]))
  const editingSiteUser = users.find((u) => u.id === editingSiteUserId) ?? null

  return (
    <section className="admin-page">
      <div className="admin-header">
        <div>
          <p className="eyebrow">StockRoom</p>
          <h1>Master data, sites &amp; users administration</h1>
          <p className="admin-subtitle">
            Company-scoped catalog, store/warehouse sites, and immediate user
            access control.
          </p>
        </div>

        <button
          className="ghost-button compact-btn"
          disabled={isLoading}
          onClick={() => void loadAllAdminData()}
          type="button"
        >
          {isLoading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      <nav aria-label="Administration sections" className="admin-tabs">
        <button
          aria-selected={activeTab === 'products'}
          className={activeTab === 'products' ? 'admin-tab active' : 'admin-tab'}
          onClick={() => {
            clearBanners()
            setActiveTab('products')
          }}
          type="button"
        >
          Models &amp; SKUs <span className="count-pill">{products.length}</span>
        </button>
        <button
          aria-selected={activeTab === 'sites'}
          className={activeTab === 'sites' ? 'admin-tab active' : 'admin-tab'}
          onClick={() => {
            clearBanners()
            setActiveTab('sites')
          }}
          type="button"
        >
          Sites <span className="count-pill">{sites.length}</span>
        </button>
        <button
          aria-selected={activeTab === 'users'}
          className={activeTab === 'users' ? 'admin-tab active' : 'admin-tab'}
          onClick={() => {
            clearBanners()
            setActiveTab('users')
          }}
          type="button"
        >
          Users &amp; Access <span className="count-pill">{users.length}</span>
        </button>
      </nav>

      {errorBanner && (
        <div className="inline-alert error" role="alert">
          {errorBanner}
        </div>
      )}

      {successBanner && (
        <div className="inline-alert success" role="status">
          {successBanner}
        </div>
      )}

      {activeTab === 'products' && (
        <div className="admin-split">
          <section aria-label="Models and SKUs list" className="admin-card">
            <div className="admin-card-header">
              <h2>
                Catalog models{' '}
                <span className="count-pill">{filteredProducts.length}</span>
              </h2>
            </div>

            <div className="admin-toolbar">
              <input
                aria-label="Filter models by SKU, brand, category, or name"
                className="admin-search-input"
                onChange={(e) => setProductSearch(e.target.value)}
                placeholder="Filter by SKU, brand, category, or model…"
                type="search"
                value={productSearch}
              />
              <label className="admin-checkbox-inline">
                <input
                  checked={showDiscontinued}
                  onChange={(e) => setShowDiscontinued(e.target.checked)}
                  type="checkbox"
                />
                Show discontinued
              </label>
            </div>

            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>SKU</th>
                    <th>Brand &amp; Model</th>
                    <th>Category</th>
                    <th className="num">MRP</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredProducts.length === 0 ? (
                    <tr>
                      <td colSpan={6}>No models matched the current filter.</td>
                    </tr>
                  ) : (
                    filteredProducts.map((product) => (
                      <tr
                        className={
                          product.isDiscontinued ? 'is-muted-row' : undefined
                        }
                        key={product.id}
                      >
                        <td className="mono">{product.sku}</td>
                        <td>
                          <div>
                            <strong>
                              {product.brand} {product.modelName}
                            </strong>
                          </div>
                          <div className="model-option-meta">
                            {[
                              product.variantSpec,
                              product.hsnCode ? `HSN ${product.hsnCode}` : '',
                              product.isSerialized ? 'Serialized' : 'Qty',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        </td>
                        <td>{product.category}</td>
                        <td className="num">{formatMrp(product.mrp)}</td>
                        <td>
                          {product.isDiscontinued ? (
                            <span className="badge badge-warning">
                              Discontinued
                            </span>
                          ) : (
                            <span className="badge status-sealed">Active</span>
                          )}
                        </td>
                        <td>
                          <div className="admin-row-actions">
                            <button
                              className="admin-mini-btn"
                              onClick={() => startEditProduct(product)}
                              type="button"
                            >
                              Edit
                            </button>
                            <button
                              className={
                                product.isDiscontinued
                                  ? 'admin-mini-btn'
                                  : 'admin-mini-btn warn'
                              }
                              onClick={() =>
                                void handleToggleDiscontinued(product)
                              }
                              type="button"
                            >
                              {product.isDiscontinued
                                ? 'Reactivate'
                                : 'Discontinue'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <section
            aria-label={editingProductId ? 'Edit model' : 'Add model'}
            className="admin-card"
          >
            <div className="admin-card-header">
              <h2>{editingProductId ? 'Edit model / SKU' : 'Add model / SKU'}</h2>
              {editingProductId && (
                <button
                  className="admin-mini-btn"
                  onClick={resetProductForm}
                  type="button"
                >
                  New model
                </button>
              )}
            </div>

            <form
              className="admin-form"
              onSubmit={(e) => void handleProductSubmit(e)}
            >
              <label className="admin-field">
                <span>SKU *</span>
                <input
                  onChange={(e) =>
                    setProductForm((p) => ({ ...p, sku: e.target.value }))
                  }
                  placeholder="e.g. APL-IP15-128-BLK"
                  required
                  type="text"
                  value={productForm.sku}
                />
              </label>

              <div className="admin-form-grid-2">
                <label className="admin-field">
                  <span>Brand *</span>
                  <input
                    onChange={(e) =>
                      setProductForm((p) => ({ ...p, brand: e.target.value }))
                    }
                    placeholder="e.g. APPLE"
                    required
                    type="text"
                    value={productForm.brand}
                  />
                </label>

                <label className="admin-field">
                  <span>Category *</span>
                  <input
                    onChange={(e) =>
                      setProductForm((p) => ({ ...p, category: e.target.value }))
                    }
                    placeholder="e.g. MOBILE"
                    required
                    type="text"
                    value={productForm.category}
                  />
                </label>
              </div>

              <label className="admin-field">
                <span>Model name *</span>
                <input
                  onChange={(e) =>
                    setProductForm((p) => ({ ...p, modelName: e.target.value }))
                  }
                  placeholder="e.g. iPhone 15"
                  required
                  type="text"
                  value={productForm.modelName}
                />
              </label>

              <label className="admin-field">
                <span>Variant spec</span>
                <input
                  onChange={(e) =>
                    setProductForm((p) => ({
                      ...p,
                      variantSpec: e.target.value,
                    }))
                  }
                  placeholder="e.g. 128GB Black"
                  type="text"
                  value={productForm.variantSpec}
                />
              </label>

              <div className="admin-form-grid-2">
                <label className="admin-field">
                  <span>HSN code</span>
                  <input
                    onChange={(e) =>
                      setProductForm((p) => ({ ...p, hsnCode: e.target.value }))
                    }
                    placeholder="e.g. 85171300"
                    type="text"
                    value={productForm.hsnCode}
                  />
                </label>

                <label className="admin-field">
                  <span>MRP (₹)</span>
                  <input
                    min="0"
                    onChange={(e) =>
                      setProductForm((p) => ({ ...p, mrp: e.target.value }))
                    }
                    placeholder="e.g. 79900"
                    step="0.01"
                    type="number"
                    value={productForm.mrp}
                  />
                </label>
              </div>

              <label className="admin-checkbox-inline">
                <input
                  checked={productForm.isSerialized}
                  onChange={(e) =>
                    setProductForm((p) => ({
                      ...p,
                      isSerialized: e.target.checked,
                    }))
                  }
                  type="checkbox"
                />
                Serialized unit tracking (IMEI / serial)
              </label>

              <label className="admin-checkbox-inline">
                <input
                  checked={productForm.isDiscontinued}
                  onChange={(e) =>
                    setProductForm((p) => ({
                      ...p,
                      isDiscontinued: e.target.checked,
                    }))
                  }
                  type="checkbox"
                />
                Mark discontinued (flagged in lookups)
              </label>

              <div className="admin-form-footer">
                <button
                  className="primary-button compact-btn"
                  disabled={isSavingProduct}
                  type="submit"
                >
                  {isSavingProduct
                    ? 'Saving…'
                    : editingProductId
                      ? 'Save Changes'
                      : 'Create Model'}
                </button>
                {editingProductId && (
                  <button
                    className="ghost-button compact-btn"
                    onClick={resetProductForm}
                    type="button"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </form>
          </section>
        </div>
      )}

      {activeTab === 'sites' && (
        <div className="admin-split">
          <section aria-label="Sites list" className="admin-card">
            <div className="admin-card-header">
              <h2>
                Sites &amp; stores{' '}
                <span className="count-pill">{sites.length}</span>
              </h2>
            </div>

            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Code</th>
                    <th>Site name</th>
                    <th>Type</th>
                    <th>City</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {sites.length === 0 ? (
                    <tr>
                      <td colSpan={6}>No sites configured for this company.</td>
                    </tr>
                  ) : (
                    sites.map((site) => (
                      <tr
                        className={!site.isActive ? 'is-muted-row' : undefined}
                        key={site.id}
                      >
                        <td className="mono">
                          <strong>{site.code}</strong>
                        </td>
                        <td>{site.name}</td>
                        <td>
                          <span className="badge">{site.siteType}</span>
                        </td>
                        <td>{site.city || '—'}</td>
                        <td>
                          {site.isActive ? (
                            <span className="badge status-sealed">Active</span>
                          ) : (
                            <span className="badge status-sold">Inactive</span>
                          )}
                        </td>
                        <td>
                          <div className="admin-row-actions">
                            <button
                              className="admin-mini-btn"
                              onClick={() => startEditSite(site)}
                              type="button"
                            >
                              Edit
                            </button>
                            <button
                              className={
                                site.isActive
                                  ? 'admin-mini-btn warn'
                                  : 'admin-mini-btn'
                              }
                              onClick={() => void handleToggleSiteActive(site)}
                              type="button"
                            >
                              {site.isActive ? 'Deactivate' : 'Activate'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <section
            aria-label={editingSiteId ? 'Edit site' : 'Add site'}
            className="admin-card"
          >
            <div className="admin-card-header">
              <h2>{editingSiteId ? 'Edit site' : 'Add site'}</h2>
              {editingSiteId && (
                <button
                  className="admin-mini-btn"
                  onClick={resetSiteForm}
                  type="button"
                >
                  New site
                </button>
              )}
            </div>

            <form
              className="admin-form"
              onSubmit={(e) => void handleSiteSubmit(e)}
            >
              <div className="admin-form-grid-2">
                <label className="admin-field">
                  <span>Site code *</span>
                  <input
                    onChange={(e) =>
                      setSiteForm((s) => ({ ...s, code: e.target.value }))
                    }
                    placeholder="e.g. HZ"
                    required
                    type="text"
                    value={siteForm.code}
                  />
                </label>

                <label className="admin-field">
                  <span>Site type *</span>
                  <select
                    onChange={(e) =>
                      setSiteForm((s) => ({
                        ...s,
                        siteType: e.target.value as SiteType,
                      }))
                    }
                    value={siteForm.siteType}
                  >
                    <option value="STORE">STORE</option>
                    <option value="CENTRAL">CENTRAL</option>
                  </select>
                </label>
              </div>

              <label className="admin-field">
                <span>Site name *</span>
                <input
                  onChange={(e) =>
                    setSiteForm((s) => ({ ...s, name: e.target.value }))
                  }
                  placeholder="e.g. Hazratganj Flagship Store"
                  required
                  type="text"
                  value={siteForm.name}
                />
              </label>

              <label className="admin-field">
                <span>City</span>
                <input
                  onChange={(e) =>
                    setSiteForm((s) => ({ ...s, city: e.target.value }))
                  }
                  placeholder="e.g. Lucknow"
                  type="text"
                  value={siteForm.city}
                />
              </label>

              <label className="admin-checkbox-inline">
                <input
                  checked={siteForm.isActive}
                  onChange={(e) =>
                    setSiteForm((s) => ({ ...s, isActive: e.target.checked }))
                  }
                  type="checkbox"
                />
                Site is active
              </label>

              <div className="admin-form-footer">
                <button
                  className="primary-button compact-btn"
                  disabled={isSavingSite}
                  type="submit"
                >
                  {isSavingSite
                    ? 'Saving…'
                    : editingSiteId
                      ? 'Save Site'
                      : 'Create Site'}
                </button>
                {editingSiteId && (
                  <button
                    className="ghost-button compact-btn"
                    onClick={resetSiteForm}
                    type="button"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </form>
          </section>
        </div>
      )}

      {activeTab === 'users' && (
        <div className="admin-split">
          <section aria-label="Users and access list" className="admin-card">
            <div className="admin-card-header">
              <h2>
                Company users{' '}
                <span className="count-pill">{users.length}</span>
              </h2>
            </div>

            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>User</th>
                    <th>Role</th>
                    <th>Assigned sites</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {users.length === 0 ? (
                    <tr>
                      <td colSpan={5}>No users found.</td>
                    </tr>
                  ) : (
                    users.map((item) => {
                      const isSelf = item.id === currentUser?.id
                      const isBusy = busyUserId === item.id
                      return (
                        <tr
                          className={!item.isActive ? 'is-muted-row' : undefined}
                          key={item.id}
                        >
                          <td>
                            <div>
                              <strong>{item.fullName}</strong>
                            </div>
                            <div className="model-option-meta">{item.email}</div>
                          </td>
                          <td>
                            <span className="badge">{item.role}</span>
                          </td>
                          <td>
                            {item.assignedSiteIds.length === 0 ? (
                              <span className="model-option-meta">
                                {item.role === 'ADMINISTRATOR'
                                  ? 'All company sites'
                                  : 'None'}
                              </span>
                            ) : (
                              <div className="site-chip-list">
                                {item.assignedSiteIds.map((siteId) => {
                                  const site = siteById.get(siteId)
                                  return (
                                    <span className="site-chip" key={siteId}>
                                      {site ? site.code : siteId.slice(0, 6)}
                                    </span>
                                  )
                                })}
                              </div>
                            )}
                          </td>
                          <td>
                            {item.isActive ? (
                              <span className="badge status-sealed">Active</span>
                            ) : (
                              <span className="badge status-sold">
                                Inactive
                              </span>
                            )}
                          </td>
                          <td>
                            <div className="admin-row-actions">
                              <button
                                className="admin-mini-btn"
                                onClick={() => openSiteAssignmentEditor(item)}
                                type="button"
                              >
                                Assign Sites
                              </button>
                              <button
                                className={
                                  item.isActive
                                    ? 'admin-mini-btn warn'
                                    : 'admin-mini-btn'
                                }
                                disabled={isBusy || (isSelf && item.isActive)}
                                onClick={() => void handleToggleUserStatus(item)}
                                title={
                                  isSelf && item.isActive
                                    ? 'Cannot deactivate your own account'
                                    : undefined
                                }
                                type="button"
                              >
                                {isBusy
                                  ? 'Saving…'
                                  : item.isActive
                                    ? 'Deactivate'
                                    : 'Activate'}
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>

            {editingSiteUser && (
              <form
                className="admin-subpanel"
                onSubmit={(e) => void handleSaveSiteAssignments(e)}
              >
                <div className="admin-card-header">
                  <h2>
                    Assign sites for {editingSiteUser.fullName} (
                    {editingSiteUser.role})
                  </h2>
                </div>

                <div className="admin-check-list">
                  {sites.map((site) => (
                    <label className="admin-check-item" key={site.id}>
                      <input
                        checked={siteAssignmentDraft.includes(site.id)}
                        onChange={() => toggleDraftSite(site.id)}
                        type="checkbox"
                      />
                      <span>
                        <strong className="mono">{site.code}</strong> ·{' '}
                        {site.name} ({site.siteType}
                        {site.isActive ? '' : ', inactive'})
                      </span>
                    </label>
                  ))}
                </div>

                <div className="admin-form-footer">
                  <button
                    className="primary-button compact-btn"
                    disabled={isSavingSitesMap}
                    type="submit"
                  >
                    {isSavingSitesMap ? 'Saving…' : 'Save Site Assignments'}
                  </button>
                  <button
                    className="ghost-button compact-btn"
                    onClick={() => setEditingSiteUserId(null)}
                    type="button"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </section>

          <section aria-label="Create user" className="admin-card">
            <div className="admin-card-header">
              <h2>Create user</h2>
            </div>

            <form
              className="admin-form"
              onSubmit={(e) => void handleCreateUser(e)}
            >
              <label className="admin-field">
                <span>Full name *</span>
                <input
                  onChange={(e) =>
                    setUserForm((u) => ({ ...u, fullName: e.target.value }))
                  }
                  placeholder="e.g. Aarav Verma"
                  required
                  type="text"
                  value={userForm.fullName}
                />
              </label>

              <label className="admin-field">
                <span>Email *</span>
                <input
                  onChange={(e) =>
                    setUserForm((u) => ({ ...u, email: e.target.value }))
                  }
                  placeholder="staff@zenmark.in"
                  required
                  type="email"
                  value={userForm.email}
                />
              </label>

              <div className="admin-form-grid-2">
                <label className="admin-field">
                  <span>Password *</span>
                  <input
                    minLength={6}
                    onChange={(e) =>
                      setUserForm((u) => ({ ...u, password: e.target.value }))
                    }
                    placeholder="Min 6 chars"
                    required
                    type="password"
                    value={userForm.password}
                  />
                </label>

                <label className="admin-field">
                  <span>Role *</span>
                  <select
                    onChange={(e) =>
                      setUserForm((u) => ({
                        ...u,
                        role: e.target.value as UserRole,
                      }))
                    }
                    value={userForm.role}
                  >
                    {USER_ROLES.map((role) => (
                      <option key={role} value={role}>
                        {role}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="admin-field">
                <span>Assigned sites</span>
                <div className="admin-check-list">
                  {sites.length === 0 ? (
                    <span className="model-option-meta">
                      Create sites first to assign users.
                    </span>
                  ) : (
                    sites.map((site) => (
                      <label className="admin-check-item" key={site.id}>
                        <input
                          checked={userForm.assignedSiteIds.includes(site.id)}
                          onChange={() => toggleCreateUserSite(site.id)}
                          type="checkbox"
                        />
                        <span>
                          <strong className="mono">{site.code}</strong> ·{' '}
                          {site.name}
                        </span>
                      </label>
                    ))
                  )}
                </div>
              </div>

              <div className="admin-form-footer">
                <button
                  className="primary-button compact-btn"
                  disabled={isSavingUser}
                  type="submit"
                >
                  {isSavingUser ? 'Creating…' : 'Create User'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </section>
  )
}
