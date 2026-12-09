// Which part of the app a shop request belongs to, by its first path segment.
const AREAS: Readonly<Record<string, string>> = {
  pos: 'Billing',
  sales: 'Billing',
  'sale-returns': 'Billing',
  'day-close': 'Day close',
  search: 'Search',
  products: 'Products',
  categories: 'Products',
  racks: 'Products',
  labels: 'Products',
  stock: 'Stock',
  transfers: 'Stock',
  purchases: 'Purchases',
  'purchase-returns': 'Purchases',
  suppliers: 'Purchases',
  demands: 'Purchases',
  customers: 'Customers',
  loyalty: 'Customers',
  refills: 'Customers',
  orders: 'Orders',
  doctors: 'Doctor chamber',
  clinic: 'Doctor chamber',
  dashboard: 'Dashboard',
  brief: 'Dashboard',
  reports: 'Reports',
  tax: 'Reports',
  audit: 'Reports',
  expenses: 'Expenses',
  staff: 'Staff',
  roles: 'Staff',
  payroll: 'Staff',
  attendance: 'Staff',
  ask: 'Ask AI',
  ai: 'Ask AI',
  shop: 'Settings',
  branches: 'Settings',
  'web-address': 'Settings',
  subscription: 'Settings',
  referral: 'Settings',
  callbacks: 'Help line',
};

// Asked on a timer from every screen, so they say nothing about what the person is doing.
const POLLED = ['/notifications', '/ai/meter', '/purchases/import/chat/switch'];

/** `/sales/123/pdf` → "Billing"; null for polls and anything unknown. */
export function areaOf(path: string): string | null {
  if (POLLED.some((p) => path === p || path.startsWith(`${p}/`))) return null;
  const first = path.split('/')[1] ?? '';
  return AREAS[first] ?? null;
}

/** "Chrome · Android" from a user agent; never more than the browser and the system. */
export function deviceOf(ua: string | null | undefined): string {
  if (!ua) return 'Unknown device';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPod/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /CrOS/.test(ua) ? 'ChromeOS' : /Windows/.test(ua) ? 'Windows' : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  const browser = /EdgA?\/|Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  if (!os && !browser) return ua.slice(0, 40);
  return [browser, os].filter(Boolean).join(' · ');
}
