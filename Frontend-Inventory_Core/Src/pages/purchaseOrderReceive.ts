export type PurchaseOrderStatus = 'OPEN' | 'PARTIAL' | 'PARTIALLY_RECEIVED' | 'CLOSED' | 'RECEIVED'

export interface PurchaseOrderLine {
  id: string
  productId: string
  sku: string
  brand: string
  modelName: string
  variantSpec: string | null
  isSerialized: boolean
  orderedQuantity: number
  receivedQuantity: number
}

export interface PurchaseOrder {
  id: string
  poNumber: string
  supplierName: string
  status: PurchaseOrderStatus
  siteId: string
  siteCode: string
  siteName: string
  lines: PurchaseOrderLine[]
}

export interface ReceiptLineDraft {
  quantity: string
  identifiers: string
  identifierType: 'serialNumber' | 'imeiPrimary'
}

export interface ReceiptLineInput {
  poLineId: string
  quantity: number
  units?: Array<{ serialNumber?: string; imeiPrimary?: string }>
}

export const emptyReceiptLine: ReceiptLineDraft = {
  quantity: '',
  identifiers: '',
  identifierType: 'serialNumber',
}

function parseIdentifier(raw: string, defaultType: ReceiptLineDraft['identifierType']) {
  const match = /^(imei|serial|sn)\s*:\s*(.*)$/i.exec(raw)
  return {
    type: match ? (match[1].toLowerCase() === 'imei' ? 'imeiPrimary' : 'serialNumber') : defaultType,
    value: (match ? match[2] : raw).trim(),
  } as const
}

export function validateReceiptLines(
  lines: PurchaseOrderLine[],
  drafts: Record<string, ReceiptLineDraft>,
): { errors: Record<string, string[]>; lines: ReceiptLineInput[] } {
  const errors: Record<string, string[]> = {}
  const inputs: ReceiptLineInput[] = []
  const seen = new Map<string, string>()
  const addError = (id: string, message: string) => {
    const messages = errors[id] ?? []
    if (!messages.includes(message)) messages.push(message)
    errors[id] = messages
  }

  for (const line of lines) {
    const draft = drafts[line.id] ?? emptyReceiptLine
    const identifiers = draft.identifiers.split(/[,\r\n]+/).map((value) => value.trim()).filter(Boolean)
      .map((raw) => parseIdentifier(raw, draft.identifierType))
    if (!draft.quantity.trim() && identifiers.length === 0) continue

    const quantity = Number(draft.quantity)
    if (!draft.quantity.trim() || !Number.isSafeInteger(quantity) || quantity <= 0) {
      addError(line.id, 'Enter a positive whole-number quantity.')
    } else if (quantity > line.orderedQuantity - line.receivedQuantity) {
      addError(line.id, 'Quantity exceeds the remaining order quantity.')
    }

    if (line.isSerialized) {
      if (identifiers.length > line.orderedQuantity - line.receivedQuantity) {
        addError(line.id, 'Entered identifiers exceed the remaining order quantity.')
      }
      if (identifiers.length !== quantity) {
        addError(line.id, `Enter one serial or IMEI per unit (${identifiers.length} entered).`)
      }
      for (const { type, value } of identifiers) {
        if (!value) {
          addError(line.id, 'Identifiers cannot be empty.')
          continue
        }
        if (value.length > (type === 'imeiPrimary' ? 32 : 80)) {
          addError(line.id, `${type === 'imeiPrimary' ? 'IMEIs' : 'Serial numbers'} are too long.`)
        }
        const key = value.toUpperCase()
        const previous = seen.get(key)
        if (previous) {
          addError(line.id, `Duplicate identifier: ${value}`)
          addError(previous, `Duplicate identifier: ${value}`)
        } else {
          seen.set(key, line.id)
        }
      }
      inputs.push({
        poLineId: line.id,
        quantity,
        units: identifiers.map(({ type, value }) => ({ [type]: value })),
      })
    } else {
      inputs.push({ poLineId: line.id, quantity })
    }
  }

  return { errors, lines: inputs }
}
