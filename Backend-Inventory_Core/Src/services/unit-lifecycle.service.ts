export type UnitStatus =
  | 'SEALED'
  | 'OPEN_BOX'
  | 'DEMO'
  | 'IN_TRANSIT'
  | 'FAULTY'
  | 'AT_SERVICE_CENTRE'
  | 'RETURNED_TO_BRAND'
  | 'SOLD';

export const SERIALIZED_DEVICE_CATEGORIES = new Set([
  'MOBILE',
  'PHONE',
  'SMARTPHONE',
  'LAPTOP',
  'NOTEBOOK',
  'TV',
  'TELEVISION',
]);

export const STANDARD_ALLOCATABLE_STATUSES: ReadonlySet<UnitStatus> = new Set([
  'SEALED',
  'OPEN_BOX',
]);

export const OFF_SITE_UNIT_STATUSES: ReadonlySet<UnitStatus> = new Set([
  'IN_TRANSIT',
  'AT_SERVICE_CENTRE',
  'RETURNED_TO_BRAND',
]);

export const VALID_UNIT_TRANSITIONS: Record<UnitStatus, readonly UnitStatus[]> = {
  SEALED: ['DEMO', 'IN_TRANSIT', 'FAULTY', 'SOLD'],
  OPEN_BOX: ['IN_TRANSIT', 'FAULTY', 'SOLD'],
  DEMO: ['OPEN_BOX', 'FAULTY'],
  IN_TRANSIT: ['SEALED', 'OPEN_BOX'],
  FAULTY: ['AT_SERVICE_CENTRE'],
  AT_SERVICE_CENTRE: ['SEALED', 'OPEN_BOX', 'RETURNED_TO_BRAND'],
  RETURNED_TO_BRAND: [],
  SOLD: [],
};

function domainError(message: string, statusCode: number): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

/**
 * Phones, laptops, and TVs must always be tracked individually as serialized units.
 */
export function requiresSerializedTracking(category: string): boolean {
  return SERIALIZED_DEVICE_CATEGORIES.has(category.trim().toUpperCase());
}

/**
 * Ensures a serialized unit carries at least one unique hardware identifier.
 */
export function assertUnitHasIdentifier(input: {
  imeiPrimary?: string | null;
  imeiSecondary?: string | null;
  serialNumber?: string | null;
}): void {
  const hasAny = Boolean(
    input.imeiPrimary?.trim() ||
    input.imeiSecondary?.trim() ||
    input.serialNumber?.trim(),
  );
  if (!hasAny) {
    throw domainError('Each serialized unit must provide a unique serialNumber or imei', 400);
  }
}

/**
 * Enforces that a unit occupies a single consistent location and state.
 */
export function assertSingleLocationState(status: UnitStatus, siteId: string | null | undefined): void {
  if (OFF_SITE_UNIT_STATUSES.has(status) && siteId) {
    throw domainError(`Unit in ${status} state cannot remain assigned to a site`, 409);
  }
  if (!OFF_SITE_UNIT_STATUSES.has(status) && status !== 'SOLD' && !siteId) {
    throw domainError(`Unit in ${status} state must be assigned to exactly one site`, 409);
  }
}

/**
 * Blocks DEMO (and non-sellable) units from standard new-stock sales or allocation endpoints.
 */
export function assertStandardAllocatableStatus(status: UnitStatus, action: string): void {
  if (status === 'DEMO') {
    throw domainError(`Units in DEMO state are blocked from ${action}`, 422);
  }
  if (!STANDARD_ALLOCATABLE_STATUSES.has(status)) {
    throw domainError(`Unit is not in an allocatable/sellable state for ${action} (current=${status})`, 409);
  }
}

/**
 * Enforces the allowed unit lifecycle state machine, including FAULTY -> AT_SERVICE_CENTRE -> active stock.
 */
export function assertValidUnitTransition(fromStatus: UnitStatus, toStatus: UnitStatus): void {
  const allowed = VALID_UNIT_TRANSITIONS[fromStatus] ?? [];
  if (!allowed.includes(toStatus)) {
    throw domainError(
      `Invalid unit state transition from ${fromStatus} to ${toStatus}`,
      409,
    );
  }
}
