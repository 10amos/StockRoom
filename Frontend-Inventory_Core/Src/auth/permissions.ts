export const USER_ROLES = [
  'ADMINISTRATOR',
  'CENTRAL_STORE',
  'SERVICE_ADMIN',
  'SERVICE_RETURNS',
  'STORE_MANAGER',
  'STORE_STAFF',
  'VIEWER',
] as const

export type UserRole = (typeof USER_ROLES)[number]

export interface NavigationItem {
  path: string
  label: string
  roles: readonly UserRole[]
}

export const NAVIGATION_ITEMS: readonly NavigationItem[] = [
  {
    path: '/lookup',
    label: 'Stock lookup',
    roles: USER_ROLES,
  },
  {
    path: '/movements',
    label: 'Movement history',
    roles: USER_ROLES,
  },
  {
    path: '/receipts',
    label: 'Receipts',
    roles: ['ADMINISTRATOR', 'CENTRAL_STORE'],
  },
  {
    path: '/transfers',
    label: 'Transfers',
    roles: ['ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'],
  },
  {
    path: '/counts',
    label: 'Stock counts',
    roles: ['ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'STORE_STAFF'],
  },
  {
    path: '/exceptions',
    label: 'Exceptions',
    roles: [
      'ADMINISTRATOR',
      'CENTRAL_STORE',
      'SERVICE_RETURNS',
      'SERVICE_ADMIN',
      'STORE_MANAGER',
    ],
  },
  {
    path: '/import',
    label: 'Import',
    roles: ['ADMINISTRATOR', 'CENTRAL_STORE', 'VIEWER'],
  },
  {
    path: '/admin',
    label: 'Administration',
    roles: ['ADMINISTRATOR'],
  },
]

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && USER_ROLES.some((role) => role === value)
}
