import { useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError, apiRequest } from '../api/client'
import { useSite } from '../sites/useSite'
import type { ProductItem } from '../types/inventory'

interface LocationOption {
  id: string
  code: string
  name: string
  locationType: string
  isDefault: boolean
}

interface MovementResponse {
  movement: {
    id: string
    referenceId: string | null
    createdAt: string
  }
  derivedStockOnHand: number
}

export default function LedgerReceiptForm() {
  const { selectedSite, selectedSiteId } = useSite()
  const [products, setProducts] = useState<ProductItem[]>([])
  const [locationsState, setLocationsState] = useState<{
    siteId: string
    items: LocationOption[]
    error: string
  }>({ siteId: '', items: [], error: '' })
  const [productId, setProductId] = useState('')
  const [locationId, setLocationId] = useState('')
  const [quantity, setQuantity] = useState('1')
  const [referenceId, setReferenceId] = useState('')
  const [productsError, setProductsError] = useState('')
  const [submitError, setSubmitError] = useState('')
  const [result, setResult] = useState<MovementResponse | null>(null)
  const [isLoadingProducts, setIsLoadingProducts] = useState(true)
  const [isSubmitting, setIsSubmitting] = useState(false)

  const selectedProduct = products.find((product) => product.id === productId)
  const locations = locationsState.siteId === selectedSiteId ? locationsState.items : []
  const locationsError = locationsState.siteId === selectedSiteId ? locationsState.error : ''
  const isLoadingLocations = Boolean(
    selectedSiteId && locationsState.siteId !== selectedSiteId,
  )
  const quantityValue = Number(quantity)
  const availableProducts = useMemo(
    () => products.filter((product) => !product.is_serialized && !product.is_discontinued),
    [products],
  )

  useEffect(() => {
    let active = true
    apiRequest<{ items: ProductItem[] }>('/products')
      .then(({ items }) => {
        if (!active) return
        const nextProducts = Array.isArray(items) ? items : []
        setProducts(nextProducts)
        setProductId(nextProducts.find((product) => !product.is_serialized && !product.is_discontinued)?.id ?? '')
        setProductsError('')
      })
      .catch((error: unknown) => {
        if (!active) return
        setProductsError(error instanceof Error ? error.message : 'Unable to load products.')
      })
      .finally(() => {
        if (active) setIsLoadingProducts(false)
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    let active = true
    if (!selectedSiteId) return
    apiRequest<{ items: LocationOption[] }>(
      `/sites/${encodeURIComponent(selectedSiteId)}/locations`,
    )
      .then(({ items }) => {
        if (!active) return
        const nextLocations = Array.isArray(items) ? items : []
        setLocationsState({ siteId: selectedSiteId, items: nextLocations, error: '' })
        setLocationId(
          nextLocations.find((location) => location.isDefault)?.id ??
            nextLocations[0]?.id ??
            '',
        )
      })
      .catch((error: unknown) => {
        if (!active) return
        setLocationsState({
          siteId: selectedSiteId,
          items: [],
          error: error instanceof Error ? error.message : 'Unable to load locations.',
        })
        setLocationId('')
      })
    return () => {
      active = false
    }
  }, [selectedSiteId])

  async function submitReceipt(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitError('')
    setResult(null)
    if (!selectedProduct || !selectedSiteId) {
      setSubmitError('Select an authorized site and a product.')
      return
    }
    if (selectedProduct.is_serialized) {
      setSubmitError('Serialized receipts must include unit identifiers; use the purchase-order receipt workflow.')
      return
    }
    if (!Number.isInteger(quantityValue) || quantityValue <= 0) {
      setSubmitError('Quantity must be a positive whole number.')
      return
    }
    if (!referenceId.trim()) {
      setSubmitError('Enter a receipt reference number.')
      return
    }

    setIsSubmitting(true)
    try {
      const response = await apiRequest<MovementResponse>('/ledger/movements', {
        method: 'POST',
        body: JSON.stringify({
          siteId: selectedSiteId,
          locationId: locationId || null,
          productId: selectedProduct.id,
          movementType: 'RECEIPT',
          stockStatus: 'SEALED',
          deltaQty: quantityValue,
          referenceType: 'RECEIPT',
          referenceId: referenceId.trim(),
          notes: `Stock receipt ${referenceId.trim()}`,
        }),
      })
      setResult(response)
      setReferenceId('')
    } catch (error) {
      setSubmitError(
        error instanceof ApiError && error.status === 403
          ? 'You are not authorized to receive stock at this site.'
          : error instanceof Error
            ? error.message
            : 'Unable to post the stock receipt.',
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <section className="ledger-receipt-card" aria-labelledby="ledger-receipt-title">
      <header>
        <div>
          <p className="eyebrow">Append-only movement ledger</p>
          <h2 id="ledger-receipt-title">Record stock receipt</h2>
          <p>
            Posts one permanent receipt movement and derives the new balance from the ledger.
            Serialized products use the identifier-aware purchase-order workflow below.
          </p>
        </div>
        <span className="ledger-receipt-site">
          {selectedSite ? `${selectedSite.code} · ${selectedSite.name}` : 'Select an authorized site'}
        </span>
      </header>

      {productsError && <p className="ledger-receipt-error" role="alert">{productsError}</p>}
      {locationsError && <p className="ledger-receipt-error" role="alert">{locationsError}</p>}
      {submitError && <p className="ledger-receipt-error" role="alert">{submitError}</p>}
      {result && (
        <p className="ledger-receipt-success" role="status">
          Receipt {result.movement.referenceId} posted. Derived stock at this location: {result.derivedStockOnHand}.
          Transaction {result.movement.id}.
        </p>
      )}

      <form className="ledger-receipt-form" onSubmit={(event) => void submitReceipt(event)}>
        <label>
          Product
          <select
            onChange={(event) => setProductId(event.target.value)}
            value={productId}
            disabled={isLoadingProducts}
            required
          >
            <option value="">{isLoadingProducts ? 'Loading products…' : 'Select a product'}</option>
            {availableProducts.map((product) => (
              <option key={product.id} value={product.id}>
                {product.brand} {product.model_name} · {product.sku}
              </option>
            ))}
          </select>
        </label>
        <label>
          Storage location
          <select
            disabled={!selectedSiteId || isLoadingLocations || locations.length === 0}
            onChange={(event) => setLocationId(event.target.value)}
            value={locationId}
          >
            <option value="">
              {!selectedSiteId
                ? 'Select a site first'
                : isLoadingLocations
                  ? 'Loading locations…'
                  : locations.length
                    ? 'No location'
                    : 'No active locations'}
            </option>
            {locations.map((location) => (
              <option key={location.id} value={location.id}>
                {location.code} · {location.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Quantity
          <input
            min="1"
            onChange={(event) => setQuantity(event.target.value)}
            step="1"
            type="number"
            value={quantity}
            required
          />
        </label>
        <label>
          Reference number
          <input
            maxLength={100}
            onChange={(event) => setReferenceId(event.target.value)}
            placeholder="GRN / supplier reference"
            value={referenceId}
            required
          />
        </label>
        <button
          disabled={
            isSubmitting ||
            isLoadingLocations ||
            !selectedSiteId ||
            !selectedProduct ||
            selectedProduct.is_serialized ||
            !Number.isInteger(quantityValue) ||
            quantityValue <= 0 ||
            !referenceId.trim()
          }
          type="submit"
        >
          {isSubmitting ? 'Posting receipt…' : 'Post receipt movement'}
        </button>
      </form>
      {!isLoadingProducts && products.length > 0 && availableProducts.length === 0 && (
        <p className="ledger-receipt-hint">
          This company has no quantity-tracked products available for a non-serialized receipt.
        </p>
      )}
    </section>
  )
}
